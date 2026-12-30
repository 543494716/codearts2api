/**
 * Capy 对话协议整形：
 * - OpenAI messages → Capy 提示词 transcript（fresh jam 走全量 / 暖会话只发新增输入）；
 * - `tools` 提示词级 JSON envelope 桥接（`capy_tool_call` / `capy_tool_calls`）与校验；
 * - reasoning_effort → Capy `reasoningMode` 映射；
 * - OpenAI Chat Completions 响应输出（流式 / 非流式、usage、tool_calls）。
 */
import { createHash } from "node:crypto"
import type { ServerResponse } from "node:http"

import { CapyError, asRecord, str, type CapyToolsMode } from "./protocol.ts"
import { attachmentOnlyPrompt, attachmentSummary, messageAttachments } from "./media.ts"

/* ---------------------------------------------------------- 消息 → 文本 */

/** 提取消息正文文本（只取 text/input_text 块；图片与文件附件走媒体管线）。 */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part)
        continue
      }
      if (part === null || typeof part !== "object") continue
      const item = part as Record<string, any>
      const type = String(item["type"] ?? "")
      if ((type === "text" || type === "input_text") && typeof item["text"] === "string") parts.push(item["text"])
    }
    return parts.join("")
  }
  return ""
}

function toolCallsText(toolCalls: unknown): string {
  if (!Array.isArray(toolCalls)) return ""
  const lines: string[] = []
  for (const call of toolCalls) {
    const fn = asRecord(asRecord(call)["function"])
    const name = str(fn["name"])
    if (name === "") continue
    const args = fn["arguments"]
    const argText = typeof args === "string" ? args : JSON.stringify(args ?? {})
    lines.push(`Assistant called tool ${name}(${argText})`)
  }
  return lines.join("\n\n")
}

/** 渲染单条消息为参考项目一致的带标签段落。 */
function formatMessage(message: Record<string, any>, _index: number): string {
  const role = str(message["role"]).toLowerCase()
  let content = messageText(message["content"])
  const attachments = messageAttachments(message)
  if (content.trim() === "" && attachments.length > 0) content = attachmentSummary(attachments)
  if (role === "assistant") {
    const calls = toolCallsText(message["tool_calls"])
    const body = content.trim()
    if (body !== "" && calls !== "") return `Assistant: ${body}\n\n${calls}`
    if (body !== "") return `Assistant: ${body}`
    return calls
  }
  if (role === "tool") {
    const name = str(message["name"])
    const callId = str(message["tool_call_id"])
    let label = "Tool result"
    if (name !== "") label += ` (${name})`
    if (callId !== "") label += ` [${callId}]`
    return `${label}: ${content}`
  }
  if (role === "user") return content.trim() === "" ? "" : `User: ${content}`
  return content.trim() === "" ? "" : `${role || "message"}: ${content}`
}

export interface TranscriptParts {
  /** system / developer 文本 + 附加指令（工具桥接等）。 */
  system: string
  /** 非 system 消息拼接后的对话正文。 */
  conversation: string
  /** 新开线程时发送的完整提示词。 */
  combined: string
}

export function buildTranscript(messages: unknown, directive = ""): TranscriptParts {
  const list = Array.isArray(messages) ? (messages as Record<string, any>[]) : []
  const systemParts: string[] = []
  const lines: string[] = []
  list.forEach((message, index) => {
    if (message === null || typeof message !== "object") return
    const role = str(message["role"]).toLowerCase()
    if (role === "system" || role === "developer") {
      const text = messageText(message["content"])
      if (text.trim() !== "") systemParts.push(text.trim())
      return
    }
    const line = formatMessage(message, index)
    if (line.trim() !== "") lines.push(line.trim())
  })
  if (directive.trim() !== "") systemParts.push(directive.trim())
  const system = systemParts.join("\n\n")
  const conversation = lines.join("\n\n")
  const combined = [system, conversation].filter((part) => part !== "").join("\n\n")
  return { system, conversation, combined }
}

/**
 * 对齐参考 `checkedTranscript`：system/指令与最新一轮输入固定保留，
 * 超限时只丢弃最早的完整历史块；若必保内容仍超限则报错而不是静默截断 system。
 */
export function buildTranscriptForLimit(messages: unknown, directive: string, limit: number): TranscriptParts {
  const list = Array.isArray(messages) ? (messages as Record<string, any>[]) : []
  const systemParts: string[] = []
  const history: string[] = []
  let required = 0
  list.forEach((message, index) => {
    if (message === null || typeof message !== "object") return
    const role = str(message["role"]).toLowerCase()
    if (role === "system" || role === "developer") {
      const text = messageText(message["content"])
      if (text.trim() !== "") systemParts.push(text.trim())
      return
    }
    if (role === "user" || role === "assistant") required = history.length
    const block = formatMessage(message, index)
    if (block.trim() !== "") history.push(block.trim())
  })
  if (directive.trim() !== "") systemParts.push(directive.trim())
  const system = systemParts.join("\n\n")
  if (limit <= 0 || Buffer.byteLength(system, "utf8") > limit) {
    throw new CapyError(
      `mandatory instructions and latest input exceed upstream.max_prompt_chars (${limit} bytes); shorten input or tools`,
      400,
      "prompt_overflow",
    )
  }
  if (history.length === 0) return { system, conversation: "", combined: system }
  const head = system === "" ? "" : `${system}\n\n`
  let budget = limit - Buffer.byteLength(head, "utf8")
  let idx = history.length
  const blockBytes = (block: string): number => Buffer.byteLength(block, "utf8") + 2
  while (idx > 0) {
    const size = blockBytes(history[idx - 1]!)
    if (size > budget) break
    idx--
    budget -= size
  }
  if (idx > required || idx === history.length) {
    throw new CapyError(
      `mandatory instructions and latest input exceed upstream.max_prompt_chars (${limit} bytes); shorten input or tools`,
      400,
      "prompt_overflow",
    )
  }
  const marker = "…(earlier conversation history truncated)\n\n"
  const markerBytes = Buffer.byteLength(marker, "utf8")
  let prefix = head
  if (idx > 0) {
    while (budget < markerBytes && idx < required) {
      budget += blockBytes(history[idx]!)
      idx++
    }
    if (budget >= markerBytes) prefix += marker
  }
  const conversation = history.slice(idx).join("\n\n")
  const combined = prefix + conversation
  return { system, conversation, combined }
}

/** 取最后一条 user 消息的纯文本（不含附件摘要）。 */
function lastUserText(list: Record<string, any>[]): string {
  for (let i = list.length - 1; i >= 0; i--) {
    if (str(list[i]?.["role"]).toLowerCase() === "user") return messageText(list[i]!["content"])
  }
  return ""
}

/** 最后一条 user 之后的 tool 结果段落（OpenAI 工具循环续轮用）。 */
function trailingToolResults(list: Record<string, any>[]): string {
  let lastUser = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (str(list[i]?.["role"]).toLowerCase() === "user") {
      lastUser = i
      break
    }
  }
  const parts: string[] = []
  for (let i = lastUser + 1; i < list.length; i++) {
    const message = list[i]!
    if (str(message["role"]).toLowerCase() !== "tool") continue
    let body = messageText(message["content"]).trim()
    if (body === "") {
      const atts = messageAttachments(message)
      if (atts.length > 0) body = attachmentSummary(atts)
    }
    if (body === "") continue
    let label = str(message["name"])
    if (label === "") label = str(message["tool_call_id"])
    if (label === "") label = "tool"
    parts.push(`Tool result (${label}):\n${body}`)
  }
  if (parts.length === 0) return ""
  return `${parts.join("\n\n")}\n\nContinue the task: call another tool with the JSON envelope if needed, or give the final answer in plain text.`
}

/**
 * 暖会话续轮：只发最新输入。若最后一条 user 之后有 tool 结果，只发 tool 结果
 * （并附继续指令）；否则发最后一条 user 文本；纯附件输入回退为附件提示词。
 */
export function latestInput(messages: unknown): string {
  const list = Array.isArray(messages) ? (messages as Record<string, any>[]) : []
  const toolResult = trailingToolResults(list)
  if (toolResult !== "") return toolResult
  const last = lastUserText(list).trim()
  if (last !== "") return last
  return attachmentOnlyPrompt(messages)
}

export function messagesDigest(messages: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(Array.isArray(messages) ? messages : []))
    .digest("hex")
}

export function threadTitle(messages: unknown): string {
  const list = Array.isArray(messages) ? (messages as Record<string, any>[]) : []
  for (const message of list) {
    if (str(message?.["role"]).toLowerCase() !== "user") continue
    const text = messageText(message?.["content"]).replace(/\s+/g, " ").trim()
    if (text !== "") return text.slice(0, 60)
  }
  return "Capy Chat"
}

/* ---------------------------------------------------------- 工具桥接 */

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, any>
}

export type ToolChoiceMode = "" | "auto" | "none" | "required" | "named"

export interface ToolPolicy {
  mode: ToolChoiceMode
  name: string
  parallel: boolean
}

export function parseToolSpecs(raw: unknown): ToolSpec[] {
  if (!Array.isArray(raw)) return []
  const specs: ToolSpec[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const entry = asRecord(item)
    const fn = asRecord(entry["function"])
    const type = str(entry["type"]) || "function"
    if (type !== "function") continue
    const name = str(fn["name"])
    if (name === "" || seen.has(name)) continue
    seen.add(name)
    specs.push({
      name,
      description: str(fn["description"]),
      parameters: asRecord(fn["parameters"] ?? fn["input_schema"]),
    })
  }
  return specs.sort((a, b) => a.name.localeCompare(b.name))
}

export function parseToolPolicy(toolChoice: unknown, parallelToolCalls: unknown): ToolPolicy {
  const policy: ToolPolicy = { mode: "", name: "", parallel: true }
  if (parallelToolCalls === false) policy.parallel = false
  if (typeof toolChoice === "string") {
    const value = toolChoice.trim().toLowerCase()
    if (value === "none" || value === "required" || value === "auto") policy.mode = value
  } else {
    const obj = asRecord(toolChoice)
    const fn = asRecord(obj["function"])
    const name = str(fn["name"]) || str(obj["name"])
    if (str(obj["type"]) === "function" && name !== "") {
      policy.mode = "named"
      policy.name = name
    }
  }
  return policy
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const record = value as Record<string, any>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`
}

export function toolBridgeDirective(specs: ToolSpec[], policy: ToolPolicy, mode: CapyToolsMode = "envelope"): string {
  if (mode === "native") return nativeToolCatalogDirective(specs)
  const lines: string[] = []
  lines.push(
    'Deliver your reply by calling the message_user tool with state "final" and the full reply in its text field. ' +
      "The user only sees message_user calls; ordinary text is not delivered to the user. " +
      "Do not call any other built-in device tools, run commands, or read or write files.",
  )
  lines.push(
    "To call a client tool, put ONLY a single JSON object in the message_user text field, in this exact shape, with no markdown fence and no prose around it:",
  )
  lines.push('{"capy_tool_call":{"name":"<tool_name>","arguments":{...}}}')
  if (policy.parallel) {
    lines.push(
      'If more than one tool call is needed, put {"capy_tool_calls":[{"name":"...","arguments":{...}}]} in the message_user text field.',
    )
  }
  lines.push("Rules:")
  lines.push("- name must be exactly one of the listed tools")
  lines.push("- arguments must be a JSON object matching that tool's parameter schema")
  lines.push("- do not invent tools or parameters")
  if (policy.mode === "required")
    lines.push("- you MUST call at least one tool on this turn; do not answer in plain text")
  else if (policy.mode === "named") {
    lines.push(
      `- you MUST call the tool "${policy.name}" on this turn; do not call any other tool and do not answer in plain text`,
    )
  } else if (policy.mode !== "none") {
    lines.push("- if no tool is needed, answer normally in plain text without the JSON envelope")
  }
  if (!policy.parallel) lines.push("- call at most one tool per turn; do not use capy_tool_calls")
  lines.push("")
  lines.push("Client tools:")
  for (const spec of specs) {
    const desc = spec.description || "(no description)"
    lines.push(`- ${spec.name}: ${desc}`)
    lines.push(`  parameters (JSON Schema): ${canonicalJson(spec.parameters)}`)
  }
  return lines.join("\n").trim()
}

/** 本轮工具策略约束（追加到最近一条 user 输入后面）。 */
export function toolTurnConstraint(policy: ToolPolicy, mode: CapyToolsMode = "envelope"): string {
  if (mode === "native") return nativeToolTurnConstraint(policy)
  return envelopeTurnConstraint(policy)
}

function envelopeTurnConstraint(policy: ToolPolicy): string {
  if (policy.mode === "" || policy.mode === "auto") {
    return policy.parallel ? "" : "Tool policy for this turn: call at most one tool; do not use capy_tool_calls."
  }
  if (policy.mode === "none") {
    return "Tool policy for this turn: do NOT call any tool; answer normally in plain text without the JSON envelope."
  }
  if (policy.mode === "required") {
    let msg =
      "Tool policy for this turn: you MUST call at least one tool using the JSON envelope; do not answer in plain text."
    if (!policy.parallel) msg += " Call exactly one tool this turn; do not use capy_tool_calls."
    return msg
  }
  let msg = `Tool policy for this turn: you MUST call the tool "${policy.name}" using the JSON envelope; do not call any other tool and do not answer in plain text.`
  if (!policy.parallel) msg += " Call exactly one tool this turn; do not use capy_tool_calls."
  return msg
}

export interface OpenAiToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

export interface ToolEnvelopeResult {
  matched: boolean
  calls: OpenAiToolCall[]
  error: string
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim()
  const match = /^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/.exec(trimmed)
  return match ? match[1]!.trim() : trimmed
}

function balancedObjectAt(text: string, start: number): { object: string; end: number } | null {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return { object: text.slice(start, i + 1), end: i + 1 }
    }
  }
  return null
}

function hasEnvelopeKey(text: string): boolean {
  return (
    text.includes("capy_tool_call") ||
    text.includes("capy_tool_calls") ||
    text.includes('"tool_calls"') ||
    text.includes('"function_call"')
  )
}

function extractEnvelopeObject(text: string): string {
  for (let pos = 0; pos < text.length; pos++) {
    if (text[pos] !== "{") continue
    const found = balancedObjectAt(text, pos)
    if (found !== null) {
      if (hasEnvelopeKey(found.object)) return found.object
      pos = found.end - 1
    }
  }
  return ""
}

function normalizeArguments(raw: unknown): { ok: boolean; value: string; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: "{}", error: "" }
  let value: unknown = raw
  if (typeof value === "string") {
    const inner = value.trim() === "" ? "{}" : value.trim()
    try {
      value = JSON.parse(inner)
    } catch {
      return { ok: false, value: "", error: "arguments string is not valid JSON" }
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, value: "", error: "arguments must be a JSON object" }
  }
  return { ok: true, value: JSON.stringify(value), error: "" }
}

function typeMatches(schemaType: string, value: unknown): boolean {
  switch (schemaType) {
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
    case "boolean":
      return typeof value === "boolean"
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value)
    case "array":
      return Array.isArray(value)
    case "null":
      return value === null
    default:
      return true
  }
}

/** 递归校验单个值；返回空串表示通过。 */
function validateSchemaValue(schema: Record<string, any>, value: unknown, path: string): string {
  const expected = schema["type"]
  if (typeof expected === "string" && expected !== "" && !typeMatches(expected, value)) {
    return `${path} must be of type ${expected}`
  }
  if (Array.isArray(expected) && expected.length > 0) {
    const ok = expected.some((item) => typeof item === "string" && typeMatches(item, value))
    if (!ok) return `${path} must be of type ${expected.join(" | ")}`
  }
  if (Array.isArray(schema["enum"]) && !(schema["enum"] as unknown[]).includes(value)) {
    return `${path} must be one of the allowed enum values`
  }
  if (Object.prototype.hasOwnProperty.call(schema, "const") && value !== schema["const"]) {
    return `${path} must equal the required const value`
  }
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      return `${path} must be >= ${schema["minimum"]}`
    }
    if (typeof value === "number" && typeof schema["maximum"] === "number" && value > schema["maximum"]) {
      return `${path} must be <= ${schema["maximum"]}`
    }
    return ""
  }
  if (Array.isArray(value)) {
    const items = asRecord(schema["items"])
    if (Object.keys(items).length > 0) {
      for (let i = 0; i < value.length; i++) {
        const error = validateSchemaValue(items, value[i], `${path}[${i}]`)
        if (error !== "") return error
      }
    }
    return ""
  }
  const record = value as Record<string, any>
  const required = Array.isArray(schema["required"]) ? (schema["required"] as unknown[]).map(String) : []
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
      return `missing required field "${key}"`
    }
  }
  const properties = asRecord(schema["properties"])
  for (const [key, child] of Object.entries(record)) {
    const prop = asRecord(properties[key])
    if (
      Object.keys(properties).length > 0 &&
      Object.keys(prop).length === 0 &&
      schema["additionalProperties"] === false
    ) {
      return `unexpected field "${key}"`
    }
    if (Object.keys(prop).length > 0) {
      const nested = validateSchemaValue(prop, child, `field "${key}"`)
      if (nested !== "") return nested
    }
  }
  return ""
}

/** 校验工具参数：required、基础 JSON 类型、enum、additionalProperties=false，递归校验嵌套对象/数组。 */
export function validateToolArguments(schema: Record<string, any>, args: Record<string, any>): string {
  const required = Array.isArray(schema["required"]) ? (schema["required"] as unknown[]).map(String) : []
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) return `missing required field "${key}"`
  }
  const properties = asRecord(schema["properties"])
  for (const [key, value] of Object.entries(args)) {
    const prop = asRecord(properties[key])
    if (
      Object.keys(properties).length > 0 &&
      Object.keys(prop).length === 0 &&
      schema["additionalProperties"] === false
    ) {
      return `unexpected field "${key}"`
    }
    const error = validateSchemaValue(prop, value, `field "${key}"`)
    if (error !== "") return error
  }
  return ""
}

function newToolCallId(): string {
  return `call_${createHash("sha256").update(`${Date.now()}-${Math.random()}`).digest("hex").slice(0, 24)}`
}

/** 解析并校验 `capy_tool_call(s)` JSON envelope。 */
export function parseToolEnvelope(text: string, specs: ToolSpec[], policy: ToolPolicy): ToolEnvelopeResult {
  const byName = new Map(specs.map((spec) => [spec.name, spec]))
  const body = stripCodeFence(text)
  if (!hasEnvelopeKey(body)) return { matched: false, calls: [], error: "" }
  const extracted = extractEnvelopeObject(body)
  let candidate = body
  if (extracted !== "") candidate = extracted
  else if (!body.trimStart().startsWith("{")) return { matched: false, calls: [], error: "" }

  let obj: Record<string, any>
  try {
    obj = JSON.parse(candidate)
  } catch (error) {
    return { matched: true, calls: [], error: `reply is not a valid JSON object: ${(error as Error).message}` }
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return { matched: true, calls: [], error: "reply is not a valid JSON object" }
  }
  let rawCalls: unknown[]
  if (Object.prototype.hasOwnProperty.call(obj, "capy_tool_calls")) {
    if (!Array.isArray(obj["capy_tool_calls"])) {
      return { matched: true, calls: [], error: "capy_tool_calls must be an array of {name, arguments}" }
    }
    rawCalls = obj["capy_tool_calls"]
  } else if (Object.prototype.hasOwnProperty.call(obj, "capy_tool_call")) {
    rawCalls = [obj["capy_tool_call"]]
  } else if (Object.prototype.hasOwnProperty.call(obj, "tool_calls")) {
    if (!Array.isArray(obj["tool_calls"])) {
      return { matched: true, calls: [], error: "tool_calls must be an array of tool calls" }
    }
    rawCalls = obj["tool_calls"]
  } else if (Object.prototype.hasOwnProperty.call(obj, "function_call")) {
    rawCalls = [obj["function_call"]]
  } else {
    return { matched: true, calls: [], error: "JSON object does not contain capy_tool_call" }
  }
  if (rawCalls.length === 0) return { matched: true, calls: [], error: "tool call list is empty" }

  const calls: OpenAiToolCall[] = []
  for (let index = 0; index < rawCalls.length; index++) {
    const raw = asRecord(rawCalls[index])
    const fn = asRecord(raw["function"])
    const name = str(raw["name"]) || str(fn["name"])
    const rawArgs = raw["arguments"] !== undefined ? raw["arguments"] : fn["arguments"]
    if (name === "") return { matched: true, calls: [], error: `tool call #${index + 1} has no name` }
    const spec = byName.get(name)
    if (spec === undefined) {
      return {
        matched: true,
        calls: [],
        error: `unknown tool "${name}"; allowed: ${[...byName.keys()].join(", ") || "(none)"}`,
      }
    }
    const normalized = normalizeArguments(rawArgs)
    if (!normalized.ok) return { matched: true, calls: [], error: `tool "${name}": ${normalized.error}` }
    const argsObj = JSON.parse(normalized.value) as Record<string, any>
    const invalid = validateToolArguments(spec.parameters, argsObj)
    if (invalid !== "") return { matched: true, calls: [], error: `tool "${name}": ${invalid}` }
    calls.push({ id: newToolCallId(), type: "function", function: { name, arguments: normalized.value } })
  }
  if (!policy.parallel && calls.length > 1) {
    return { matched: true, calls: [], error: "parallel tool calls are disabled by parallel_tool_calls=false" }
  }
  if (policy.mode === "named") {
    for (const call of calls) {
      if (call.function.name !== policy.name) {
        return {
          matched: true,
          calls: [],
          error: `tool_choice requires tool "${policy.name}", got "${call.function.name}"`,
        }
      }
    }
  }
  return { matched: true, calls, error: "" }
}

/** 工具调用 envelope 无效时反馈给模型（同一 jam 再发一轮）。 */
export function toolCorrectionPrompt(
  specs: ToolSpec[],
  policy: ToolPolicy,
  reason: string,
  mode: CapyToolsMode = "envelope",
): string {
  const lines: string[] = []
  lines.push(`Your previous reply's tool call was invalid: ${reason}`)
  if (mode === "native") {
    lines.push(
      "Call the intended client tool again using your native tool-calling interface with valid JSON arguments.",
    )
  }
  lines.push(
    "Reply again with ONLY a single JSON object in the message_user text field, in this exact shape, with no markdown fence and no prose around it:",
  )
  lines.push('{"capy_tool_call":{"name":"<tool_name>","arguments":{...}}}')
  if (policy.parallel) {
    lines.push('For multiple calls use {"capy_tool_calls":[{"name":"...","arguments":{...}}]}.')
  }
  lines.push("Allowed tools:")
  for (const spec of specs) {
    lines.push(`- ${spec.name}: ${spec.description || "(no description)"}`)
    lines.push(`  parameters (JSON Schema): ${canonicalJson(spec.parameters)}`)
  }
  const constraint = toolTurnConstraint(policy, mode)
  if (constraint !== "") lines.push(constraint)
  return lines.join("\n")
}

/* ---------------------------------------------------------- 原生工具桥接（tools_mode=native） */

interface NativeToolShape {
  properties: Record<string, any>
  required: string[]
}

const NATIVE_RESERVED_TOOLS = new Set([
  "message_user",
  "end_turn",
  "update_plan",
  "update_todo_list",
  "request_user_input",
])

function nativeToolFamily(name: string): string {
  const n = name.trim().toLowerCase()
  if (n === "") return ""
  const hit = (...parts: string[]): boolean => parts.some((part) => n.includes(part))
  if (hit("bash", "shell", "powershell", "exec", "command", "terminal", "script")) return "command"
  if (hit("read", "view", "cat")) return "read"
  if (hit("edit", "replace", "patch")) return "edit"
  if (hit("write", "create", "save")) return "write"
  if (hit("grep", "search", "find")) return "search"
  if (hit("glob", "list", "ls")) return "list"
  return ""
}

const NATIVE_ARG_ALIASES: Record<string, string[]> = {
  cmd: ["command"],
  command: ["cmd"],
  script: ["command", "cmd"],
  input: ["command", "cmd"],
  path: ["file_path", "filepath", "filename"],
  file_path: ["path", "filepath", "file"],
  file: ["file_path", "path"],
  filepath: ["file_path", "path"],
  old_string: ["old_str", "oldText", "old_text"],
  new_string: ["new_str", "newText", "new_text"],
}

function toolShapeOf(spec: ToolSpec): NativeToolShape {
  const props = asRecord(spec.parameters["properties"])
  const requiredRaw = spec.parameters["required"]
  return {
    properties: props,
    required: Array.isArray(requiredRaw) ? requiredRaw.map(String) : [],
  }
}

/** 把 native tool_use 输入归一化到声明工具的 schema（别名键、单字符串参数、必填校验）。 */
function normalizeNativeArgs(spec: ToolSpec, rawInput: unknown): string | null {
  const shape = toolShapeOf(spec)
  let input: unknown = rawInput
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (trimmed === "") input = {}
    else {
      try {
        input = JSON.parse(trimmed)
      } catch {
        // 裸字符串：绑定到唯一必填参数或 command/cmd/input/query
        input = trimmed
      }
    }
  }
  const obj: Record<string, any> = {}
  if (input === null || input === undefined) {
    /* 空对象 */
  } else if (typeof input === "object" && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input as Record<string, any>)) obj[key] = value
  } else if (typeof input === "string") {
    let target = ""
    if (shape.required.length === 1) target = shape.required[0]!
    else {
      for (const candidate of ["command", "cmd", "input", "query"]) {
        if (Object.prototype.hasOwnProperty.call(shape.properties, candidate)) {
          target = candidate
          break
        }
      }
    }
    if (target === "") return null
    obj[target] = input
  } else {
    return null
  }
  for (const key of Object.keys(obj)) {
    if (Object.prototype.hasOwnProperty.call(shape.properties, key)) continue
    const aliases = NATIVE_ARG_ALIASES[key.toLowerCase()] ?? []
    for (const alias of aliases) {
      if (!Object.prototype.hasOwnProperty.call(shape.properties, alias)) continue
      if (Object.prototype.hasOwnProperty.call(obj, alias)) continue
      obj[alias] = obj[key]
      delete obj[key]
      break
    }
  }
  for (const key of shape.required) {
    const value = obj[key]
    if (value === undefined || value === null) return null
    if (typeof value === "string" && value.trim() === "") return null
  }
  const invalid = validateToolArguments(spec.parameters, obj)
  if (invalid !== "") return null
  return JSON.stringify(obj)
}

/**
 * 把模型的原生 tool_use 块映射到客户端声明的 tools 目录（port 自 capy2api native_tools.go）。
 * 名字精确匹配 → 大小写匹配 → 工具族匹配（bash/shell→command，read/view→read，edit/replace→edit…）。
 */
export class NativeToolResolver {
  private readonly byName = new Map<string, ToolSpec>()
  private readonly byLower = new Map<string, ToolSpec>()
  private readonly byFamily = new Map<string, ToolSpec[]>()

  constructor(private readonly specs: ToolSpec[]) {
    for (const spec of specs) {
      const name = spec.name.trim()
      if (name === "") continue
      this.byName.set(name, spec)
      this.byLower.set(name.toLowerCase(), spec)
      const family = nativeToolFamily(name)
      if (family !== "") {
        const list = this.byFamily.get(family) ?? []
        list.push(spec)
        this.byFamily.set(family, list)
      }
    }
  }

  private lookup(name: string): ToolSpec | undefined {
    const exact = this.byName.get(name)
    if (exact !== undefined) return exact
    const lower = this.byLower.get(name.toLowerCase())
    if (lower !== undefined) return lower
    const family = nativeToolFamily(name)
    if (family === "") return undefined
    const candidates = this.byFamily.get(family) ?? []
    if (candidates.length === 0) return undefined
    if (candidates.length === 1) return candidates[0]
    const nativeLower = name.toLowerCase()
    const matched = candidates.filter((spec) => {
      const sn = spec.name.toLowerCase()
      return sn.includes(nativeLower) || nativeLower.includes(sn)
    })
    return matched.length === 1 ? matched[0] : undefined
  }

  /** 解析一个原生调用；无法映射/参数非法时返回 null（Capy 内部工具保持不可见）。 */
  resolve(name: string, input: unknown): OpenAiToolCall | null {
    const clean = name.trim()
    if (clean === "" || NATIVE_RESERVED_TOOLS.has(clean.toLowerCase())) return null
    const spec = this.lookup(clean)
    if (spec === undefined) return null
    const args = normalizeNativeArgs(spec, input)
    if (args === null) return null
    return { id: newToolCallId(), type: "function", function: { name: spec.name, arguments: args } }
  }
}

/** 把已解析的原生调用渲染成与 envelope 同构的文本（交给 ToolGate 统一产出标准 tool_calls）。 */
export function nativeCallsEnvelope(calls: OpenAiToolCall[]): string {
  const items = calls.map((call) => {
    let args: any = {}
    try {
      args = JSON.parse(call.function.arguments)
    } catch {
      args = {}
    }
    return { name: call.function.name, arguments: args }
  })
  const payload = items.length === 1 ? { capy_tool_call: items[0] } : { capy_tool_calls: items }
  return JSON.stringify(payload)
}

function nativeToolCatalogDirective(specs: ToolSpec[]): string {
  const lines: string[] = []
  lines.push(
    "To call one of the client tools listed below, use your native tool-calling interface with the tool name and a JSON argument object matching its schema. " +
      "Do not call built-in device tools that are not listed below, run commands, or read or write files on your own.",
  )
  lines.push(
    'If you need no tool, deliver the final answer by calling the message_user tool with state "final" and the full answer in its text field. ' +
      "The user only sees message_user calls; ordinary text is not delivered to the user.",
  )
  lines.push(
    "If native tool calling is unavailable, fall back to replying with ONLY a single JSON object in the message_user text field, with no markdown fence and no prose around it:",
  )
  lines.push('{"capy_tool_call":{"name":"<tool_name>","arguments":{...}}}')
  lines.push("Rules:")
  lines.push("- name must be exactly one of the listed tools")
  lines.push("- arguments must be a JSON object matching that tool's parameter schema")
  lines.push("- do not invent tools or parameters")
  lines.push("- obey any tool policy stated at the end of the user's turn")
  lines.push("")
  lines.push("Client tools:")
  for (const spec of specs) {
    const desc = spec.description || "(no description)"
    lines.push(`- ${spec.name}: ${desc}`)
    lines.push(`  parameters (JSON Schema): ${canonicalJson(spec.parameters)}`)
  }
  return lines.join("\n").trim()
}

function nativeToolTurnConstraint(policy: ToolPolicy): string {
  if (policy.mode === "" || policy.mode === "auto") {
    return policy.parallel ? "" : "Tool policy for this turn: call at most one client tool this turn."
  }
  if (policy.mode === "none") {
    return "Tool policy for this turn: do NOT call any client tool; answer normally in plain text without a tool call."
  }
  if (policy.mode === "required") {
    let msg =
      "Tool policy for this turn: you MUST call at least one of the client tools via your native tool-calling interface; do not answer in plain text."
    if (!policy.parallel) msg += " Call exactly one client tool this turn."
    return msg
  }
  let msg = `Tool policy for this turn: you MUST call the client tool "${policy.name}" via your native tool-calling interface; do not call any other tool and do not answer in plain text.`
  if (!policy.parallel) msg += " Call exactly one client tool this turn."
  return msg
}

/* ---------------------------------------------------------- ToolGate（流式工具缓冲） */

const TOOL_CALL_SENTINEL = "capy_tool_call"
const TOOL_CALLS_SENTINEL = "capy_tool_calls"

/**
 * 流式输出时的工具闸门（port 自 capy2api toolcall.go）：
 * - 只缓冲「仍可能是工具 envelope」的前缀（以 { 或 ``` 开头）；普通文本首块立即放行，不增加延迟；
 * - tool_choice=required/named 时全程缓冲，避免在确认工具调用前把普通文本泄漏给客户端；
 * - finish() 统一产出 tool_calls 或普通文本，返回错误信息表示无效工具调用（交给纠正重试）。
 */
export class ToolGate {
  private buf = ""
  private decided = false
  toolCalls = 0

  constructor(
    private readonly specs: ToolSpec[],
    private readonly policy: ToolPolicy,
    private readonly emitText: (text: string) => void,
    private readonly emitTools: (calls: OpenAiToolCall[]) => void = () => undefined,
  ) {}

  private forced(): boolean {
    return this.policy.mode === "required" || this.policy.mode === "named"
  }

  write(chunk: string): void {
    if (chunk === "" || this.decided) {
      if (chunk !== "" && this.decided) this.emitText(chunk)
      return
    }
    if (this.forced()) {
      this.buf += chunk
      return
    }
    this.buf += chunk
    if (toolCallPrefixState(this.buf) === 2) {
      this.decided = true
      const text = this.buf
      this.buf = ""
      this.emitText(text)
    }
  }

  /** 是否还有未决的缓冲文本。 */
  pending(): boolean {
    return !this.decided && this.buf !== ""
  }

  /** 已决定的普通文本已全部放行（工具调用后不再泄漏缓冲文本）。 */
  reset(): void {
    this.buf = ""
  }

  /**
   * 结算缓冲文本：
   * - 有效 envelope → 产出 tool_calls；
   * - tool_choice 强制但无有效工具调用 → 返回错误（invalid tool call）；
   * - 显式 marker 的非法 envelope（matched && error）→ 返回错误；
   * - 其他情况 → 作为普通文本放行。
   */
  finish(): { error: string; calls: OpenAiToolCall[]; matched: boolean } {
    if (this.decided) return { error: "", calls: [], matched: false }
    if (this.forced()) {
      const text = this.buf
      this.buf = ""
      this.decided = true
      if (text.trim() === "") {
        return {
          error:
            this.policy.mode === "named"
              ? `tool_choice requires tool "${this.policy.name}", but the model returned no tool call`
              : "tool_choice requires a tool call, but the model returned no tool call",
          calls: [],
          matched: false,
        }
      }
      const parsed = parseToolEnvelope(text, this.specs, this.policy)
      if (parsed.matched && parsed.error === "") {
        this.toolCalls = parsed.calls.length
        this.emitTools(parsed.calls)
        return { error: "", calls: parsed.calls, matched: true }
      }
      if (parsed.matched && parsed.error !== "") {
        return { error: parsed.error, calls: [], matched: true }
      }
      return {
        error:
          this.policy.mode === "named"
            ? `tool_choice requires tool "${this.policy.name}", but the model answered in plain text`
            : "tool_choice requires a tool call, but the model answered in plain text",
        calls: [],
        matched: false,
      }
    }
    const text = this.buf
    this.buf = ""
    if (text.trim() === "") {
      this.decided = true
      if (text !== "") this.emitText(text)
      return { error: "", calls: [], matched: false }
    }
    const parsed = parseToolEnvelope(text, this.specs, this.policy)
    if (parsed.matched) {
      this.decided = true
      if (parsed.error !== "") return { error: parsed.error, calls: [], matched: true }
      this.toolCalls = parsed.calls.length
      this.emitTools(parsed.calls)
      return { error: "", calls: parsed.calls, matched: true }
    }
    this.decided = true
    this.emitText(text)
    return { error: "", calls: [], matched: false }
  }
}

/**
 * 把累计的 assistant 前缀分类（port 自 capy2api toolCallPrefixState）：
 * 0 = 仅空白（继续等）；1 = 仍可能是工具 JSON envelope（继续缓冲）；2 = 明确普通文本（立即放行）。
 */
export function toolCallPrefixState(input: string): number {
  let t = input.replace(/^[ \t\r\n]+/, "")
  if (t === "") return 0
  if (t.startsWith("```")) {
    const nl = t.indexOf("\n")
    if (nl < 0) return 1
    let rest = t.slice(nl + 1).trim()
    if (rest.startsWith("json")) rest = rest.slice(4).trim()
    else if (rest.startsWith("JSON")) rest = rest.slice(4).trim()
    t = rest
    if (t === "") return 1
  }
  if (t[0] !== "{") return 2
  const rest = t.slice(1).replace(/^[ \t\r\n]+/, "")
  if (rest === "") return 1
  if (rest[0] !== '"') return 2
  const key = rest.slice(1)
  for (const candidate of [TOOL_CALL_SENTINEL, TOOL_CALLS_SENTINEL, "tool_calls", "function_call"]) {
    if (candidate.startsWith(key)) return 1
    if (key.startsWith(candidate)) {
      if (key.length === candidate.length || key[candidate.length] === '"') return 1
    }
  }
  return 2
}

/* ---------------------------------------------------------- 思考档位映射 */

/** OpenAI reasoning_effort → Capy `reasoningMode`（按参考实现映射）。 */
export function mapReasoningMode(modelId: string, effort: unknown): string {
  const hint = str(effort).toLowerCase()
  if (hint === "") return ""
  if (!["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(hint)) return ""
  if (modelId === "particle/particle-1") {
    if (hint === "xhigh" || hint === "max" || hint === "high") return "high"
    if (hint === "low" || hint === "medium") return hint
    return "low"
  }
  if (modelId === "deepseek/deepseek-v4.1-flash-ads" || modelId === "zai/glm-5.3-flash-ads") {
    if (hint === "xhigh" || hint === "max") return "max"
    if (hint === "medium" || hint === "high") return "high"
    return "low"
  }
  return hint === "xhigh" ? "max" : hint === "none" || hint === "minimal" ? "low" : hint
}

export function reasoningEffortOf(body: Record<string, any>): string {
  const direct = str(body["reasoning_effort"])
  if (direct !== "") return direct
  const nested = asRecord(body["reasoning"])
  return str(nested["effort"])
}

/* ---------------------------------------------------------- 响应输出 */

export interface OpenAiUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  prompt_tokens_details?: { cached_tokens: number }
  completion_tokens_details?: { reasoning_tokens: number }
}

export function toOpenAiUsage(tokens: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  reasoningTokens?: number
}): OpenAiUsage {
  const prompt = Math.max(0, Math.floor(tokens.inputTokens || 0))
  const completion = Math.max(0, Math.floor(tokens.outputTokens || 0))
  const usage: OpenAiUsage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  }
  if ((tokens.cacheReadTokens ?? 0) > 0)
    usage.prompt_tokens_details = { cached_tokens: Math.floor(tokens.cacheReadTokens ?? 0) }
  if ((tokens.reasoningTokens ?? 0) > 0) {
    usage.completion_tokens_details = { reasoning_tokens: Math.floor(tokens.reasoningTokens ?? 0) }
  }
  return usage
}

export interface CapyMessageResult {
  text: string
  reasoning: string
  toolCalls: OpenAiToolCall[]
  finishReason: "stop" | "tool_calls" | "length"
  usage?: OpenAiUsage
}

/** 把最终结果按 OpenAI Chat Completions 协议写给客户端（流式 / 非流式）。 */
export function sendCapyChat(
  res: ServerResponse,
  options: { id: string; model: string; stream: boolean; includeUsage: boolean; result: CapyMessageResult },
): void {
  const { id, model, stream, includeUsage, result } = options
  const created = Math.floor(Date.now() / 1000)
  const message: Record<string, any> = {
    role: "assistant",
    content: result.text !== "" ? result.text : result.toolCalls.length > 0 ? null : "",
  }
  if (result.reasoning !== "") message["reasoning_content"] = result.reasoning
  if (result.toolCalls.length > 0) {
    message["tool_calls"] = result.toolCalls
  }
  if (!stream) {
    if (res.headersSent || res.writableEnded) return
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
    res.end(
      JSON.stringify({
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message, finish_reason: result.finishReason }],
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      }),
    )
    return
  }
  if (res.headersSent || res.writableEnded) return
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  const chunk = (delta: Record<string, any>, finish: string | null, usage?: OpenAiUsage): void => {
    const payload: Record<string, any> = {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }
    if (usage !== undefined) payload["usage"] = usage
    res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  chunk({ role: "assistant", content: "" }, null)
  if (result.reasoning !== "") chunk({ reasoning_content: result.reasoning }, null)
  if (result.text !== "") chunk({ content: result.text }, null)
  if (result.toolCalls.length > 0) {
    for (let i = 0; i < result.toolCalls.length; i++) {
      const call = result.toolCalls[i]!
      chunk(
        {
          tool_calls: [
            {
              index: i,
              id: call.id,
              type: "function",
              function: { name: call.function.name, arguments: call.function.arguments },
            },
          ],
        },
        null,
      )
    }
  }
  chunk({}, result.finishReason, includeUsage && result.usage !== undefined ? result.usage : undefined)
  res.write("data: [DONE]\n\n")
  res.end()
}

/** 流内错误（已写出 SSE 头之后使用）。 */
export function writeSseError(res: ServerResponse, message: string, code = "upstream_error"): void {
  if (res.writableEnded) return
  if (!res.headersSent) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
  }
  res.write(`data: ${JSON.stringify({ error: { message, type: "upstream_error", code } })}\n\n`)
  res.write("data: [DONE]\n\n")
  res.end()
}

/** 通用流式写出器契约：OpenAI Chat Completions 与 Anthropic Messages 两种 SSE 方言共用。 */
export interface ChatStreamSink {
  readonly started: boolean
  emitReasoning(text: string): void
  emitContent(text: string): void
  emitToolCalls(calls: OpenAiToolCall[]): void
  finish(finishReason: CapyMessageResult["finishReason"], usage?: OpenAiUsage): void
  fail(message: string, code?: string): void
}

/**
 * OpenAI Chat Completions 真流式写出器：在收到首个 realtime delta 前不写响应头，
 * 这样连接/订阅阶段失败时调用方还能换下一个账号或回退为 JSON 错误；
 * 一旦开始流式，支持 reasoning_content / content / tool_calls 增量与 SSE 心跳注释。
 */
export class OpenAiChatStream implements ChatStreamSink {
  private startedFlag = false
  private ended = false
  private emitted = false
  private closed = false
  private heartbeat: NodeJS.Timeout | undefined
  private readonly created = Math.floor(Date.now() / 1000)

  constructor(
    private readonly res: ServerResponse,
    private readonly options: { id: string; model: string; includeUsage: boolean },
  ) {
    if (typeof this.res.once === "function") {
      this.res.once("close", () => {
        if (!this.res.writableEnded) this.closed = true
        this.stopHeartbeat()
      })
    }
  }

  get started(): boolean {
    return this.startedFlag
  }

  get hasEmitted(): boolean {
    return this.emitted
  }

  private get writable(): boolean {
    return !this.ended && !this.closed && !this.res.writableEnded
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
  }

  private ensureStarted(): void {
    if (this.startedFlag || this.closed || this.res.writableEnded) return
    this.startedFlag = true
    this.res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
    this.writeChunk({ role: "assistant", content: "" }, null)
    this.heartbeat = setInterval(() => {
      if (!this.writable) {
        this.stopHeartbeat()
        return
      }
      try {
        this.res.write(": keep-alive\n\n")
      } catch {
        this.stopHeartbeat()
      }
    }, 10_000)
    this.heartbeat.unref?.()
  }

  private writeChunk(delta: Record<string, any>, finish: string | null, usage?: OpenAiUsage): void {
    if (!this.writable) return
    const payload: Record<string, any> = {
      id: this.options.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.options.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }
    if (usage !== undefined) payload["usage"] = usage
    try {
      this.res.write(`data: ${JSON.stringify(payload)}\n\n`)
    } catch {
      this.closed = true
      this.stopHeartbeat()
    }
  }

  emitReasoning(text: string): void {
    if (text === "" || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    this.emitted = true
    this.writeChunk({ reasoning_content: text }, null)
  }

  emitContent(text: string): void {
    if (text === "" || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    this.emitted = true
    this.writeChunk({ content: text }, null)
  }

  emitToolCalls(calls: OpenAiToolCall[]): void {
    if (calls.length === 0 || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    this.emitted = true
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!
      this.writeChunk(
        {
          tool_calls: [
            {
              index: i,
              id: call.id,
              type: "function",
              function: { name: call.function.name, arguments: call.function.arguments },
            },
          ],
        },
        null,
      )
    }
  }

  finish(finishReason: CapyMessageResult["finishReason"], usage?: OpenAiUsage): void {
    if (this.ended) return
    this.ensureStarted()
    if (this.closed || this.res.writableEnded) {
      this.ended = true
      this.stopHeartbeat()
      return
    }
    this.writeChunk({}, finishReason, this.options.includeUsage && usage !== undefined ? usage : undefined)
    try {
      this.res.write("data: [DONE]\n\n")
      this.res.end()
    } catch {
      /* 客户端已断开 */
    }
    this.ended = true
    this.stopHeartbeat()
  }

  /** 失败处理：未开始流式时什么都不写（让调用方返回 JSON 错误/换号重试）；已开始则写 SSE error 帧。 */
  fail(message: string, code = "upstream_error"): void {
    if (this.ended) return
    this.ended = true
    this.stopHeartbeat()
    if (!this.startedFlag) return
    if (this.closed || this.res.writableEnded) return
    writeSseError(this.res, message, code)
  }
}
