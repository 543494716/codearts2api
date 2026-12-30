/**
 * OpenAI Responses API 兼容层（port 自参考项目 `internal/server/responses.go`）。
 *
 * `/v1/responses` 的语法与 Chat Completions 不同：输入是 message / function_call /
 * function_call_output 项列表，tools 是扁平函数定义，流式使用命名事件
 * （response.output_text.delta / response.function_call_arguments.delta / ...）。
 * 本模块负责请求转换（responses → 内部 Chat 请求）与响应/SSE 写出，共享同一条对话管线。
 */
import type { ServerResponse } from "node:http"

import { asRecord, str, truncateText } from "./protocol.ts"
import type { ChatStreamSink, OpenAiToolCall, OpenAiUsage } from "./chat.ts"
import type { CapyMessageResult } from "./chat.ts"
import { parseOpenAIContentParts, type ChatAttachment } from "./media.ts"

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : []
}

function compactJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Responses content（string / blocks）→ 文本 + 附件。 */
export function responsesContentParts(raw: unknown): { text: string; attachments: ChatAttachment[] } {
  if (raw === null || raw === undefined) return { text: "", attachments: [] }
  if (typeof raw === "string") return { text: raw, attachments: [] }
  if (Array.isArray(raw)) {
    const parts: string[] = []
    for (const block of raw) {
      if (typeof block === "string") {
        parts.push(block)
        continue
      }
      const rec = asRecord(block)
      const type = str(rec["type"]).toLowerCase()
      if (["input_text", "output_text", "text", "summary_text", ""].includes(type)) {
        const text = str(rec["text"])
        if (text !== "") parts.push(text)
      }
    }
    // 附件解析复用 OpenAI content parts（input_image / input_file / file / document / image_url）。
    const attachments = parseOpenAIContentParts(raw)
    return { text: parts.join("\n\n"), attachments }
  }
  const rec = asRecord(raw)
  if (str(rec["type"]).toLowerCase() === "text") return { text: str(rec["text"]), attachments: [] }
  return { text: compactJson(raw), attachments: [] }
}

function attachmentsToParts(attachments: ChatAttachment[]): any[] {
  return attachments.map((att) =>
    att.kind === "file"
      ? { type: "file", url: att.url, media_type: att.mediaType, filename: att.filename }
      : { type: "image_url", image_url: { url: att.url }, media_type: att.mediaType, filename: att.filename },
  )
}

function contentWithAttachments(text: string, attachments: ChatAttachment[]): any {
  if (attachments.length === 0) return text
  const parts: any[] = []
  if (text !== "") parts.push({ type: "text", text })
  parts.push(...attachmentsToParts(attachments))
  return parts
}

function responsesToolChoice(raw: unknown): string | Record<string, any> | null {
  if (typeof raw === "string") return raw
  const obj = asRecord(raw)
  if (Object.keys(obj).length === 0) return null
  const type = str(obj["type"]).toLowerCase()
  if (type === "" || type === "auto") return "auto"
  if (type === "none") return "none"
  if (type === "required" || type === "any") return "required"
  if (type === "function") {
    let name = str(obj["name"])
    if (name === "") name = str(asRecord(obj["function"])["name"])
    if (name === "") throw new Error("tool_choice function requires a name")
    return { type: "function", function: { name } }
  }
  throw new Error(`unsupported tool_choice type "${type}"`)
}

export interface ResponsesConversion {
  chat: Record<string, any>
  previousResponseId: string
  parallelToolCalls?: boolean
}

/** Responses 请求 → 内部 OpenAI Chat Completions 风格请求体。 */
export function responsesToChat(body: unknown): ResponsesConversion {
  const rr = asRecord(body)
  if (Object.keys(rr).length === 0) throw new Error("empty request")
  const chat: Record<string, any> = {
    model: str(rr["model"]),
    stream: rr["stream"] === true,
  }
  const effort = str(asRecord(rr["reasoning"])["effort"])
  if (effort !== "") chat["reasoning_effort"] = effort
  const user = str(rr["user"])
  if (user !== "") chat["user"] = user
  const messages: Array<Record<string, any>> = []
  const instructions = str(rr["instructions"])
  if (instructions !== "") messages.push({ role: "system", content: instructions })
  const input = rr["input"]
  if (typeof input === "string") {
    messages.push({ role: "user", content: input })
  } else if (Array.isArray(input)) {
    input.forEach((rawItem, index) => {
      const item = asRecord(rawItem)
      if (Object.keys(item).length === 0) return
      let type = str(item["type"]).toLowerCase()
      let role = str(item["role"]).toLowerCase()
      if (type === "" && role !== "") type = "message"
      if (type === "message") {
        if (role === "") role = "user"
        const { text, attachments } = responsesContentParts(item["content"])
        if (text === "" && (role !== "user" || attachments.length === 0)) return
        if (role === "developer" || role === "system" || role === "assistant") {
          messages.push({ role, content: text })
        } else {
          messages.push({ role: "user", content: contentWithAttachments(text, attachments) })
        }
        return
      }
      if (type === "function_call" || type === "custom_tool_call") {
        const name = str(item["name"])
        if (name === "") throw new Error(`input[${index}]: function_call requires name`)
        let args = "{}"
        const rawArgs = item["arguments"]
        if (rawArgs !== undefined && rawArgs !== null) {
          if (typeof rawArgs === "string") {
            if (rawArgs.trim() !== "") args = rawArgs
          } else {
            args = compactJson(rawArgs)
          }
        }
        let callId = str(item["call_id"]) || str(item["id"])
        if (callId === "") callId = `call_${Math.random().toString(36).slice(2, 14)}`
        const tc = { id: callId, type: "function", function: { name, arguments: args } }
        const last = messages[messages.length - 1]
        if (last !== undefined && str(last["role"]) === "assistant") {
          last["tool_calls"] = [...(Array.isArray(last["tool_calls"]) ? last["tool_calls"] : []), tc]
        } else {
          messages.push({ role: "assistant", content: "", tool_calls: [tc] })
        }
        return
      }
      if (type === "function_call_output" || type === "custom_tool_call_output") {
        const parsed = responsesContentParts(item["output"])
        messages.push({
          role: "tool",
          tool_call_id: str(item["call_id"]),
          content: contentWithAttachments(parsed.text, parsed.attachments),
        })
        return
      }
      if (type === "reasoning" || type === "item_reference") return
      if (role !== "") {
        const { text } = responsesContentParts(item["content"])
        if (text !== "") messages.push({ role, content: text })
      }
    })
  } else if (input !== null && input !== undefined) {
    throw new Error("input must be a string or an array of items")
  }
  chat["messages"] = messages
  // tools：扁平 function 定义 → OpenAI nested shape
  const tools: any[] = []
  for (const rawTool of asArray(rr["tools"])) {
    const tool = asRecord(rawTool)
    const typ = str(tool["type"]).toLowerCase()
    if (typ !== "" && typ !== "function") continue
    let name = str(tool["name"])
    let desc = str(tool["description"])
    let params = tool["parameters"]
    const fn = asRecord(tool["function"])
    if (Object.keys(fn).length > 0) {
      if (name === "") name = str(fn["name"])
      if (desc === "") desc = str(fn["description"])
      if (params === undefined || params === null) params = fn["parameters"]
    }
    if (name === "") continue
    tools.push({
      type: "function",
      function: {
        name,
        description: desc,
        parameters: params === undefined || params === null ? { type: "object" } : params,
      },
    })
  }
  if (tools.length > 0) chat["tools"] = tools
  const choiceRaw = rr["tool_choice"]
  if (choiceRaw !== undefined && choiceRaw !== null) {
    const choice = responsesToolChoice(choiceRaw)
    if (choice !== null) chat["tool_choice"] = choice
  }
  const parallel = rr["parallel_tool_calls"]
  if (typeof parallel === "boolean") chat["parallel_tool_calls"] = parallel
  // 透传 capy 扩展字段
  if (rr["tools_mode"] !== undefined) chat["tools_mode"] = rr["tools_mode"]
  if (rr["client_tools"] !== undefined) chat["client_tools"] = rr["client_tools"]
  return {
    chat,
    previousResponseId: str(rr["previous_response_id"]),
    parallelToolCalls: typeof parallel === "boolean" ? parallel : undefined,
  }
}

function baseResponse(id: string, model: string, created: number, status: string): Record<string, any> {
  return {
    id,
    object: "response",
    created_at: created,
    status,
    model,
    output: [],
    parallel_tool_calls: true,
    error: null,
    incomplete_details: null,
    usage: null,
  }
}

function itemId(prefix: string, respId: string, index: number): string {
  return `${prefix}_${respId.replace(/^resp_/, "")}_${index}`
}

function reasoningItem(id: string, status: string, text: string): Record<string, any> {
  return {
    id,
    type: "reasoning",
    status,
    summary: [{ type: "summary_text", text }],
  }
}

function textItem(id: string, status: string, text: string): Record<string, any> {
  return {
    id,
    type: "message",
    status,
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  }
}

function functionCallItem(id: string, call: OpenAiToolCall, completed: boolean): Record<string, any> {
  return {
    id,
    type: "function_call",
    status: completed ? "completed" : "in_progress",
    call_id: call.id,
    name: call.function.name,
    arguments: call.function.arguments,
  }
}

function responsesUsage(usage?: OpenAiUsage): Record<string, any> | null {
  if (usage === undefined) return null
  return {
    input_tokens: usage.prompt_tokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: usage.completion_tokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: usage.total_tokens,
  }
}

export function newResponseId(): string {
  return `resp_${Math.random().toString(36).slice(2, 14)}${Math.random().toString(36).slice(2, 8)}`
}

/** 非流式 Responses 响应体。 */
export function responsesMessageResponse(
  model: string,
  result: CapyMessageResult,
  id = newResponseId(),
  parallelToolCalls?: boolean,
): Record<string, any> {
  const resp = baseResponse(id, model, Math.floor(Date.now() / 1000), "completed")
  if (parallelToolCalls !== undefined) resp["parallel_tool_calls"] = parallelToolCalls
  const output: any[] = []
  if (result.reasoning !== "")
    output.push(reasoningItem(itemId("rs", id, output.length), "completed", result.reasoning))
  if (result.text !== "") output.push(textItem(itemId("msg", id, output.length), "completed", result.text))
  for (const call of result.toolCalls) {
    output.push(functionCallItem(itemId("fc", id, output.length), call, true))
  }
  resp["output"] = output
  resp["usage"] = responsesUsage(result.usage)
  return resp
}

export function sendResponsesMessage(
  res: ServerResponse,
  result: CapyMessageResult,
  model: string,
  id: string,
  parallelToolCalls?: boolean,
): void {
  if (res.writableEnded) return
  const payload = responsesMessageResponse(model, result, id, parallelToolCalls)
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(payload))
}

/** Responses SSE 写出器（实现 ChatStreamSink）。 */
export class ResponsesChatStream implements ChatStreamSink {
  readonly id = newResponseId()
  private startedFlag = false
  private ended = false
  private closed = false
  private heartbeat: NodeJS.Timeout | undefined
  private seq = 0
  private created = Math.floor(Date.now() / 1000)
  private output: any[] = []
  private reasonOpen = false
  private reasonID = ""
  private reasonIndex = 0
  private reasonBuf = ""
  private textOpen = false
  private textID = ""
  private textIndex = 0
  private textBuf = ""
  private failed = false
  private completed = false
  private failCode = ""
  private failMsg = ""

  constructor(
    private readonly res: ServerResponse,
    private readonly options: { model: string; parallelToolCalls?: boolean },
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

  get isCompleted(): boolean {
    return this.completed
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

  private send(event: string, payload: Record<string, any>): void {
    if (!this.writable) return
    const body = { ...payload, type: event, sequence_number: this.seq++ }
    try {
      this.res.write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`)
    } catch {
      this.closed = true
      this.stopHeartbeat()
    }
  }

  private snapshot(status: string, output?: any[]): Record<string, any> {
    const resp = baseResponse(this.id, this.options.model, this.created, status)
    if (this.options.parallelToolCalls !== undefined) {
      resp["parallel_tool_calls"] = this.options.parallelToolCalls
    }
    if (output !== undefined) resp["output"] = output
    return resp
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
    this.send("response.created", { response: this.snapshot("in_progress", []) })
    this.send("response.in_progress", { response: this.snapshot("in_progress", []) })
    this.heartbeat = setInterval(() => {
      if (!this.writable) {
        this.stopHeartbeat()
        return
      }
      try {
        this.res.write(": ping\n\n")
      } catch {
        this.closed = true
        this.stopHeartbeat()
      }
    }, 10_000)
    this.heartbeat.unref?.()
  }

  private openReasoning(): void {
    if (this.reasonOpen) return
    this.finalizeText()
    this.reasonOpen = true
    this.reasonIndex = this.output.length
    this.reasonID = itemId("rs", this.id, this.reasonIndex)
    this.send("response.output_item.added", {
      output_index: this.reasonIndex,
      item: { id: this.reasonID, type: "reasoning", status: "in_progress", summary: [] },
    })
    this.send("response.reasoning_summary_part.added", {
      item_id: this.reasonID,
      output_index: this.reasonIndex,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    })
  }

  private closeReasoning(): void {
    if (!this.reasonOpen) return
    const text = this.reasonBuf
    this.send("response.reasoning_summary_text.done", {
      item_id: this.reasonID,
      output_index: this.reasonIndex,
      summary_index: 0,
      text,
    })
    this.send("response.reasoning_summary_part.done", {
      item_id: this.reasonID,
      output_index: this.reasonIndex,
      summary_index: 0,
      part: { type: "summary_text", text },
    })
    const item = reasoningItem(this.reasonID, "completed", text)
    this.send("response.output_item.done", { output_index: this.reasonIndex, item })
    this.output.push(item)
    this.reasonOpen = false
    this.reasonBuf = ""
  }

  private openText(): void {
    if (this.textOpen) return
    this.closeReasoning()
    this.textOpen = true
    this.textIndex = this.output.length
    this.textID = itemId("msg", this.id, this.textIndex)
    this.send("response.output_item.added", {
      output_index: this.textIndex,
      item: { id: this.textID, type: "message", status: "in_progress", role: "assistant", content: [] },
    })
    this.send("response.content_part.added", {
      item_id: this.textID,
      output_index: this.textIndex,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    })
  }

  private finalizeText(): void {
    if (!this.textOpen) return
    const text = this.textBuf
    this.send("response.output_text.done", {
      item_id: this.textID,
      output_index: this.textIndex,
      content_index: 0,
      text,
    })
    this.send("response.content_part.done", {
      item_id: this.textID,
      output_index: this.textIndex,
      content_index: 0,
      part: { type: "output_text", text, annotations: [] },
    })
    const item = textItem(this.textID, "completed", text)
    this.send("response.output_item.done", { output_index: this.textIndex, item })
    this.output.push(item)
    this.textOpen = false
    this.textBuf = ""
  }

  emitReasoning(text: string): void {
    if (text === "" || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    this.openReasoning()
    this.reasonBuf += text
    this.send("response.reasoning_summary_text.delta", {
      item_id: this.reasonID,
      output_index: this.reasonIndex,
      summary_index: 0,
      delta: text,
    })
  }

  emitContent(text: string): void {
    if (text === "" || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    this.openText()
    this.textBuf += text
    this.send("response.output_text.delta", {
      item_id: this.textID,
      output_index: this.textIndex,
      content_index: 0,
      delta: text,
    })
  }

  emitToolCalls(calls: OpenAiToolCall[]): void {
    if (calls.length === 0 || !this.writable) return
    this.ensureStarted()
    if (!this.writable) return
    this.closeReasoning()
    this.finalizeText()
    for (const call of calls) {
      const index = this.output.length
      const id = itemId("fc", this.id, index)
      const added = functionCallItem(id, call, false)
      added["arguments"] = ""
      this.send("response.output_item.added", { output_index: index, item: added })
      const args = call.function.arguments.trim() === "" ? "{}" : call.function.arguments
      this.send("response.function_call_arguments.delta", { item_id: id, output_index: index, delta: args })
      this.send("response.function_call_arguments.done", { item_id: id, output_index: index, arguments: args })
      const done = functionCallItem(id, call, true)
      this.send("response.output_item.done", { output_index: index, item: done })
      this.output.push(done)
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
    void finishReason
    if (this.failed) {
      const output = [...this.output]
      if (this.reasonOpen) output.push(reasoningItem(this.reasonID, "incomplete", this.reasonBuf))
      if (this.textOpen) output.push(textItem(this.textID, "incomplete", this.textBuf))
      const resp = this.snapshot("failed", output)
      resp["error"] = { code: this.failCode, message: this.failMsg }
      this.send("response.failed", { response: resp })
    } else {
      this.completed = true
      this.closeReasoning()
      this.finalizeText()
      const resp = this.snapshot("completed", this.output)
      resp["usage"] = responsesUsage(usage)
      this.send("response.completed", { response: resp })
    }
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
    this.failed = true
    this.failCode = code || "api_error"
    this.failMsg = message
    if (!this.startedFlag) {
      this.ended = true
      this.stopHeartbeat()
      return
    }
    if (!this.writable) {
      this.ended = true
      this.stopHeartbeat()
      return
    }
    this.send("error", { code: this.failCode, message, param: null })
    const output = [...this.output]
    if (this.reasonOpen) output.push(reasoningItem(this.reasonID, "incomplete", this.reasonBuf))
    if (this.textOpen) output.push(textItem(this.textID, "incomplete", this.textBuf))
    const resp = this.snapshot("failed", output)
    resp["error"] = { code: this.failCode, message }
    this.send("response.failed", { response: resp })
    this.ended = true
    this.stopHeartbeat()
    try {
      this.res.end()
    } catch {
      /* 忽略 */
    }
  }
}

/** Responses 错误 JSON（保持 OpenAI 错误信封）。 */
export function responsesErrorBody(status: number, message: string, code: string): Record<string, any> {
  return {
    error: {
      message: truncateText(message, 2000),
      type: "invalid_request_error",
      code: status >= 500 ? "server_error" : code,
    },
  }
}
