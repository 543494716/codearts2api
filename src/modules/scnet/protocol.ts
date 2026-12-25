/**
 * SCNet（超算互联网）协议基础层。
 *
 * 协议来源：`.scnet-ref/src/lib.rs`（桌面端 4.4.0 同口径）。
 * 这里只做「去哪里、带什么头、怎么解错」三件事，业务编排在 session / features / chat。
 */
import { createCipheriv, randomBytes } from "node:crypto"

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  errorDetailText,
  fetchWithTimeout,
  isContextWindowExceededError,
} from "../parallel-kit/http.ts"

/* ---------------------------------------------------------------- 常量 */

export const SCNET_SLUG = "scnet"
export const SCNET_PREFIX = "scnet"
export const SCNET_DISPLAY_NAME = "SCNet 超算互联网"

/** 管理面（桌面端同一套 ac / acx 接口）。 */
export const SCNET_WEB = "https://www.scnet.cn"
/** 模型面（OpenAI 兼容，Bearer API Key）。 */
export const SCNET_LLM_BASE = "https://api.scnet.cn/api/llm/v1"

/** 桌面端版本号：登录链路会校验 UA 里的客户端版本，4.1.2 会被拒（1016）。 */
export const SCNET_CLIENT_VERSION = "4.4.0"

export const SCNET_PATH = {
  loginPassword: "/ac/api/auth/loginDesktopClient.action",
  sendSms: "/ac/api/auth/sendDesktopClientPhoneCode.action",
  loginSms: "/ac/api/auth/loginDesktopClientByPhoneCode.action",
  loginToken: "/ac/api/auth/loginDesktopClientByToken.action",
  userInfo: "/acx/user/users/current-user-info",
  groups: "/acx/user/customer/group/curuser-group-names",
  cluster: "/acx/user/users/cluster-user-detail",
  keyActivity: "/acx/llm/api-key/createActivityApiKey",
  keyQuery: "/acx/llm/api-key/query",
  keyDetail: "/acx/llm/api-key/detail",
  keyCreate: "/acx/llm/api-key/create",
  configStatus: "/acx/llm/account/config/status",
  configAuthorize: "/acx/llm/account/config/authorize",
  statistics: "/acx/charge/account/llmapi/resource/list/statistics",
  activityList: "/acx/operation/market/activity/published/list",
  activityClaim: "/acx/market/coupon/claim-and-redeem",
  couponRedeem: "/acx/market/coupon/activity/redeem",
  couponStatus: "/acx/market/coupon/redeem-status",
} as const

/** 设备活动券：AES-128-ECB / Pkcs7 / base64，与桌面端 crypto-js 参数逐字一致。 */
const COUPON_AES_KEY = "1234567890abcdef"
/** 设备券活动码：前者需要加密券码，后者用空券码。 */
export const DEVICE_COUPONS: readonly { code: string; encrypted: boolean }[] = [
  { code: "2kFHnfgb", encrypted: true },
  { code: "4BORvkfC", encrypted: false },
]

/** RSA-512 SPKI 公钥（桌面端内置，密码提交前用 PKCS#1 v1.5 加密）。 */
const RSA_SPKI_B64 =
  "MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBALaXEnbjI6fjy+t9W9AiO/KS0q+b/OZFS+7ykinLbiriUx9P8BcuuHnVbXNiZp5jW70eVGBtX4DhGUPzJa1YT/8CAwEAAQ=="
const RSA_BYTES = 64
/** RSA-512 在 PKCS#1 v1.5 下的明文上限：64 - 3 - 8（至少 8 字节随机填充）。 */
export const RSA_MAX_PASSWORD_BYTES = RSA_BYTES - 11

/* ---------------------------------------------------------------- 凭据 */

export type ScnetLoginKind = "password" | "sms" | "desktop" | "key"

/**
 * 账号凭据（`credsEnc` 内明文，AES-256-GCM 落盘）。
 *
 * `password` 只在用户勾选「记住密码」时保存，用于会话失效自动重登；
 * 其余字段是管理面会话状态，`apiKey` 是模型面 Bearer。
 */
export interface ScnetCreds {
  schemaVersion: 1
  loginKind: ScnetLoginKind
  accessToken: string
  cookies: Record<string, string>
  apiKey: string
  accountId: string
  groupId: string
  userId: string
  userName: string
  deviceSerial: string
  /** 已领取的设备券活动码（每设备每账号只领一次）。 */
  redeemed: Record<string, boolean>
  lastCheckinDay: string
  username?: string
  password?: string
  refreshedAt?: number
}

export function newCreds(loginKind: ScnetLoginKind): ScnetCreds {
  return {
    schemaVersion: 1,
    loginKind,
    accessToken: "",
    cookies: {},
    apiKey: "",
    accountId: "",
    groupId: "",
    userId: "",
    userName: "",
    deviceSerial: "",
    redeemed: {},
    lastCheckinDay: "",
  }
}

/* ---------------------------------------------------------------- 小工具 */

export function formEncode(value: string): string {
  let out = ""
  for (const byte of Buffer.from(value, "utf8")) {
    const char = String.fromCharCode(byte)
    if (/[A-Za-z0-9\-_.~]/.test(char)) out += char
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
  }
  return out
}

export function joinUrl(base: string, path: string): string {
  const trimmed = base.replace(/\/+$/, "")
  const suffix = path.replace(/^\/+/, "")
  return suffix === "" ? trimmed : `${trimmed}/${suffix}`
}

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

/** 上游数值字段可能是字符串（"101405464"），统一解析成数字。 */
export function num(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

export function tail(value: string): string {
  return [...value].slice(-4).join("")
}

export function pickKey(data: unknown): string {
  if (typeof data === "string") return data.trim()
  return pickText(data, ["apiKey", "apikey", "key", "secretKey"])
}

/* ---------------------------------------------------------------- 错误 */

export interface ScnetErrorLike extends Error {
  status: number
  code: string
}

/** 带 HTTP 状态与语义 code 的错误；`errorStatus` 只读 `status`。 */
export function scnetFail(message: string, status = 502, code = "upstream_error"): ScnetErrorLike {
  return Object.assign(new Error(message), { status, code }) as ScnetErrorLike
}

export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" ? code : ""
}

/* ---------------------------------------------------------------- Cookie */

export function cookieHeader(creds: ScnetCreds): string {
  return Object.values(creds.cookies)
    .filter((item) => item !== "")
    .join("; ")
}

/** 从响应里吸收 Set-Cookie（同名覆盖，保留 `k=v` 原样）。 */
export function feedCookies(creds: ScnetCreds, response: Response): void {
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : []
  for (const line of raw) {
    const pair = line.split(";")[0]?.trim() ?? ""
    const index = pair.indexOf("=")
    if (index <= 0) continue
    creds.cookies[pair.slice(0, index).trim()] = pair
  }
}

export function baseHeaders(): Record<string, string> {
  // 与桌面端 axios 实例默认头对齐：source/version 必带。
  return {
    accept: "application/json",
    "accept-encoding": "gzip, deflate, br",
    connection: "keep-alive",
    source: "Electron",
    version: SCNET_CLIENT_VERSION,
  }
}

/* ---------------------------------------------------------------- RSA */

let rsaCache: { modulus: bigint; exponent: bigint } | null = null

function derLength(buffer: Buffer, offset: number): { length: number; next: number } {
  const first = buffer[offset]
  if (first === undefined) throw scnetFail("内置 RSA 公钥无效", 500, "config_error")
  if (first < 0x80) return { length: first, next: offset + 1 }
  const count = first & 0x7f
  if (count === 0 || count > 4) throw scnetFail("内置 RSA 公钥无效", 500, "config_error")
  let length = 0
  for (let i = 0; i < count; i += 1) length = length * 256 + (buffer[offset + 1 + i] ?? 0)
  return { length, next: offset + 1 + count }
}

function derSequence(buffer: Buffer, offset: number): { start: number; end: number } {
  if (buffer[offset] !== 0x30) throw scnetFail("内置 RSA 公钥无效", 500, "config_error")
  const { length, next } = derLength(buffer, offset + 1)
  return { start: next, end: next + length }
}

function derInteger(buffer: Buffer, offset: number): { value: bigint; next: number } {
  if (buffer[offset] !== 0x02) throw scnetFail("内置 RSA 公钥无效", 500, "config_error")
  const { length, next } = derLength(buffer, offset + 1)
  let value = 0n
  for (let i = 0; i < length; i += 1) value = value * 256n + BigInt(buffer[next + i] ?? 0)
  return { value, next: next + length }
}

/** 解析 SPKI DER：SEQ { SEQ { OID, NULL }, BIT STRING { SEQ { n, e } } }。 */
function rsaKey(): { modulus: bigint; exponent: bigint } {
  if (rsaCache !== null) return rsaCache
  const der = Buffer.from(RSA_SPKI_B64, "base64")
  const outer = derSequence(der, 0)
  const algorithm = derSequence(der, outer.start)
  const bitStringAt = algorithm.end
  if (der[bitStringAt] !== 0x03) throw scnetFail("内置 RSA 公钥无效", 500, "config_error")
  const bits = derLength(der, bitStringAt + 1)
  // BIT STRING 首字节是未用位数（公钥恒为 0），跳过。
  const keySeq = derSequence(der, bits.next + 1)
  const modulus = derInteger(der, keySeq.start)
  const exponent = derInteger(der, modulus.next)
  rsaCache = { modulus: modulus.value, exponent: exponent.value }
  return rsaCache
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n
  let value = base % modulus
  let power = exponent
  while (power > 0n) {
    if (power & 1n) result = (result * value) % modulus
    value = (value * value) % modulus
    power >>= 1n
  }
  return result
}

function bigintToBuffer(value: bigint, size: number): Buffer {
  const out = Buffer.alloc(size)
  let rest = value
  for (let i = size - 1; i >= 0; i -= 1) {
    out[i] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return out
}

/**
 * 密码加密：RSA-512 / PKCS#1 v1.5 type 2。
 *
 * 上游只做标准实现，所以这里手工拼 `0x00 0x02 <非零随机填充> 0x00 <明文>`，
 * 再用公钥做模幂。明文上限 53 字节（64 - 11），与桌面端一致。
 */
export function rsaEncryptPassword(password: string): string {
  const plain = Buffer.from(password, "utf8")
  if (plain.length === 0) throw scnetFail("请填写密码", 400, "invalid_params")
  if (plain.length > RSA_MAX_PASSWORD_BYTES) {
    throw scnetFail(`密码过长（RSA-512 上限 ${RSA_MAX_PASSWORD_BYTES} 字节）`, 400, "invalid_params")
  }
  const paddingLength = RSA_BYTES - plain.length - 3
  const block = Buffer.alloc(RSA_BYTES)
  block[1] = 0x02
  let filled = 0
  while (filled < paddingLength) {
    for (const byte of randomBytes(paddingLength - filled)) {
      if (byte === 0) continue
      block[2 + filled] = byte
      filled += 1
      if (filled >= paddingLength) break
    }
  }
  plain.copy(block, 2 + paddingLength + 1)
  const { modulus, exponent } = rsaKey()
  const message = BigInt(`0x${block.toString("hex")}`)
  return bigintToBuffer(modPow(message, exponent, modulus), RSA_BYTES).toString("base64")
}

/** 设备券券码：AES-128-ECB / Pkcs7 / base64。 */
export function couponCode(serial: string): string {
  const cipher = createCipheriv("aes-128-ecb", Buffer.from(COUPON_AES_KEY, "utf8"), null)
  return Buffer.concat([cipher.update(serial, "utf8"), cipher.final()]).toString("base64")
}

/* ---------------------------------------------------------------- 请求 */

/**
 * 解码响应体。
 *
 * Node 的 fetch 会自动解开 gzip/deflate/br，所以这里只需按 JSON 解析；
 * 遇到非 JSON 时退化成 `{ raw }`，让上层按状态码报错。
 */
export async function readJson(response: Response): Promise<any> {
  const text = await response.text()
  if (text === "") return null
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, 500) }
  }
}

/** 管理面请求：`token` 头 + 会话 Cookie（与桌面端 authenticated-request 一致）。 */
export async function mgmt(
  creds: ScnetCreds,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
): Promise<any> {
  const headers = baseHeaders()
  headers["token"] = creds.accessToken
  const cookie = cookieHeader(creds)
  if (cookie !== "") headers["cookie"] = cookie
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetchWithTimeout(
    joinUrl(SCNET_WEB, path),
    {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    timeoutMs,
  )
  feedCookies(creds, response)
  const payload = await readJson(response)
  if (response.status === 401 || String(payload?.code ?? "") === "401") {
    throw scnetFail("SCNet 会话已失效，请重新登录", 401, "login_required")
  }
  const code = String(payload?.code ?? "")
  if (code !== "0" && code !== "200") {
    const message = pickText(payload, ["msg", "message", "error_description"])
    throw scnetFail(`SCNet 管理面错误 ${code || response.status}：${message || "未知错误"}`, 502, "scnet_mgmt_error")
  }
  return payload?.data ?? null
}

/** 登录接口为表单编码（桌面端 axios 默认 transformRequest）。 */
export async function authForm(
  path: string,
  form: string,
  cookie: string,
  minimal = false,
  timeoutMs = 30_000,
): Promise<{ payload: any; response: Response }> {
  // 登录链路（短信/密码表单）口径：仅 form + scnet-client UA。
  // 服务端会校验 UA 里的客户端版本，故与 SCNET_CLIENT_VERSION 同源。
  const headers: Record<string, string> = minimal
    ? {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": `scnet-client/${SCNET_CLIENT_VERSION}`,
      }
    : { ...baseHeaders(), "content-type": "application/x-www-form-urlencoded; charset=UTF-8" }
  if (cookie !== "") headers["cookie"] = cookie
  const response = await fetchWithTimeout(joinUrl(SCNET_WEB, path), { method: "POST", headers, body: form }, timeoutMs)
  return { payload: await readJson(response), response }
}

/** 登录链路统一判码：`code` 为 0/200 才算成功。 */
export function loginCodeOk(payload: any): void {
  const code = String(payload?.code ?? "")
  if (code === "0" || code === "200") return
  const message = pickText(payload, ["msg", "message"])
  throw scnetFail(`SCNet 登录失败 ${code || "未知"}：${message || "请检查账号信息"}`, 401, "login_failed")
}

export function llmHeaders(key: string, accept: string): Record<string, string> {
  return {
    authorization: `Bearer ${key}`,
    accept,
    "content-type": "application/json",
    "accept-encoding": "gzip, deflate, br",
    connection: "keep-alive",
  }
}

/** 模型面请求（Bearer API Key，OpenAI 兼容）。 */
export async function llmRequest(
  key: string,
  path: string,
  init: { method?: string; body?: unknown; accept?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Response> {
  return fetchWithTimeout(
    joinUrl(SCNET_LLM_BASE, path),
    {
      method: init.method ?? "GET",
      headers: llmHeaders(key, init.accept ?? "application/json"),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    },
    init.timeoutMs ?? 30_000,
  )
}

/* ---------------------------------------------------------------- 错误分类 */

export interface ScnetErrorClass {
  kind: "token_expired" | "quota_limited" | "context_window_exceeded" | "fatal"
  status: number
  message: string
}

/** 上游错误 → 语义分类：401/403 会话失效、402/429 额度或限流、其余按状态透传。 */
export function classify(status: number, body: any): ScnetErrorClass {
  const direct = pickText(body, ["msg", "message", "error_description"])
  const message =
    direct !== ""
      ? direct
      : typeof body?.error?.message === "string"
        ? body.error.message
        : typeof body?.raw === "string"
          ? body.raw
          : ""
  const code = String(body?.error?.code ?? body?.code ?? "")
  const kind: ScnetErrorClass["kind"] =
    status === 401 || status === 403 || code === "401"
      ? "token_expired"
      : status === 402 || code === "402" || message.includes("Insufficient Balance")
        ? "quota_limited"
        : status === 429
          ? "quota_limited"
          : status === 400 && isContextWindowExceededError(errorDetailText(body))
            ? "context_window_exceeded"
            : "fatal"
  const mapped =
    kind === "token_expired"
      ? 401
      : kind === "quota_limited"
        ? status === 402
          ? 402
          : 429
        : [400, 404, 413, 422, 503].includes(status)
          ? status
          : 502
  return { kind, status: mapped, message: message.trim() }
}

/** 把上游响应错误转换成带语义 code 的抛出对象。 */
export function upstreamFail(status: number, body: any): ScnetErrorLike {
  const classified = classify(status, body)
  const code =
    classified.kind === "token_expired"
      ? "login_required"
      : classified.kind === "quota_limited"
        ? classified.status === 402
          ? "quota_exhausted"
          : "rate_limited"
        : classified.kind === "context_window_exceeded"
          ? CONTEXT_WINDOW_EXCEEDED_CODE
          : "upstream_error"
  const message = classified.message !== "" ? classified.message : `SCNet 上游返回 HTTP ${status}`
  return scnetFail(message, classified.status, code)
}

/* ---------------------------------------------------------------- 脱敏 */

/** 抹掉凭据原文与 JWT（`eyJ` 开头、长度 ≥ 20 的 base64url 串）。 */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join("[redacted]")
  }
  let result = ""
  let rest = out
  for (;;) {
    const start = rest.indexOf("eyJ")
    if (start < 0) break
    result += rest.slice(0, start)
    const after = rest.slice(start)
    let end = 0
    while (end < after.length && /[A-Za-z0-9\-_.]/.test(after[end]!)) end += 1
    result += end >= 20 ? "[redacted]" : after.slice(0, end)
    rest = after.slice(end)
  }
  return `${result}${rest}`.slice(0, 4096)
}

export function redactError(error: unknown, secrets: readonly string[]): ScnetErrorLike {
  const base =
    error instanceof Error
      ? (Object.assign(error, {
          status: typeof (error as { status?: unknown }).status === "number" ? (error as any).status : 502,
          code: typeof (error as { code?: unknown }).code === "string" ? (error as any).code : "upstream_error",
        }) as ScnetErrorLike)
      : scnetFail(String(error))
  return Object.assign(base, { message: redactText(base.message, secrets) })
}

/** 从异常里取出可展示文案（已脱敏由调用方负责）。 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* ---------------------------------------------------------------- 兜底模型 */

/** 模型目录刷新失败时的兜底列表（参考实现内置的免费额度模型）。 */
export const FALLBACK_MODELS: readonly { id: string; name: string }[] = [
  { id: "GLM-5.3-Flash", name: "GLM 5.3 Flash（免费额度）" },
  { id: "SCNet-Max", name: "SCNet Max（免费额度）" },
  { id: "GLM-5.3", name: "GLM 5.3" },
  { id: "DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash" },
]
