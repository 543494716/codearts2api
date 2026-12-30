/**
 * Anthropic Messages API 兼容层（/v1/messages 与 /v1/messages/count_tokens）。
 *
 * 把 Anthropic 请求（system / content blocks / tools / tool_choice / thinking）
 * 转成与本渠道内部一致的 OpenAI Chat Completions 请求，复用同一套对话管线
 * （realtime 流式、native tools 桥接、轮询兜底），再把结果按 Anthropic SSE /
 * JSON 协议写回。参考 capy2api `internal/server/anthropic.go`。
 */
import type { ServerResponse } from "node:http"

import { asRecord, str } from "./protocol.ts"
import type { CapyMessageResult, ChatStreamSink, OpenAiToolCall, OpenAiUsage } from "./chat.ts"

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : []
}

/** Anthropic content blocks → 纯文本（用于 tool_result 等需要字符串的字段）。 */
function blocksText(content: unknown): string {
  if (typeof content === "string") return content
  const parts: string[] = []
  for (const block of asArray(content)) {
    const rec = asRecord(block)
    if (str(rec["type"]) === "text") parts.push(str(rec["text"]))
  }
  return parts.join("\n")
}

function systemText(system: unknown): string {
  if (typeof system === "string") return system
  if (Array.isArray(system)) return blocksText(system)
  return ""
}

/** Anthropic `tool_result.content` 可为 string 或 content blocks。 */
function toolResultContent(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      const rec = asRecord(block)
      if (str(rec["type"]) === "text") parts.push(str(rec["text"]))
    }
    return parts.join("\n")
  }
  if (content === null || content === undefined) return ""
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

interface ConvertedMessage {
  role: string
  content?: any
  tool_calls?: any[]
  tool_call_id?: string
}

/** 把单条 Anthropic 消息转成若干条 OpenAI 风格消息（tool_result → tool 消息）。 */
function convertMessage(message: Record<string, any>): ConvertedMessage[] {
  const role = str(message["role"]) === "assistant" ? "assistant" : "user"
  const content = message["content"]
  if (typeof content === "string") return [{ role, content }]
  if (!Array.isArray(content)) {
    const rec = asRecord(content)
    if (str(rec["type"]) === "text") return [{ role, content: str(rec["text"]) }]
    return []
  }
  if (role === "assistant") {
    const texts: string[] = []
    const toolCalls: any[] = []
    for (const block of content) {
      const rec = asRecord(block)
      const type = str(rec["type"])
      if (type === "text") texts.push(str(rec["text"]))
      else if (type === "tool_use" || type === "server_tool_use") {
        const id = str(rec["id"]) || `toolu_${Math.random().toString(36).slice(2, 12)}`
        const name = str(rec["name"])
        let args = ""
        try {
          args = JSON.stringify(rec["input"] ?? {})
        } catch {
          args = "{}"
        }
        toolCalls.push({ id, type: "function", function: { name, arguments: args } })
      }
    }
    const out: ConvertedMessage = { role: "assistant" }
    if (texts.length > 0) out.content = texts.join("")
    else out.content = toolCalls.length > 0 ? null : ""
    if (toolCalls.length > 0) out.tool_calls = toolCalls
    return [out]
  }
  // user：tool_result 拆成独立 tool 消息（必须紧跟在 assistant tool_calls 之后）。
  const out: ConvertedMessage[] = []
  const rest: any[] = []
  for (const block of content) {
    const rec = asRecord(block)
    const type = str(rec["type"])
    if (type === "tool_result") {
      const toolUseId = str(rec["tool_use_id"]) || str(rec["toolUseId"])
      let text = toolResultContent(rec["content"])
      if (rec["is_error"] === true && text === "") text = "error"
      out.push({ role: "tool", tool_call_id: toolUseId, content: text })
    } else if (type === "text") {
      rest.push({ type: "text", text: str(rec["text"]) })
    } else if (type === "image") {
      const source = asRecord(rec["source"])
      const sourceType = str(source["type"]).toLowerCase()
      const mediaType = str(source["media_type"]) || "image/png"
      if (sourceType === "url" && str(source["url"]) !== "") {
        rest.push({
          type: "image_url",
          image_url: { url: str(source["url"]) },
          media_type: mediaType,
          filename: str(rec["filename"]) || str(source["filename"]),
        })
      } else if (sourceType === "file" && str(source["file_id"]) !== "") {
        rest.push({
          type: "image_url",
          image_url: { url: `file_id:${str(source["file_id"])}` },
          media_type: mediaType,
        })
      } else {
        const data = str(source["data"])
        if (data !== "") {
          rest.push({
            type: "image_url",
            image_url: { url: `data:${mediaType};base64,${data}` },
            media_type: mediaType,
            filename: str(rec["filename"]) || str(source["filename"]),
          })
        }
      }
    } else if (type === "document") {
      const source = asRecord(rec["source"])
      const sourceType = str(source["type"]).toLowerCase()
      const title = str(rec["title"]) || str(rec["filename"]) || str(source["filename"])
      const mediaType = str(source["media_type"]) || str(rec["media_type"]) || "application/pdf"
      if (sourceType === "text" && str(source["data"]) !== "") {
        const text = str(source["data"])
        rest.push({ type: "text", text: title !== "" ? `Document (${title}):\n${text}` : `Document:\n${text}` })
      } else if (sourceType === "content" && Array.isArray(source["content"])) {
        const parts: string[] = []
        for (const sub of source["content"]) {
          const subRec = asRecord(sub)
          if (str(subRec["type"]) === "text" && str(subRec["text"]) !== "") parts.push(str(subRec["text"]))
        }
        if (parts.length > 0) {
          const text = parts.join("\n")
          rest.push({ type: "text", text: title !== "" ? `Document (${title}):\n${text}` : `Document:\n${text}` })
        }
      } else if (sourceType === "url" && str(source["url"]) !== "") {
        rest.push({ type: "file", url: str(source["url"]), media_type: mediaType, filename: title })
      } else if (sourceType === "file" && str(source["file_id"]) !== "") {
        rest.push({ type: "file", url: `file_id:${str(source["file_id"])}`, media_type: mediaType, filename: title })
      } else {
        const data = str(source["data"])
        if (data !== "") {
          rest.push({ type: "file", url: `data:${mediaType};base64,${data}`, media_type: mediaType, filename: title })
        }
      }
    }
  }
  if (rest.length > 0) {
    const textOnly = rest.every((block) => block.type === "text")
    if (textOnly) {
      out.push({ role: "user", content: rest.map((block) => block.text).join("\n") })
    } else {
      out.push({ role: "user", content: rest })
    }
  }
  return out
}

/** Anthropic 请求 → 内部 OpenAI Chat Completions 风格请求体。 */
export function anthropicToOpenAi(body: unknown): Record<string, any> {
  const input = asRecord(body)
  const messages: ConvertedMessage[] = []
  const system = systemText(input["system"])
  if (system !== "") messages.push({ role: "system", content: system })
  for (const message of asArray(input["messages"])) {
    const rec = asRecord(message)
    if (Object.keys(rec).length === 0) continue
    messages.push(...convertMessage(rec))
  }
  const out: Record<string, any> = {
    model: str(input["model"]),
    messages,
    stream: input["stream"] === true,
  }
  // tools：Anthropic input_schema → OpenAI parameters
  const tools = asArray(input["tools"]).flatMap((tool) => {
    const rec = asRecord(tool)
    const name = str(rec["name"])
    if (name === "") return []
    return [
      {
        type: "function",
        function: {
          name,
          description: str(rec["description"]),
          parameters: asRecord(rec["input_schema"]) ?? { type: "object", properties: {} },
        },
      },
    ]
  })
  if (tools.length > 0) out["tools"] = tools
  // tool_choice
  const choice = asRecord(input["tool_choice"])
  const choiceType = str(choice["type"])
  if (choiceType === "any") {
    out["tool_choice"] = "required"
  } else if (choiceType === "none") {
    out["tool_choice"] = "none"
  } else if (choiceType === "tool") {
    const name = str(choice["name"])
    if (name !== "") out["tool_choice"] = { type: "function", function: { name } }
  } else if (choiceType === "auto") {
    out["tool_choice"] = "auto"
  }
  if (choiceType !== "auto" && tools.length > 1) out["parallel_tool_calls"] = choiceType !== "tool"
  // thinking：budget_tokens → 思考强度
  const thinking = asRecord(input["thinking"])
  const effortIn = str(input["reasoning_effort"])
  if (effortIn !== "") {
    out["reasoning_effort"] = effortIn
  } else if (str(thinking["type"]) === "enabled") {
    const budget = Number(thinking["budget_tokens"])
    if (Number.isFinite(budget) && budget > 0) {
      out["reasoning_effort"] = budget <= 4096 ? "low" : budget <= 12000 ? "medium" : "high"
    }
  }
  // capy 扩展字段透传（tools_mode / client_tools）
  if (input["tools_mode"] !== undefined) out["tools_mode"] = input["tools_mode"]
  if (input["client_tools"] !== undefined) out["client_tools"] = input["client_tools"]
  // stream_options 由调用方在写入时决定（Anthropic SSE 不需要 include_usage）
  return out
}

/** 粗略 token 估算（4 字符 ≈ 1 token），用于 /v1/messages/count_tokens。 */
export function estimateAnthropicInputTokens(body: unknown): number {
  const input = asRecord(body)
  let chars = systemText(input["system"]).length
  for (const message of asArray(input["messages"])) {
    chars += JSON.stringify(message ?? "").length
  }
  for (const tool of asArray(input["tools"])) {
    chars += JSON.stringify(tool ?? "").length
  }
  return Math.max(1, Math.ceil(chars / 4))
}

function stopReasonOf(finishReason: CapyMessageResult["finishReason"]): string {
  switch (finishReason) {
    case "tool_calls":
      return "tool_use"
    case "length":
      return "max_tokens"
    default:
      return "end_turn"
  }
}

function usageTokens(usage?: OpenAiUsage): { input_tokens: number; output_tokens: number } {
  return {
    input_tokens: usage?.prompt_tokens ?? 0,
    output_tokens: usage?.completion_tokens ?? 0,
  }
}

function parseArgs(args: string): any {
  try {
    return JSON.parse(args || "{}")
  } catch {
    return {}
  }
}

/** 非流式 Anthropic Messages 响应。 */
export function sendAnthropicMessage(res: ServerResponse, result: CapyMessageResult, model: string, id: string): void {
  if (res.writableEnded) return
  const content: any[] = []
  if (result.reasoning !== "") content.push({ type: "thinking", thinking: result.reasoning })
  if (result.text !== "") content.push({ type: "text", text: result.text })
  for (const call of result.toolCalls) {
    content.push({
      type: "tool_use",
      id: call.id,
      name: call.function.name,
      input: parseArgs(call.function.arguments),
    })
  }
  const payload = {
    id,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReasonOf(result.finishReason),
    stop_sequence: null,
    usage: usageTokens(result.usage),
  }
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(payload))
}

/** Anthropic SSE 流式写出器（message_start / content_block_* / message_delta / message_stop）。 */
export class AnthropicChatStream implements ChatStreamSink {
  private startedFlag = false
  private ended = false
  private closed = false
  private heartbeat: NodeJS.Timeout | undefined
  private nextIndex = 0
  private blockIndex = -1
  private blockType = ""
  private textBlockIndex = -1
  private thinkingBlockIndex = -1

  constructor(
    private readonly res: ServerResponse,
    private readonly options: { id: string; model: string },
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

  private get writable(): boolean {
    return !this.ended && !this.closed && !this.res.writableEnded
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
  }

  private event(name: string, data: Record<string, any>): void {
    if (!this.writable) return
    try {
      this.res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    } catch {
      this.closed = true
      this.stopHeartbeat()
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
    this.event("message_start", {
      type: "message_start",
      message: {
        id: this.options.id,
        type: "message",
        role: "assistant",
        model: this.options.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
    this.heartbeat = setInterval(() => {
      if (!this.writable) {
        this.stopHeartbeat()
        return
      }
      this.event("ping", { type: "ping" })
    }, 10_000)
    this.heartbeat.unref?.()
  }

  private closeBlock(): void {
    if (this.blockIndex < 0) return
    this.event("content_block_stop", { type: "content_block_stop", index: this.blockIndex })
    this.blockIndex = -1
    this.blockType = ""
  }

  private openBlock(type: "thinking" | "text" | "tool_use", startContent: Record<string, any>): number {
    this.closeBlock()
    this.blockIndex = this.nextIndex++
    this.blockType = type
    this.event("content_block_start", {
      type: "content_block_start",
      index: this.blockIndex,
      content_block: startContent,
    })
    return this.blockIndex
  }

  private delta(delta: Record<string, any>): void {
    if (this.blockIndex < 0) return
    this.event("content_block_delta", { type: "content_block_delta", index: this.blockIndex, delta })
  }

  emitReasoning(text: string): void {
    if (text === "" || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    if (this.blockType !== "thinking") {
      this.thinkingBlockIndex = this.openBlock("thinking", { type: "thinking", thinking: "" })
    } else if (this.thinkingBlockIndex < 0) {
      this.thinkingBlockIndex = this.blockIndex
    }
    this.delta({ type: "thinking_delta", thinking: text })
  }

  emitContent(text: string): void {
    if (text === "" || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    if (this.blockType !== "text") {
      this.textBlockIndex = this.openBlock("text", { type: "text", text: "" })
    } else if (this.textBlockIndex < 0) {
      this.textBlockIndex = this.blockIndex
    }
    this.delta({ type: "text_delta", text })
  }

  emitToolCalls(calls: OpenAiToolCall[]): void {
    if (calls.length === 0 || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    for (const call of calls) {
      this.openBlock("tool_use", {
        type: "tool_use",
        id: call.id,
        name: call.function.name,
        input: {},
      })
      this.delta({ type: "input_json_delta", partial_json: call.function.arguments || "{}" })
      this.closeBlock()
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
    this.closeBlock()
    this.event("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReasonOf(finishReason), stop_sequence: null },
      usage: usageTokens(usage),
    })
    this.event("message_stop", { type: "message_stop" })
    this.ended = true
    this.stopHeartbeat()
    try {
      this.res.end()
    } catch {
      /* 客户端已断开 */
    }
  }

  fail(message: string, code?: string): void {
    if (this.ended) return
    this.ended = true
    this.stopHeartbeat()
    if (!this.startedFlag) return
    if (this.closed || this.res.writableEnded) return
    this.event("error", {
      type: "error",
      error: { type: code || "api_error", message },
    })
    try {
      this.res.end()
    } catch {
      /* 忽略 */
    }
  }
}
