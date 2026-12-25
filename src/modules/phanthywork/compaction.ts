/**
 * PhanthyWork 对话历史压缩（context compaction）。
 *
 * 参考 cc-switch（farion1231/cc-switch）的压缩原则与 4.0.6 的修复：
 * - 压缩绝不删除 tools 定义：历史里仍可能保留 tool_use / tool_result 引用它们，
 *   删掉工具定义会让上游直接拒绝（400/502）；
 * - 只从完整轮次的安全切点裁剪，绝不拆散 tool_use 与 tool_result 的配对；
 * - 被裁掉的旧历史折叠成结构化交接摘要，以 user 文本块插回，而不是静默丢弃，
 *   避免上下文断裂导致模型重复已完成工作；
 * - 压缩后 Anthropic 消息仍以 user 开头、role 交替、无孤立 tool_result，
 *   cache_control 由调用方重新打在最后两条消息上。
 */
import type { PhanthyModel } from "./features.ts"

/** 目录未提供上下文窗口时的保守默认值。 */
const DEFAULT_CONTEXT_WINDOW = 200_000
/** 输出上限与窗口之间预留的安全余量（token）。 */
const WINDOW_SAFETY_MARGIN = 4_096
/** 压缩后保留的最近历史预算占可用历史预算的比例。 */
const KEEP_RATIO = 0.62
/** 交接摘要的最大 token 预算。 */
const SUMMARY_MAX_TOKENS = 4_000
/** 消息条数兜底上限：即使估算偏小，超长对话也要压缩。 */
const MAX_MESSAGES = 160

export interface CompactionOptions {
  model: string
  catalog: PhanthyModel[]
  maxOutputTokens: number
}

export interface CompactionResult {
  messages: Record<string, any>[]
  compacted: boolean
  removed: number
  estimatedBefore: number
  estimatedAfter: number
}

/** 单遍保守估算 token：CJK 约 1 token/字，其余约 3 字符/token。 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk + other / 3)
}

function blockText(block: any): string {
  if (!block || typeof block !== "object") return ""
  if (typeof block.text === "string") return block.text
  if (typeof block.content === "string") return block.content
  if (Array.isArray(block.content)) {
    return block.content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("")
  }
  if (block.input !== undefined) return JSON.stringify(block.input)
  if (block.source?.data) return String(block.source.data)
  if (block.source?.url) return String(block.source.url)
  return ""
}

export function estimateMessageTokens(message: Record<string, any>): number {
  const content = message["content"]
  let tokens = 4
  if (typeof content === "string") {
    tokens += estimateTokens(content)
  } else if (Array.isArray(content)) {
    for (const block of content) {
      tokens += 4 + estimateTokens(blockText(block))
    }
  }
  return tokens
}

function totalTokens(messages: Record<string, any>[]): number {
  let sum = 0
  for (const message of messages) sum += estimateMessageTokens(message)
  return sum
}

function numberFrom(value: any): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && Number.isFinite(Number(value))) return Number(value)
  return 0
}

/** 从模型目录解析上下文窗口，缺失时回退默认值。 */
export function contextWindowOf(model: string, catalog: PhanthyModel[]): number {
  let fallback = DEFAULT_CONTEXT_WINDOW
  for (const item of catalog) {
    const id = item.id
    if (id === "" || !(id === model || model.endsWith(`/${id}`) || id.endsWith(`/${model}`))) continue
    for (const value of [
      item.context_window,
      item.limits?.context_window,
      item.limits?.context,
      item.limits?.input,
      item.limits?.input_tokens,
    ]) {
      const n = numberFrom(value)
      if (n > 0) return Math.floor(n)
    }
    for (const value of [item.max_tokens, item.limits?.max_tokens]) {
      const n = numberFrom(value)
      if (n > 0) fallback = Math.floor(n)
    }
    break
  }
  return fallback > 0 ? fallback : DEFAULT_CONTEXT_WINDOW
}

function contentBlocks(message: Record<string, any>): any[] {
  return Array.isArray(message["content"]) ? message["content"] : []
}

function hasToolResult(message: Record<string, any>): boolean {
  return contentBlocks(message).some((block) => block?.type === "tool_result")
}

function toolUseIds(message: Record<string, any>): string[] {
  const ids: string[] = []
  for (const block of contentBlocks(message)) {
    if (block?.type === "tool_use" && typeof block.id === "string" && block.id !== "") ids.push(block.id)
  }
  return ids
}

function toolResultIds(message: Record<string, any>): string[] {
  const ids: string[] = []
  for (const block of contentBlocks(message)) {
    if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && block.tool_use_id !== "") {
      ids.push(block.tool_use_id)
    }
  }
  return ids
}

/**
 * 安全切点：消息必须是 user 且不含 tool_result。
 * 因为 tool_result 紧随对应的 tool_use，一个不含 tool_result 的 user 之后
 * 不会再出现引用此前 tool_use 的结果，在此切开不会留下孤立结果。
 */
function isSafeCut(messages: Record<string, any>[], index: number): boolean {
  if (index < 1) return false
  const message = messages[index]
  return message?.role === "user" && !hasToolResult(message)
}

/** 校验保留段内每个 tool_result 都能找到对应的 tool_use。 */
function pairingsIntact(messages: Record<string, any>[]): boolean {
  const uses = new Set<string>()
  const results: string[] = []
  for (const message of messages) {
    for (const id of toolUseIds(message)) uses.add(id)
    for (const id of toolResultIds(message)) results.push(id)
  }
  return results.every((id) => uses.has(id))
}

/** 从被裁掉的旧历史抽取结构化交接摘要，控制在预算内。 */
function buildSummary(removed: Record<string, any>[], budgetTokens: number): string {
  const lines: string[] = []
  let used = 0
  const push = (line: string): boolean => {
    const cost = estimateTokens(line)
    if (used + cost > budgetTokens) return false
    lines.push(line)
    used += cost
    return true
  }
  for (const message of removed) {
    const role = message.role === "assistant" ? "助手" : "用户"
    for (const block of contentBlocks(message)) {
      if (!block || typeof block !== "object") continue
      let text = ""
      if (block.type === "tool_use") {
        text = `调用工具 ${block.name ?? ""}：${typeof block.input === "object" ? JSON.stringify(block.input) : ""}`
      } else {
        text = blockText(block)
      }
      if (typeof text !== "string") text = String(text ?? "")
      text = text.replace(/\s+/g, " ").trim()
      if (text === "") continue
      if (text.length > 400) text = `${text.slice(0, 400)}…`
      if (!push(`- [${role}] ${text}`)) break
    }
    if (used >= budgetTokens) break
  }
  const header =
    `此前对话已压缩，以下为交接摘要（共 ${removed.length} 条历史消息折叠）。` +
    `请基于摘要继续当前任务，避免重复已完成的工作：`
  const body = lines.join("\n")
  return body === "" ? header : `${header}\n${body}`
}

/**
 * 就地压缩 Anthropic 请求体中的 messages；未达阈值时原样返回。
 * 返回是否发生了压缩，供调用方记录日志。
 */
export function compactAnthropicBody(body: Record<string, any>, options: CompactionOptions): CompactionResult {
  const messages = Array.isArray(body["messages"]) ? body["messages"] : []
  const before = totalTokens(messages)
  const window = contextWindowOf(options.model, options.catalog)
  const available = Math.max(8_192, window - options.maxOutputTokens - WINDOW_SAFETY_MARGIN)
  const summaryBudget = Math.min(SUMMARY_MAX_TOKENS, Math.floor(available * 0.05))
  const keepBudget = Math.max(2_048, Math.floor((available - summaryBudget) * KEEP_RATIO))

  const needCompact = before > available || messages.length > MAX_MESSAGES
  if (!needCompact || messages.length < 4) {
    return { messages, compacted: false, removed: 0, estimatedBefore: before, estimatedAfter: before }
  }

  // 从后往前在预算内寻找最靠前的安全切点。
  let start = -1
  let acc = 0
  for (let i = messages.length - 1; i >= 1; i -= 1) {
    acc += estimateMessageTokens(messages[i])
    if (acc > keepBudget) break
    if (isSafeCut(messages, i)) start = i
  }
  if (start < 1) {
    return { messages, compacted: false, removed: 0, estimatedBefore: before, estimatedAfter: before }
  }

  const preserved = messages.slice(start).map((message) => ({
    ...message,
    content: Array.isArray(message["content"]) ? [...message["content"]] : message["content"],
  }))
  // 防御：万一输入本身不是严格 tool_use/tool_result 配对，继续后移切点直到配对完整。
  while (!pairingsIntact(preserved)) {
    const next = preserved.findIndex((message, index) => index > 0 && isSafeCut(preserved, index))
    if (next < 0) {
      return { messages, compacted: false, removed: 0, estimatedBefore: before, estimatedAfter: before }
    }
    start += next
    preserved.splice(0, next)
  }

  const summary = buildSummary(messages.slice(0, start), summaryBudget)
  const first = preserved[0]
  const firstBlocks = Array.isArray(first["content"]) ? first["content"] : []
  first["content"] = [{ type: "text", text: summary }, ...firstBlocks]

  body["messages"] = preserved
  return {
    messages: preserved,
    compacted: true,
    removed: start,
    estimatedBefore: before,
    estimatedAfter: totalTokens(preserved),
  }
}
