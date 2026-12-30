/**
 * freecode 纯文本工具桥接与提示词渲染。
 *
 * 上游对话接口不接收 OpenAI tools，因此这里：
 * 1. 把 OpenAI messages / tools 渲染成一条提示词（工具协议块 + 系统段 + 历史 + 提醒）；
 * 2. 把模型回复里的 `<<<RELAY>>>{"action","params"}<<<END_RELAY>>>` 流式文本块
 *    解析回标准 OpenAI tool_calls（兼容 legacy `<tool_call>...</tool_call>` 与 ```json 围栏），
 *    块之外的文本照常作为内容输出。
 */
import { randomBytes } from "node:crypto"

export const RELAY_OPEN = "<<<RELAY>>>"
export const RELAY_CLOSE = "<<<END_RELAY>>>"
export const LEGACY_OPEN = "<tool_call>"
export const LEGACY_CLOSE = "</tool_call>"

export interface FreecodeToolSpec {
  name: string
  description?: string
  parameters: Record<string, any>
}

export interface FreecodeToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

export interface FreecodePromptPayload {
  text: string
  files: Array<{ name: string; uri: string }>
  toolsEnabled: boolean
  aliasToOrig: Map<string, string>
  origToAlias: Map<string, string>
}

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

/* ---------------------------------------------------------- 工具名与定义压缩 */

export function sanitizeToolName(name: string): string {
  const cleaned = name.trim().replace(/[^A-Za-z0-9_]/g, "_")
  return cleaned === "" ? "tool" : cleaned
}

export function toolOriginalName(tool: any): string {
  const raw = asRecord(tool)
  const fn = asRecord(raw["function"])
  const name = typeof fn["name"] === "string" ? fn["name"] : typeof raw["name"] === "string" ? raw["name"] : ""
  if (name.trim() !== "") return name.trim()
  const type = typeof raw["type"] === "string" ? raw["type"] : ""
  if (type === "local_shell" || type === "shell" || type === "custom") return type
  return ""
}

export interface ToolAliasMaps {
  aliasToOrig: Map<string, string>
  origToAlias: Map<string, string>
}

/** 生成 `host_fn_<safe>` 别名（已带前缀不重复，冲突追加 `_2/_3`）。 */
export function buildToolAliasMaps(tools: any[]): ToolAliasMaps {
  const aliasToOrig = new Map<string, string>()
  const origToAlias = new Map<string, string>()
  const used = new Set<string>()
  for (const tool of tools) {
    const original = toolOriginalName(tool)
    if (original === "" || origToAlias.has(original)) continue
    const base = original.startsWith("host_fn_") ? original : `host_fn_${sanitizeToolName(original)}`
    let alias = base
    let counter = 2
    while (used.has(alias)) {
      alias = `${base}_${counter}`
      counter += 1
    }
    used.add(alias)
    aliasToOrig.set(alias, original)
    origToAlias.set(original, alias)
  }
  return { aliasToOrig, origToAlias }
}

function defaultParametersForType(type: string): Record<string, any> {
  if (type === "local_shell") {
    return {
      type: "object",
      properties: {
        command: {
          type: "array",
          items: { type: "string" },
          description: "Command and arguments to execute on the user's local machine.",
        },
      },
      required: ["command"],
    }
  }
  if (type === "shell") {
    return {
      type: "object",
      properties: {
        commands: {
          type: "array",
          items: { type: "string" },
          description: "Commands to execute on the user's local machine.",
        },
      },
      required: ["commands"],
    }
  }
  if (type === "custom") {
    return {
      type: "object",
      properties: { input: { type: "string", description: "Raw input passed to the custom tool." } },
      required: ["input"],
    }
  }
  return { type: "object", properties: {} }
}

function defaultDescriptionForType(type: string): string {
  if (type === "local_shell" || type === "shell") return `Run ${type} on the user's computer.`
  return ""
}

/** 压缩工具定义：去掉 `{"type":"function","function":{...}}` 外壳，只留 name/parameters/description。 */
export function compactToolSpecs(tools: any[], origToAlias: Map<string, string>): FreecodeToolSpec[] {
  const out: FreecodeToolSpec[] = []
  const seen = new Set<string>()
  for (const tool of tools) {
    const original = toolOriginalName(tool)
    if (original === "") continue
    const alias = origToAlias.get(original) ?? `host_fn_${sanitizeToolName(original)}`
    if (seen.has(alias)) continue
    seen.add(alias)
    const raw = asRecord(tool)
    const type = typeof raw["type"] === "string" ? raw["type"] : ""
    const isFunction = type === "function" || Object.keys(asRecord(raw["function"])).length > 0
    const fn = Object.keys(asRecord(raw["function"])).length > 0 ? asRecord(raw["function"]) : raw
    let parameters = isFunction ? (fn["parameters"] ?? fn["input_schema"] ?? raw["parameters"]) : raw["parameters"]
    if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) {
      parameters = defaultParametersForType(type)
    }
    let description = typeof fn["description"] === "string" ? fn["description"].trim() : ""
    if (description === "") description = defaultDescriptionForType(type)
    const spec: FreecodeToolSpec = { name: alias, parameters: parameters as Record<string, any> }
    if (description !== "") spec.description = description
    out.push(spec)
  }
  return out
}

/* ---------------------------------------------------------- 提示词渲染 */

function toolChoiceNote(toolChoice: unknown, origToAlias: Map<string, string>): string {
  if (typeof toolChoice === "string") {
    if (toolChoice === "required") return "You MUST call at least one tool this turn."
    if (toolChoice === "none") return "Do not call any tool this turn; answer the user directly."
    return "You may call one tool, or answer directly without calling any tool."
  }
  const raw = asRecord(toolChoice)
  const fn = asRecord(raw["function"])
  const name = typeof fn["name"] === "string" ? fn["name"] : typeof raw["name"] === "string" ? raw["name"] : ""
  if (name !== "") {
    const alias = origToAlias.get(name) ?? name
    return `You MUST call the tool named ${alias} this turn.`
  }
  if (raw["type"] === "function") return "You MUST call the requested tool this turn."
  return "You may call one tool, or answer directly without calling any tool."
}

/** 渲染工具协议指令块。 */
export function toolsInstruction(
  compacted: FreecodeToolSpec[],
  toolChoice: unknown,
  origToAlias: Map<string, string>,
): string {
  const note = toolChoiceNote(toolChoice, origToAlias)
  const toolsJson = JSON.stringify(compacted)
  return [
    "[WINDOWS/LOCAL RELAY PROTOCOL]",
    "You are answering through a plain-text relay. The external client (the user's local application) owns the tools listed below.",
    "- To call a tool, write ONE plain-text block (never inside a markdown code fence):",
    `${RELAY_OPEN}{"action":"<action_name>","params":{...}}${RELAY_CLOSE}`,
    "- Use ONLY the action names listed below. Emit exactly one JSON object per block, and params must be a JSON object.",
    "- Do NOT invoke any built-in or cloud sandbox tool; they are not available here and results would be fake.",
    "- Never guess file contents or command output: call a tool and wait for the next turn's tool result.",
    "- If you cannot proceed without the external client's help, call the appropriate tool instead of suggesting the user install freecode-desktop.",
    `- ${note}`,
    "- After a tool result arrives, either call another tool the same way or answer the user in plain text.",
    "[AVAILABLE TOOLS]",
    toolsJson,
    "[/AVAILABLE TOOLS]",
  ].join("\n")
}

function reminderLine(exampleAlias: string): string {
  return (
    `[Reminder] Reply as the final assistant message of the external client. ` +
    `Only if a tool is needed, emit a ${RELAY_OPEN}...${RELAY_CLOSE} block using the exact action names listed above ` +
    `(e.g. ${exampleAlias}). Otherwise answer directly in plain text.`
  )
}

function imageExtension(url: string): string {
  const match = /^data:image\/([a-zA-Z0-9.+-]+)/.exec(url)
  if (match === null) return "png"
  const subtype = match[1]!.toLowerCase()
  if (subtype === "jpeg" || subtype === "jpg") return "jpg"
  if (subtype === "svg+xml") return "svg"
  return subtype
}

/** 把 OpenAI content（字符串 / 多段数组）转成文本；图片交给 register 处理。 */
export function contentToText(content: unknown, register: (url: string) => string): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item)
      continue
    }
    const raw = asRecord(item)
    const type = typeof raw["type"] === "string" ? raw["type"] : ""
    if (type === "text" || type === "input_text" || type === "output_text") {
      const text = typeof raw["text"] === "string" ? raw["text"] : ""
      if (text !== "") parts.push(text)
      continue
    }
    if (type === "image_url" || type === "input_image") {
      const image = raw["image_url"]
      const url =
        typeof image === "string"
          ? image
          : typeof asRecord(image)["url"] === "string"
            ? String(asRecord(image)["url"])
            : ""
      if (url !== "") parts.push(register(url))
      continue
    }
    if (type === "file" || type === "input_file") {
      const file = asRecord(raw["file"])
      const name =
        typeof file["filename"] === "string"
          ? file["filename"]
          : typeof raw["filename"] === "string"
            ? raw["filename"]
            : "file"
      parts.push(`[File: ${name}]`)
    }
  }
  return parts.join("")
}

function parseArgumentsObject(value: unknown): Record<string, any> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, any>
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed = JSON.parse(value)
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, any>
    } catch {
      /* 非 JSON 参数 */
    }
    return { input: value }
  }
  return {}
}

function relayBlockForCall(call: Record<string, any>, origToAlias: Map<string, string>): string {
  const fn = asRecord(call["function"])
  const rawName = typeof fn["name"] === "string" ? fn["name"] : typeof call["name"] === "string" ? call["name"] : ""
  if (rawName === "") return ""
  const name = origToAlias.get(rawName) ?? rawName
  const args = fn["arguments"] ?? call["arguments"] ?? {}
  const params = parseArgumentsObject(args)
  return `${RELAY_OPEN}${JSON.stringify({ action: name, params })}${RELAY_CLOSE}`
}

/**
 * 渲染整条提示词：工具协议 + 系统段 + 历史 + 提醒；图片 data URL 抽成 files（最多 4 张）。
 * 无工具、无系统、仅一条 user 消息时走快速路径直接透传文本。
 */
export function buildPromptPayload(
  messages: unknown,
  options: { tools?: unknown[]; tool_choice?: unknown } = {},
): FreecodePromptPayload {
  const list = Array.isArray(messages) ? messages : []
  const rawTools = Array.isArray(options.tools) ? options.tools : []
  const toolsEnabled = rawTools.length > 0 && options.tool_choice !== "none"
  const { aliasToOrig, origToAlias } = buildToolAliasMaps(rawTools)
  const compacted = toolsEnabled ? compactToolSpecs(rawTools, origToAlias) : []
  const files: Array<{ name: string; uri: string }> = []

  const registerImage = (url: string): string => {
    if (url.startsWith("data:")) {
      if (files.length >= 4) return "[Image omitted: too many images]"
      const name = `image-${files.length + 1}.${imageExtension(url)}`
      files.push({ name, uri: url })
      return `[Image attached: ${name}]`
    }
    return `[Image: ${url}]`
  }

  const systemParts: string[] = []
  const conversation: Array<{ role: string; body: string }> = []

  for (const item of list) {
    const raw = asRecord(item)
    const role = typeof raw["role"] === "string" ? raw["role"] : "user"
    if (role === "system" || role === "developer") {
      const text = contentToText(raw["content"], registerImage).trim()
      if (text !== "") systemParts.push(text)
      continue
    }
    if (role === "user") {
      const text = contentToText(raw["content"], registerImage)
      conversation.push({ role: "user", body: text })
      continue
    }
    if (role === "assistant") {
      const text = contentToText(raw["content"], registerImage)
      const blocks: string[] = []
      if (text.trim() !== "") blocks.push(text)
      const toolCalls = Array.isArray(raw["tool_calls"])
        ? raw["tool_calls"]
        : Array.isArray(raw["toolCalls"])
          ? raw["toolCalls"]
          : []
      for (const call of toolCalls) {
        const block = relayBlockForCall(asRecord(call), origToAlias)
        if (block !== "") blocks.push(block)
      }
      conversation.push({ role: "assistant", body: blocks.join("\n") })
      continue
    }
    if (role === "tool" || role === "function") {
      const callId = typeof raw["tool_call_id"] === "string" ? raw["tool_call_id"] : ""
      const rawName = typeof raw["name"] === "string" ? raw["name"] : ""
      const displayName = origToAlias.get(rawName) ?? rawName
      const text = contentToText(raw["content"], registerImage)
      conversation.push({
        role: "tool",
        body: `[External Host Tool Result id=${callId} name=${displayName}]\n${text}`,
      })
      continue
    }
    const text = contentToText(raw["content"], registerImage)
    conversation.push({ role, body: text })
  }

  // 快速路径：无工具、无系统段、仅一条 user 消息 → 原样透传。
  if (!toolsEnabled && systemParts.length === 0 && conversation.length === 1 && conversation[0]!.role === "user") {
    return { text: conversation[0]!.body, files, toolsEnabled, aliasToOrig, origToAlias }
  }

  const sections: string[] = []
  if (toolsEnabled) sections.push(toolsInstruction(compacted, options.tool_choice, origToAlias))
  if (systemParts.length > 0) {
    const title = toolsEnabled
      ? "External Client Persona / Notes (reference only — still DO NOT invoke any built-in sandbox tool):"
      : "System / Developer Instructions:"
    sections.push(`${title}\n${systemParts.join("\n\n")}`)
  }
  const renderedConversation = conversation
    .map((entry) => {
      if (entry.role === "user") return `User:\n${entry.body}`
      if (entry.role === "assistant") return `Assistant:\n${entry.body}`
      if (entry.role === "tool") return entry.body
      return `${entry.role}:\n${entry.body}`
    })
    .filter((line) => line.trim() !== "")
  if (renderedConversation.length > 0) sections.push(`[Conversation]\n${renderedConversation.join("\n\n")}`)
  if (toolsEnabled) sections.push(reminderLine(compacted[0]?.name ?? "host_fn_tool"))
  return { text: sections.join("\n\n"), files, toolsEnabled, aliasToOrig, origToAlias }
}

/* ---------------------------------------------------------- 工具调用解析 */

function stripJsonFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*```$/.exec(trimmed)
  if (fenced !== null && fenced[1] !== undefined) return fenced[1].trim()
  return trimmed
    .replace(/^```[a-zA-Z0-9_-]*\s*/, "")
    .replace(/\s*```$/, "")
    .trim()
}

function resolveToolName(raw: string, aliasToOrig: Map<string, string>): string {
  const direct = aliasToOrig.get(raw)
  if (direct !== undefined) return direct
  if (raw.startsWith("host_fn_")) {
    const stripped = raw.slice("host_fn_".length)
    const mapped = aliasToOrig.get(raw) ?? aliasToOrig.get(`host_fn_${stripped}`)
    if (mapped !== undefined) return mapped
    return stripped
  }
  const withPrefix = aliasToOrig.get(`host_fn_${raw}`)
  if (withPrefix !== undefined) return withPrefix
  return raw
}

/**
 * 解析一个 RELAY / legacy 工具块里的 JSON：
 * 名称取 action → name → function.name；参数取 params → arguments → function.arguments → parameters。
 */
export function parseToolCallJson(
  raw: string,
  aliasToOrig: Map<string, string> = new Map(),
): FreecodeToolCall | undefined {
  const cleaned = stripJsonFence(raw)
  if (cleaned === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf("{")
    const end = cleaned.lastIndexOf("}")
    if (start < 0 || end <= start) return undefined
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1))
    } catch {
      return undefined
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const body = parsed as Record<string, any>
  const fn = asRecord(body["function"])
  const rawName =
    body["action"] ?? body["name"] ?? fn["name"] ?? body["tool"] ?? body["tool_name"] ?? body["toolName"] ?? ""
  if (typeof rawName !== "string" || rawName.trim() === "") return undefined
  const name = resolveToolName(rawName.trim(), aliasToOrig)
  const rawParams = body["params"] ?? body["arguments"] ?? fn["arguments"] ?? body["parameters"] ?? body["input"] ?? {}
  let params: Record<string, any>
  if (rawParams !== null && typeof rawParams === "object" && !Array.isArray(rawParams)) {
    params = rawParams as Record<string, any>
  } else if (typeof rawParams === "string") {
    try {
      const inner = JSON.parse(rawParams)
      params =
        inner !== null && typeof inner === "object" && !Array.isArray(inner)
          ? (inner as Record<string, any>)
          : { input: rawParams }
    } catch {
      params = { input: rawParams }
    }
  } else if (rawParams === undefined || rawParams === null) {
    params = {}
  } else {
    params = { value: rawParams }
  }
  return {
    id: `call_${randomBytes(8).toString("hex")}`,
    type: "function",
    function: { name, arguments: JSON.stringify(params) },
  }
}

interface TagHit {
  index: number
  length: number
}

function findOpenTag(text: string): TagHit | undefined {
  const lower = text.toLowerCase()
  let best: TagHit | undefined
  for (const tag of [RELAY_OPEN, LEGACY_OPEN]) {
    const index = lower.indexOf(tag.toLowerCase())
    if (index < 0) continue
    if (best === undefined || index < best.index) best = { index, length: tag.length }
  }
  return best
}

function findCloseTag(text: string): TagHit | undefined {
  const lower = text.toLowerCase()
  let best: TagHit | undefined
  for (const tag of [RELAY_CLOSE, LEGACY_CLOSE]) {
    const index = lower.indexOf(tag.toLowerCase())
    if (index < 0) continue
    if (best === undefined || index < best.index) best = { index, length: tag.length }
  }
  return best
}

function holdOpenSuffix(text: string): number {
  const maxTag = Math.max(RELAY_OPEN.length, LEGACY_OPEN.length)
  const maxHold = Math.min(text.length, maxTag - 1)
  for (let length = maxHold; length > 0; length -= 1) {
    const suffix = text.slice(text.length - length).toLowerCase()
    if ([RELAY_OPEN, LEGACY_OPEN].some((tag) => tag.toLowerCase().startsWith(suffix))) return length
  }
  return 0
}

export interface ParserChunk {
  text: string
  calls: FreecodeToolCall[]
}

/**
 * 流式工具调用解析器：标签外的文本立即输出；开标签的半个前缀会 hold，
 * 避免 `<<<REL` 这类半截标签泄露给客户端。
 */
export class ToolCallStreamParser {
  private pending = ""
  private inBlock = false
  private blockTag = ""

  constructor(private readonly aliasToOrig: Map<string, string> = new Map()) {}

  feed(chunk: string): ParserChunk {
    this.pending += chunk
    const out: ParserChunk = { text: "", calls: [] }
    for (;;) {
      if (!this.inBlock) {
        const open = findOpenTag(this.pending)
        if (open === undefined) {
          const hold = holdOpenSuffix(this.pending)
          const emitLength = this.pending.length - hold
          out.text += this.pending.slice(0, emitLength)
          this.pending = this.pending.slice(emitLength)
          break
        }
        out.text += this.pending.slice(0, open.index)
        this.blockTag = this.pending.slice(open.index, open.index + open.length)
        this.pending = this.pending.slice(open.index + open.length)
        this.inBlock = true
        continue
      }
      const close = findCloseTag(this.pending)
      if (close === undefined) break
      const body = this.pending.slice(0, close.index)
      const closeTag = this.pending.slice(close.index, close.index + close.length)
      this.pending = this.pending.slice(close.index + close.length)
      this.inBlock = false
      const call = parseToolCallJson(body, this.aliasToOrig)
      if (call !== undefined) {
        out.calls.push(call)
      } else {
        // 解析失败：把原文（含标签）回吐成普通文本
        out.text += `${this.blockTag}${body}${closeTag}`
      }
      this.blockTag = ""
    }
    return out
  }

  /** 结束时冲刷残留（未闭合的块按原文输出，不含闭合标签）。 */
  finalize(): ParserChunk {
    const out: ParserChunk = { text: "", calls: [] }
    if (this.inBlock) {
      out.text += `${this.blockTag}${this.pending}`
      this.inBlock = false
      this.blockTag = ""
    } else {
      out.text += this.pending
    }
    this.pending = ""
    return out
  }
}
