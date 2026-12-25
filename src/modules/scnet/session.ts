/**
 * SCNet 账号会话层：登录、会话补齐、续期与凭据导入。
 *
 * 所有函数都「就地修改传入的 creds」并返回它，落盘由调用方（index.ts）负责；
 * 这样 index 可以在任意一步中断而不会留下半截状态。
 */
import { createHash } from "node:crypto"
import { hostname } from "node:os"

import { fail } from "../parallel-kit/http.ts"
import {
  SCNET_CLIENT_VERSION,
  SCNET_PATH,
  authForm,
  cookieHeader,
  feedCookies,
  formEncode,
  llmRequest,
  loginCodeOk,
  mgmt,
  newCreds,
  pickKey,
  pickText,
  redactError,
  rsaEncryptPassword,
  scnetFail,
  tail,
  type ScnetCreds,
} from "./protocol.ts"

/* ---------------------------------------------------------------- 设备序列号 */

/** 无桌面端机器码时，用主机名+平台派生一个稳定序列号（设备券按它加密）。 */
export function machineSerial(): string {
  const seed = `${hostname()}|${process.platform}|${process.arch}|scnet`
  return createHash("sha256").update(seed).digest("hex").slice(0, 32)
}

export function deviceSerial(creds: ScnetCreds): string {
  const manual = creds.deviceSerial.trim()
  return manual !== "" ? manual : machineSerial()
}

/* ---------------------------------------------------------------- 会话补齐 */

function asList(value: unknown): any[] {
  if (Array.isArray(value)) return value
  if (typeof value === "object" && value !== null) {
    const records = (value as Record<string, unknown>)["records"]
    if (Array.isArray(records)) return records
  }
  return []
}

/**
 * 登录后按桌面端流程补齐：用户信息 → 团队账户 → 模型服务开通 → Activity KEY。
 *
 * 任一步失败都可能是权限差异，只有「最终拿不到 API Key」才算失败 —— 与参考实现一致，
 * 避免个别接口改动导致整条登录链路挂掉。
 */
export async function enrichSession(creds: ScnetCreds): Promise<void> {
  const info = await mgmt(creds, "GET", `${SCNET_PATH.userInfo}?includeToken=true&refresh=true`)
  const token = pickText(info, ["accessToken"])
  if (token !== "") creds.accessToken = token
  creds.userId = pickText(info, ["id"])
  creds.userName = pickText(info, ["userName", "username", "name"])

  const groups = asList(await mgmt(creds, "GET", SCNET_PATH.groups).catch(() => null))
  const leader = groups.find((item) => {
    const role = pickText(item, ["groupRole", "isGroupLeader"])
    return role === "Leader"
  })
  let accountId = pickText(leader, ["accountId"])
  let groupId = pickText(leader, ["groupId"])
  if (accountId === "") {
    const cluster = asList(await mgmt(creds, "GET", SCNET_PATH.cluster).catch(() => null))
    const first = cluster[0]
    accountId = pickText(first, ["accountId"])
    groupId = pickText(first, ["groupId"])
  }
  creds.accountId = accountId
  creds.groupId = groupId

  if (accountId !== "") {
    const status = await mgmt(creds, "GET", `${SCNET_PATH.configStatus}?accountId=${accountId}`).catch(() => null)
    const enabled = Number(pickText(status, ["modelServiceEnabled"]) || 0)
    if (enabled !== 1) {
      await mgmt(creds, "POST", `${SCNET_PATH.configAuthorize}?accountId=${accountId}`).catch(() => null)
    }
  }

  // 免费额度 KEY：优先 Activity Key；API010010 时走团队 key 查询/创建（与桌面端一致）。
  let key = ""
  try {
    key = pickKey(await mgmt(creds, "POST", SCNET_PATH.keyActivity, {}))
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("API010010")) throw error
  }
  if (key === "" && accountId !== "") {
    key = await ensureTeamKey(creds, accountId, groupId)
  }
  if (key === "") {
    throw scnetFail("SCNet 未返回可用 API Key（免费额度未开通或账号受限）", 502, "upstream_error")
  }
  creds.apiKey = key
  creds.refreshedAt = Date.now()
}

/** 团队 API Key：先查既有活跃 Key，缺失时创建再回查详情。 */
async function ensureTeamKey(creds: ScnetCreds, accountId: string, groupId: string): Promise<string> {
  const query = {
    createUser: creds.userId,
    accountId,
    groupId,
    serviceType: "model",
    page: 1,
    size: 100,
  }
  const records = asList(await mgmt(creds, "POST", SCNET_PATH.keyQuery, query).catch(() => null))
  const wanted = `scnet-client-member-${creds.userId}`
  const active = (item: any) => pickText(item, ["keyStatus"]) === "100"
  const candidate =
    records.find((item) => pickText(item, ["apiKeyName"]) === wanted && active(item)) ?? records.find(active)
  if (candidate !== undefined) {
    const id = pickText(candidate, ["id"])
    if (id !== "") {
      const detail = await mgmt(creds, "GET", `${SCNET_PATH.keyDetail}?id=${id}`).catch(() => null)
      const key = pickKey(detail)
      if (key !== "") return key
    }
  }
  const created = await mgmt(creds, "POST", SCNET_PATH.keyCreate, {
    createUser: creds.userId,
    apiKeyName: wanted,
    serviceTypes: ["model"],
    accessibleModelScope: "ALL",
    groupId,
    accountId,
  })
  const key = pickKey(created)
  if (key !== "") return key
  const id = pickText(created, ["id"])
  if (id === "") return ""
  const detail = await mgmt(creds, "GET", `${SCNET_PATH.keyDetail}?id=${id}`).catch(() => null)
  return pickKey(detail)
}

/* ---------------------------------------------------------------- 登录：密码 */

export interface PasswordLoginInput {
  username: string
  password: string
  /** 保存密码用于会话失效自动重登（默认不保存）。 */
  remember?: boolean
  deviceSerial?: string
}

export async function passwordLogin(input: PasswordLoginInput): Promise<ScnetCreds> {
  const username = input.username.trim()
  if (username === "" || username.length > 128) throw fail("请填写 SCNet 账号（用户名或手机号）", 400)
  if (input.password === "") throw fail("请填写 SCNet 密码", 400)
  const encrypted = rsaEncryptPassword(input.password)
  const form = [
    `username=${formEncode(username)}`,
    `password=${formEncode(encrypted)}`,
    "captcha=",
    "encrypted=true",
    "isSevenDaysValidity=true",
    "sensors_anon_id=",
    "captchaKey=",
  ].join("&")
  const { payload, response } = await authForm(SCNET_PATH.loginPassword, form, "")
  try {
    loginCodeOk(payload)
  } catch (error) {
    throw redactError(error, [input.password])
  }
  const creds = newCreds("password")
  feedCookies(creds, response)
  const token = pickText(payload?.data, ["token", "accessToken"])
  if (token === "") throw scnetFail("SCNet 登录未返回 token", 502, "upstream_error")
  creds.accessToken = token
  creds.username = username
  if (input.remember === true) creds.password = input.password
  if (typeof input.deviceSerial === "string" && input.deviceSerial.trim() !== "") {
    creds.deviceSerial = input.deviceSerial.trim()
  }
  try {
    await enrichSession(creds)
  } catch (error) {
    throw redactError(error, [input.password, token])
  }
  return creds
}

/* ---------------------------------------------------------------- 登录：短信 */

/** 发送短信验证码；返回需要随验证请求回传的 Cookie 快照。 */
export async function sendSmsCode(phone: string): Promise<{ phone: string; cookies: Record<string, string> }> {
  const value = phone.trim()
  if (!/^\d{11}$/.test(value)) throw fail("请填写 11 位中国大陆手机号", 400)
  const { payload, response } = await authForm(SCNET_PATH.sendSms, `phoneNum=${formEncode(value)}`, "", true)
  try {
    loginCodeOk(payload)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes("1022")) {
      throw scnetFail("该手机号未注册或未绑定 SCNet 账号（1022），请改用账号密码或 API Key 登录", 401, "login_failed")
    }
    if (message.includes("1021")) throw scnetFail("验证码请求过于频繁（1021），请 5 分钟后再试", 429, "login_failed")
    if (message.includes("1016")) {
      throw scnetFail(
        `${message}（SCNet 拒绝发送验证码：请确认该手机号是账号绑定的安全手机，或 5 分钟后再试；也可改用账号密码 / API Key 登录）`,
        401,
        "login_failed",
      )
    }
    throw error
  }
  const cookieCreds = newCreds("sms")
  feedCookies(cookieCreds, response)
  return { phone: value, cookies: cookieCreds.cookies }
}

export interface SmsLoginInput {
  phone: string
  code: string
  cookies: Record<string, string>
  deviceSerial?: string
}

export async function smsLogin(input: SmsLoginInput): Promise<ScnetCreds> {
  const code = input.code.trim()
  if (code === "") throw fail("请填写短信验证码", 400)
  const cookie = Object.values(input.cookies)
    .filter((item) => item !== "")
    .join("; ")
  // sensors_anon_id 是桌面端的埋点随机值，服务端只校验形态，用 16 字节随机十六进制即可。
  const anon = createHash("sha256").update(`${Date.now()}|${Math.random()}`).digest("hex").slice(0, 32)
  const form = `messageCode=${formEncode(code)}&sensors_anon_id=${anon}&isSevenDaysValidity=true`
  const { payload, response } = await authForm(SCNET_PATH.loginSms, form, cookie, true)
  try {
    loginCodeOk(payload)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes("1006")) throw scnetFail("验证码无效或已过期（1006），请重新发送", 401, "login_failed")
    throw error
  }
  const creds = newCreds("sms")
  creds.cookies = { ...input.cookies }
  feedCookies(creds, response)
  const token = pickText(payload?.data, ["token", "accessToken"])
  if (token === "") throw scnetFail("SCNet 短信登录未返回 token", 502, "upstream_error")
  creds.accessToken = token
  if (typeof input.deviceSerial === "string" && input.deviceSerial.trim() !== "") {
    creds.deviceSerial = input.deviceSerial.trim()
  }
  await enrichSession(creds)
  return creds
}

/* ---------------------------------------------------------------- 登录：桌面令牌 */

/** 桌面端登录态（accessToken）登录：重建 Cookie 会话后补齐 accountId / 组 / Activity Key。 */
export async function desktopLogin(token: string, deviceSerialValue?: string): Promise<ScnetCreds> {
  const value = token.trim()
  if (value === "") throw fail("请填写 SCNet 登录令牌", 400)
  const form = `desktopToken=${formEncode(value)}&sensors_anon_id=`
  const { payload, response } = await authForm(SCNET_PATH.loginToken, form, "")
  loginCodeOk(payload)
  const creds = newCreds("desktop")
  feedCookies(creds, response)
  const fresh = pickText(payload?.data, ["token", "accessToken"])
  creds.accessToken = fresh !== "" ? fresh : value
  if (typeof deviceSerialValue === "string" && deviceSerialValue.trim() !== "") {
    creds.deviceSerial = deviceSerialValue.trim()
  }
  await enrichSession(creds)
  return creds
}

/* ---------------------------------------------------------------- 登录：API Key */

/** 先用 /models 探活，再落凭据（KEY 无管理面会话）。 */
export async function probeApiKey(apiKey: string, signal?: AbortSignal): Promise<void> {
  const key = apiKey.trim()
  if (!key.startsWith("sk-") || key.length > 512) throw fail("API Key 形态无效（应为 sk-… ）", 400)
  const response = await llmRequest(key, "/models", { signal, timeoutMs: 30_000 })
  if (response.status === 401 || response.status === 403) {
    throw scnetFail("API Key 无效或已禁用", 401, "login_required")
  }
  if (!response.ok) throw scnetFail(`SCNet 模型接口 HTTP ${response.status}`, 502, "upstream_error")
}

export async function apiKeyLogin(apiKey: string, serial?: string): Promise<ScnetCreds> {
  const key = apiKey.trim()
  await probeApiKey(key)
  const creds = newCreds("key")
  creds.apiKey = key
  creds.deviceSerial = (serial ?? "").trim()
  return creds
}

/* ---------------------------------------------------------------- 续期 */

/**
 * 会话失效处理顺序（与桌面端一致）：
 * 1. `current-user-info?refresh=true` 换新 token；
 * 2. 失败则用已存密码重登；
 * 3. 再失败就抛 `login_required`，由 UI 提示用户重新登录。
 */
export async function refreshSession(creds: ScnetCreds): Promise<boolean> {
  if (creds.loginKind === "key") return false
  try {
    const info = await mgmt(creds, "GET", `${SCNET_PATH.userInfo}?includeToken=true&refresh=true`, undefined, 20_000)
    const token = pickText(info, ["accessToken"])
    if (token !== "") {
      creds.accessToken = token
      creds.refreshedAt = Date.now()
      return true
    }
  } catch {
    // 落回密码重登
  }
  if (creds.username !== undefined && creds.password !== undefined && creds.password !== "") {
    try {
      const relogin = await passwordLogin({
        username: creds.username,
        password: creds.password,
        remember: true,
        deviceSerial: creds.deviceSerial,
      })
      Object.assign(creds, relogin)
      return true
    } catch {
      // 密码失效，交给 UI
    }
  }
  return false
}

/* ---------------------------------------------------------------- 凭据提取 */

const TOKEN_HINT = /^(?:token|access_?token|accessToken|desktopToken)\s*[:=]\s*/i

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/** 深度遍历任意 JSON，收集 sk- 形态的 Key 与 eyJ 形态的令牌。 */
function scan(value: unknown, depth: number, out: { keys: string[]; tokens: string[] }): void {
  if (depth > 8 || value === null || value === undefined) return
  if (typeof value === "string") {
    const text = value.trim()
    if (text.startsWith("sk-") && text.length >= 12 && text.length <= 512 && !out.keys.includes(text))
      out.keys.push(text)
    if (text.startsWith("eyJ") && text.length >= 40 && !out.tokens.includes(text)) out.tokens.push(text)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) scan(item, depth + 1, out)
    return
  }
  if (typeof value !== "object") return
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "string" && /key/i.test(key)) {
      const text = item.trim()
      if (text.startsWith("sk-") && !out.keys.includes(text)) out.keys.push(text)
    }
    scan(item, depth + 1, out)
  }
}

export interface ExtractedSecret {
  kind: "key" | "desktop" | "password"
  apiKey?: string
  token?: string
  username?: string
  password?: string
}

/** 桌面端加密会话无法解密，直接拒绝并给出可操作提示。 */
function rejectEncrypted(fileName: string, text: string): void {
  if (text.includes("desktopActiveSession.encrypted") || /"sessions"\s*:\s*\[/.test(text)) {
    throw fail(
      `无法导入 ${fileName}：这是桌面端的加密会话文件（SafeStorage 密钥由系统保管）。请改用「账号密码 / 短信验证码 / API Key」登录，或用导出的 API Key 导入。`,
      400,
    )
  }
  if (/"encrypted"\s*:\s*true/.test(text) && /session/i.test(text)) {
    throw fail(`无法导入 ${fileName}：检测到加密会话字段。请改用「账号密码 / 短信验证码 / API Key」登录。`, 400)
  }
}

/**
 * 从用户粘贴的文本或上传的文件里提取凭据。
 *
 * 支持：纯 API Key 文本、`username/password` 两行、`token: eyJ…`、任意嵌套 JSON
 * （含 Agent2API 备份结构里的 `scnet` 子树）。
 */
export function extractSecrets(fileName: string, raw: string): ExtractedSecret[] {
  const text = raw.replace(/^\uFEFF/, "").trim()
  if (text === "") throw fail(`${fileName} 内容为空`, 400)
  rejectEncrypted(fileName, text)

  const out: ExtractedSecret[] = []
  const seen = new Set<string>()
  const push = (secret: ExtractedSecret) => {
    const id = secret.apiKey ?? secret.token ?? `${secret.username}:${secret.password}`
    if (seen.has(id)) return
    seen.add(id)
    out.push(secret)
  }

  // 1) 单个 sk- Key 文本
  if (/^sk-[A-Za-z0-9_\-.]+$/.test(text)) {
    push({ kind: "key", apiKey: text })
    return out
  }

  // 2) JSON（含嵌套的备份结构）
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text)
      const found = { keys: [] as string[], tokens: [] as string[] }
      scan(parsed, 0, found)
      for (const key of found.keys) push({ kind: "key", apiKey: key })
      for (const token of found.tokens) push({ kind: "desktop", token })
    } catch {
      // 不是合法 JSON，继续按行解析
    }
  }

  // 3) 逐行 k:v / k=v 与两行账号密码
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
  for (const line of lines) {
    const match = TOKEN_HINT.exec(line)
    if (match !== null) {
      const value = unquote(line.slice(match[0].length))
      if (value !== "") push({ kind: "desktop", token: value })
      continue
    }
    if (line.startsWith("sk-")) {
      push({ kind: "key", apiKey: unquote(line) })
      continue
    }
    const pair = /^(?:api[_-]?key|key)\s*[:=]\s*(\S+)$/i.exec(line)
    if (pair !== null) push({ kind: "key", apiKey: unquote(pair[1] ?? "") })
  }
  if (out.length > 0) return out

  // 4) 两行 username / password
  if (lines.length === 2) {
    const [first, second] = lines
    if (first !== undefined && second !== undefined && first !== "" && second !== "") {
      push({ kind: "password", username: first, password: second })
      return out
    }
  }
  throw fail(
    `${fileName} 未识别到可用凭据。支持：sk- 开头 API Key、token: eyJ… 登录令牌、两行「账号 / 密码」，或含这些字段的 JSON。`,
    400,
  )
}

/* ---------------------------------------------------------------- 展示 */

/** 账号展示名：优先用户名，其次 userId，最后 Key 尾号。 */
export function displayName(creds: ScnetCreds): string {
  if (creds.userName !== "") return creds.userName
  if (creds.username !== undefined && creds.username !== "") return creds.username
  if (creds.apiKey !== "") return `SCNet ${tail(creds.apiKey)}`
  return "SCNet 账号"
}

/** 是否具备管理面能力（签到 / 额度需要会话，纯 API Key 账号没有）。 */
export function hasSession(creds: ScnetCreds): boolean {
  return creds.loginKind !== "key" && creds.accessToken !== ""
}

export function loginKindLabel(kind: ScnetCreds["loginKind"]): string {
  switch (kind) {
    case "password":
      return "账号密码"
    case "sms":
      return "短信验证码"
    case "desktop":
      return "登录令牌"
    case "key":
      return "API Key"
    default:
      return "未知"
  }
}

export { SCNET_CLIENT_VERSION, cookieHeader }
