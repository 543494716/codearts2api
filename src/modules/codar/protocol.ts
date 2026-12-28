/**
 * Codar（科搭）上游协议：账号校验、额度、签到、免费模型与令牌续期所需的
 * HTTP 接口与 JWT 工具。请求统一走 `{code, success, data}` 信封。
 *
 * 移植自 refs/codar2api（Go）的 internal/gateway/upstream.go 契约。
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"

export const CODAR_PREFIX = "codar"
export const CODAR_DISPLAY_NAME = "Codar 科搭"
/** 会话模型目录 API（即 OpenAI 兼容对话接口的宿主）。 */
export const API_BASE = "https://api.claw.speedai.com"
/** 钱包/签到/令牌续期 API。 */
export const PAY_BASE = "https://api.kuaipaper.com"
export const DEFAULT_UA = "codar-desktop/0.3.3"
/** 与上游一致的 JWT（eyJ…）匹配。 */
export const TOKEN_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/
export const TOKEN_PATTERN_GLOBAL = new RegExp(TOKEN_PATTERN.source, "g")

export interface CodarCreds {
  token: string
  username: string
  displayName: string
  uid: string
  webId: string
  expiresAt: number
  kind: "token"
}

export function newCreds(token = ""): CodarCreds {
  const claims = jwtPayload(token)
  const username = String(claims["username"] ?? claims["sub"] ?? "")
  return {
    token,
    username,
    displayName: username,
    uid: username,
    webId: String(claims["web_id"] ?? ""),
    expiresAt: jwtExpiresAt(token),
    kind: "token",
  }
}

export function maskToken(token: string): string {
  if (token.length <= 8) return "••••"
  return `${token.slice(0, 10)}…${token.slice(-4)}`
}

/** 解码 JWT payload（HS256 只读负载，无需验签）。 */
export function jwtPayload(token: string): Record<string, any> {
  const parts = String(token ?? "").split(".")
  if (parts.length !== 3) return {}
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, any>) : {}
  } catch {
    return {}
  }
}

export function jwtUsername(token: string): string {
  const claims = jwtPayload(token)
  return String(claims["username"] ?? claims["sub"] ?? "")
}

export function jwtExpiresAt(token: string): number {
  const exp = Number(jwtPayload(token)["exp"] ?? 0)
  return exp > 0 ? exp * 1000 : 0
}

export function jwtExpiresInMs(token: string): number {
  const at = jwtExpiresAt(token)
  return at > 0 ? Math.max(0, at - Date.now()) : 0
}

/** 解析上游时间字段：秒级/毫秒级时间戳或 RFC3339 字符串，统一为毫秒。 */
export function isoTimeMs(value: unknown): number {
  if (typeof value === "number") return value > 1e12 ? value : value * 1000
  if (typeof value !== "string" || value === "") return 0
  const num = Number(value)
  if (Number.isFinite(num)) return num > 1e12 ? num : num * 1000
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : 0
}

export function truncateText(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 识别上游「账号受限」信封（对齐 Go restriction）：顶层 / detail / error /
 * response.error 任一位置的 code 或 type 为 account_restricted 即命中。
 * 返回上游 message；没有 message 时返回默认文案。未命中返回空串。
 */
export function restrictionReason(payload: unknown): string {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return ""
  const root = payload as Record<string, any>
  const asObj = (value: unknown): Record<string, any> =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
  const candidates = [root, asObj(root["detail"]), asObj(root["error"]), asObj(asObj(root["response"])["error"])]
  for (const item of candidates) {
    if (item["code"] === "account_restricted" || item["type"] === "account_restricted") {
      const message = item["message"]
      return typeof message === "string" && message.trim() !== ""
        ? message
        : "API access is restricted. Please contact support."
    }
  }
  return ""
}

/** 从上游错误信封提取文案（对齐 Go errorText）。 */
export function errorText(payload: any): string {
  if (payload === null || typeof payload !== "object") return "上游请求失败"
  const restricted = restrictionReason(payload)
  if (restricted !== "") return restricted
  const pick = (keys: string[]): string => {
    for (const key of keys) {
      const value = payload[key]
      if (typeof value === "string" && value.trim() !== "") return value
    }
    return ""
  }
  const message = pick(["message", "msg"])
  if (message !== "") return message
  const error = payload["error"]
  if (error !== null && typeof error === "object") {
    const nested = pick.call(error, ["message", "msg"])
    if (nested !== "") return nested
  }
  const detail = pick(["detail"])
  if (detail !== "") return detail
  return "上游请求失败"
}

/** 脱敏：替换全部凭据与 JWT 令牌，并截断超长文案。 */
export function redactSecrets(text: string, ...secrets: string[]): string {
  let out = String(text ?? "")
  const uniq = [...new Set(secrets.filter((secret) => secret.length >= 8))].sort((a, b) => b.length - a.length)
  for (const secret of uniq) out = out.split(secret).join(maskToken(secret))
  out = out.replace(TOKEN_PATTERN_GLOBAL, (match) => maskToken(match))
  return out
}

export function safeMessage(error: unknown, ...secrets: string[]): string {
  const text = error instanceof Error ? error.message : String(error ?? "未知错误")
  return truncateText(redactSecrets(text, ...secrets))
}

/** 上游错误：带状态码（401/0=网络层，便于区分会话失效）。 */
export class CodarError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(status: number, message: string, body?: unknown) {
    super(message)
    this.name = "CodarError"
    this.status = status
    this.body = body
  }
}

export interface CodarRequestOptions {
  method?: string
  token?: string
  body?: unknown
  timeoutMs?: number
  userAgent?: string
  signal?: AbortSignal
}

/**
 * 统一 JSON 请求：`Content-Type: application/json` + 可选 Bearer，
 * 校验 `{code, success}` 信封（非 2xx / code!=200 / success=false 均抛 CodarError）。
 */
export async function codarJsonRequest(
  base: string,
  path: string,
  options: CodarRequestOptions = {},
): Promise<any> {
  const method = options.method ?? "POST"
  const timeoutMs = options.timeoutMs ?? 30_000
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": options.userAgent ?? "node",
  }
  if (options.token !== undefined && options.token !== "") {
    headers["authorization"] = `Bearer ${options.token}`
  }

  const init: RequestInit = {
    method,
    headers,
    signal: options.signal,
    redirect: "error",
  }
  if (options.body !== undefined && method.toUpperCase() !== "GET") {
    init.body = JSON.stringify(options.body)
  }

  let res: Response
  try {
    res = await fetchWithTimeout(base + path, init, timeoutMs)
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError"
    throw new CodarError(0, aborted ? `上游请求超时（${timeoutMs}ms）` : "上游网络请求失败", error)
  }

  const raw = await res.text()
  let out: any
  try {
    out = JSON.parse(raw)
  } catch {
    throw new CodarError(res.status, `上游返回非 JSON 响应（HTTP ${res.status}）`, raw)
  }
  if (out === null || typeof out !== "object") {
    throw new CodarError(res.status, `上游返回非 JSON 响应（HTTP ${res.status}）`, raw)
  }
  if (!res.ok) throw new CodarError(res.status, errorText(out), out)
  if (out["code"] !== undefined && Number(out["code"]) !== 200) {
    throw new CodarError(Number(out["code"]) || res.status, errorText(out), out)
  }
  if (out["success"] === false) throw new CodarError(res.status, errorText(out), out)
  return out
}
