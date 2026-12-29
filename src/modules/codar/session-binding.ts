/**
 * Codar 会话标识与会话-账号绑定工具。
 *
 * 会话标识推导顺序（对齐 refs/codar2api 的 sessionHint）：
 * 1. 请求头 X-Session-Id / X-Conversation-Id / Session-Id；
 * 2. 请求体 session_id / conversation_id / prompt_cache_key；
 * 3. 请求体 metadata.user_id；
 * 4. 首条 user 消息的 content（稳定序列化后哈希）。
 *
 * 绑定关系按会话标识的 sha256 摘要存储，避免状态文件里出现超长或含控制字符的原始 ID。
 */
import { createHash } from "node:crypto"

/** 一条会话-账号绑定记录。 */
export interface SessionBindingRecord {
  /** 绑定的 Codar 账号 id（StoredAccount.id）。 */
  accountId: string
  /** 首次绑定时间戳（毫秒）。 */
  boundAt: number
  /** 最后一次命中绑定的时间戳（毫秒），用于 LRU 淘汰。 */
  lastSeenAt: number
}

/** 绑定表最大条数；超出后按 lastSeenAt 淘汰最久未使用的会话。 */
export const MAX_SESSION_BINDINGS = 4096

/** 从 Node 请求头（或等价对象）中大小写不敏感地取第一个非空字符串。 */
export function headerValue(headers: Record<string, any> | undefined, name: string): string {
  if (headers === undefined || headers === null) return ""
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue
    if (typeof value === "string") return value.trim()
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim() !== "") return item.trim()
      }
    }
  }
  return ""
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

/** 稳定序列化：对象键排序、数组保序，保证同一消息内容得到同一会话标识。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`
}

/**
 * 推导本次请求的会话标识摘要；无法识别会话时返回 null。
 * 返回值为 sha256 十六进制串，作为绑定表的 key。
 */
export function sessionKeyOf(headers: Record<string, any> | undefined, body: Record<string, any>): string | null {
  for (const name of ["x-session-id", "x-conversation-id", "session-id"]) {
    const value = headerValue(headers, name)
    if (value !== "") return digest(`h:${value}`)
  }
  for (const key of ["session_id", "conversation_id", "prompt_cache_key"]) {
    const value = body[key]
    if (typeof value === "string" && value.trim() !== "") return digest(`b:${value.trim()}`)
  }
  const metadata = body["metadata"]
  if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) {
    const userId = (metadata as Record<string, unknown>)["user_id"]
    if (typeof userId === "string" && userId.trim() !== "") return digest(`m:${userId.trim()}`)
  }
  const messages = Array.isArray(body["messages"]) ? body["messages"] : []
  for (const item of messages) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue
    const message = item as Record<string, unknown>
    if (message["role"] !== "user") continue
    const content = message["content"]
    if (content === undefined) return null
    return digest(`u:${stableStringify(content)}`)
  }
  return null
}

/** 把状态文件里的原始对象归一成单条绑定记录；结构不合法时返回 null。 */
export function parseSessionBinding(value: unknown): SessionBindingRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const accountId = typeof record["accountId"] === "string" ? record["accountId"] : ""
  if (accountId === "") return null
  return {
    accountId,
    boundAt: Number(record["boundAt"] ?? 0) || 0,
    lastSeenAt: Number(record["lastSeenAt"] ?? 0) || 0,
  }
}

/** 把状态文件里的绑定表归一化，丢弃无效条目。 */
export function parseSessionBindings(value: unknown): Record<string, SessionBindingRecord> {
  const out: Record<string, SessionBindingRecord> = {}
  if (value === null || typeof value !== "object" || Array.isArray(value)) return out
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const parsed = parseSessionBinding(item)
    if (parsed !== null) out[key] = parsed
  }
  return out
}

/** 超出上限时按 lastSeenAt 淘汰最久未使用的会话，返回裁剪后的表。 */
export function trimSessionBindings(
  bindings: Record<string, SessionBindingRecord>,
  max = MAX_SESSION_BINDINGS,
): Record<string, SessionBindingRecord> {
  const entries = Object.entries(bindings)
  if (entries.length <= max) return bindings
  entries.sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)
  return Object.fromEntries(entries.slice(entries.length - max))
}
