/**
 * AtomCode 渠道协议常量、凭据结构与通用工具。
 *
 * 对接 AtomGit / GitCode 的三套服务：
 *   - OAuth broker：`https://acs.atomgit.com`（浏览器授权、换票、续期）
 *   - CodingPlan REST：`https://api.gitcode.com/api/v5`（套餐状态、模型目录、领取）
 *   - OpenAI 兼容网关：`https://llm-api.atomgit.com/v1`（带 `X-AtomCode-*` 签名转发）
 *
 * 协议移植自 magpie-atomcode（MIT）与 Atom2Api（MIT）。
 */
import { randomUUID } from "node:crypto"

export const ATOMCODE_PREFIX = "atomcode"
export const ATOMCODE_DISPLAY_NAME = "AtomCode"

/** OAuth broker 底座。 */
export const PLATFORM_BASE_URL = "https://acs.atomgit.com"
/** CodingPlan REST 底座。 */
export const CODING_PLAN_API_URL = "https://api.gitcode.com/api/v5"
/** LLM 网关底座。 */
export const GATEWAY_BASE_URL = "https://llm-api.atomgit.com/v1"
/** 对话补全相对网关底座的路径。 */
export const GATEWAY_CHAT_PATH = "/chat/completions"

/** 内置客户端版本锚点（AtomCode 5.2.3）；UA / 签名头 / 签名盐三处共用。 */
export const DEFAULT_CLIENT_VERSION = "5.2.3"
/** 上游签名 master key（社区两套实现一致）；可用 ATOMCODE_MASTER_KEY 覆盖。 */
export const MASTER_KEY_HEX = "e97250f05303162c8ecd68c688b2f55c1d81e508d243d88466472e7f54637123"

/** 允许携带令牌的服务域名（OAuth / CodingPlan）。 */
export const TRUSTED_SERVICE_DOMAINS = ["atomgit.com", "gitcode.com"]
/** 模型目录里 `base_url` 允许指向的网关 origin。 */
export const TRUSTED_MODEL_ORIGINS = [new URL(GATEWAY_BASE_URL).origin, new URL("https://api-ai.gitcode.com/v1").origin]

/** 凭据（加密落盘，AAD 为 `atomcode:<账号id>`）。 */
export interface AtomCodeCreds {
  accessToken: string
  refreshToken: string
  /** 毫秒时间戳；0 表示未知。 */
  expiresAt: number
  /** 上游 user.id，参与签名盐，缺失无法签名。 */
  uid: string
  accountId: string
  email: string
  name: string
  /** 每账号持久化 UUID，作为 `x-atomcode-session-id`。 */
  sessionId: string
}

export function newCreds(partial: Partial<AtomCodeCreds> = {}): AtomCodeCreds {
  return {
    accessToken: partial.accessToken ?? "",
    refreshToken: partial.refreshToken ?? "",
    expiresAt: Number.isFinite(partial.expiresAt) ? Number(partial.expiresAt) : 0,
    uid: partial.uid ?? "",
    accountId: partial.accountId ?? "",
    email: partial.email ?? "",
    name: partial.name ?? "",
    sessionId: partial.sessionId || randomUUID(),
  }
}

/** `atomcode/5.2.3` — 所有上游端点要求的 UA。 */
export function userAgentOf(clientVersion: string): string {
  return `atomcode/${clientVersion}`
}

/** 去掉 base 末尾斜杠后拼接路径。 */
export function withBase(base: string, path: string): string {
  return `${String(base).replace(/\/+$/, "")}/${path}`
}

export function maskToken(token: string): string {
  if (token.length <= 8) return "••••"
  return `${token.slice(0, 10)}…${token.slice(-4)}`
}

/** 脱敏：替换全部凭据与长令牌片段，并截断超长文案。 */
export function redactSecrets(text: string, ...secrets: string[]): string {
  let out = String(text ?? "")
  const uniq = [...new Set(secrets.filter((secret) => secret.length >= 8))].sort((a, b) => b.length - a.length)
  for (const secret of uniq) out = out.split(secret).join(maskToken(secret))
  return out
}

export function truncateText(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function safeMessage(error: unknown, ...secrets: string[]): string {
  const text = error instanceof Error ? error.message : String(error ?? "未知错误")
  return truncateText(redactSecrets(text, ...secrets))
}

/** 上游错误：带 HTTP 状态码（0 = 网络层），便于识别会话失效。 */
export class AtomCodeError extends Error {
  readonly status: number
  readonly body: unknown
  /** 会话失效标记（对齐参考实现的 `error.signIn = "expired"`）。 */
  signIn?: "expired"

  constructor(status: number, message: string, body?: unknown) {
    super(message)
    this.name = "AtomCodeError"
    this.status = status
    this.body = body
  }
}

export function errorText(payload: any): string {
  if (payload === null || typeof payload !== "object") return "上游请求失败"
  const pick = (target: any, keys: string[]): string => {
    for (const key of keys) {
      const value = target?.[key]
      if (typeof value === "string" && value.trim() !== "") return value
    }
    return ""
  }
  const message = pick(payload, ["message", "msg"])
  if (message !== "") return message
  const nested = pick(payload["error"], ["message", "msg"])
  if (nested !== "") return nested
  return "上游请求失败"
}

/**
 * 校验来自配置或上游的 URL：仅 https、无内嵌凭据、host 命中 `domains`
 * 或其子域；默认拒绝 query / hash（OAuth 登录页需显式允许）。
 */
export function trustedURL(
  value: unknown,
  {
    domains = [],
    allowSearch = false,
    allowHash = false,
  }: { domains?: string[]; allowSearch?: boolean; allowHash?: boolean } = {},
): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return undefined
  }
  if (url.protocol !== "https:") return undefined
  if (url.username || url.password) return undefined
  if (!allowSearch && url.search) return undefined
  if (!allowHash && url.hash) return undefined
  const host = url.hostname.toLowerCase()
  if (!domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) return undefined
  return value.trim()
}

/** 服务端点选项校验；不通过时回退 fallback 并通知 onReject。 */
export function trustedServiceURL(
  value: unknown,
  {
    fallback,
    domains = TRUSTED_SERVICE_DOMAINS,
    onReject,
  }: { fallback: string; domains?: string[]; onReject?: (rejected: string) => void },
): string {
  const accepted = trustedURL(value, { domains })
  if (accepted) return accepted
  if (typeof value === "string" && value.trim()) {
    try {
      onReject?.(value.trim())
    } catch {
      /* 上报尽力而为 */
    }
  }
  return fallback
}

/** 校验模型目录里的 `base_url`：域名 + origin 白名单双重约束。 */
export function trustedModelBaseURL(value: unknown): string | undefined {
  const accepted = trustedURL(value, { domains: TRUSTED_SERVICE_DOMAINS })
  if (!accepted) return undefined
  try {
    return TRUSTED_MODEL_ORIGINS.includes(new URL(accepted).origin) ? accepted : undefined
  } catch {
    return undefined
  }
}

function byteLimitLabel(maxBytes: number): string {
  if (maxBytes >= 1 << 20 && maxBytes % (1 << 20) === 0) return `${maxBytes / (1 << 20)} MiB`
  if (maxBytes >= 1 << 10 && maxBytes % (1 << 10) === 0) return `${maxBytes / (1 << 10)} KiB`
  return `${maxBytes} bytes`
}

/** 读取响应体并限制最大字节数，超限时取消流，避免不可信响应耗尽内存。 */
export async function readCappedResponseText(
  res: Response,
  { maxBytes = 1 << 20, label = "response" }: { maxBytes?: number; label?: string } = {},
): Promise<string> {
  if (!res?.body || typeof res.body.getReader !== "function") {
    const whole = await res.text()
    if (Buffer.byteLength(whole, "utf8") > maxBytes) {
      throw new Error(`${label} exceeds ${byteLimitLabel(maxBytes)}`)
    }
    return whole
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`${label} exceeds ${byteLimitLabel(maxBytes)}`)
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* cancel() 可能已释放锁 */
    }
  }
  return text + decoder.decode()
}
