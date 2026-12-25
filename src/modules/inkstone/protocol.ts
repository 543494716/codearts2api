/**
 * 书生·端砚（InternInkStone）协议基础层。
 *
 * 协议来源：参考项目 1214368261/agent2api-wasm-intern-inkstone（docs/protocol.md 与 src/*.rs）。
 * 这里只做「去哪里、带什么头、怎么解错、怎么脱敏」，业务编排在 session/features/chat。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto"

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  errorDetailText,
  fetchWithTimeout,
  isContextWindowExceededError,
} from "../parallel-kit/http.ts"
import { beijingDay } from "../parallel-kit/index.ts"

/* ---------------------------------------------------------------- 常量 */

export const INKSTONE_SLUG = "inkstone"
export const INKSTONE_PREFIX = "inkstone"
export const INKSTONE_DISPLAY_NAME = "书生·端砚"

/** 网页控制台：模型公开目录、墨点余额、Key 管理都在这台主机。 */
export const INKSTONE_CONSOLE = "https://discovery.intern-ai.org.cn"
/** TokenPlan 的 OpenAI 兼容网关（已带 `/v1`）。 */
export const INKSTONE_API = "https://discovery-api.intern-ai.org.cn/v1"
/** 端砚使用的 OpenXLab SSO。 */
export const INKSTONE_SSO = "https://sso.openxlab.org.cn"
export const INKSTONE_SSO_CLIENT_ID = "dagw07mkg1bazlxzoy31"
/** OpenXLab SSO 内置的阿里云人机验证（SmartCaptcha V2）配置。 */
export const INKSTONE_CAPTCHA_PREFIX = "lvtb1n"
export const INKSTONE_CAPTCHA_SCENE = "8eq3rdkp"
export const INKSTONE_CAPTCHA_REGION = "cn"
/**
 * 官方登录页：登录成功后停在控制台下的一段 API 响应（纯 JSON、不跳转），
 * 地址栏保留 `?code=`，用户复制整条地址回来由本模块换 `uaa-token`。
 */
export const INKSTONE_LOGIN_URL =
  `${INKSTONE_SSO}/authentication?redirect=https%3A%2F%2Fdiscovery.intern-ai.org.cn%2Fapi%2Ftokenplan%2Fv1%2Fkeys` +
  `&clientId=${INKSTONE_SSO_CLIENT_ID}&source=discovery`
/** 用 SSO 一次性 `code` 换 `uaa-token`。 */
export const INKSTONE_AUTH_EXCHANGE = `${INKSTONE_CONSOLE}/api/user-center/v1/users/auth`
export const INKSTONE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36"
/** 端砚决策模型 id：不出现在普通聊天清单中，单独走 `/v1/systemone`。 */
export const INKSTONE_DECISION_MODEL = "intern-decision-4b"
/** 客户端协议版本号（metadata.client_version）。 */
export const INKSTONE_CLIENT_VERSION = "0.3.1"

export const INKSTONE_PATH = {
  validate: "/api/tokenplan/v1/users/validate",
  balance: "/api/tokenplan/v1/credits/balance",
  packages: "/api/tokenplan/v1/credits/packages?page=1&page_size=20",
  freeGrant: "/api/tokenplan/v1/users/free-grant",
  keys: "/api/tokenplan/v1/keys",
  publicModels: "/api/tokenplan/v1/public/models?page=1&page_size=50",
  desktopModels: "/api/orbit/v1/local-agent/models",
  chatNew: "/api/orbit/v1/chat/new",
  localTurns: (chatId: number | string): string => `/api/orbit/v1/chat/${chatId}/local-turns`,
  messages: "/api/orbit/v1/local-agent/messages",
  ssoCheck: "/gw/uaa-be/api/v1/register/check",
  ssoSendSms: "/gw/uaa-be/api/v1/login/getSmsCode",
  ssoLoginByPhone: "/gw/uaa-be/api/v1/login/byPhone",
} as const

/* ---------------------------------------------------------------- 凭据 */

export type InkstoneLoginKind = "sms" | "oauth" | "key" | "manual"
export type InkstoneChannel = "client" | "auto" | "api_key"

/** 账号凭据（`credsEnc` 内明文，AES-256-GCM 落盘）。 */
export interface InkstoneCreds {
  schemaVersion: 1
  loginKind: InkstoneLoginKind
  /** 网页/客户端登录态（JWT，约 14 天）。 */
  uaaToken: string
  /** 客户端通道请求头 `id`。 */
  ssoUid: string
  /** TokenPlan API Key（`sk-…`，长期凭据）。 */
  apiKey: string
  /** 控制台 Cookie（可选；缺省由 uaa-token 拼出最小 Cookie）。 */
  cookie: string
  phone: string
  wechatName: string
  nickname: string
  name: string
  keyId: string
  keyName: string
  /** 最近一次签到日期（北京时间 YYYY-MM-DD）。 */
  lastCheckinDay: string
  /** 最近一次领取免费墨点的月份（北京时间 YYYY-MM）。 */
  lastCheckinMonth: string
}

export function newCreds(loginKind: InkstoneLoginKind = "manual"): InkstoneCreds {
  return {
    schemaVersion: 1,
    loginKind,
    uaaToken: "",
    ssoUid: "",
    apiKey: "",
    cookie: "",
    phone: "",
    wechatName: "",
    nickname: "",
    name: "",
    keyId: "",
    keyName: "",
    lastCheckinDay: "",
    lastCheckinMonth: "",
  }
}

/* ---------------------------------------------------------------- 小工具 */

export function pickText(value: unknown, keys: readonly string[]): string {
  if (typeof value !== "object" || value === null) return ""
  const record = value as Record<string, unknown>
  for (const key of keys) {
    const found = record[key]
    if (typeof found === "string" && found.trim() !== "") return found.trim()
    if (typeof found === "number" && Number.isFinite(found)) return String(found)
  }
  return ""
}

export function num(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

export function numOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function tail(value: string): string {
  return [...value].slice(-4).join("")
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex")
}

export function uuidV4(): string {
  return randomUUID()
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 北京时间自然月（YYYY-MM）。 */
export function beijingMonth(time = Date.now()): string {
  return beijingDay(time).slice(0, 7)
}

/** `YYYY-MM-DD HH:MM:SS`（北京时间，无时区）→ epoch ms；无法解析返回 0。 */
export function parseBeijingMs(text: unknown): number {
  if (typeof text !== "string") return 0
  const value = text.trim()
  if (value.length < 19) return 0
  if (value[4] !== "-" || value[7] !== "-") return 0
  if (value[10] !== " " && value[10] !== "T") return 0
  if (value[13] !== ":" || value[16] !== ":") return 0
  const year = Number(value.slice(0, 4))
  const month = Number(value.slice(5, 7))
  const day = Number(value.slice(8, 10))
  const hour = Number(value.slice(11, 13))
  const minute = Number(value.slice(14, 16))
  const second = Number(value.slice(17, 19))
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return 0
  if (month < 1 || month > 12 || day < 1 || day > 31) return 0
  if (!Number.isFinite(hour) || hour > 23 || !Number.isFinite(minute) || minute > 59) return 0
  if (!Number.isFinite(second) || second > 59) return 0
  const ms = Date.UTC(year, month - 1, day, hour, minute, second) - 8 * 3600_000
  return Number.isFinite(ms) ? ms : 0
}

export function joinUrl(base: string, path: string): string {
  const trimmed = base.replace(/\/+$/, "")
  const suffix = path.replace(/^\/+/, "")
  return suffix === "" ? trimmed : `${trimmed}/${suffix}`
}

export function validUaa(text: string): boolean {
  const value = text.trim()
  return (
    value.startsWith("eyJ") && value.length <= 8192 && value.split(".").length === 3 && /^[A-Za-z0-9._-]+$/.test(value)
  )
}

export function looksLikeApiKey(text: string): boolean {
  const value = text.trim()
  return value.startsWith("sk-") && value.length >= 12 && value.length <= 512 && /^[\x21-\x7e]+$/.test(value)
}

export function uaaFromCookie(cookie: string): string {
  const index = cookie.toLowerCase().indexOf("uaa-token=")
  if (index < 0) return ""
  const rest = cookie.slice(index + "uaa-token=".length)
  let value = ""
  for (const ch of rest) {
    if (";,\"'\t\r\n".includes(ch)) break
    value += ch
  }
  return validUaa(value) ? value : ""
}

/** 控制台 Cookie：优先显式保存的 Cookie，否则由 uaa-token 拼出最小 Cookie。 */
export function cookieHeader(creds: InkstoneCreds): string {
  if (creds.cookie !== "" && creds.cookie.includes("uaa-token=")) return creds.cookie
  return creds.uaaToken !== "" ? `uaa-token=${creds.uaaToken}` : ""
}

/** 从 uaa-token（JWT）里读出 `exp`（Unix 秒→毫秒）；解析失败返回 0。 */
export function uaaExpiresAt(uaa: string): number {
  if (!validUaa(uaa)) return 0
  const payload = uaa.split(".")[1]
  if (payload === undefined) return 0
  try {
    const raw = Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    const value = JSON.parse(raw) as { exp?: unknown }
    const exp = Number(value?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

/** 客户端登录态是否可用：存在 uaa-token 且未过期（留 60 秒余量）；不透明 token 视为可用。 */
export function uaaReady(creds: InkstoneCreds): boolean {
  if (!validUaa(creds.uaaToken)) return false
  const expiresAt = uaaExpiresAt(creds.uaaToken)
  if (expiresAt === 0) return true
  return expiresAt > Date.now() + 60_000
}

export function secretsOf(creds: InkstoneCreds): string[] {
  return [creds.uaaToken, creds.apiKey, creds.cookie].filter((item) => item.length >= 6)
}

/* ---------------------------------------------------------------- 错误 */

export interface InkstoneErrorLike extends Error {
  status: number
  code: string
  upstreamCode?: number
}

export function inkstoneFail(message: string, status = 502, code = "upstream_error"): InkstoneErrorLike {
  return Object.assign(new Error(message), { status, code }) as InkstoneErrorLike
}

export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" ? code : ""
}

export function isUnauthorized(status: number, payload: any): boolean {
  if (status === 401) return true
  if (payload !== null && typeof payload === "object") {
    if (payload.msgCode === "A0211") return true
    if (Number(payload.code) === -10002) return true
  }
  return false
}

export function messageOf(payload: any): string {
  if (payload === null || payload === undefined) return ""
  if (typeof payload === "string") return payload.slice(0, 1000)
  if (typeof payload !== "object") return String(payload).slice(0, 1000)
  const direct = pickText(payload, ["message", "msg", "error_description"])
  if (direct !== "") return direct.slice(0, 1000)
  if (payload.error !== null && payload.error !== undefined) {
    if (typeof payload.error === "string" && payload.error.trim() !== "") return payload.error.trim().slice(0, 1000)
    if (typeof payload.error === "object") {
      const nested = pickText(payload.error, ["message", "msg", "code"])
      if (nested !== "") return nested.slice(0, 1000)
    }
  }
  if (payload.message !== null && typeof payload.message === "object") {
    const nested = pickText(payload.message, ["message", "text", "detail", "description"])
    if (nested !== "") return nested.slice(0, 1000)
  }
  if (payload.code !== undefined && payload.code !== null) return `code ${payload.code}`
  if (typeof payload.msgCode === "string" && payload.msgCode !== "") return payload.msgCode
  if (typeof payload.raw === "string") return payload.raw.slice(0, 1000)
  return ""
}

/** 判断 200 响应体是否其实是业务错误（`{code:非0}` / `{error}` / `{success:false}`）。 */
export function isFailedBody(body: any): boolean {
  if (body === null || typeof body !== "object") return false
  if (body.code !== undefined && body.code !== null && Number(body.code) !== 0) return true
  if (
    body.error !== undefined &&
    body.error !== null &&
    (typeof body.error === "object" || typeof body.error === "string")
  ) {
    return true
  }
  if (body.success === false) return true
  for (const key of ["err_code", "errCode", "error_code", "errorCode"]) {
    if (body[key] !== undefined && body[key] !== null && Number(body[key]) !== 0) return true
  }
  if (body.data !== null && typeof body.data === "object") {
    if (body.data.code !== undefined && body.data.code !== null && Number(body.data.code) !== 0) return true
  }
  return false
}

function codeOf(body: any): string {
  for (const value of [body?.error?.code, body?.error?.type, body?.code, body?.data?.code]) {
    if (typeof value === "string" && value.trim() !== "") return value.trim().toLowerCase()
  }
  return ""
}

const CONTENT_BLOCKED_PATTERNS = [
  "content_filter",
  "content_policy",
  "content blocked",
  "content policy",
  "safety",
  "sensitive",
  "inappropriate content",
  "内容安全",
  "内容审核",
  "敏感内容",
  "违规",
]

const QUOTA_CODE_PATTERNS = [
  "quota_exceeded",
  "rate_limit_error",
  "rate_limited",
  "rate_limit_exceeded",
  "insufficient_balance",
]

const QUOTA_TEXT_PATTERNS = [
  "quota_exceeded",
  "quota exceeded",
  "insufficient_quota",
  "insufficient credits",
  "insufficient_balance",
  "rate limit",
  "rate_limit",
  "too many requests",
  "额度",
  "限流",
]

const TOKEN_CODE_PATTERNS = [
  "invalid_api_key",
  "api_key_disabled",
  "user_disabled",
  "authentication_error",
  "unauthorized",
  "invalid_token",
]

function isDisabledCode(code: string): boolean {
  return code === "api_key_disabled" || code === "user_disabled" || code === "invalid_api_key"
}

function isExhaustedCode(code: string): boolean {
  return code === "quota_exceeded" || code === "insufficient_balance"
}

function safeParse(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, 500) }
  }
}

/** 上游错误 → 语义分类（对齐参考实现 errors.rs 的 classify）。 */
export function upstreamError(status: number, payload: any, secrets: readonly string[] = []): InkstoneErrorLike {
  const body = typeof payload === "string" ? safeParse(payload) : payload
  const rawMessage = messageOf(body)
  const message = redactText(rawMessage, secrets)
  const codeText = codeOf(body)
  const lower = `${rawMessage} ${message} ${codeText}`.toLowerCase()

  const contentBlocked = CONTENT_BLOCKED_PATTERNS.some((pattern) => lower.includes(pattern))
  const quotaLimited =
    status === 402 ||
    status === 429 ||
    (status === 403 && isExhaustedCode(codeText)) ||
    QUOTA_CODE_PATTERNS.includes(codeText) ||
    QUOTA_TEXT_PATTERNS.some((pattern) => lower.includes(pattern))
  const tokenExpired =
    status === 401 ||
    (status === 403 && isDisabledCode(codeText)) ||
    TOKEN_CODE_PATTERNS.includes(codeText) ||
    lower.includes("invalid api key") ||
    lower.includes("invalid_api_key") ||
    lower.includes("user token expired")

  let mappedStatus: number
  let code: string
  if (contentBlocked) {
    mappedStatus = 400
    code = "content_blocked"
  } else if (tokenExpired) {
    mappedStatus = 401
    code = "login_required"
  } else if (quotaLimited) {
    mappedStatus = status === 402 ? 402 : 429
    code = mappedStatus === 402 ? "quota_exhausted" : "rate_limited"
  } else if (status === 400 && isContextWindowExceededError(errorDetailText(body))) {
    mappedStatus = 400
    code = CONTEXT_WINDOW_EXCEEDED_CODE
  } else if ([400, 403, 404, 413, 422, 503].includes(status)) {
    mappedStatus = status
    code = status === 403 ? "forbidden" : "invalid_request"
  } else {
    mappedStatus = 502
    code = "upstream_error"
  }

  const error = inkstoneFail(message !== "" ? message : `端砚上游返回 HTTP ${status}`, mappedStatus, code)
  const upstreamCode = Number(body?.code ?? body?.err_code ?? body?.error_code ?? body?.error?.code)
  if (Number.isFinite(upstreamCode)) error.upstreamCode = upstreamCode
  return error
}

/* ---------------------------------------------------------------- 脱敏 */

/** 抹掉凭据原文、JWT（`eyJ` 开头）与 `sk-` Key。 */
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (secret !== "" && secret.length >= 6) out = out.split(secret).join("[redacted]")
  }
  out = out.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, "[redacted]")
  out = out.replace(/sk-[A-Za-z0-9_-]{12,}/g, "[redacted]")
  return out.slice(0, 4096)
}

export function redactError(error: unknown, secrets: readonly string[]): InkstoneErrorLike {
  const base =
    error instanceof Error
      ? (Object.assign(error, {
          status: typeof (error as { status?: unknown }).status === "number" ? (error as any).status : 502,
          code: typeof (error as { code?: unknown }).code === "string" ? (error as any).code : "upstream_error",
        }) as InkstoneErrorLike)
      : inkstoneFail(String(error))
  return Object.assign(base, { message: redactText(base.message, secrets) })
}

/* ---------------------------------------------------------------- 请求 */

export async function readJson(response: Response): Promise<any> {
  const text = await response.text()
  if (text === "") return null
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, 500) }
  }
}

export function consoleHeaders(uaa: string, cookieOnly = false): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": INKSTONE_UA,
    origin: INKSTONE_CONSOLE,
    referer: `${INKSTONE_CONSOLE}/`,
    cookie: `uaa-token=${uaa}`,
  }
  if (!cookieOnly) headers["authorization"] = `Bearer ${uaa}`
  return headers
}

/** 判断控制台接口响应是否为错误并构造可读异常。 */
export function envelopeError(status: number, payload: any, secrets: readonly string[] = []): InkstoneErrorLike | null {
  if (isUnauthorized(status, payload)) {
    return inkstoneFail("端砚登录态（uaa-token）已过期或被拒绝，请重新登录或粘贴新的 uaa-token", 401, "login_required")
  }
  if (status < 200 || status >= 300) {
    const message = redactText(messageOf(payload), secrets)
    return inkstoneFail(`端砚接口返回 HTTP ${status}${message !== "" ? `：${message}` : ""}`, 502, "upstream_error")
  }
  if (payload?.code !== undefined && payload?.code !== null && Number(payload.code) !== 0) {
    const message = redactText(messageOf(payload), secrets)
    const error = inkstoneFail(
      `端砚接口错误（${payload.code}）：${message !== "" ? message : "未知错误"}`,
      502,
      "upstream_error",
    )
    const code = Number(payload.code)
    if (Number.isFinite(code)) error.upstreamCode = code
    return error
  }
  if (payload?.success === false) {
    const message = redactText(messageOf(payload), secrets)
    return inkstoneFail(`端砚接口返回失败：${message !== "" ? message : "未知错误"}`, 502, "upstream_error")
  }
  return null
}

function unwrapEnvelope(payload: any): any {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    if (payload.data !== undefined) return payload.data
    if (payload.result !== undefined) return payload.result
  }
  return payload
}

/** 控制台 Web 接口：同时带 Bearer 与 Cookie（两类接口各认一种），未授权时改用纯 Cookie 重试一次。 */
export async function consoleRequest(
  method: string,
  path: string,
  uaa: string,
  options: { body?: unknown; timeoutMs?: number; secrets?: readonly string[] } = {},
): Promise<any> {
  const attempt = async (cookieOnly: boolean): Promise<{ status: number; payload: any }> => {
    const headers = consoleHeaders(uaa, cookieOnly)
    if (options.body !== undefined) headers["content-type"] = "application/json"
    const response = await fetchWithTimeout(
      joinUrl(INKSTONE_CONSOLE, path),
      {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      },
      options.timeoutMs ?? 20_000,
    )
    return { status: response.status, payload: await readJson(response) }
  }
  let result = await attempt(false)
  if (isUnauthorized(result.status, result.payload) || Number(result.payload?.code) === -10002) {
    result = await attempt(true)
  }
  const failure = envelopeError(result.status, result.payload, options.secrets)
  if (failure !== null) throw failure
  return unwrapEnvelope(result.payload)
}

/** TokenPlan 网关请求（Bearer API Key，OpenAI 兼容）。 */
export async function apiRequest(
  method: string,
  path: string,
  apiKey: string,
  options: { body?: unknown; accept?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${apiKey}`,
    accept: options.accept ?? "application/json",
    "user-agent": INKSTONE_UA,
  }
  if (options.body !== undefined) headers["content-type"] = "application/json"
  return fetchWithTimeout(
    joinUrl(INKSTONE_API, path),
    {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    options.timeoutMs ?? 30_000,
  )
}

/** 桌面客户端协议请求头：Bearer uaa-token + `id:<ssoUid>`。 */
export function desktopHeaders(uaa: string, ssoUid: string, accept: string): Record<string, string> {
  return {
    authorization: `Bearer ${uaa}`,
    id: ssoUid,
    "accept-language": "zh-CN",
    "content-type": "application/json",
    accept,
    origin: INKSTONE_CONSOLE,
    referer: `${INKSTONE_CONSOLE}/`,
    "user-agent": INKSTONE_UA,
  }
}

function desktopError(status: number, payload: any, secrets: readonly string[] = []): InkstoneErrorLike {
  if (status === 401 || isUnauthorized(status, payload) || Number(payload?.code) === 401) {
    return inkstoneFail("端砚登录态（uaa-token）已过期或被拒绝，请重新登录或粘贴新的 uaa-token", 401, "login_required")
  }
  const raw = messageOf(payload)
  const message = redactText(raw, secrets)
  const detail = message.includes("image input exceeds the request budget")
    ? "书生·端砚客户端通道单次请求最多支持 4 张图片且总大小受限，请减少图片（含历史消息中的图片）后重试"
    : message === ""
      ? `端砚客户端接口返回 HTTP ${status}`
      : message
  const mapped = status >= 400 && status < 600 ? status : 502
  const error = inkstoneFail(detail, mapped, "upstream_error")
  const code = Number(payload?.code)
  if (Number.isFinite(code)) error.upstreamCode = code
  return error
}

/** 桌面客户端 JSON 接口（`/api/orbit/v1/*`），返回 `data`。 */
export async function desktopJson(
  method: string,
  path: string,
  uaa: string,
  ssoUid: string,
  body?: unknown,
  options: { timeoutMs?: number; secrets?: readonly string[] } = {},
): Promise<any> {
  const response = await fetchWithTimeout(
    joinUrl(INKSTONE_CONSOLE, path),
    {
      method,
      headers: desktopHeaders(uaa, ssoUid, "application/json"),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    options.timeoutMs ?? 25_000,
  )
  const payload = await readJson(response)
  const code = payload?.code
  const ok =
    response.status >= 200 &&
    response.status < 300 &&
    (code === undefined || code === null || Number(code) === 0 || Number(code) === 200) &&
    (payload?.error === undefined || payload?.error === null)
  if (!ok) throw desktopError(response.status, payload, options.secrets ?? [])
  return unwrapEnvelope(payload)
}

/** 桌面客户端推理接口（SSE，返回原始 Response 由调用方读取）。 */
export async function desktopMessages(
  uaa: string,
  ssoUid: string,
  payload: unknown,
  options: { signal?: AbortSignal; secrets?: readonly string[] } = {},
): Promise<Response> {
  const response = await fetchWithTimeout(
    joinUrl(INKSTONE_CONSOLE, INKSTONE_PATH.messages),
    {
      method: "POST",
      headers: desktopHeaders(uaa, ssoUid, "text/event-stream"),
      body: JSON.stringify(payload),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    600_000,
  )
  if (response.status < 200 || response.status >= 300) {
    const body = await readJson(response).catch(() => null)
    throw desktopError(response.status, body, options.secrets ?? [])
  }
  return response
}

/** OpenXLab SSO 请求。 */
export async function ssoRequest(
  path: string,
  body: unknown,
  options: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ status: number; payload: any; response: Response }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    origin: INKSTONE_SSO,
    referer: `${INKSTONE_SSO}/login?clientId=${INKSTONE_SSO_CLIENT_ID}`,
    ...options.headers,
  }
  const response = await fetchWithTimeout(
    joinUrl(INKSTONE_SSO, path),
    { method: "POST", headers, body: JSON.stringify(body) },
    options.timeoutMs ?? 20_000,
  )
  return { status: response.status, payload: await readJson(response), response }
}

export { beijingDay }
