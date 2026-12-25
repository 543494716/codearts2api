/**
 * PhanthyWork 登录与会话层：OAuth 2.1 + PKCE 粘贴登录、令牌续期、设备注册与推理票换发。
 */
import {
  BASE,
  CALLBACK,
  CLIENT_ID,
  INFERENCE_LEAD_MS,
  PROFILE_PATH,
  REFRESH_LEAD_MS,
  REGISTER_PATH,
  SCOPE,
  SUMMARY_PATH,
  baseOf,
  b64url,
  b64urlDecode,
  dataFetch,
  desktopHeaders,
  ensureDevice,
  ensureKeys,
  errorText,
  formEncode,
  jwtExpMs,
  jwtSub,
  newCreds,
  parseProfile,
  percentDecode,
  pickNum,
  pickStr,
  postJson,
  randomB64url,
  randomHex,
  redactSecrets,
  registerBody,
  sha256B64url,
  sha256Hex,
  signedFetch,
  tail,
  type PhanthyCreds,
} from "./protocol.ts"
import { fail } from "../parallel-kit/http.ts"

export interface PendingLogin {
  flow: string
  verifier: string
  challenge: string
  state: string
  clientProfile: string
  createdAt: number
}

export interface AuthResult {
  identity: string
  public: Record<string, any>
  secret: PhanthyCreds
  desktop: boolean
}

function tokenRequest(body: string, timeoutMs = 30_000): Promise<{ status: number; body: any }> {
  return postJson(
    `${BASE}/oauth/token`,
    desktopHeaders(undefined, "application/x-www-form-urlencoded"),
    body,
    timeoutMs,
  )
}

export function startLogin(body: Record<string, any> = {}): {
  pending: PendingLogin
  url: string
  instructions: string
} {
  const flow =
    pickStr(body, ["flow", "flowId", "flow_id", "loginFlow"]) ||
    pickStr(body?.payload, ["flow", "flowId", "loginFlow"]) ||
    randomHex(16)
  const requested = pickStr(body, ["clientProfile", "profile"])
  const clientProfile = requested === "" ? "macos-arm64" : parseProfile(requested).id
  const verifier = randomB64url(32)
  const challenge = b64url(createSha256(verifier))
  const pending: PendingLogin = {
    flow,
    verifier,
    challenge,
    state: flow,
    clientProfile,
    createdAt: Date.now(),
  }
  const url = `${BASE}/oauth/authorize?code=true&client_id=${formEncode(CLIENT_ID)}&response_type=code&redirect_uri=${formEncode(CALLBACK)}&scope=${formEncode(SCOPE)}&code_challenge=${formEncode(challenge)}&code_challenge_method=S256&state=${formEncode(flow)}`
  const instructions =
    "打开 PhanthyWork 授权页完成登录，再把完成页地址（以 https://code.phanthy.com/oauth/code/success?code= 开头）或页面上的 code#state 粘贴回来。"
  return { pending, url, instructions }
}

function createSha256(value: string): Buffer {
  return b64urlDecode(sha256B64url(value))
}

export function stateFromInput(raw: string): string | null {
  const text = raw.trim()
  if (text.includes("#")) {
    const state = text.split("#").slice(1).join("#").trim()
    if (state !== "") return state
  }
  if (text.startsWith("http")) {
    const index = text.indexOf("state=")
    if (index >= 0) {
      const rest = text.slice(index + 6)
      const end = rest.search(/[&#]/)
      const state = percentDecode(end < 0 ? rest : rest.slice(0, end))
      if (state !== "") return state
    }
  }
  return null
}

export function codeFromInput(raw: string): string | null {
  const text = raw.trim()
  if (text === "") return null
  if (text.startsWith("{")) {
    try {
      const value = JSON.parse(text)
      for (const key of ["code", "authorization_code"]) {
        if (typeof value?.[key] === "string" && value[key] !== "") return value[key]
      }
    } catch {
      /* 非 JSON */
    }
    return null
  }
  if (text.startsWith("http")) {
    const index = text.indexOf("code=")
    if (index < 0) return null
    const rest = text.slice(index + 5)
    const end = rest.search(/[&#]/)
    const code = percentDecode(end < 0 ? rest : rest.slice(0, end))
    return code === "" ? null : code
  }
  if (text.includes("#")) {
    const code = text.split("#")[0].trim()
    if (code !== "") return code
  }
  const index = text.indexOf("code=")
  if (index >= 0) {
    const rest = text.slice(index + 5)
    const end = rest.indexOf("&")
    const code = percentDecode(end < 0 ? rest : rest.slice(0, end))
    if (code !== "") return code
  }
  if (text.length >= 24 && text.length <= 16 * 1024 && !text.includes("=")) {
    try {
      const decoded = b64urlDecode(text).toString("utf8").trim()
      if (decoded !== text) {
        const nested = codeFromInput(decoded)
        if (nested !== null) return nested
      }
    } catch {
      /* 非 base64url */
    }
  }
  if (text.length >= 8 && text.length <= 4096 && !/\s/.test(text)) return text
  return null
}

export function identityOf(secret: PhanthyCreds): string {
  if (secret.accountId !== "") return `phanthy-${secret.accountId}`
  const refresh = secret.refreshToken
  if (refresh === "") throw fail("账号缺少标识，请重新登录", 401)
  return `phanthy-${sha256B64url(refresh).slice(0, 12)}`
}

export function displayName(secret: PhanthyCreds): string {
  const name = secret.displayName || secret.email || ""
  return name !== "" ? name : `Phanthy ${tail(secret.accountId, 6)}`
}

export function applyProfile(secret: PhanthyCreds, profile: any): void {
  const account = profile?.account ?? {}
  const id = pickStr(account, ["uuid", "id"])
  if (id !== "") secret.accountId = id
  const email = pickStr(account, ["email"])
  if (email !== "") secret.email = email
  const display = pickStr(account, ["name", "display_name", "displayName"])
  if (display !== "") secret.displayName = display
  const org = pickStr(profile?.organization, ["name"])
  if (org !== "") secret.orgName = org
}

export async function fetchProfile(secret: PhanthyCreds, token: string): Promise<any> {
  const headers = desktopHeaders(token, "application/json")
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const response = await fetch(`${baseOf(secret)}${PROFILE_PATH}`, {
      method: "GET",
      headers,
      signal: controller.signal,
      redirect: "error",
    })
    const body = await response.json().catch(() => null)
    if (response.status < 200 || response.status >= 300) throw fail(errorText(body), response.status)
    return body
  } finally {
    clearTimeout(timer)
  }
}

export async function exchangeCode(code: string, verifier: string, clientProfile: string): Promise<PhanthyCreds> {
  const device: PhanthyCreds["device"] = {}
  ensureDevice(device, clientProfile)
  ensureKeys(device)
  const body = [
    "grant_type=authorization_code",
    `code=${formEncode(code)}`,
    `redirect_uri=${formEncode(CALLBACK)}`,
    `client_id=${formEncode(CLIENT_ID)}`,
    `code_verifier=${formEncode(verifier)}`,
    `scope=${formEncode(SCOPE)}`,
  ].join("&")
  const response = await tokenRequest(body)
  if (response.status < 200 || response.status >= 300) {
    const message = errorText(response.body)
    const hint = message.includes("invalid_grant") ? "；授权码已失效或与本次登录不匹配，请重新打开授权页再试" : ""
    throw fail(`${message}${hint}`, response.status)
  }
  const access = pickStr(response.body, ["access_token", "accessToken"])
  const refresh = pickStr(response.body, ["refresh_token", "refreshToken"])
  if (access === "" || refresh === "") throw fail("换票响应缺少 access_token 或 refresh_token", 502)
  const ttl = pickNum(response.body, ["expires_in", "expiresIn"]) ?? 1800
  const secret: PhanthyCreds = {
    ...newCreds(clientProfile),
    accessToken: access,
    refreshToken: refresh,
    expiresAt: Date.now() + Math.max(60, ttl) * 1000,
    device,
  }
  try {
    applyProfile(secret, await fetchProfile(secret, access))
  } catch {
    /* 档案补齐失败不阻断登录 */
  }
  return secret
}

export async function exchangeRefresh(
  refresh: string,
  device: PhanthyCreds["device"],
  base: string,
): Promise<PhanthyCreds> {
  const nextDevice: PhanthyCreds["device"] = { ...device }
  ensureDevice(nextDevice)
  ensureKeys(nextDevice)
  const body = [
    "grant_type=refresh_token",
    `refresh_token=${formEncode(refresh)}`,
    `client_id=${formEncode(CLIENT_ID)}`,
    `scope=${formEncode(SCOPE)}`,
  ].join("&")
  const response = await postJson(
    `${base.replace(/\/+$/, "")}/oauth/token`,
    desktopHeaders(undefined, "application/x-www-form-urlencoded"),
    body,
    30_000,
  )
  if (response.status < 200 || response.status >= 300) {
    const message = redactSecrets(errorText(response.body), [refresh])
    throw fail(`Phanthy 上游错误（HTTP ${response.status}）：${message}`, response.status)
  }
  const access = pickStr(response.body, ["access_token", "accessToken"])
  if (access === "") throw fail("换票响应缺少 access_token", 502)
  const nextRefresh = pickStr(response.body, ["refresh_token", "refreshToken"])
  const ttl = pickNum(response.body, ["expires_in", "expiresIn"]) ?? 1800
  const secret: PhanthyCreds = {
    ...newCreds(nextDevice.clientProfile),
    accessToken: access,
    refreshToken: nextRefresh === "" ? refresh : nextRefresh,
    expiresAt: Date.now() + Math.max(60, ttl) * 1000,
    baseUrl: base,
    device: nextDevice,
  }
  try {
    applyProfile(secret, await fetchProfile(secret, access))
  } catch {
    /* 档案补齐失败不阻断续期 */
  }
  return secret
}

export function tokenUsable(secret: PhanthyCreds): boolean {
  return secret.accessToken !== "" && secret.expiresAt - Date.now() > REFRESH_LEAD_MS
}

export async function ensureAccessToken(secret: PhanthyCreds, force = false): Promise<string> {
  if (!force && tokenUsable(secret)) return secret.accessToken
  if (secret.refreshToken === "") throw fail("账号缺少 refresh_token，请重新登录", 401)
  const fresh = await exchangeRefresh(secret.refreshToken, secret.device, baseOf(secret))
  // 保留原设备档案，避免续期后指纹漂移。
  fresh.device = Object.keys(secret.device).length > 0 ? { ...secret.device, ...fresh.device } : fresh.device
  fresh.accountId ||= secret.accountId
  fresh.email ||= secret.email
  fresh.displayName ||= secret.displayName
  fresh.orgName ||= secret.orgName
  Object.assign(secret, fresh)
  return secret.accessToken
}

/** 补齐设备身份、注册当前设备并换发推理票；返回推理令牌。 */
export async function prepareDevice(secret: PhanthyCreds, token: string, forceInference = false): Promise<string> {
  const device = secret.device ?? (secret.device = {})
  ensureDevice(device, secret.clientProfile)
  ensureKeys(device)
  if (!(device.accountScope ?? "")) {
    const profile = await fetchProfile(secret, token)
    const scope = pickStr(profile?.account, ["uuid", "id"])
    if (scope === "") throw fail("账号档案缺少 account.uuid，无法建立设备身份", 502)
    device.accountScope = scope
  }
  if (!device.registeredAt) {
    const timestamp = Date.now()
    const nonce = randomB64url(24)
    const body = registerBody(device, timestamp, nonce)
    const idempotency = `register:${device.installationId ?? ""}:${device.platform ?? "win32"}-${device.arch ?? "x64"}`
    const response = await signedFetch(secret, token, "POST", REGISTER_PATH, body, idempotency, 30_000, {
      timestamp,
      nonce,
    })
    if (response.status < 200 || response.status >= 300) {
      if (response.status === 409) {
        throw Object.assign(
          fail("该账号已在官方桌面端绑定另一台设备（409），推理面不可用；模型目录、额度与签到仍可正常使用。", 409),
          { code: "device_binding_conflict" },
        )
      }
      throw fail(errorText(response.body), response.status)
    }
    device.registeredAt = Date.now()
    device.inferenceToken = ""
    device.inferenceExp = 0
  }
  const inference = device.inferenceToken ?? ""
  if (forceInference || inference === "" || jwtExpMs(inference) <= Date.now() + INFERENCE_LEAD_MS) {
    const response = await signedFetch(secret, token, "POST", SUMMARY_PATH, {
      inference_public_key: device.inferencePk,
    })
    if (response.status < 200 || response.status >= 300) throw fail(errorText(response.body), response.status)
    const minted = pickStr(response.body, ["desktop_inference_token", "inference_token"])
    if (minted === "") throw fail("活动汇总没有返回 desktop_inference_token", 502)
    device.inferenceToken = minted
    device.inferenceExp = jwtExpMs(minted)
  }
  return device.inferenceToken
}

/** companion 的 ownerKey = sha256(JSON.stringify(["task-quality", access_token 的 sub]))。 */
export function companionOwnerKey(token: string): string {
  const sub = jwtSub(token)
  if (sub === "") throw fail("access_token 不是含 sub 的 JWT，无法生成 task_quality ownerKey", 401)
  return sha256Hex(JSON.stringify(["task-quality", sub]))
}

/* ---------------------------------------------------------------- 凭据导入解析 */

export interface ImportedSecret {
  kind: "code" | "refresh" | "credentials"
  code?: string
  refreshToken?: string
  clientProfile?: string
}

function findRefresh(value: any, depth = 0): string {
  if (depth > 6 || value === null || typeof value !== "object") return ""
  for (const key of ["refresh_token", "refreshToken"]) {
    const text = pickStr(value, [key])
    if (text !== "") return text
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findRefresh(item, depth + 1)
      if (found !== "") return found
    }
  } else {
    for (const nested of Object.values(value)) {
      const found = findRefresh(nested, depth + 1)
      if (found !== "") return found
    }
  }
  return ""
}

export function extractSecrets(raw: string, clientProfile = ""): ImportedSecret[] {
  const text = raw.trim()
  if (text === "") return []
  if (text.includes("code=") || text.startsWith("http") || text.includes("#")) {
    const code = codeFromInput(text)
    if (code !== null) return [{ kind: "code", code, clientProfile }]
  }
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text)
      const refresh = findRefresh(parsed)
      if (refresh !== "") return [{ kind: "refresh", refreshToken: refresh, clientProfile }]
      const code = pickStr(parsed, ["code", "authorization_code"])
      if (code !== "") return [{ kind: "code", code, clientProfile }]
      return []
    } catch {
      throw fail("这段内容既不是 refresh_token，也不是有效 JSON", 400)
    }
  }
  const refresh = text.split(/\s+/)[0].trim()
  if (refresh.length < 16 || refresh.length > 8192) throw fail("refresh_token 长度异常，请确认复制完整", 400)
  return [{ kind: "refresh", refreshToken: refresh, clientProfile }]
}

export async function loginWithSecret(
  secret: ImportedSecret,
  pending: PendingLogin | undefined,
  name = "",
): Promise<{ secret: PhanthyCreds; public: Record<string, any> }> {
  const profile = secret.clientProfile || pending?.clientProfile || ""
  let creds: PhanthyCreds
  if (secret.kind === "code") {
    const verifier = pending?.verifier
    if (verifier === undefined) throw fail("没有进行中的网页登录：请先点「浏览器授权」，再回来粘贴完成页地址", 400)
    creds = await exchangeCode(secret.code!, verifier, profile)
  } else {
    creds = await exchangeRefresh(secret.refreshToken!, {}, BASE)
    if (profile !== "") {
      creds.clientProfile = profile
      creds.device = {}
      ensureDevice(creds.device, profile)
      ensureKeys(creds.device)
    }
  }
  const publicView: Record<string, any> = {
    name: name.trim() !== "" ? name.trim() : displayName(creds),
    tokenTail: tail(creds.refreshToken, 6),
    hasSession: true,
    longLived: true,
    canRefresh: true,
  }
  return { secret: creds, public: publicView }
}

export { dataFetch }
