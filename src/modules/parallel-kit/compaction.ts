/**
 * 平行渠道通用的 OpenAI Chat 对话历史压缩（context compaction）。
 *
 * 沿用 phanthywork/compaction.ts 的压缩原则，适配 OpenAI Chat 消息格式：
 * - 压缩绝不删除 tools / tool_choice / functions 定义：历史里仍可能保留 tool_calls 与 tool
 *   消息引用它们，删掉工具定义会让上游直接拒绝；
 * - system / developer 消息始终保留并前置，绝不被裁掉；
 * - 只从完整轮次的安全切点裁剪，绝不拆散 assistant.tool_calls 与 tool 结果的配对；
 * - 被裁掉的旧历史折叠成结构化交接摘要，以 user 文本插回，避免上下文断裂导致模型
 *   重复已完成的工作；
 * - 压缩后 messages 内每个 tool.tool_call_id 都能找到对应的 assistant.tool_calls。
 */
function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** 目录未提供上下文窗口时的保守默认值（与 phanthywork/compaction.ts 一致）。 */
const DEFAULT_CONTEXT_WINDOW = 200_000
/** 输出上限与窗口之间预留的安全余量（token）。 */
const WINDOW_SAFETY_MARGIN = 4_096
/** 压缩后保留的最近历史预算占可用历史预算的比例。 */
const KEEP_RATIO = 0.62
/** 交接摘要的最大 token 预算。 */
const SUMMARY_MAX_TOKENS = 4_000
/** 消息条数兜底上限：即使估算偏小，超长对话也要压缩。 */
const MAX_MESSAGES = 160
/** 单条消息占可用历史预算的最大比例，防止单条整文件读取撑爆切点搜索。 */
const SINGLE_MESSAGE_MAX_RATIO = 0.4
/** 超长单条消息截断标记。 */
const TRUNCATE_MARK = "…（内容过长已截断）"

export interface OpenAiCompactionOptions {
  /** 上游真实模型 ID（已剥离渠道前缀）。 */
  model: string
  /** 模型目录，用于解析 context_window；可为模型列表（含 context_window 字段）。 */
  catalog?: any[]
  /** 已知上下文窗口（优先于 catalog 解析）。 */
  contextWindow?: number
  /** 输出上限。 */
  maxOutputTokens?: number
}

export interface OpenAiCompactionResult {
  messages: Record<string, any>[]
  compacted: boolean
  removed: number
  estimatedBefore: number
  estimatedAfter: number
}

/** 单遍保守估算 token：CJK 约 1 token/字，其余约 3 字符/token。 */
export function estimateTextTokens(text: string): number {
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

function contentText(content: any): string {
  if (typeof content === "string") return content
  if (content === null || content === undefined) return ""
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text
    if (typeof content.content === "string") return content.content
  }
  if (!Array.isArray(content)) return ""
  return content
    .map((part: any) => {
      if (typeof part === "string") return part
      if (part && typeof part === "object") {
        for (const key of ["text", "content", "input_text", "output_text"]) {
          if (typeof part[key] === "string") return part[key]
        }
      }
      return ""
    })
    .join("")
}

function messageText(message: Record<string, any>): string {
  const parts: string[] = [contentText(message.content)]
  if (typeof message.reasoning_content === "string") parts.push(message.reasoning_content)
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (call?.function?.name) parts.push(String(call.function.name))
      if (typeof call?.function?.arguments === "string") parts.push(call.function.arguments)
      else if (call?.function?.arguments !== undefined) parts.push(JSON.stringify(call.function.arguments))
    }
  }
  return parts.join("")
}

export function estimateChatMessageTokens(message: Record<string, any>): number {
  return 4 + estimateTextTokens(messageText(message))
}

function totalTokens(messages: Record<string, any>[]): number {
  let sum = 0
  for (const message of messages) sum += estimateChatMessageTokens(message)
  return sum
}

function isSystemMessage(message: Record<string, any>): boolean {
  const role = typeof message.role === "string" ? message.role.toLowerCase() : ""
  return role === "system" || role === "developer"
}

/** 从模型目录解析上下文窗口，缺失时回退 phanthywork 的默认窗口 200000。 */
export function resolveContextWindow(options: OpenAiCompactionOptions): number {
  const direct = numberOrNull(options.contextWindow)
  if (direct !== null && direct > 0) return Math.floor(direct)
  const catalog = options.catalog ?? []
  const raw = options.model
  for (const item of catalog) {
    const id = typeof item?.id === "string" ? item.id : typeof item?.rawId === "string" ? item.rawId : ""
    if (id === "" || !(id === raw || raw.endsWith(`/${id}`) || id.endsWith(`/${raw}`))) continue
    for (const value of [
      item.context_window,
      item.contextWindow,
      item.context_window_tokens,
      item.context_length,
      item.limits?.context_window,
      item.limits?.context,
      item.limits?.input,
      item.limits?.input_tokens,
    ]) {
      const n = numberOrNull(value)
      if (n !== null && n > 0) return Math.floor(n)
    }
    break
  }
  return DEFAULT_CONTEXT_WINDOW
}

/** 安全切点：消息必须是 user 且不是 tool 结果，在此切开不会留下孤立 tool 消息。 */
function isSafeCut(messages: Record<string, any>[], index: number): boolean {
  if (index < 1) return false
  const role = messages[index]?.role
  return role === "user"
}

/** 校验保留段内每个 tool 消息都能找到对应的 assistant.tool_calls。 */
function pairingsIntact(messages: Record<string, any>[]): boolean {
  const calls = new Set<string>()
  const results: string[] = []
  for (const message of messages) {
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (typeof call?.id === "string" && call.id !== "") calls.add(call.id)
      }
    }
    if (message.role === "tool" && typeof message.tool_call_id === "string") {
      results.push(message.tool_call_id)
    }
  }
  return results.every((id) => calls.has(id))
}

/** 从被裁掉的旧历史抽取结构化交接摘要，控制在预算内。 */
function buildSummary(removed: Record<string, any>[], budgetTokens: number): string {
  const lines: string[] = []
  let used = 0
  const push = (line: string): boolean => {
    const cost = estimateTextTokens(line)
    if (used + cost > budgetTokens) return false
    lines.push(line)
    used += cost
    return true
  }
  for (const message of removed) {
    const role = message.role === "assistant" ? "助手" : message.role === "tool" ? "工具" : "用户"
    let text = contentText(message.content)
    if (Array.isArray(message.tool_calls)) {
      const calls = message.tool_calls
        .map((call: any) => `${call?.function?.name ?? ""} ${contentText(call?.function?.arguments)}`.trim())
        .join("；")
      text = text ? `${text}；调用工具 ${calls}` : `调用工具 ${calls}`
    }
    text = String(text ?? "")
      .replace(/\s+/g, " ")
      .trim()
    if (text === "") continue
    if (text.length > 400) text = `${text.slice(0, 400)}…`
    if (!push(`- [${role}] ${text}`)) break
    if (used >= budgetTokens) break
  }
  const header =
    `此前对话已压缩，以下为交接摘要（共 ${removed.length} 条历史消息折叠）。` +
    `请基于摘要继续当前任务，避免重复已完成的工作：`
  const body = lines.join("\n")
  return body === "" ? header : `${header}\n${body}`
}

function prependSummary(messages: Record<string, any>[], summary: string): Record<string, any>[] {
  const first = messages[0]
  const content = first.content
  if (Array.isArray(content)) {
    return [{ ...first, content: [{ type: "text", text: summary }, ...content] }, ...messages.slice(1)]
  }
  if (typeof content === "string") {
    return [{ ...first, content: `${summary}\n\n${content}` }, ...messages.slice(1)]
  }
  return [{ role: "user", content: summary }, ...messages]
}

/** 将文本按 token 预算截断，保留前缀并附截断标记。 */
function sliceTextByTokens(text: string, budget: number): string {
  const total = estimateTextTokens(text)
  if (total <= budget) return text
  const markCost = estimateTextTokens(TRUNCATE_MARK)
  const target = Math.max(1, budget - markCost)
  const ratio = target / Math.max(1, total)
  let end = Math.max(1, Math.floor(text.length * ratio))
  while (end > 1 && estimateTextTokens(text.slice(0, end)) > target) end = Math.floor(end * 0.85)
  while (end < text.length && estimateTextTokens(text.slice(0, end + 1)) <= target) end += 1
  return `${text.slice(0, end)}${TRUNCATE_MARK}`
}

function truncateContent(content: any, budget: number): any {
  if (typeof content === "string") return sliceTextByTokens(content, budget)
  if (Array.isArray(content)) {
    return content.map((part: any) => {
      if (typeof part === "string") return sliceTextByTokens(part, budget)
      if (part && typeof part === "object") {
        for (const key of ["text", "content", "input_text", "output_text"]) {
          if (typeof part[key] === "string") return { ...part, [key]: sliceTextByTokens(part[key], budget) }
        }
      }
      return part
    })
  }
  return content
}

/** 单条消息就地限幅：只缩文本，绝不动 tool_calls / tool_call_id 等配对结构。 */
function truncateOversizedMessage(message: Record<string, any>, limit: number): Record<string, any> {
  if (estimateChatMessageTokens(message) <= limit) return message
  const overhead = 4 + estimateTextTokens(messageText({ ...message, content: "" }))
  const contentBudget = Math.max(256, limit - overhead - estimateTextTokens(TRUNCATE_MARK))
  const next: Record<string, any> = { ...message }
  if (next.content !== undefined) next.content = truncateContent(next.content, contentBudget)
  if (typeof next.reasoning_content === "string") {
    next.reasoning_content = sliceTextByTokens(next.reasoning_content, Math.floor(contentBudget * 0.25))
  }
  return next
}

/**
 * 就地压缩 OpenAI Chat 请求体的 messages；未达阈值时原样返回。
 * 只改 messages，绝不动 tools / tool_choice / functions 等字段。
 */
export function compactOpenAiBody(body: Record<string, any>, options: OpenAiCompactionOptions): OpenAiCompactionResult {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const system = messages.filter((message) => message && isSystemMessage(message))
  const conv = messages.filter((message) => message && !isSystemMessage(message))
  const before = totalTokens(messages)
  const window = resolveContextWindow(options)
  const maxOutput = Math.max(0, numberOrNull(options.maxOutputTokens) ?? 0)
  const available = Math.max(8_192, window - maxOutput - WINDOW_SAFETY_MARGIN)
  const summaryBudget = Math.min(SUMMARY_MAX_TOKENS, Math.floor(available * 0.05))
  const keepBudget = Math.max(2_048, Math.floor((available - summaryBudget) * KEEP_RATIO))

  const needCompact = before > available || conv.length > MAX_MESSAGES
  if (!needCompact || conv.length < 4) {
    return { messages, compacted: false, removed: 0, estimatedBefore: before, estimatedAfter: before }
  }

  // 单条整文件读取等超大消息先就地限幅，避免撑爆从后往前的切点搜索。
  const singleLimit = Math.max(2_048, Math.floor(available * SINGLE_MESSAGE_MAX_RATIO))
  const bounded = conv.map((message) => truncateOversizedMessage(message, singleLimit))

  let start = -1
  let acc = 0
  for (let i = bounded.length - 1; i >= 1; i -= 1) {
    acc += estimateChatMessageTokens(bounded[i])
    if (acc > keepBudget) break
    if (isSafeCut(bounded, i)) start = i
  }
  if (start < 1) start = 1

  const build = (from: number) => {
    const kept = bounded.slice(from)
    const summary = buildSummary(bounded.slice(0, from), summaryBudget)
    return [...system, ...prependSummary(kept, summary)]
  }
  const advanceToSafeCut = (from: number, list: Record<string, any>[]): number => {
    let cursor = from
    let guard = 0
    while (cursor < list.length - 1 && !pairingsIntact(list.slice(cursor)) && guard++ < list.length) {
      const next = list.slice(cursor).findIndex((message, index) => index > 0 && isSafeCut(list.slice(cursor), index))
      if (next < 0) break
      cursor += next
    }
    return cursor
  }
  start = advanceToSafeCut(start, bounded)
  let merged = build(start)

  // 兜底：确保压缩结果落在窗口内（system 过大时至少不无限循环）。
  let guard = 0
  while (totalTokens(merged) > available && start < bounded.length - 1 && guard++ < bounded.length) {
    const tail = bounded.slice(start)
    const next = tail.findIndex((message, index) => index > 0 && isSafeCut(tail, index))
    if (next < 0) break
    start = advanceToSafeCut(start + next, bounded)
    merged = build(start)
  }

  body.messages = merged
  return {
    messages: merged,
    compacted: true,
    removed: start,
    estimatedBefore: before,
    estimatedAfter: totalTokens(merged),
  }
}
