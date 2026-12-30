/**
 * OpenAI Responses API 兼容层（逻辑移植自参考项目 freecode2api-main/app/routers/responses.py）。
 *
 * `/v1/responses` 与 Chat Completions 语法不同：input 是 message / function_call /
 * custom_tool_call / local_shell_call / shell_call 项列表，tools 为扁平定义，流式使用命名事件。
 * 本模块负责请求转换（responses → Chat 兼容请求）与响应/SSE 写出，复用 chat.ts 的账号流水线。
 */
import { randomBytes } from "node:crypto"
import type { ServerResponse } from "node:http"

import { channelErrorBody, writeJson } from "../parallel-kit/http.ts"
import {
  prepareFreecodeCompletion,
  runFreecodeCompletion,
  type AccountQueue,
  type CompletionResult,
  type CompletionSink,
  type FreecodeChatDeps,
  type FreecodeChatHandler,
} from "./chat.ts"
import type { TurnUsage } from "./chat.ts"
import { classifyFreecodeError, FreecodeApiError, type FreecodeErrorInfo } from "./protocol.ts"
import type { FreecodeToolCall } from "./prompt-bridge.ts"

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function randHex(bytes: number): string {
  return randomBytes(bytes).toString("hex")
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function compactJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function parseArgs(raw: string): Record<string, any> | undefined {
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : undefined
  } catch {
    return undefined
  }
}

function convertContentParts(content: unknown): string | any[] {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content === null || content === undefined ? "" : String(content)
  const out: any[] = []
  for (const part of content) {
    if (typeof part === "string") {
      out.push({ type: "text", text: part })
      continue
    }
    const rec = asRecord(part)
    const ptype = str(rec["type"])
    if (ptype === "input_text" || ptype === "output_text" || ptype === "text") {
      out.push({ type: "text", text: str(rec["text"]) })
      continue
    }
    if (ptype === "input_image") {
      const image = rec["image_url"]
      if (typeof image === "string" && image !== "") {
        out.push({ type: "image_url", image_url: { url: image } })
      } else if (Object.keys(asRecord(image)).length > 0 && str(asRecord(image)["url"]) !== "") {
        const imgRec = asRecord(image)
        out.push({
          type: "image_url",
          image_url:
            str(imgRec["url"]) !== ""
              ? { url: str(imgRec["url"]), ...(str(imgRec["detail"]) ? { detail: str(imgRec["detail"]) } : {}) }
              : imgRec,
        })
      }
      continue
    }
    if (ptype === "input_file") {
      const file = asRecord(rec["file"])
      const url = str(rec["file_url"]) || str(file["file_data"]) || str(file["url"])
      if (url !== "") {
        out.push({
          type: "file",
          file: {
            filename: str(rec["filename"]) || str(file["filename"]) || "file",
            file_data: url,
          },
        })
      }
      continue
    }
  }
  if (out.length === 1 && out[0].type === "text") return out[0].text as string
  return out
}

function callIdOf(item: Record<string, any>): string {
  return str(item["call_id"]) || str(item["id"]) || `call_${randHex(6)}`
}

function toolCallMessage(callId: string, name: string, args: string): Record<string, any> {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id: callId, type: "function", function: { name, arguments: args } }],
  }
}

export function convertResponsesInputToMessages(rawInput: unknown, instructions: unknown): any[] {
  const messages: any[] = []
  const sys = str(instructions).trim()
  if (sys !== "") messages.push({ role: "system", content: sys })
  if (typeof rawInput === "string") {
    if (rawInput !== "") messages.push({ role: "user", content: rawInput })
    return messages
  }
  if (!Array.isArray(rawInput)) return messages
  for (const item of rawInput) {
    if (typeof item === "string") {
      messages.push({ role: "user", content: item })
      continue
    }
    if (item === null || typeof item !== "object") continue
    const rec = item as Record<string, any>
    const itype = str(rec["type"])
    if (itype === "function_call") {
      messages.push(toolCallMessage(callIdOf(rec), str(rec["name"]), str(rec["arguments"]) || "{}"))
      continue
    }
    if (itype === "custom_tool_call") {
      const rawIn = rec["input"]
      const inStr = typeof rawIn === "string" ? rawIn : compactJson(rawIn ?? "")
      messages.push(toolCallMessage(callIdOf(rec), str(rec["name"]), compactJson({ input: inStr })))
      continue
    }
    if (itype === "local_shell_call" || itype === "shell_call") {
      const action = asRecord(rec["action"])
      const name = str(rec["name"]) || (itype === "local_shell_call" ? "local_shell" : "shell")
      messages.push(toolCallMessage(callIdOf(rec), name, compactJson(action)))
      continue
    }
    if (
      itype === "function_call_output" ||
      itype === "custom_tool_call_output" ||
      itype === "local_shell_call_output" ||
      itype === "shell_call_output"
    ) {
      const outputVal = rec["output"]
      messages.push({
        role: "tool",
        tool_call_id: str(rec["call_id"]),
        content: typeof outputVal === "string" ? outputVal : compactJson(outputVal ?? ""),
      })
      continue
    }
    if (itype === "reasoning" || itype === "item_reference") continue
    const role = (str(rec["role"]) || "user").toLowerCase()
    const content = convertContentParts(rec["content"])
    messages.push({ role, content })
  }
  return messages
}

export interface ResponsesToolsConversion {
  tools: any[] | undefined
  kindMap: Record<string, ToolKind>
}

export type ToolKind = "function" | "custom" | "local_shell" | "shell"

/** 处理 Chat & Responses 工具定义，含 Codex 的 custom/local_shell/shell。 */
export function normalizeResponsesTools(rawTools: unknown): ResponsesToolsConversion {
  const kindMap: Record<string, ToolKind> = {}
  if (!Array.isArray(rawTools) || rawTools.length === 0) return { tools: undefined, kindMap }
  const out: any[] = []
  for (const raw of rawTools) {
    const tool = asRecord(raw)
    if (Object.keys(tool).length === 0) continue
    const type = str(tool["type"]).trim().toLowerCase()
    if (type === "function" && Object.keys(asRecord(tool["function"])).length > 0) {
      const fn = asRecord(tool["function"])
      const name = str(fn["name"]).trim()
      if (name !== "") kindMap[name] = "function"
      out.push(tool)
      continue
    }
    if (type === "function" && str(tool["name"]).trim() !== "") {
      const name = str(tool["name"]).trim()
      kindMap[name] = "function"
      out.push({
        type: "function",
        function: {
          name,
          description: str(tool["description"]),
          parameters: tool["parameters"] ?? { type: "object", properties: {} },
        },
      })
      continue
    }
    if (type === "custom" && str(tool["name"]).trim() !== "") {
      const name = str(tool["name"]).trim()
      kindMap[name] = "custom"
      out.push({
        type: "function",
        function: {
          name,
          description: str(tool["description"]) || `Custom tool '${name}'. Pass raw text in the 'input' string field.`,
          parameters: {
            type: "object",
            properties: {
              input: { type: "string", description: "Raw text input payload for this tool." },
            },
            required: ["input"],
          },
        },
      })
      continue
    }
    if (type === "local_shell") {
      const name = str(tool["name"]).trim() || "local_shell"
      kindMap[name] = "local_shell"
      out.push({
        type: "function",
        function: {
          name,
          description: str(tool["description"]) || "Execute a command on the user's local shell.",
          parameters: {
            type: "object",
            properties: {
              command: {
                type: "array",
                items: { type: "string" },
                description: "Command argv array, e.g. ['bash','-lc','cat file'].",
              },
              working_directory: { type: "string" },
              timeout_ms: { type: "integer" },
            },
            required: ["command"],
          },
        },
      })
      continue
    }
    if (type === "shell") {
      const name = str(tool["name"]).trim() || "shell"
      kindMap[name] = "shell"
      out.push({
        type: "function",
        function: {
          name,
          description: str(tool["description"]) || "Run shell commands on the user's local computer.",
          parameters: {
            type: "object",
            properties: {
              commands: {
                type: "array",
                items: { type: "string" },
                description: "List of shell command strings to execute.",
              },
              timeout_ms: { type: "integer" },
              max_output_length: { type: "integer" },
            },
            required: ["commands"],
          },
        },
      })
      continue
    }
    if (
      str(tool["name"]).trim() !== "" &&
      !["web_search", "web_search_preview", "file_search", "code_interpreter"].includes(type)
    ) {
      const name = str(tool["name"]).trim()
      kindMap[name] = "function"
      out.push({
        type: "function",
        function: {
          name,
          description: str(tool["description"]),
          parameters: tool["parameters"] ?? { type: "object", properties: {} },
        },
      })
    }
  }
  return { tools: out.length > 0 ? out : undefined, kindMap }
}

export function normalizeResponsesToolChoice(rawChoice: unknown): unknown {
  if (typeof rawChoice === "string") return rawChoice
  if (rawChoice === null || rawChoice === undefined) return undefined
  const choice = asRecord(rawChoice)
  const type = str(choice["type"]).trim().toLowerCase()
  if (Object.keys(choice).length === 0) return undefined
  if (type === "auto" || type === "none") return type
  if (type === "required" || type === "any") return "required"
  if (type === "function" || type === "custom" || type === "local_shell" || type === "shell") {
    let name = str(choice["name"]).trim()
    if (name === "") name = str(asRecord(choice["function"])["name"]).trim()
    if (name === "") {
      if (type === "local_shell") name = "local_shell"
      else if (type === "shell") name = "shell"
    }
    if (name !== "") return { type: "function", function: { name } }
  }
  return rawChoice
}

export interface ResponsesConversion {
  chat: Record<string, any>
  kindMap: Record<string, ToolKind>
}

/** Responses 请求 → Chat Completions 兼容请求体。 */
export function responsesToChat(body: unknown): ResponsesConversion {
  const req = asRecord(body)
  const messages = convertResponsesInputToMessages(req["input"], req["instructions"])
  const { tools, kindMap } = normalizeResponsesTools(req["tools"])
  const chat: Record<string, any> = {
    model: str(req["model"]),
    stream: req["stream"] === true,
    messages,
  }
  if (tools !== undefined) chat["tools"] = tools
  const toolChoice = normalizeResponsesToolChoice(req["tool_choice"])
  if (toolChoice !== undefined) chat["tool_choice"] = toolChoice
  if (typeof req["parallel_tool_calls"] === "boolean") {
    chat["parallel_tool_calls"] = req["parallel_tool_calls"]
  }
  return { chat, kindMap }
}

/* ---------------------------------------------------------- 响应构造 */

function baseResponse(id: string, model: string, created: number, status: string): Record<string, any> {
  return {
    id,
    object: "response",
    created_at: created,
    status,
    model,
    output: [],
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

function messageItem(id: string, status: string, text: string): Record<string, any> {
  return {
    id,
    type: "message",
    status,
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  }
}

function responsesUsage(usage: TurnUsage): Record<string, any> {
  return {
    input_tokens: Math.max(0, Math.round(usage.promptTokens)),
    input_tokens_details: { cached_tokens: Math.max(0, Math.round(usage.cachedTokens)) },
    output_tokens: Math.max(0, Math.round(usage.completionTokens)),
    output_tokens_details: { reasoning_tokens: Math.max(0, Math.round(usage.reasoningTokens)) },
    total_tokens: Math.max(0, Math.round(usage.promptTokens + usage.completionTokens)),
  }
}

interface ToolItemBuild {
  added: Record<string, any>
  done: Record<string, any>
  stream?: { delta: string; doneField: string }
}

function buildToolItem(id: string, call: FreecodeToolCall, kind: ToolKind): ToolItemBuild {
  const name = call.function.name
  const rawArgs = call.function.arguments.trim() === "" ? "{}" : call.function.arguments
  const parsed = parseArgs(rawArgs)
  if (kind === "custom") {
    let input = rawArgs
    if (parsed !== undefined && "input" in parsed) {
      const val = parsed["input"]
      input = typeof val === "string" ? val : compactJson(val)
    }
    return {
      added: {
        id,
        type: "custom_tool_call",
        status: "in_progress",
        call_id: call.id,
        name,
        input: "",
      },
      done: {
        id,
        type: "custom_tool_call",
        status: "completed",
        call_id: call.id,
        name,
        input,
      },
      stream: { delta: input, doneField: "input" },
    }
  }
  if (kind === "local_shell") {
    let command: string[] = []
    const action: Record<string, any> = { type: "exec", command }
    if (parsed !== undefined) {
      const rawCmd = parsed["command"] ?? parsed["cmd"]
      if (Array.isArray(rawCmd)) command = rawCmd.map((x) => String(x))
      else if (typeof rawCmd === "string" && rawCmd.trim() !== "") {
        command = ["bash", "-lc", rawCmd]
      }
      action.command = command
      if (parsed["working_directory"] !== undefined && parsed["working_directory"] !== null) {
        action.working_directory = String(parsed["working_directory"])
      }
      if (parsed["timeout_ms"] !== undefined && parsed["timeout_ms"] !== null) {
        const n = Number(parsed["timeout_ms"])
        if (Number.isFinite(n)) action.timeout_ms = Math.trunc(n)
      }
    }
    const make = (status: string) => ({
      id,
      type: "local_shell_call",
      status,
      call_id: call.id,
      action: JSON.parse(JSON.stringify(action)),
    })
    return { added: make("in_progress"), done: make("completed") }
  }
  if (kind === "shell") {
    let commands: string[] = []
    const action: Record<string, any> = { commands }
    if (parsed !== undefined) {
      const rawCmds = parsed["commands"] ?? parsed["command"] ?? parsed["cmd"]
      if (Array.isArray(rawCmds)) commands = rawCmds.map((x) => String(x))
      else if (typeof rawCmds === "string" && rawCmds.trim() !== "") commands = [rawCmds]
      action.commands = commands
      if (parsed["timeout_ms"] !== undefined && parsed["timeout_ms"] !== null) {
        const n = Number(parsed["timeout_ms"])
        if (Number.isFinite(n)) action.timeout_ms = Math.trunc(n)
      }
      if (parsed["max_output_length"] !== undefined && parsed["max_output_length"] !== null) {
        const n = Number(parsed["max_output_length"])
        if (Number.isFinite(n)) action.max_output_length = Math.trunc(n)
      }
    }
    const make = (status: string) => ({
      id,
      type: "shell_call",
      status,
      call_id: call.id,
      action: JSON.parse(JSON.stringify(action)),
    })
    return { added: make("in_progress"), done: make("completed") }
  }
  return {
    added: {
      id,
      type: "function_call",
      status: "in_progress",
      call_id: call.id,
      name,
      arguments: "",
    },
    done: {
      id,
      type: "function_call",
      status: "completed",
      call_id: call.id,
      name,
      arguments: rawArgs,
    },
    stream: { delta: rawArgs, doneField: "arguments" },
  }
}

/* ---------------------------------------------------------- 输出适配器 */

/** Responses API 输出适配器（实现 CompletionSink，与 Chat 共用账号流水线）。 */
export class ResponsesSink implements CompletionSink {
  readonly id = `resp_${randHex(12)}`
  private readonly createdAt = Math.floor(Date.now() / 1000)
  private startedFlag = false
  private ended = false
  private seq = 0
  private readonly output: any[] = []
  private reasoningOpen = false
  private reasoningId = ""
  private reasoningIndex = 0
  private reasoningBuf = ""
  private textOpen = false
  private textId = ""
  private textIndex = 0
  private textBuf = ""

  constructor(
    private readonly res: ServerResponse,
    private readonly model: string,
    private readonly kindMap: Record<string, ToolKind>,
    readonly stream: boolean,
  ) {}

  get startedWriting(): boolean {
    return this.startedFlag
  }

  get finished(): boolean {
    return this.ended
  }

  private get writable(): boolean {
    return !this.ended && this.res.writableEnded !== true
  }

  private send(event: string, payload: Record<string, any>): void {
    if (!this.writable) return
    this.seq += 1
    const body = { type: event, sequence_number: this.seq, ...payload }
    try {
      this.res.write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`)
    } catch {
      /* 客户端已断开；由上层 abort 处理 */
    }
  }

  private snapshot(status: string, output: any[] = []): Record<string, any> {
    const resp = baseResponse(this.id, this.model, this.createdAt, status)
    resp["output"] = output
    return resp
  }

  private ensureStarted(): void {
    if (this.startedFlag || this.res.writableEnded === true) return
    this.startedFlag = true
    this.res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
    const base = this.snapshot("in_progress", [])
    this.send("response.created", { response: base })
    this.send("response.in_progress", { response: base })
  }

  private openReasoning(): void {
    if (this.reasoningOpen) return
    this.closeText()
    this.reasoningOpen = true
    this.reasoningIndex = this.output.length
    this.reasoningId = itemId("rs", this.id, this.reasoningIndex)
    this.send("response.output_item.added", {
      output_index: this.reasoningIndex,
      item: { id: this.reasoningId, type: "reasoning", status: "in_progress", summary: [] },
    })
    this.send("response.reasoning_summary_part.added", {
      item_id: this.reasoningId,
      output_index: this.reasoningIndex,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    })
  }

  private closeReasoning(): void {
    if (!this.reasoningOpen) return
    const text = this.reasoningBuf
    this.send("response.reasoning_summary_text.done", {
      item_id: this.reasoningId,
      output_index: this.reasoningIndex,
      summary_index: 0,
      text,
    })
    this.send("response.reasoning_summary_part.done", {
      item_id: this.reasoningId,
      output_index: this.reasoningIndex,
      summary_index: 0,
      part: { type: "summary_text", text },
    })
    const item = reasoningItem(this.reasoningId, "completed", text)
    this.send("response.output_item.done", { output_index: this.reasoningIndex, item })
    this.output.push(item)
    this.reasoningOpen = false
    this.reasoningBuf = ""
  }

  private openText(): void {
    if (this.textOpen) return
    this.closeReasoning()
    this.textOpen = true
    this.textIndex = this.output.length
    this.textId = itemId("msg", this.id, this.textIndex)
    this.send("response.output_item.added", {
      output_index: this.textIndex,
      item: { id: this.textId, type: "message", status: "in_progress", role: "assistant", content: [] },
    })
    this.send("response.content_part.added", {
      item_id: this.textId,
      output_index: this.textIndex,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    })
  }

  private closeText(): void {
    if (!this.textOpen) return
    const text = this.textBuf
    this.send("response.output_text.done", {
      item_id: this.textId,
      output_index: this.textIndex,
      content_index: 0,
      text,
    })
    this.send("response.content_part.done", {
      item_id: this.textId,
      output_index: this.textIndex,
      content_index: 0,
      part: { type: "output_text", text, annotations: [] },
    })
    const item = messageItem(this.textId, "completed", text)
    this.send("response.output_item.done", { output_index: this.textIndex, item })
    this.output.push(item)
    this.textOpen = false
    this.textBuf = ""
  }

  writeReasoning(delta: string): void {
    if (delta === "" || this.ended || !this.stream) return
    this.ensureStarted()
    if (!this.writable) return
    this.openReasoning()
    this.reasoningBuf += delta
    this.send("response.reasoning_summary_text.delta", {
      item_id: this.reasoningId,
      output_index: this.reasoningIndex,
      summary_index: 0,
      delta,
    })
  }

  writeText(delta: string): void {
    if (delta === "" || this.ended || !this.stream) return
    this.ensureStarted()
    if (!this.writable) return
    this.openText()
    this.textBuf += delta
    this.send("response.output_text.delta", {
      item_id: this.textId,
      output_index: this.textIndex,
      content_index: 0,
      delta,
    })
  }

  writeToolCalls(calls: FreecodeToolCall[]): void {
    if (calls.length === 0 || this.ended || !this.stream) return
    this.ensureStarted()
    if (!this.writable) return
    this.closeReasoning()
    this.closeText()
    for (const call of calls) {
      const index = this.output.length
      const kind = this.kindMap[call.function.name] ?? "function"
      const id = itemId(
        kind === "custom" ? "ct" : kind === "local_shell" ? "lsh" : kind === "shell" ? "sh" : "fc",
        this.id,
        index,
      )
      const built = buildToolItem(id, call, kind)
      this.send("response.output_item.added", { output_index: index, item: built.added })
      if (built.stream !== undefined) {
        const eventBase = kind === "custom" ? "response.custom_tool_call_input" : "response.function_call_arguments"
        this.send(`${eventBase}.delta`, {
          item_id: id,
          output_index: index,
          delta: built.stream.delta,
        })
        this.send(`${eventBase}.done`, {
          item_id: id,
          output_index: index,
          [built.stream.doneField]: built.stream.delta,
        })
      }
      this.send("response.output_item.done", { output_index: index, item: built.done })
      this.output.push(built.done)
    }
  }

  finalize(result: CompletionResult): void {
    if (this.ended) return
    if (!this.stream) {
      this.startedFlag = true
      const items: any[] = []
      if (result.reasoning !== "") {
        items.push(reasoningItem(`rs_${randHex(8)}`, "completed", result.reasoning))
      }
      if (result.text !== "") {
        items.push(messageItem(`msg_${randHex(8)}`, "completed", result.text))
      }
      result.calls.forEach((call, index) => {
        const kind = this.kindMap[call.function.name] ?? "function"
        const id = itemId(
          kind === "custom" ? "ct" : kind === "local_shell" ? "lsh" : kind === "shell" ? "sh" : "fc",
          this.id,
          items.length + index,
        )
        items.push(buildToolItem(id, call, kind).done)
      })
      const resp = this.snapshot("completed", items)
      resp["output_text"] = result.text
      resp["usage"] = responsesUsage(result.usage)
      writeJson(this.res, 200, resp)
      this.ended = true
      return
    }
    this.ensureStarted()
    if (!this.writable) {
      this.ended = true
      return
    }
    this.closeReasoning()
    this.closeText()
    const resp = this.snapshot("completed", this.output)
    resp["output_text"] = result.text
    resp["usage"] = responsesUsage(result.usage)
    this.send("response.completed", { response: resp })
    this.ended = true
    try {
      this.res.end()
    } catch {
      /* 客户端已断开 */
    }
  }

  failWith(info: FreecodeErrorInfo): void {
    if (this.ended) return
    if (!this.startedFlag) {
      this.startedFlag = true
      writeJson(this.res, info.clientStatus || 502, channelErrorBody(info.clientStatus || 502, info.message, info.code))
      this.ended = true
      return
    }
    if (this.writable) {
      this.send("error", { code: info.code, message: info.message, param: null })
      const resp = this.snapshot("failed", [...this.output])
      resp["error"] = { code: info.code, message: info.message }
      this.send("response.failed", { response: resp })
      try {
        this.res.end()
      } catch {
        /* 客户端已断开 */
      }
    }
    this.ended = true
  }
}

/* ---------------------------------------------------------- 入口 */

export function createResponsesHandler(
  deps: FreecodeChatDeps,
  accountQueue: AccountQueue,
): NonNullable<FreecodeChatHandler> {
  return async function handleResponses(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    _headers?: Record<string, any>,
  ): Promise<void> {
    let conversion: ResponsesConversion
    try {
      conversion = responsesToChat(body)
    } catch (error) {
      writeJson(
        res,
        400,
        channelErrorBody(400, error instanceof Error ? error.message : String(error), "invalid_request"),
      )
      return
    }
    if (conversion.chat.messages.length === 0) {
      writeJson(res, 400, channelErrorBody(400, "input cannot be empty", "invalid_request"))
      return
    }
    let prepared
    try {
      prepared = await prepareFreecodeCompletion(deps, res, model, conversion.chat, "input cannot be empty", {
        displayModel: str(asRecord(body)["model"]) || model,
      })
    } catch (error) {
      const info =
        error instanceof FreecodeApiError
          ? error.info
          : classifyFreecodeError({
              code: "internal_error",
              message: error instanceof Error ? error.message : String(error),
              status: 500,
            })
      writeJson(res, info.clientStatus || 500, channelErrorBody(info.clientStatus || 500, info.message, info.code))
      return
    }
    if (prepared === undefined) return
    const sink = new ResponsesSink(res, prepared.displayModel, conversion.kindMap, conversion.chat.stream === true)
    await runFreecodeCompletion(deps, accountQueue, {
      ...prepared,
      res,
      sink,
      signal,
    })
  }
}
