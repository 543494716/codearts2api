/**
 * 书生·端砚账号会话层：凭据解析、uaa-token 校验、SSO code 换票、API Key 创建与探活。
 */
import { fail } from "../parallel-kit/http.ts"
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import {
  INKSTONE_API,
  INKSTONE_AUTH_EXCHANGE,
  INKSTONE_CONSOLE,
  INKSTONE_PATH,
  INKSTONE_UA,
  apiRequest,
  consoleHeaders,
  consoleRequest,
  inkstoneFail,
  joinUrl,
  looksLikeApiKey,
  pickText,
  randomHex,
  readJson,
  redactText,
  sha256Hex,
  tail,
  uaaFromCookie,
  validUaa,
  type InkstoneCreds,
  type InkstoneLoginKind,
} from "./protocol.ts"

/* ---------------------------------------------------------------- 凭据解析 */

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export interface ParsedCredential {
  uaa: string
  apiKey: string
  cookie: string
  name: string
}

export function emptyParsed(): ParsedCredential {
  return { uaa: "", apiKey: "", cookie: "", name: "" }
}

function scanText(text: string, out: ParsedCredential): void {
  const value = text.trim()
  if (value === "") return
  const fromCookie = uaaFromCookie(value)
  if (fromCookie !== "") {
    if (out.uaa === "") out.uaa = fromCookie
    if (out.cookie === "" && !value.includes("\n") && value.length <= 48 * 1024) out.cookie = value
  }
  if (validUaa(value) && out.uaa === "") out.uaa = value
  if (looksLikeApiKey(value) && out.apiKey === "") out.apiKey = value
  for (const raw of value.split(/[|\n\r\t,;]/)) {
    let part = raw.trim().replace(/^["'`\s]+|["'`\s]+$/g, "")
    if (part === "") continue
    for (const prefix of ["Bearer ", "bearer ", "uaa-token=", "UAA-TOKEN="]) {
      if (part.startsWith(prefix)) part = part.slice(prefix.length).trim()
    }
    if (validUaa(part)) {
      if (out.uaa === "") out.uaa = part
    } else if (looksLikeApiKey(part)) {
      if (out.apiKey === "") out.apiKey = part
    } else if (
      out.name === "" &&
      part.length <= 128 &&
      !hasControlChar(part) &&
      !part.includes("{") &&
      !part.includes("=") &&
      !part.toLowerCase().includes("cookie")
    ) {
      out.name = part
    }
  }
}

function scanValue(value: unknown, depth: number, out: ParsedCredential): void {
  if (depth > 6) return
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.length <= 256 * 1024 && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
      try {
        scanValue(JSON.parse(trimmed), depth + 1, out)
        return
      } catch {
        /* 不是 JSON，按文本继续 */
      }
    }
    scanText(trimmed, out)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) scanValue(item, depth + 1, out)
    return
  }
  if (value === null || typeof value !== "object") return
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase()
    if (typeof item === "string") {
      const text = item.trim()
      if (["apikey", "api_key", "key", "sk"].includes(lower)) {
        if (looksLikeApiKey(text) && out.apiKey === "") out.apiKey = text
        continue
      }
      if (["cookie", "cookieheader", "cookie_header"].includes(lower)) {
        if (text !== "" && out.cookie === "" && text.length <= 48 * 1024) out.cookie = text
        scanText(text, out)
        continue
      }
      if (["uaatoken", "uaa_token", "uaa"].includes(lower)) {
        if (validUaa(text) && out.uaa === "") out.uaa = text
        continue
      }
      if (["name", "account", "label", "accountname", "accountid", "username"].includes(lower) && out.name === "") {
        if (
          text !== "" &&
          text.length <= 128 &&
          !hasControlChar(text) &&
          !looksLikeApiKey(text) &&
          !validUaa(text) &&
          !text.includes("=")
        ) {
          out.name = text
        }
        continue
      }
    }
    scanValue(item, depth + 1, out)
  }
}

export function parseCredential(raw: string): ParsedCredential {
  const text = raw
    .trim()
    .replace(/^\ufeff/, "")
    .trim()
  if (text === "") {
    throw fail("请粘贴书生·端砚的 uaa-token（eyJ 开头）、API Key（sk- 开头）、控制台 Cookie 或账号 JSON", 400)
  }
  if (text.length > 256 * 1024) throw fail("粘贴的凭据内容超过大小限制", 400)
  const out = emptyParsed()
  if (text.startsWith("{") || text.startsWith("[")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw fail("凭据 JSON 格式无效", 400)
    }
    scanValue(parsed, 0, out)
  } else {
    scanText(text, out)
  }
  if (out.uaa === "" && out.apiKey === "") {
    throw fail(
      "没有识别到 uaa-token（eyJ 开头）或 API Key（sk- 开头）。请从浏览器 Cookie .openxlab.org.cn 复制 uaa-token，或粘贴端砚 API Key / 账号 JSON",
      400,
    )
  }
  return out
}

/* ---------------------------------------------------------------- 身份与展示 */

export function identityOf(creds: InkstoneCreds): string {
  const uid = creds.ssoUid.trim()
  if (uid !== "" && uid.length <= 64 && /^[A-Za-z0-9_-]+$/.test(uid)) return `inkstone-${uid}`
  const source = creds.uaaToken !== "" ? creds.uaaToken : creds.apiKey
  if (source === "") throw inkstoneFail("书生·端砚账号缺少 uaa-token 或 API Key，请重新登录", 401, "login_required")
  return `inkstone-${sha256Hex(source).slice(0, 16)}`
}

function cleanName(candidate: string, secret: string): string {
  const text = candidate
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim()
  if (text === "" || text.length > 128 || hasControlChar(text) || (secret !== "" && text.includes(secret))) {
    return ""
  }
  return text
}

export function displayNameOf(creds: InkstoneCreds): string {
  const secret = creds.uaaToken !== "" ? creds.uaaToken : creds.apiKey
  const explicit = cleanName(creds.name, secret)
  if (explicit !== "") return explicit
  for (const value of [creds.wechatName, creds.nickname, creds.phone]) {
    const cleaned = cleanName(value, secret)
    if (cleaned !== "") return cleaned
  }
  return `书生·端砚 ${tail(secret)}`
}

export function chooseName(
  explicit: string,
  parsedName: string,
  who: Record<string, any> | null,
  secret: string,
): string {
  for (const candidate of [explicit, parsedName]) {
    const cleaned = cleanName(candidate, secret)
    if (cleaned !== "") return cleaned
  }
  if (who !== null) {
    for (const key of ["wechatName", "username", "phone", "email", "ssoUid"]) {
      const raw = who[key]
      if (typeof raw === "string") {
        const cleaned = cleanName(raw, secret)
        if (cleaned !== "") return cleaned
      }
    }
  }
  return `书生·端砚 ${tail(secret)}`
}

/* ---------------------------------------------------------------- 校验与换票 */

/** 校验 uaa-token（GET users/validate），返回 data 对象（含 ssoUid 等）。 */
export async function validateUaa(uaa: string): Promise<Record<string, any>> {
  const data = await consoleRequest("GET", INKSTONE_PATH.validate, uaa, { secrets: [uaa] })
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw inkstoneFail("端砚账号校验通过但返回格式无法识别", 502, "upstream_error")
  }
  return data as Record<string, any>
}

/** 用 SSO 一次性 code 换 uaa-token。 */
export async function exchangeCode(code: string): Promise<string> {
  const response = await fetchWithTimeout(
    INKSTONE_AUTH_EXCHANGE,
    {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": INKSTONE_UA,
        origin: INKSTONE_CONSOLE,
        referer: `${INKSTONE_CONSOLE}/`,
      },
      body: JSON.stringify({ code }),
    },
    20_000,
  )
  const payload = await readJson(response)
  if (response.status < 200 || response.status >= 300) {
    const message = pickText(payload, ["message", "msg"]) || pickText(payload, ["raw"])
    throw inkstoneFail(
      `登录码换取失败（HTTP ${response.status}）：${message !== "" ? message : "未知错误"}`,
      400,
      "login_failed",
    )
  }
  if (payload !== null && typeof payload === "object" && payload.code !== undefined && Number(payload.code) !== 0) {
    const message = pickText(payload, ["message", "msg"])
    throw inkstoneFail(`登录码换取失败：${message !== "" ? message : `code ${payload.code}`}`, 400, "login_failed")
  }
  const data = payload?.data ?? payload ?? {}
  const token =
    pickText(data, ["token", "access_token", "accessToken"]) ||
    pickText(payload, ["token", "access_token", "accessToken"])
  if (token === "") throw inkstoneFail("登录码换取失败：响应里没有 token，请重新登录", 400, "login_failed")
  return token
}

/** 从粘贴内容里取出 `code=` 参数（支持整条回跳地址）。 */
export function codeFromInput(text: string): string {
  const index = text.indexOf("code=")
  if (index < 0) return ""
  const rest = text.slice(index + 5)
  const end = rest.search(/[&#\s]/)
  const raw = (end < 0 ? rest : rest.slice(0, end)).trim()
  if (raw === "") return ""
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/* ---------------------------------------------------------------- API Key 创建与探活 */

function keyName(uaa: string, uid: string): string {
  const host = sha256Hex(`host:${uaa}`).slice(0, 4)
  const account = sha256Hex(`acct:${uid}`).slice(0, 4)
  return `ink-${host}-${account}-${randomHex(2)}`
}

export interface CreatedKey {
  id: string
  name: string
  apiKey: string
}

async function createKeyOnce(uaa: string, name: string, secrets: readonly string[]): Promise<CreatedKey> {
  const headers = {
    ...consoleHeaders(uaa, false),
    "content-type": "application/json",
    "idempotency-key": `ink-${randomHex(16)}`,
  }
  const response = await fetchWithTimeout(
    joinUrl(INKSTONE_CONSOLE, INKSTONE_PATH.keys),
    { method: "POST", headers, body: JSON.stringify({ name }) },
    20_000,
  )
  const payload = await readJson(response)
  const failed =
    response.status < 200 ||
    response.status >= 300 ||
    (payload !== null &&
      typeof payload === "object" &&
      ((payload.code !== undefined && payload.code !== null && Number(payload.code) !== 0) ||
        payload.success === false))
  if (failed) {
    const message = redactText(pickText(payload, ["message", "msg"]) || `HTTP ${response.status}`, secrets)
    const upstreamCode = Number(payload?.code)
    const limit =
      upstreamCode === -15110 ||
      upstreamCode === -15100 ||
      message.includes("上限") ||
      message.toLowerCase().includes("limit")
    const error = inkstoneFail(
      limit
        ? `端砚控制台 API Key 数量已达上限（每账号最多 10 把）：请前往端砚控制台 ${INKSTONE_CONSOLE} 删除不用的 Key，或在面板中粘贴已有 API Key 后重试`
        : `端砚创建 API Key 失败：${message}`,
      limit ? 400 : 502,
      limit ? "key_limit" : "upstream_error",
    )
    if (Number.isFinite(upstreamCode)) error.upstreamCode = upstreamCode
    throw error
  }
  const data = payload?.data ?? payload ?? {}
  const apiKey = pickText(data, ["key", "api_key", "apiKey", "token", "secret"])
  if (apiKey === "") {
    throw inkstoneFail("端砚创建 API Key 成功但未返回明文，请手动粘贴 API Key", 502, "key_missing")
  }
  return { id: pickText(data, ["id", "key_id", "keyId"]), name, apiKey }
}

export async function createApiKey(
  uaa: string,
  uid: string,
  requested: string,
  secrets: readonly string[],
): Promise<CreatedKey> {
  const base = requested.trim() !== "" && requested.trim().length <= 20 ? requested.trim() : keyName(uaa, uid)
  let lastError: unknown = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const name = attempt === 0 ? base : `${base.slice(0, 16)}-${randomHex(2)}`
    try {
      return await createKeyOnce(uaa, name, secrets)
    } catch (error) {
      const code = (error as { upstreamCode?: number }).upstreamCode
      if (code === -15109 || code === -15108) {
        lastError = error
        continue
      }
      throw error
    }
  }
  throw lastError ?? inkstoneFail("端砚创建 API Key 失败", 502, "upstream_error")
}

/**
 * 用 `/v1/models` 探活 API Key。
 * 新 Key 在网关生效需要几秒，401/403 先按「还没生效」重试；已过鉴权但目录 5xx 视为有效。
 */
export async function probeApiKey(apiKey: string, delays: readonly number[] = [0, 1500, 3000]): Promise<void> {
  let authError = false
  let transient = false
  for (const delay of delays) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    let status = 0
    try {
      const response = await apiRequest("GET", "/models", apiKey, { timeoutMs: 20_000 })
      status = response.status
      if (status >= 200 && status < 300) return
    } catch {
      transient = true
      continue
    }
    if (status === 401 || status === 403) {
      authError = true
      continue
    }
    if (status === 429 || status >= 500) {
      transient = true
      continue
    }
    throw inkstoneFail(`端砚 API Key 探活失败（HTTP ${status}）`, 502, "upstream_error")
  }
  if (authError) throw inkstoneFail("端砚 API Key 未通过验证", 401, "login_required")
  if (transient) return
  throw inkstoneFail("端砚 API Key 探活失败", 502, "upstream_error")
}

/* ---------------------------------------------------------------- 凭据构建 */

export interface CredentialInput {
  uaaToken?: string
  apiKey?: string
  cookie?: string
  phone?: string
  wechatName?: string
  nickname?: string
  name?: string
  ssoUid?: string
  keyId?: string
  keyName?: string
  lastCheckinDay?: string
  lastCheckinMonth?: string
}

export function buildCreds(
  input: CredentialInput,
  loginKind: InkstoneLoginKind,
  existing?: InkstoneCreds,
): InkstoneCreds {
  const uaaToken = (input.uaaToken ?? existing?.uaaToken ?? "").trim()
  const apiKey = (input.apiKey ?? existing?.apiKey ?? "").trim()
  if (uaaToken !== "" && !validUaa(uaaToken)) throw fail("书生·端砚 uaa-token 格式无效", 400)
  if (apiKey !== "" && !looksLikeApiKey(apiKey)) throw fail("书生·端砚 API Key 格式无效", 400)
  if (uaaToken === "" && apiKey === "") {
    throw fail("书生·端砚凭据为空，请粘贴 uaa-token、API Key、控制台 Cookie 或账号 JSON", 400)
  }
  const cookieRaw = (input.cookie ?? existing?.cookie ?? "").trim()
  return {
    schemaVersion: 1,
    loginKind,
    uaaToken,
    ssoUid: (input.ssoUid ?? existing?.ssoUid ?? "").trim(),
    apiKey,
    cookie: cookieRaw.includes("uaa-token=") ? cookieRaw : "",
    phone: (input.phone ?? existing?.phone ?? "").trim(),
    wechatName: (input.wechatName ?? existing?.wechatName ?? "").trim(),
    nickname: (input.nickname ?? existing?.nickname ?? "").trim(),
    name: (input.name ?? existing?.name ?? "").trim(),
    keyId: (input.keyId ?? existing?.keyId ?? "").trim(),
    keyName: (input.keyName ?? existing?.keyName ?? "").trim(),
    lastCheckinDay: input.lastCheckinDay ?? existing?.lastCheckinDay ?? "",
    lastCheckinMonth: input.lastCheckinMonth ?? existing?.lastCheckinMonth ?? "",
  }
}

export { INKSTONE_API }
