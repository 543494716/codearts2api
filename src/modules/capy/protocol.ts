/**
 * Capy 平行渠道协议层：常量、凭据/设置类型、脱敏与 JWT/ID 辅助。
 *
 * 上游契约参考 https://github.com/Leonhart999/capy2api（逆向 Capy 桌面端 0.10.0 的
 * Clerk 会话体系 + `/app` 业务 API + 公开 `/api/v1` + 设备隧道）：
 * - 登录：Clerk frontend API `https://clerk.capy.ai/v1/client/sign_ins`（form 编码两步）
 * - 会话：`POST /v1/client/sessions/{session}/tokens`（Cookie `__client` + Origin `capy://app`）
 * - 业务：`https://api.capy.ai/app/*`（session JWT，全部 `/app` 前缀）
 * - 公开：`https://api.capy.ai/api/v1/*`（org API Key `capy_...`）
 * - 设备隧道：`wss://device-tunnel-production.cloud.capy.ai/tunnel`（`capyd_...`）
 */
import { randomBytes, randomUUID } from "node:crypto"

import { DEFAULT_PROXY_CONFIG, type ProxyConfig } from "../parallel-kit/proxy.ts"

export const CAPY_SLUG = "capy"
export const CAPY_PREFIX = "capy"
export const CAPY_DISPLAY_NAME = "Capy"

export const DEFAULT_CLERK_API = "https://clerk.capy.ai"
export const DEFAULT_API_BASE = "https://api.capy.ai"
export const DEFAULT_TUNNEL_URL = "wss://device-tunnel-production.cloud.capy.ai/tunnel"
export const DEFAULT_REALTIME_URL = "wss://realtime-production.cloud.capy.ai/realtime"
export const CAPY_ORIGIN = "capy://app"
/** Capy 网页端原点与登录页（浏览器弹窗登录抓 Cookie 用；也是 FAPI 的网页 Origin 回退值）。 */
export const CAPY_WEB_ORIGIN = "https://capy.ai"
export const CAPY_WEB_SIGN_IN_URL = "https://capy.ai/sign-in"
export const CAPY_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Capy/0.10.0 Chrome/156.0.8078.80 Electron/45.2.3 Safari/537.36"
export const CAPY_CLIENT_SURFACE = "desktop"
export const CAPY_CLIENT_FEATURES = "message-edit,visual,ads-models"
export const CAPY_CLIENT_TIMEZONE = "Asia/Shanghai"
export const CAPY_ADS_SUFFIX = "-ads"

export const CAPY_API_KEY_PREFIX = "capy_"
export const CAPY_DEVICE_TOKEN_PREFIX = "capyd_"

/** 模型暴露给客户端的默认上下文窗口 / 最大输出（上游免费模型目录不带这些字段）。 */
export const DEFAULT_CONTEXT_WINDOW = 128000
export const DEFAULT_MAX_TOKENS = 8192

/** 可注入的 fetch 实现（渠道级代理时由 index.ts 注入 fetchViaProxy 包装）。 */
export type FetchLike = (input: any, init?: any) => Promise<Response>

export interface CapyCreds {
  /** Clerk client JWT（长生命周期，可轮换）。用 `__client` Cookie 换 session JWT。 */
  clientJwt: string
  /** Clerk session id（sess_...）。 */
  sessionId: string
  /** Clerk user id（user_...）。 */
  userId: string
  /** 默认组织 id。 */
  orgId: string
  /** 该账号所属组织 id 列表。 */
  orgIds: string[]
  /** 本机设备 id（device_...），建线程时绑定。 */
  deviceId: string
  /** 设备名（hostname）。 */
  deviceName: string
  /** 设备隧道令牌（capyd_...，密钥，不写日志）。 */
  deviceToken: string
  /** org API Key（capy_...，公开 API / SSE / 用量）。 */
  apiKey: string
  email: string
  name: string
}

/** 客户端 tools 的桥接模式：envelope（提示词级 JSON envelope）或 native（原生工具调用）。 */
export type CapyToolsMode = "envelope" | "native"

/** 暖会话续轮发送用户消息的通道：auto（优先 app，失败回退 public）/ app（业务 API）/ public（公开 API）。 */
export type CapySendVia = "auto" | "app" | "public"

/** system 提示词变化时的处理：rebuild（重建 jam）/ append（把新 system 作为消息追加到旧 jam）/ ignore（沿用旧 jam 不重发）。 */
export type CapySystemChangeAction = "rebuild" | "append" | "ignore"

export interface CapySettings {
  rotate: boolean
  selectedAccountId: string
  requestTimeoutSeconds: number
  turnTimeoutSeconds: number
  maxPromptChars: number
  keepaliveEnabled: boolean
  keepaliveRefreshSec: number
  /** 客户端 tools 桥接模式（请求 body 的 tools_mode / client_tools 可逐请求覆盖）。 */
  toolsMode: CapyToolsMode
  /** 是否启用 Capy realtime WebSocket 早期流式（失败自动回退公开 SSE / 轮询）。 */
  realtimeEnabled: boolean
  /** 是否允许 Capy agent 通过设备隧道在本服务本机执行 bash（本地工具，默认关闭）。 */
  allowBash: boolean
  /** bash 单条命令超时（秒）。 */
  bashTimeoutSeconds: number
  /** 首个事件/帧到达前的等待超时（秒）；超时后放弃当前账号重试。 */
  firstTokenTimeoutSeconds: number
  /** 连续多少次轮询没有新事件判定为失速（对齐参考 poll_stall_limit）。 */
  pollStallLimit: number
  /** 暖会话续轮发送用户消息的通道（对齐参考 send_via）。 */
  sendVia: CapySendVia
  /** system 变化时的处理策略（对齐参考 system_change_action）。 */
  systemChangeAction: CapySystemChangeAction
  /** 已观察到的上下文 token 超过该值后记录 compact 警告（0 关闭）。 */
  compactWarnTokens: number
  /** 已观察到的上下文 token 超过该值后主动新开 jam（0 关闭）。 */
  compactRotateTokens: number
  /** 每账号/模型保持的空白预热 jam 数量（0 关闭）。 */
  prewarmJams: number
  /** 预热使用的模型（空则用当前请求模型）。 */
  prewarmModel: string
  /** 只流式下发终态 message_user 文本的模型前缀（逗号/换行分隔，默认 deepseek/）。 */
  terminalOnlyModels: string[]
  /** 暖会话是否持久化到 sessions.json（重启后保留）。 */
  sessionPersistEnabled: boolean
  /** 同一轮允许的最大账号切换次数（对齐参考 max_rotate）。 */
  maxRotate: number
  /** 渠道级代理（与 KroWork 国际版同一套配置结构）：启用后 Clerk / 业务 API / 公开 SSE / 设备隧道 / 浏览器登录均走它。 */
  proxy: ProxyConfig
}

export const DEFAULT_SETTINGS: CapySettings = {
  rotate: false,
  selectedAccountId: "",
  requestTimeoutSeconds: 60,
  turnTimeoutSeconds: 180,
  maxPromptChars: 120000,
  keepaliveEnabled: true,
  keepaliveRefreshSec: 1800,
  toolsMode: "envelope",
  realtimeEnabled: true,
  allowBash: false,
  bashTimeoutSeconds: 120,
  firstTokenTimeoutSeconds: 45,
  pollStallLimit: 24,
  sendVia: "app",
  systemChangeAction: "rebuild",
  compactWarnTokens: 300000,
  compactRotateTokens: 0,
  prewarmJams: 0,
  prewarmModel: "",
  terminalOnlyModels: ["deepseek/"],
  sessionPersistEnabled: true,
  maxRotate: 3,
  proxy: { ...DEFAULT_PROXY_CONFIG },
}

export function str(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

export function asRecord(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

export function emptyCreds(partial: Partial<CapyCreds> = {}): CapyCreds {
  return {
    clientJwt: str(partial.clientJwt),
    sessionId: str(partial.sessionId),
    userId: str(partial.userId),
    orgId: str(partial.orgId),
    orgIds: Array.isArray(partial.orgIds)
      ? [...new Set(partial.orgIds.map((item) => str(item)).filter((x) => x !== ""))]
      : [],
    deviceId: str(partial.deviceId),
    deviceName: str(partial.deviceName),
    deviceToken: str(partial.deviceToken),
    apiKey: str(partial.apiKey),
    email: str(partial.email),
    name: str(partial.name),
  }
}

/** 收集可脱敏的凭据串。 */
export function secretsOf(creds: Partial<CapyCreds> | undefined): string[] {
  if (!creds) return []
  const out: string[] = []
  for (const value of [creds.clientJwt, creds.deviceToken, creds.apiKey, creds.sessionId]) {
    if (typeof value === "string" && value.length >= 8) out.push(value)
  }
  return out
}

/** 脱敏任意文本里的 Capy 凭据（client/session JWT、设备令牌、API Key）。 */
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = String(text ?? "")
  for (const secret of secrets) {
    if (secret !== "" && secret.length >= 8) out = out.split(secret).join("[redacted]")
  }
  out = out.replace(/capyd_[A-Za-z0-9_-]{6,}/g, "[redacted]")
  out = out.replace(/capy_(?!ak_)[A-Za-z0-9_-]{6,}/g, "[redacted]")
  // 任意 JWT（三段 base64url）
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, "[redacted]")
  return out
}

export function clampTimeoutSeconds(value: unknown, fallback = DEFAULT_SETTINGS.requestTimeoutSeconds): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(900, Math.max(5, Math.floor(n)))
}

export function clampTurnTimeoutSeconds(value: unknown, fallback = DEFAULT_SETTINGS.turnTimeoutSeconds): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(1800, Math.max(30, Math.floor(n)))
}

export function clampMaxPromptChars(value: unknown, fallback = DEFAULT_SETTINGS.maxPromptChars): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(500000, Math.max(4000, Math.floor(n)))
}

export function clampBashTimeoutSeconds(value: unknown, fallback = DEFAULT_SETTINGS.bashTimeoutSeconds): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(600, Math.max(1, Math.floor(n)))
}

/** 请求 / 设置里的 tools_mode 归一化：只接受 envelope / native。 */
export function normalizeToolsMode(value: unknown): CapyToolsMode {
  const mode = str(value).toLowerCase()
  return mode === "native" ? "native" : "envelope"
}

export function normalizeSendVia(value: unknown): CapySendVia {
  const mode = str(value).toLowerCase()
  if (mode === "public" || mode === "app" || mode === "auto") return mode
  return DEFAULT_SETTINGS.sendVia
}

export function normalizeSystemChangeAction(value: unknown): CapySystemChangeAction {
  const mode = str(value).toLowerCase()
  if (mode === "rebuild" || mode === "append" || mode === "ignore") return mode
  return DEFAULT_SETTINGS.systemChangeAction
}

/** 模型前缀列表归一化（接受数组或逗号/换行分隔字符串）。 */
export function normalizePrefixList(value: unknown, fallback: string[]): string[] {
  let items: string[] = []
  if (Array.isArray(value)) {
    items = value.map((item) => str(item)).filter((item) => item !== "")
  } else if (typeof value === "string") {
    items = value
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter((item) => item !== "")
  }
  const unique = [...new Set(items)]
  return unique.length > 0 ? unique : fallback
}

export function clampIntSetting(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

/* ---------------------------------------------------------- 编码 / ID 辅助 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

/** 26 位 Crockford base32 ULID（时间 10 位 + 随机 16 位）。 */
export function ulid(time = Date.now()): string {
  let t = Math.max(0, Math.floor(time))
  let timePart = ""
  for (let i = 0; i < 10; i++) {
    timePart = CROCKFORD[t % 32] + timePart
    t = Math.floor(t / 32)
  }
  const bytes = randomBytes(16)
  let randPart = ""
  for (let i = 0; i < 16; i++) randPart += CROCKFORD[bytes[i]! % 32]
  return timePart + randPart
}

export function newJamId(): string {
  return `jam_${ulid()}`
}

export function newUuid(): string {
  return randomUUID()
}

export function randomHex(bytes = 16): string {
  return randomBytes(bytes).toString("hex")
}

/** 解出 JWT payload（不验签，仅用于读取 exp / sub 等声明）。 */
export function decodeJwtPayload(token: string): Record<string, any> {
  const parts = String(token ?? "").split(".")
  if (parts.length !== 3) return {}
  try {
    const raw = parts[1]!.replace(/-/g, "+").replace(/_/g, "/")
    const padded = raw + "=".repeat((4 - (raw.length % 4)) % 4)
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
    return asRecord(parsed)
  } catch {
    return {}
  }
}

/** JWT 过期时间（毫秒）；无 exp 返回 0。 */
export function jwtExpiryMs(token: string): number {
  const exp = Number(decodeJwtPayload(token)["exp"])
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

/** 上游返回的 JSON 体积/错误文本安全截断。 */
export function truncateText(text: string, limit = 300): string {
  const value = String(text ?? "")
  return value.length <= limit ? value : `${value.slice(0, limit)}...`
}

export class CapyError extends Error {
  readonly status: number
  readonly code: string
  constructor(message: string, status = 0, code = "") {
    super(message)
    this.name = "CapyError"
    this.status = status
    this.code = code
  }
}
