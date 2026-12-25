/**
 * TeleAgent 云端协议常量与算法（对齐 3.3.0-rc.3 桌面端真机抓包）。
 *
 * 参考：
 * - teleagent-agent2api-main/src/{protocol,auth,client,models,chat,util}.rs（对话与签名）
 * - teleagent-ctyun-main/lib/{login,api,keepalive}.js（登录 / 积分 / 签到 / 保活）
 */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"

export const UPMS_API = "https://www.teleai.com.cn/teleai-api"
export const SAPI_BASE = "https://agent.teleai.com.cn/superCowork/sapi"
export const MGR_BASE = "https://agent.teleai.com.cn/teleagent-manager/v1"
export const CHAT_PATH = "/superCowork/sapi/api/v1/chat/completions"
export const CHAT_URL = `${SAPI_BASE}/api/v1/chat/completions`
export const CHECK_CONTENT_PATH = "/api/v1/check/content"
export const MODELS_PATH = "/api/v1/model-options?language=zh-CN"
export const TOKEN_REFRESH_PATH = "/cowork/auth/token-refresh"
export const POINTS_PATH = "/user/portal/companyStore/userCenter"
export const WELFARE_HOME_PATH = "/user/portal/companyStore/v3/checkDayTask?theme=light"
export const CHECK_TASK_PATH = "/user/portal/companyStore/checkTask?type=daily_login"
export const USER_INFO_PATH = "/cowork/user_info"
export const SIGN_PREFIX = "superagent-auth-v1"
export const SIGN_VERSION = "v1"
export const ROUTE_TARGET = "ops-gateway"
export const BUILTIN_GATEWAY_KEY = "sk-qvp4m6h9g20uM6PgYP7E"
export const CLIENT_VERSION = "3.3.0-rc.3"
export const CHAT_UA = "super-agent/1.0"
export const CHECK_UA = "Go-http-client/2.0"
export const SUPER_CLIENT_ID = "Z2veLLEHhZfq3hb5hWIwqJuPajIuasYi"
export const SUPER_REDIRECT =
  "https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=4&state=https://agent.teleai.com.cn/teleagent"
export const LOGIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/137.0.0.0"
export const LOGIN_REFERER = "https://www.teleai.com.cn/master-auth"
export const DEFAULT_MODEL = "chat-pro"
export const CHAT_TIMEOUT_MS = 600_000
export const CONTEXT_WINDOW = 1_000_000
export const MAX_OUTPUT = 65_536
export const SMALL_OUTPUT = 16_384

/** 上游账号级封禁判定（HTTP 401 + code 40109 / current user is banned）。 */
const BANNED_CODE_RE = /(?:^|[^\d])40109(?:[^\d]|$)/

export function looksBanned(text: unknown): boolean {
  const value = String(text ?? "").toLowerCase()
  return value.includes("banned") || value.includes("封禁") || BANNED_CODE_RE.test(value)
}

/** 兼容裸 `{code,message}` 与 `{error:{code,message}}` 两种上游错误信封。 */
export function isBannedPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const record = payload as Record<string, unknown>
  if (looksBanned(record["code"]) || looksBanned(record["message"]) || looksBanned(record["msg"])) return true
  const nested = record["error"]
  if (!nested || typeof nested !== "object" || Array.isArray(nested)) return false
  const error = nested as Record<string, unknown>
  return looksBanned(error["code"]) || looksBanned(error["message"]) || looksBanned(error["msg"])
}

export interface ModelSpec {
  id: string
  display: string
  rate: string
  output: number
  vision: boolean
  desc: string
}

export const MODELS: ModelSpec[] = [
  {
    id: "chat-pro",
    display: "智能",
    rate: "x0.3",
    output: MAX_OUTPUT,
    vision: false,
    desc: "默认模型，支持工具调用与推理档位",
  },
  { id: "chat-flagship", display: "旗舰", rate: "x1.0", output: MAX_OUTPUT, vision: false, desc: "旗舰模型" },
  { id: "chat-flash", display: "极速", rate: "x0.1", output: MAX_OUTPUT, vision: false, desc: "极速模型" },
  {
    id: "xing4.1-preview",
    display: "星4.1 Preview",
    rate: "限时免费",
    output: MAX_OUTPUT,
    vision: false,
    desc: "限时免费模型",
  },
  {
    id: "qwen4-max",
    display: "Qwen4 Max",
    rate: "x1.7",
    output: MAX_OUTPUT,
    vision: true,
    desc: "支持图片输入与工具调用",
  },
  {
    id: "kimi-k3.1-pro-a",
    display: "Kimi K3.1 Pro",
    rate: "x2.3",
    output: MAX_OUTPUT,
    vision: true,
    desc: "支持图片输入与工具调用",
  },
  {
    id: "deepseek-v4.1-flash-1214",
    display: "DeepSeek V4.1 Flash",
    rate: "x0.4",
    output: MAX_OUTPUT,
    vision: true,
    desc: "支持图片输入与工具调用",
  },
]

export function findModel(id: string): ModelSpec | undefined {
  return MODELS.find((spec) => spec.id === id)
}

export function isKnownModel(id: string): boolean {
  return findModel(id) !== undefined
}

export function isVisionModel(id: string): boolean {
  return findModel(id)?.vision === true
}

export function outputOf(id: string): number {
  return id === "chat-lite" || id === "chat-nano" ? SMALL_OUTPUT : MAX_OUTPUT
}

export function contextOf(id: string, configured = CONTEXT_WINDOW): number {
  return id === "chat-lite" || id === "chat-nano" ? 100_000 : Math.max(1, configured)
}

/** 接受模型 id 的大小写 / 中文名 / 带 `teleagent/` 前缀写法，统一成上游 id。 */
export function canonicalModel(raw: string): string {
  let text = raw.trim().toLowerCase()
  for (const prefix of ["teleagent/", "teleagent:", "teleagent-"]) {
    if (text.startsWith(prefix)) text = text.slice(prefix.length)
  }
  const aliases: Record<string, string> = {
    pro: "chat-pro",
    智能: "chat-pro",
    chat_pro: "chat-pro",
    chatpro: "chat-pro",
    "teleagent-pro": "chat-pro",
    flagship: "chat-flagship",
    旗舰: "chat-flagship",
    chat_flagship: "chat-flagship",
    flash: "chat-flash",
    极速: "chat-flash",
    chat_flash: "chat-flash",
    lite: "chat-lite",
    轻量: "chat-lite",
    chat_lite: "chat-lite",
    nano: "chat-nano",
    轻速: "chat-nano",
    chat_nano: "chat-nano",
  }
  return aliases[text] ?? text
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex")
}

export function hmacSha256Hex(key: string, message: string): string {
  return createHmac("sha256", key).update(message).digest("hex")
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex")
}

export function uuidV4(): string {
  return randomUUID()
}

/** 时间序 UUIDv7（48 位毫秒时间戳 + 版本 7 + RFC 4122 变体）。 */
export function uuidV7(nowMs = Date.now()): string {
  const ms = Math.max(0, Math.floor(nowMs))
  const b = Buffer.alloc(16)
  b.writeUIntBE(ms, 0, 6)
  const rand = randomBytes(10)
  b[6] = (rand[0] & 0x0f) | 0x70
  b[7] = rand[1]
  b[8] = (rand[2] & 0x3f) | 0x80
  rand.copy(b, 9, 3, 10)
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

function b64urlDecode(segment: string): Buffer | undefined {
  try {
    const b64 = segment.replace(/-/g, "+").replace(/_/g, "/")
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    return Buffer.from(padded, "base64")
  } catch {
    return undefined
  }
}

export function b64Encode(input: string | Buffer): string {
  return Buffer.from(input).toString("base64")
}

/** 去掉空白、引号、Bearer / X-Token 前缀；保留 `<tenant>:` 前缀。 */
export function normalizeToken(raw: string): string {
  let text = String(raw ?? "")
    .trim()
    .replace(/^\uFEFF/, "")
    .trim()
  const unquote = (s: string) => {
    const t = s.trim()
    return t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))
      ? t.slice(1, -1).trim()
      : t
  }
  text = unquote(text)
  for (;;) {
    const lower = text.toLowerCase()
    if (lower.startsWith("bearer ")) text = unquote(text.slice(7).trim())
    else if (lower.startsWith("x-token:")) text = unquote(text.slice(8).trim())
    else if (lower.startsWith("x-token=")) text = unquote(text.slice(8).trim())
    else break
  }
  return text.replace(/\s+/g, "")
}

export function jwtParts(token: string): string[] {
  return token.trim().split(".")
}

export function jwtPayload(token: string): Record<string, any> | undefined {
  const parts = jwtParts(token)
  if (parts.length !== 3 || parts[1] === "") return undefined
  const buf = b64urlDecode(parts[1])
  if (!buf) return undefined
  try {
    const value = JSON.parse(buf.toString("utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function looksLikeToken(text: string): boolean {
  const parts = jwtParts(text)
  return parts.length === 3 && parts[1].length >= 8 && parts[2] !== ""
}

export function cleanToken(text: string): boolean {
  if (!looksLikeToken(text) || !jwtPayload(text)) return false
  return !/[;=,"'<>&?/\\()[\]{}]/.test(text)
}

/** 签名密钥：正好三段时取第三段，否则原样返回 token。 */
export function jwtThirdSegment(token: string): string {
  const parts = jwtParts(token)
  return parts.length === 3 && parts[2] !== "" ? parts[2] : token.trim()
}

export function tokenExpiresAt(token: string): number | null {
  const exp = Number(jwtPayload(token)?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null
}

/** 账号锚点：JWT 里的 accountId 最稳；拿不到才退回 token 指纹。 */
export function accountAnchor(token: string): string {
  const payload = jwtPayload(token)
  if (payload) {
    for (const key of ["accountId", "userId", "accountName", "sub"]) {
      const value = payload[key]
      if (typeof value === "string" && value.trim() !== "") return value.trim()
      if (typeof value === "number") return String(value)
    }
  }
  return sha256Hex(token.trim()).slice(0, 16)
}

function validDeviceId(text: string): boolean {
  return /^[0-9a-f]{12}$/i.test(text)
}

function validInstallId(text: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)
}

/** 由账号种子确定性派生：deviceId 12 位 hex，installId UUID 形态。 */
export function deviceIdentity(seed: string): { deviceId: string; installId: string } {
  const key = seed.trim()
  const deviceId = sha256Hex(`teleagent-device:${key}`).slice(0, 12)
  const digest = createHash("sha256").update(`teleagent-install:${key}`).digest()
  const b = Buffer.from(digest.subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  const installId = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
  return { deviceId, installId }
}

export function deviceForSecret(secret: Record<string, any>, tokenHint = ""): { deviceId: string; installId: string } {
  const storedToken = String(secret.token ?? "").trim()
  const token = storedToken !== "" ? storedToken : tokenHint.trim()
  const seed = String(secret.accountId ?? "").trim() || accountAnchor(token)
  const derived = deviceIdentity(seed)
  const storedDevice = String(secret.deviceId ?? "").trim()
  const storedInstall = String(secret.installId ?? "").trim()
  return {
    deviceId: validDeviceId(storedDevice) ? storedDevice.toLowerCase() : derived.deviceId,
    installId: validInstallId(storedInstall) ? storedInstall.toLowerCase() : derived.installId,
  }
}

/** 两步 HMAC（`superagent-auth-v1`）签名头（对齐 3.3.0-rc.3 Go runtime）。 */
export function signedHeaders(
  token: string,
  deviceId: string,
  installId: string,
  appVersion: string,
  method: string,
  path: string,
  body: string | Buffer,
  tsSecs: number,
  nonce: string,
): Record<string, string> {
  const ts = String(tsSecs)
  const key1 = hmacSha256Hex(jwtThirdSegment(token), `${SIGN_PREFIX}/${token}/${installId}/${ts}/${nonce}`)
  const bodyHash = sha256Hex(body)
  const canonical = [SIGN_PREFIX, method, path, ts, nonce, appVersion, bodyHash].join("\n")
  const signature = hmacSha256Hex(key1, canonical)
  return {
    "X-Token": token,
    "X-App-Version": appVersion,
    "X-Route-Target": ROUTE_TARGET,
    "X-SuperAgent-Device-Id": deviceId,
    "X-SuperAgent-Install-Id": installId,
    "X-SuperAgent-Timestamp": ts,
    "X-SuperAgent-Nonce": nonce,
    "X-Timestamp": ts,
    "X-Nonce": nonce,
    "X-SuperAgent-Sign-Version": SIGN_VERSION,
    "X-SuperAgent-Signature": signature,
  }
}

export function rendererUa(appVersion = CLIENT_VERSION, osType = "Windows"): string {
  const version = /^[a-zA-Z0-9.+-]{1,24}$/.test(appVersion) ? appVersion : CLIENT_VERSION
  const lower = osType.toLowerCase()
  const platform = lower.startsWith("win")
    ? "Windows NT 10.0; Win64; x64"
    : lower.startsWith("mac") || lower.startsWith("darwin")
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : "X11; Linux x86_64"
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) TeleAgent/${version} Chrome/150.0.7871.47 Electron/43.1.0 Safari/537.36 superagent/1.0.0`
}

export function secChUaHeaders(osType = "Windows"): { ua: string; platform: string } {
  const lower = osType.toLowerCase()
  const platform = lower.startsWith("win")
    ? '"Windows"'
    : lower.startsWith("mac") || lower.startsWith("darwin")
      ? '"macOS"'
      : '"Linux"'
  return { ua: '"Chromium";v="150", "Not_A Brand";v="24"', platform }
}

export function osType(): "Windows" | "macOS" | "Linux" {
  if (process.platform === "win32") return "Windows"
  if (process.platform === "darwin") return "macOS"
  return "Linux"
}

/** 官方 Electron renderer 业务请求头（user_info / userCenter / points / 福利社 / model-options / 续期）。 */
export function businessHeaders(token: string, deviceId: string, appVersion = CLIENT_VERSION): Record<string, string> {
  const os = osType()
  const hints = secChUaHeaders(os)
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "User-Agent": rendererUa(appVersion, os),
    "X-Token": token,
    "X-Timestamp": String(Math.floor(Date.now() / 1000)),
    "X-Nonce": uuidV7(),
    "X-App-Version": appVersion,
    "X-OS-Type": os,
    "X-SuperAgent-Device-Id": deviceId,
    "X-Channel-Id": "",
    "X-Runtime-Env": "",
    Cookie: `operationToken=${token}`,
    "sec-ch-ua": hints.ua,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": hints.platform,
  }
}

/** 对话请求头（对齐 3.3.0-rc.3 Go runtime）。 */
export function chatHeaders(
  token: string,
  deviceId: string,
  installId: string,
  gatewayKey: string,
  body: string | Buffer,
  tsSecs: number,
  nonce: string,
  ids: { messageId: string; requestId: string; upstreamRequestId: string; queryId: string; sessionId: string },
  appVersion = CLIENT_VERSION,
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "User-Agent": CHAT_UA,
    Authorization: `Bearer ${gatewayKey}`,
    "X-Request-Id": ids.requestId,
    "X-Teleai-Client-Type": "desktop",
    "X-Teleai-Query-Id": ids.queryId,
    "X-Teleai-Run-Unit-Type": "agent_loop",
    "X-Teleai-Upstream-Request-Id": ids.upstreamRequestId,
    "X-Teleai-Root-Session-Id": ids.sessionId,
    "X-Session-Id": ids.sessionId,
    "X-Message-Id": ids.messageId,
    ...signedHeaders(token, deviceId, installId, appVersion, "POST", CHAT_PATH, body, tsSecs, nonce),
  }
}

/** 稳定复话 sessionId（账号隔离 + 首句指纹）。 */
export function deriveSessionId(options: {
  recordId: string
  identity: string
  account: string
  hostSession?: string
  firstUserDigest?: string
}): string {
  const parts: Buffer[] = [Buffer.from("teleagent-session-v1")]
  for (const [label, value] of [
    ["record", options.recordId],
    ["identity", options.identity],
    ["account", options.account],
  ] as const) {
    const key = Buffer.from(`${label}=`)
    parts.push(Buffer.from([0]), key, Buffer.alloc(8), Buffer.from(value, "utf8"))
    parts[parts.length - 2].writeBigUInt64BE(BigInt(Buffer.byteLength(value, "utf8")))
  }
  const hostSession = String(options.hostSession ?? "").trim()
  if (hostSession !== "") {
    const len = Buffer.alloc(8)
    len.writeBigUInt64BE(BigInt(Buffer.byteLength(hostSession, "utf8")))
    parts.push(Buffer.from([1]), len, Buffer.from(hostSession, "utf8"))
  } else if (options.firstUserDigest) {
    const len = Buffer.alloc(8)
    len.writeBigUInt64BE(BigInt(Buffer.byteLength(options.firstUserDigest, "utf8")))
    parts.push(Buffer.from([2]), len, Buffer.from(options.firstUserDigest, "utf8"))
  } else {
    return `ses_${randomHex(16)}`
  }
  return `ses_${sha256Hex(Buffer.concat(parts)).slice(0, 32)}`
}

const ALLOWED_FIELDS = [
  "model",
  "messages",
  "stream",
  "temperature",
  "top_p",
  "max_tokens",
  "tools",
  "tool_choice",
  "tool_stream",
  "parallel_tool_calls",
  "stream_options",
  "reasoning_effort",
]

/** 过滤到白名单字段；补默认字段，对齐官方 Go runtime。 */
export function sanitizeBody(
  raw: Record<string, any>,
  reasoningDefault: string,
  maxOutput: number,
): Record<string, any> {
  const out: Record<string, any> = {}
  for (const field of ALLOWED_FIELDS) {
    if (raw[field] !== undefined && raw[field] !== null) out[field] = raw[field]
  }
  if (out.max_tokens === undefined && raw.max_completion_tokens !== undefined && raw.max_completion_tokens !== null) {
    out.max_tokens = raw.max_completion_tokens
  }
  if (typeof out.max_tokens === "number" && out.max_tokens > maxOutput) out.max_tokens = maxOutput
  if (reasoningDefault !== "" && out.reasoning_effort === undefined) out.reasoning_effort = reasoningDefault
  if (out.temperature === undefined) out.temperature = 0.2
  if (out.tool_stream === undefined) out.tool_stream = true
  if (out.stream_options === undefined) out.stream_options = { include_usage: true }
  if (Array.isArray(out.tools) && out.tools.length > 0 && out.tool_choice === undefined) out.tool_choice = "auto"
  return out
}

/** 北京时间日期键（YYYY-MM-DD，不依赖进程 TZ）。 */
export function beijingDayKey(at = Date.now()): string {
  const t = new Date(at + 8 * 3600_000)
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`
}

/** 账号掩码：手机号前3后4，邮箱头1，其余头1尾2。 */
export function maskAccount(acc: string): string {
  const s = String(acc ?? "")
  if (/^\d{11}$/.test(s)) return `${s.slice(0, 3)}****${s.slice(7)}`
  if (s.includes("@")) return s.replace(/^(.).*(@.*)$/, "$1***$2")
  return s.length >= 4 ? `${s.slice(0, 1)}***${s.slice(-2)}` : s
}

export interface CookieEntry {
  name: string
  value: string
  domain: string
  path: string
  dead: boolean
}

function normalizeDomain(d: string, host = ""): string {
  const value = String(d ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\./, "")
  return value !== "" ? value : host.trim().toLowerCase().replace(/^\./, "")
}

export function parseSetCookie(raw: string, host = ""): CookieEntry | null {
  const parts = String(raw ?? "").split(";")
  const nv = (parts.shift() ?? "").trim()
  const idx = nv.indexOf("=")
  if (idx <= 0) return null
  const name = nv.slice(0, idx).trim()
  let value = nv.slice(idx + 1).trim()
  if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
  let path = "/"
  let domain = normalizeDomain("", host)
  let dead = value === ""
  for (const p of parts) {
    const eq = p.indexOf("=")
    const key = (eq < 0 ? p : p.slice(0, eq)).trim().toLowerCase()
    const val = eq < 0 ? "" : p.slice(eq + 1).trim()
    if (key === "path" && val) path = val
    else if (key === "domain" && val) domain = normalizeDomain(val, host)
    else if (key === "max-age" && Number(val) <= 0) dead = true
    else if (key === "expires") {
      const t = Date.parse(val)
      if (t && t <= Date.now()) dead = true
    }
  }
  return { name, value, domain, path, dead }
}

/** 按浏览器 (name, domain, path) 三元组合并 Set-Cookie。 */
export function mergeSetCookies(jar: CookieEntry[], list: string[], host = ""): CookieEntry[] {
  for (const raw of list ?? []) {
    const c = parseSetCookie(raw, host)
    if (!c) continue
    const idx = jar.findIndex((e) => e.name === c.name && e.domain === c.domain && e.path === c.path)
    if (idx >= 0) {
      if (c.dead) jar.splice(idx, 1)
      else jar[idx] = c
    } else if (!c.dead) {
      jar.push(c)
    }
  }
  return jar
}

export function jarValue(jar: CookieEntry[], name: string): string {
  const cands = jar.filter((c) => c.name === name && c.value)
  if (cands.length === 0) return ""
  cands.sort((a, b) => b.path.length - a.path.length || b.domain.length - a.domain.length)
  return cands[0].value
}

/** 本响应里下发过的非空值（对抗同响应里的父域删除指令）。 */
export function issuedValue(list: string[], name: string, host = ""): string {
  let best = ""
  for (const raw of list ?? []) {
    const c = parseSetCookie(raw, host)
    if (!c || c.name !== name || !c.value) continue
    if (c.value.length > best.length) best = c.value
  }
  return best
}

export function cookieTrace(list: string[], host = ""): string {
  return (
    (list ?? [])
      .map((c) => {
        const p = parseSetCookie(c, host)
        return p ? `${p.name}:${p.value.length}@${p.domain}${p.path}${p.dead ? "(del)" : ""}` : "?"
      })
      .join(",") || "-"
  )
}

export function briefUrl(u: string): string {
  try {
    const x = new URL(u)
    return `${x.host}${x.pathname}`
  } catch {
    return String(u ?? "").slice(0, 80)
  }
}
