/**
 * OpenAI Chat Completions ⇄ Responses 协议转换。
 *
 * 桌面端模型网关（`/model-gateway/v1/responses`）只认 OpenAI Responses 协议；
 * 这里移植自 Gyl1219/magpie-providers-hub 的 `astudioResponses*` 辅助函数，
 * 负责请求构造、非流式 JSON 转换与流式 SSE 翻译（chat.completion.chunk）。
 *
 * 映射约定：
 * - system/developer → `instructions`，不进 `input`
 * - assistant.tool_calls → `function_call` 条目；tool → `function_call_output`
 * - `max_tokens` / `max_completion_tokens` → `max_output_tokens`
 * - `reasoning_effort` → `reasoning.effort`
 * - 流式：`response.reasoning_summary_text.delta` → `reasoning_content`、
 *   `response.output_text.delta` → `content`、`function_call_arguments.*` → `tool_calls`、
 *   `response.completed` / `response.incomplete` → 末帧（usage + finish_reason）+ `[DONE]`
 */
import type { UsageShape } from "./engine.ts"

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** `builtin/<base64>` 是 acode 内部别名，发推理网关前必须剥成裸 slug。 */
export function bareSlugOf(slug: string): string {
  if (!slug.startsWith("builtin/")) return slug
  try {
    const encoded = slug.slice("builtin/".length).replace(/-/gu, "+").replace(/_/gu, "/")
    const decoded = Buffer.from(encoded, "base64").toString("utf8")
    if (decoded.length > 0 && !decoded.includes("\u0000") && !decoded.includes("/")) return decoded
  } catch {
    // 解不出就原样返回
  }
  return slug
}

function responsesText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  let out = ""
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part["type"] === "text" && typeof part["text"] === "string") out += part["text"]
  }
  return out
}

/** user 消息部件 → Responses 部件（图片走 input_image）。 */
function responsesUserParts(content: unknown): unknown[] {
  if (typeof content === "string") return content === "" ? [] : [{ type: "input_text", text: content }]
  if (!Array.isArray(content)) return []
  const parts: unknown[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part["type"] === "text" && typeof part["text"] === "string" && part["text"] !== "") {
      parts.push({ type: "input_text", text: part["text"] })
      continue
    }
    if (part["type"] === "image_url") {
      const image = part["image_url"]
      const url = typeof image === "string" ? image : isRecord(image) ? str(image["url"]) : ""
      if (url !== "") parts.push({ type: "input_image", image_url: url })
    }
  }
  return parts
}

export interface ResponsesInputItems {
  items: unknown[]
  instructions: string[]
}

/** chat 形状 messages → Responses `input[]` 条目 + `instructions`。 */
export function responsesInputItems(messages: unknown): ResponsesInputItems {
  const items: unknown[] = []
  const instructions: string[] = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isRecord(message)) continue
    const role = str(message["role"])
    if (role === "system" || role === "developer") {
      const text = responsesText(message["content"])
      if (text !== "") instructions.push(text)
      continue
    }
    if (role === "assistant") {
      const text = responsesText(message["content"])
      if (text !== "") items.push({ role: "assistant", content: [{ type: "output_text", text }] })
      const calls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : []
      for (const call of calls) {
        if (!isRecord(call)) continue
        const fn = isRecord(call["function"]) ? call["function"] : undefined
        const name = fn === undefined ? "" : str(fn["name"])
        if (name === "") continue // 空名字工具调用必须剔除
        items.push({
          type: "function_call",
          call_id: str(call["id"]),
          name,
          arguments: fn !== undefined && typeof fn["arguments"] === "string" ? fn["arguments"] : "",
        })
      }
      continue
    }
    if (role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: str(message["tool_call_id"]),
        output: responsesText(message["content"]),
      })
      continue
    }
    const parts = responsesUserParts(message["content"])
    if (parts.length > 0) items.push({ role: "user", content: parts })
  }
  return { items, instructions }
}

/** OpenAI chat tools → Responses 扁平 tools（`{type:'function', name, …}`，不嵌 function）。 */
export function flattenToolsForResponses(tools: unknown): unknown[] {
  const out: unknown[] = []
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!isRecord(tool)) continue
    const fn = isRecord(tool["function"]) ? tool["function"] : tool
    const name = str(fn["name"])
    if (name === "") continue
    const flat: JsonRecord = { type: "function", name }
    const description = str(fn["description"])
    if (description !== "") flat["description"] = description
    if (fn["parameters"] !== undefined) flat["parameters"] = fn["parameters"]
    if (typeof fn["strict"] === "boolean") flat["strict"] = fn["strict"]
    out.push(flat)
  }
  return out
}

function responsesToolChoice(value: unknown): unknown {
  if (typeof value === "string") {
    return value === "auto" || value === "none" || value === "required" ? value : undefined
  }
  if (!isRecord(value)) return undefined
  if (value["type"] === "function" && isRecord(value["function"])) {
    const name = str(value["function"]["name"])
    return name === "" ? undefined : { type: "function", name }
  }
  if (value["type"] === "function") {
    const name = str(value["name"])
    return name === "" ? undefined : { type: "function", name }
  }
  return undefined
}

/** 构造 `POST /model-gateway/v1/responses` 请求体。 */
export function buildResponsesRequest(body: unknown, model: string): JsonRecord {
  const source = isRecord(body) ? body : {}
  const { items, instructions } = responsesInputItems(source["messages"])
  const out: JsonRecord = {
    model: bareSlugOf(model),
    input: items,
    stream: source["stream"] === true,
  }
  if (instructions.length > 0) out["instructions"] = instructions.join("\n\n")
  const tools = flattenToolsForResponses(source["tools"])
  if (tools.length > 0) {
    out["tools"] = tools
    const toolChoice = responsesToolChoice(source["tool_choice"])
    if (toolChoice !== undefined) out["tool_choice"] = toolChoice
    if (typeof source["parallel_tool_calls"] === "boolean") {
      out["parallel_tool_calls"] = source["parallel_tool_calls"]
    }
  }
  if (typeof source["temperature"] === "number") out["temperature"] = source["temperature"]
  if (typeof source["top_p"] === "number") out["top_p"] = source["top_p"]
  const maxTokens =
    typeof source["max_completion_tokens"] === "number"
      ? source["max_completion_tokens"]
      : typeof source["max_tokens"] === "number"
        ? source["max_tokens"]
        : undefined
  if (maxTokens !== undefined) out["max_output_tokens"] = maxTokens
  if (Array.isArray(source["stop"]) && source["stop"].length > 0) out["stop"] = source["stop"]
  if (typeof source["reasoning_effort"] === "string" && source["reasoning_effort"] !== "") {
    out["reasoning"] = { effort: source["reasoning_effort"] }
  }
  if (typeof source["user"] === "string" && source["user"] !== "") out["user"] = source["user"]
  return out
}

/** Responses usage → OpenAI chat usage（cached/reasoning 细项按需带）。 */
export function responsesUsageToChat(rawUsage: unknown): JsonRecord | undefined {
  if (!isRecord(rawUsage)) return undefined
  const input = num(rawUsage["input_tokens"])
  const output = num(rawUsage["output_tokens"])
  const total = typeof rawUsage["total_tokens"] === "number" ? rawUsage["total_tokens"] : input + output
  const inputDetails = isRecord(rawUsage["input_tokens_details"]) ? rawUsage["input_tokens_details"] : undefined
  const outputDetails = isRecord(rawUsage["output_tokens_details"]) ? rawUsage["output_tokens_details"] : undefined
  const cached = inputDetails === undefined ? 0 : num(inputDetails["cached_tokens"])
  const reasoning = outputDetails === undefined ? 0 : num(outputDetails["reasoning_tokens"])
  const usage: JsonRecord = {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
  }
  if (cached > 0) usage["prompt_tokens_details"] = { cached_tokens: cached }
  if (reasoning > 0) usage["completion_tokens_details"] = { reasoning_tokens: reasoning }
  // 上游若带单数 `credit`（本次请求积分消耗）原样带回；不猜 credits/points 等余额别名。
  if (typeof rawUsage["credit"] === "number" && Number.isFinite(rawUsage["credit"]) && rawUsage["credit"] >= 0) {
    usage["credit"] = rawUsage["credit"]
  }
  return usage
}

/** Responses usage → 网关统计用 UsageShape。 */
export function usageShapeFromResponses(rawUsage: unknown): UsageShape {
  if (!isRecord(rawUsage)) return { prompt: 0, completion: 0, cached: 0, reasoning: 0 }
  const inputDetails = isRecord(rawUsage["input_tokens_details"]) ? rawUsage["input_tokens_details"] : {}
  const outputDetails = isRecord(rawUsage["output_tokens_details"]) ? rawUsage["output_tokens_details"] : {}
  return {
    prompt: num(rawUsage["input_tokens"]),
    completion: num(rawUsage["output_tokens"]),
    cached: num(inputDetails["cached_tokens"]),
    reasoning: num(outputDetails["reasoning_tokens"]),
  }
}

/** 非流式 Responses JSON → OpenAI `chat.completion`。 */
export function responsesJsonToChat(payload: unknown, model: string, fallbackId = "chatcmpl"): JsonRecord {
  const data = isRecord(payload) ? payload : {}
  const output = Array.isArray(data["output"]) ? data["output"] : []
  let content = ""
  let reasoningContent = ""
  const toolCalls: JsonRecord[] = []
  for (const item of output) {
    if (!isRecord(item)) continue
    if (item["type"] === "message") {
      const parts = Array.isArray(item["content"]) ? item["content"] : []
      for (const part of parts) {
        if (!isRecord(part)) continue
        if ((part["type"] === "output_text" || part["type"] === "text") && typeof part["text"] === "string") {
          content += part["text"]
        }
      }
    } else if (item["type"] === "reasoning") {
      const parts = [
        ...(Array.isArray(item["summary"]) ? item["summary"] : []),
        ...(Array.isArray(item["content"]) ? item["content"] : []),
      ]
      for (const part of parts) {
        if (!isRecord(part)) continue
        const text =
          typeof part["text"] === "string"
            ? part["text"]
            : typeof part["text"] === "object" && isRecord(part["text"])
              ? str(part["text"]["value"])
              : ""
        if (text !== "") reasoningContent += text
      }
    } else if (item["type"] === "function_call") {
      toolCalls.push({
        id: str(item["call_id"]) || str(item["id"]),
        type: "function",
        function: { name: str(item["name"]), arguments: str(item["arguments"]) },
      })
    }
  }
  const finishReason = toolCalls.length > 0 ? "tool_calls" : data["status"] === "incomplete" ? "length" : "stop"
  const message: JsonRecord = { role: "assistant", content }
  if (reasoningContent !== "") message["reasoning_content"] = reasoningContent
  if (toolCalls.length > 0) message["tool_calls"] = toolCalls
  const result: JsonRecord = {
    id: str(data["id"]) || `${fallbackId}-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: num(data["created_at"]) || Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  }
  const usage = responsesUsageToChat(data["usage"])
  if (usage !== undefined) result["usage"] = usage
  return result
}

export interface ResponsesStreamMeta {
  id: string
  created: number
  model: string
  includeUsage: boolean
}

export interface ResponsesEventResult {
  payloads: Array<JsonRecord | string>
  done: boolean
}

/** 把 Responses SSE 事件增量翻译成 chat.completion.chunk 帧。 */
export class ResponsesChatTranslator {
  private readonly toolSlots = new Map<number, number>()
  private readonly argsSent = new Map<number, number>()
  private toolCount = 0
  private sawToolCall = false
  private finished = false
  private readonly base: JsonRecord
  /** 最近一次收到的 Responses usage（供上层写日志）。 */
  usage: UsageShape | undefined

  constructor(private readonly meta: ResponsesStreamMeta) {
    this.base = {
      id: meta.id,
      object: "chat.completion.chunk",
      created: meta.created,
      model: meta.model,
    }
  }

  /** 首帧：assistant 角色声明。 */
  role(): JsonRecord {
    return this.chunk({ role: "assistant" })
  }

  private chunk(delta: JsonRecord, finishReason: string | null = null, usage?: JsonRecord): JsonRecord {
    const payload: JsonRecord = {
      ...this.base,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
    if (usage !== undefined) payload["usage"] = usage
    return payload
  }

  push(eventType: string, data: string): ResponsesEventResult {
    if (this.finished || data.trim() === "") return { payloads: [], done: this.finished }
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return { payloads: [], done: false }
    }
    if (!isRecord(parsed)) return { payloads: [], done: false }
    const event = typeof parsed["type"] === "string" && parsed["type"] !== "" ? parsed["type"] : eventType

    if (event === "error" || eventType === "error" || event === "response.failed") {
      this.finished = true
      const responseRecord = isRecord(parsed["response"]) ? parsed["response"] : undefined
      const error = (isRecord(parsed["error"]) ? parsed["error"] : undefined) ??
        (responseRecord !== undefined && isRecord(responseRecord["error"]) ? responseRecord["error"] : undefined) ?? {
          message: str(parsed["message"]) || "upstream response failed",
        }
      return { payloads: [{ error }, "[DONE]"], done: true }
    }

    if (event === "response.reasoning_summary_text.delta" || event === "response.reasoning_text.delta") {
      const delta = str(parsed["delta"])
      if (delta === "") return { payloads: [], done: false }
      return { payloads: [this.chunk({ reasoning_content: delta })], done: false }
    }

    if (event === "response.output_text.delta") {
      const delta = str(parsed["delta"])
      if (delta === "") return { payloads: [], done: false }
      return { payloads: [this.chunk({ content: delta })], done: false }
    }

    if (event === "response.output_item.added") {
      const item = isRecord(parsed["item"]) ? parsed["item"] : undefined
      if (item !== undefined && item["type"] === "function_call") {
        const outputIndex = typeof parsed["output_index"] === "number" ? parsed["output_index"] : 0
        const slot = this.toolCount++
        this.toolSlots.set(outputIndex, slot)
        this.argsSent.set(slot, 0)
        this.sawToolCall = true
        return {
          payloads: [
            this.chunk({
              tool_calls: [
                {
                  index: slot,
                  id: str(item["call_id"]) || str(item["id"]),
                  type: "function",
                  function: { name: str(item["name"]), arguments: "" },
                },
              ],
            }),
          ],
          done: false,
        }
      }
      return { payloads: [], done: false }
    }

    if (event === "response.function_call_arguments.delta") {
      const outputIndex = typeof parsed["output_index"] === "number" ? parsed["output_index"] : 0
      const slot = this.toolSlots.get(outputIndex) ?? 0
      const delta = str(parsed["delta"])
      if (delta === "") return { payloads: [], done: false }
      this.argsSent.set(slot, (this.argsSent.get(slot) ?? 0) + delta.length)
      return {
        payloads: [this.chunk({ tool_calls: [{ index: slot, function: { arguments: delta } }] })],
        done: false,
      }
    }

    if (event === "response.function_call_arguments.done") {
      const outputIndex = typeof parsed["output_index"] === "number" ? parsed["output_index"] : 0
      const slot = this.toolSlots.get(outputIndex) ?? 0
      const full = str(parsed["arguments"])
      const sent = this.argsSent.get(slot) ?? 0
      if (full.length > sent) {
        this.argsSent.set(slot, full.length)
        return {
          payloads: [this.chunk({ tool_calls: [{ index: slot, function: { arguments: full.slice(sent) } }] })],
          done: false,
        }
      }
      return { payloads: [], done: false }
    }

    if (event === "response.completed" || event === "response.incomplete") {
      this.finished = true
      const responseRecord = isRecord(parsed["response"]) ? parsed["response"] : {}
      const usageShape = usageShapeFromResponses(responseRecord["usage"])
      this.usage = usageShape
      const status = str(responseRecord["status"])
      const finishReason = this.sawToolCall
        ? "tool_calls"
        : event === "response.incomplete" || status === "incomplete"
          ? "length"
          : "stop"
      const usagePayload = this.meta.includeUsage ? responsesUsageToChat(responseRecord["usage"]) : undefined
      return { payloads: [this.chunk({}, finishReason, usagePayload), "[DONE]"], done: true }
    }

    return { payloads: [], done: false }
  }

  /** 上游流提前结束时补齐末帧，避免客户端一直等待。 */
  finish(): ResponsesEventResult {
    if (this.finished) return { payloads: [], done: true }
    this.finished = true
    return {
      payloads: [this.chunk({}, this.sawToolCall ? "tool_calls" : "stop"), "[DONE]"],
      done: true,
    }
  }
}
