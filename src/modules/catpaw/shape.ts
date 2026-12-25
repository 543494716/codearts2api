/**
 * OpenAI chat request → CatPaw（妙手）conversation request bodies。
 *
 * 对话网关使用自己的消息形状：system/developer 提到顶层字段，工具定义变成
 * `toolConfigs`，图片变成 `image_url` 块。移植自 magpie-catpaw-auth 的 shape.mjs。
 */
import { createHash, randomUUID } from "node:crypto"

export class RequestError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const badRequest = (message: string) => new RequestError(400, message)

const isObject = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

// DANGER_KEYS anywhere in a JSON schema are refused
const DANGER_KEYS = new Set(["__proto__", "constructor", "prototype"])
const MAX_SCHEMA_DEPTH = 12

function assertSafeSchema(value: any, depth: number, label: string): void {
  if (depth > MAX_SCHEMA_DEPTH) throw badRequest(`${label} 嵌套过深`)
  if (Array.isArray(value)) {
    for (const item of value) assertSafeSchema(item, depth + 1, label)
    return
  }
  if (!isObject(value)) return
  for (const key of Object.keys(value)) {
    if (DANGER_KEYS.has(key)) throw badRequest(`${label} 包含不允许的字段 ${key}`)
    assertSafeSchema(value[key], depth + 1, label)
  }
}

const TEXT_LIKE = new Set(["text", "output_text", "input_text"])

// ── tools ───────────────────────────────────────────────────────────────────

const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/

export type ToolChoice = { kind: "auto" } | { kind: "none" } | { kind: "required" } | { kind: "function"; name: string }

export function toolChoiceOf(raw: any): ToolChoice {
  if (raw == null || raw === "auto") return { kind: "auto" }
  if (raw === "none") return { kind: "none" }
  if (raw === "required") return { kind: "required" }
  if (
    isObject(raw) &&
    raw.type === "function" &&
    isObject(raw.function) &&
    typeof raw.function.name === "string" &&
    raw.function.name.length > 0
  )
    return { kind: "function", name: raw.function.name }
  throw badRequest("tool_choice 只支持 auto、none、required 或指定 function")
}

export interface ToolConfig {
  name: string
  enable: boolean
  description?: string
  inputSchema: any
  fromClient: boolean
}

export function buildToolConfigs(tools: any, toolChoice: any): { configs: ToolConfig[]; choice: ToolChoice } {
  const choice = toolChoiceOf(toolChoice)
  if (tools != null && !Array.isArray(tools)) throw badRequest("tools 必须是数组")
  const configs: ToolConfig[] = []
  const seen = new Set<string>()
  for (const [index, tool] of (tools ?? []).entries()) {
    const label = `tools[${index}]`
    if (!isObject(tool) || tool.type !== "function" || !isObject(tool.function))
      throw badRequest(`${label} 只支持 type=function`)
    const fn = tool.function
    if (fn.strict != null && typeof fn.strict !== "boolean") throw badRequest(`${label}.function.strict 必须是布尔值`)
    if (fn.strict === true) throw badRequest(`${label}.function.strict=true 暂不支持`)
    const name = typeof fn.name === "string" ? fn.name : ""
    if (!NAME_PATTERN.test(name)) throw badRequest(`${label}.function.name 无效`)
    if (seen.has(name)) throw badRequest(`重复的工具名称: ${name}`)
    seen.add(name)
    const parameters = fn.parameters ?? { type: "object", properties: {} }
    if (!isObject(parameters)) throw badRequest(`${label}.function.parameters 必须是 JSON Schema 对象`)
    assertSafeSchema(parameters, 0, `${label}.function.parameters`)
    configs.push({
      name,
      enable: true,
      ...(typeof fn.description === "string" ? { description: fn.description.slice(0, 8000) } : {}),
      inputSchema: parameters,
      fromClient: true,
    })
  }
  if (choice.kind === "none") return { configs: [], choice }
  if (choice.kind === "required" && configs.length === 0)
    throw badRequest("tool_choice=required 需要 tools 里至少有一个工具")
  if (choice.kind === "function") {
    const named = configs.filter((config) => config.name === choice.name)
    if (named.length === 0) throw badRequest(`tool_choice 指定的工具不存在: ${choice.name}`)
    return { configs: named, choice }
  }
  return { configs, choice }
}

// ── content blocks ──────────────────────────────────────────────────────────

const IMAGE_MIME_TYPES = new Set(["png", "jpeg", "jpg", "gif", "webp", "bmp"])
const MAX_IMAGE_URL_BYTES = 8 * 1024 * 1024

function imageBlock(url: string, detail: any) {
  const trimmed = url.trim()
  if (!trimmed) throw badRequest("图片消息缺少 image_url.url")
  if (Buffer.byteLength(trimmed, "utf8") > MAX_IMAGE_URL_BYTES) throw badRequest("图片 URL 或 Data URL 超过大小上限")
  if (trimmed.startsWith("data:")) {
    const comma = trimmed.indexOf(",")
    const meta = comma < 0 ? "" : trimmed.slice(5, comma)
    const payload = comma < 0 ? "" : trimmed.slice(comma + 1)
    const mime = /^image\/([a-z0-9.+-]+)(;|$)/i.exec(meta)?.[1]?.toLowerCase() ?? ""
    if (
      !meta.toLowerCase().includes("base64") ||
      !IMAGE_MIME_TYPES.has(mime) ||
      !payload.trim() ||
      !/^[A-Za-z0-9+/=\s]+$/.test(payload)
    )
      throw badRequest("图片 Data URL 仅支持 png、jpeg、gif、webp、bmp 的 Base64 格式")
  } else {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw badRequest("图片 URL 格式无效")
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw badRequest("图片 URL 仅支持 http/https 协议")
  }
  const level = detail === "low" || detail === "high" ? detail : "auto"
  return { type: "image_url", imageUrl: { url: trimmed, detail: level } }
}

export function imagePart(part: any) {
  const source = isObject(part.image_url) ? part.image_url : isObject(part.imageUrl) ? part.imageUrl : null
  const rawUrl = source
    ? source.url
    : typeof part.image_url === "string"
      ? part.image_url
      : typeof part.imageUrl === "string"
        ? part.imageUrl
        : undefined
  if (typeof rawUrl !== "string") throw badRequest("图片消息缺少 image_url.url")
  const detail =
    source && (source.detail === "low" || source.detail === "high" || source.detail === "auto")
      ? source.detail
      : undefined
  return imageBlock(rawUrl, detail)
}

export function userContent(content: any): any[] {
  if (content == null) return []
  if (typeof content === "string") return [{ type: "text", text: content }]
  if (!Array.isArray(content)) throw badRequest("user 内容必须是字符串或内容块数组")
  return content.map((part) => {
    if (!isObject(part)) throw badRequest("不支持的消息内容类型: " + String(part))
    if (TEXT_LIKE.has(part.type)) return { type: "text", text: typeof part.text === "string" ? part.text : "" }
    if (part.type === "image_url" || part.type === "image") return imagePart(part)
    throw badRequest(`不支持的消息内容类型: ${part.type}`)
  })
}

export function toolUseBlocks(toolCalls: any): any[] {
  if (toolCalls == null) return []
  if (!Array.isArray(toolCalls)) throw badRequest("assistant.tool_calls 必须是数组")
  return toolCalls.map((call, index) => {
    const label = `assistant.tool_calls[${index}]`
    if (!isObject(call)) throw badRequest(`${label} 必须是对象`)
    if (typeof call.type === "string" && call.type !== "function") throw badRequest(`${label}.type 只支持 function`)
    const id = [call.id, call.toolCallId].find((value) => typeof value === "string" && value.trim())
    if (id === undefined) throw badRequest("tool_call 缺少 id")
    const name = [call.function?.name, call.toolName, call.name].find(
      (value) => typeof value === "string" && value.trim(),
    )
    if (name === undefined) throw badRequest("tool_call 缺少 function.name")
    return {
      type: "tool_use",
      toolCallId: id,
      toolName: name,
      toolParams: toolParamsText(call.function?.arguments ?? call.toolParams ?? call.arguments),
    }
  })
}

function toolParamsText(raw: any): string {
  if (raw === undefined) return ""
  if (raw === null) return "{}"
  if (typeof raw === "string") {
    if (raw.trim() === "") return ""
    let parsed: any
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw badRequest("tool_call arguments 必须是 JSON 对象字符串")
    }
    if (!isObject(parsed)) throw badRequest("tool_call arguments 必须是 JSON 对象字符串")
    assertSafeSchema(parsed, 0, "tool_call arguments")
    return raw
  }
  if (isObject(raw)) {
    assertSafeSchema(raw, 0, "tool_call arguments")
    return JSON.stringify(raw)
  }
  throw badRequest("tool_call arguments 必须是 JSON 对象")
}

function toolResultBlock(message: any) {
  const callId =
    typeof message.tool_call_id === "string"
      ? message.tool_call_id
      : typeof message.toolCallId === "string"
        ? message.toolCallId
        : ""
  if (!callId.trim()) throw badRequest("tool 消息的 tool_call_id 缺失")
  const name = typeof message.name === "string" ? message.name.trim() : ""
  const result = toolResultText(message.content)
  return {
    block: { type: "tool_result", toolCallId: callId, ...(name ? { toolName: name } : {}), toolResult: result },
    name,
  }
}

function toolResultText(content: any): string {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    if (content.length === 0) return ""
    if (content.every((item) => typeof item === "string")) return content.join("\n")
    if (content.every((item) => isObject(item) && TEXT_LIKE.has(item.type) && typeof item.text === "string"))
      return content.map((item) => item.text).join("\n")
    return JSON.stringify(content)
  }
  if (isObject(content)) return JSON.stringify(content)
  throw badRequest("tool 消息的 content 必须是字符串或 JSON 结构")
}

const hasToolFields = (message: any): boolean =>
  [message.tool_calls, message.toolCalls, message.tool_call_id].some(
    (value) => value !== undefined && value !== null && value !== false && value !== 0 && value !== "",
  )

// ── messages ────────────────────────────────────────────────────────────────

export interface PreparedMessages {
  system: string
  rules: string
  conversation: any[]
}

export function prepareMessages(messages: any): PreparedMessages {
  if (!Array.isArray(messages) || messages.length === 0) throw badRequest("messages 不能为空")
  const systemParts: string[] = []
  const ruleParts: string[] = []
  const conversation: any[] = []
  let sawConversation = false
  for (const [index, message] of messages.entries()) {
    if (!isObject(message)) throw badRequest(`messages[${index}] 必须是对象`)
    const role = message.role
    if (role === "system" || role === "developer") {
      if (sawConversation) throw badRequest(`messages[${index}] 的 ${role} 必须位于所有对话消息之前`)
      if (hasToolFields(message)) throw badRequest(`messages[${index}] 的 ${role} 不能携带工具字段`)
      const text = textOnly(message.content)
      if (!text.trim()) throw badRequest(`messages[${index}] 的 ${role} 只允许非空文本内容`)
      ;(role === "system" ? systemParts : ruleParts).push(text)
      continue
    }
    sawConversation = true
    if (role === "user") {
      if (hasToolFields(message)) throw badRequest(`messages[${index}] 的 user 不能携带工具字段`)
      const content = userContent(message.content)
      if (content.length === 0) throw badRequest(`messages[${index}] 的 user 内容不能为空`)
      conversation.push({ type: "user", messageId: messageIdOf(message), content, finished: true })
    } else if (role === "assistant") {
      const content = assistantContent(message, index)
      conversation.push({ type: "assistant", messageId: messageIdOf(message), content, finished: true })
    } else if (role === "tool") {
      const { block } = toolResultBlock(message)
      const last = conversation.at(-1)
      if (last?.type === "tool") last.content.push(block)
      else conversation.push({ type: "tool", messageId: messageIdOf(message), content: [block], finished: true })
    } else {
      throw badRequest(`messages[${index}] 的角色不支持: ${role}`)
    }
  }
  const pending = new Map<string, string>()
  const paired: any[] = []
  for (const message of conversation) {
    if (message.type === "assistant") {
      for (const block of message.content) {
        if (block.type !== "tool_use") continue
        if (pending.has(block.toolCallId)) throw badRequest(`messages 重复的 tool_call_id: ${block.toolCallId}`)
        pending.set(block.toolCallId, block.toolName)
      }
      paired.push(message)
    } else if (message.type === "tool") {
      for (const block of message.content) {
        const declared = pending.get(block.toolCallId)
        if (declared === undefined)
          throw badRequest(`messages 的 tool_call_id 没有待响应的 assistant tool_call: ${block.toolCallId}`)
        if (block.toolName && block.toolName !== declared)
          throw badRequest(`messages 的 tool name 与 assistant tool_call 不一致: ${block.toolName}`)
        block.toolName = declared
        pending.delete(block.toolCallId)
      }
      paired.push(message)
    } else {
      for (const callId of pending.keys()) {
        paired.push({
          type: "tool",
          messageId: randomUUID(),
          content: [
            {
              type: "tool_result",
              toolCallId: callId,
              toolName: pending.get(callId),
              toolResult: "[工具调用被用户中断]",
            },
          ],
          finished: true,
        })
      }
      pending.clear()
      paired.push(message)
    }
  }
  if (pending.size > 0) throw badRequest("最后一条 assistant tool_call 缺少对应的 tool 结果")
  return {
    system: systemParts.join("\n\n"),
    rules: ruleParts.join("\n\n"),
    conversation: paired,
  }
}

function textOnly(content: any): string {
  if (typeof content === "string") return content
  if (Array.isArray(content))
    return content
      .filter((part) => isObject(part) && TEXT_LIKE.has(part.type))
      .map((part) => part.text ?? "")
      .join("\n")
  throw badRequest("只允许文本内容")
}

function assistantContent(message: any, index: number): any[] {
  const content = message.content
  const blocks: any[] = []
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter((part) => isObject(part) && TEXT_LIKE.has(part.type))
            .map((part) => part.text ?? "")
            .join("")
        : ""
  const reasoning = message.reasoning_content ?? message.reasoningContent
  if (reasoning != null && typeof reasoning !== "string")
    throw badRequest(`messages[${index}].reasoning_content 必须是字符串`)
  if (text !== "" || reasoning)
    blocks.push({ type: "text", text, ...(reasoning ? { reasoningContent: reasoning } : {}) })
  blocks.push(...toolUseBlocks(message.tool_calls ?? message.toolCalls))
  if (Array.isArray(content) && content.some((part) => isObject(part) && !TEXT_LIKE.has(part.type)))
    throw badRequest(`messages[${index}] 的 assistant 只允许文本与 tool_calls`)
  return blocks
}

const messageIdOf = (message: any): string => (typeof message.id === "string" && message.id ? message.id : randomUUID())

export function conversationText(messages: any[]): string {
  return messages
    .flatMap((message) => message.content)
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
}

// ── the fingerprint chain ───────────────────────────────────────────────────

export function fingerprintOf(message: any): string {
  const parts: string[] = [message.type ?? ""]
  for (const block of message.content) {
    if (block.type === "text" && !block.text && !block.reasoningContent) continue
    parts.push(block.type ?? "")
    if ("text" in block) parts.push(block.text ?? "")
    if (block.toolCallId) parts.push(block.toolCallId)
    if (block.toolName) parts.push(block.toolName)
    if ("toolParams" in block) parts.push(block.toolParams ?? "")
    if ("toolResult" in block) parts.push(String(block.toolResult ?? ""))
  }
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex")
}
