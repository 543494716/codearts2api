/**
 * PhanthyWork → OpenAI 兼容对话转发。
 *
 * 上游为 Anthropic `/v1/messages` 协议（`phanthy-codeo 0.2.22` + desktop-inference-v2 证明），
 * 这里把 OpenAI Chat 请求整形为 Anthropic 请求，解析上游 SSE 并输出 OpenAI 分片或完整 JSON。
 */
import { appendFile } from "node:fs/promises"
import type { ServerResponse } from "node:http"

import { errorMessage, fail, writeJson } from "../parallel-kit/http.ts"
import {
  MAX_OUTPUT_TOKENS,
  MESSAGES_PATH,
  PHANTHY_PREFIX,
  baseOf,
  chatHeaders,
  classifyError,
  errorText,
  isCodeoSession,
  pickNum,
  pickRawStr,
  pickStr,
  proofHeaders,
  randomCodeoSession,
  randomHex,
  randomUuid,
  redactSecrets,
  sanitizeRequestBody,
  sha256Hex,
  type PhanthyCreds,
} from "./protocol.ts"
import { companionPreflight, companionReportTurn, type PhanthyModel } from "./features.ts"
import { compactAnthropicBody } from "./compaction.ts"
import { ensureAccessToken, prepareDevice } from "./session.ts"

const MAX_STREAM_BYTES = 64 * 1024 * 1024
const MAX_LINE_BYTES = 1024 * 1024
const STREAM_TIMEOUT_MS = 600_000

/**
 * 诊断钩子：设置 PHANTHY_TRACE_SSE_FILE 时，把上游原始 SSE 帧（含 input_json_delta 的
 * partial_json，空格等原样保留）逐行追加到指定文件，用于定位工具参数空格丢失发生在哪一层。
 * 默认关闭，不打印凭据；行内容仅做脱敏，不做空白压缩。
 */
const TRACE_SSE_FILE = process.env["PHANTHY_TRACE_SSE_FILE"] || ""
function traceSseLine(line: string): void {
  if (TRACE_SSE_FILE === "") return
  const safe = redactSecrets(line, [])
  void appendFile(TRACE_SSE_FILE, `${new Date().toISOString()} ${safe}\n`).catch((error) => {
    console.error(`[phanthy] trace sse write failed: ${errorMessage(error)}`)
  })
}

export function rawModel(model: string): string {
  const prefix = `${PHANTHY_PREFIX}/`
  return model.toLowerCase().startsWith(prefix) ? model.slice(prefix.length) : model
}

export function matchesPhanthyModel(model: string): boolean {
  return model.toLowerCase().startsWith(`${PHANTHY_PREFIX}/`)
}

export interface ChatContext {
  creds: PhanthyCreds
  catalog: PhanthyModel[]
  sessionCache: Map<string, { codeo: string; installationId: string; accountScope: string; clientProfile: string }>
  signal?: AbortSignal
  wantStream: boolean
  onLoginRequired?: () => void
}

function secretsOf(creds: PhanthyCreds): string[] {
  return [creds.accessToken, creds.refreshToken, creds.device.inferenceToken ?? ""].filter((item) => item !== "")
}

/** 仅显式指定思考等级时才开启 thinking；缺省不臆造 effort（对齐参考项目 anthropic_outbound.rs）。 */
function requestedEffort(source: Record<string, any>): string | null {
  const raw =
    pickStr(source, ["reasoning_effort"]).toLowerCase() || pickStr(source?.reasoning, ["effort"]).toLowerCase()
  if (raw === "" || raw === "none" || raw === "off" || raw === "disabled") return null
  if (raw === "low") return "low"
  if (raw === "medium" || raw === "med") return "medium"
  if (raw === "xhigh" || raw === "extra_high") return "xhigh"
  if (raw === "max") return "max"
  return "high"
}

function modelMaxOutputTokens(model: string, catalog: PhanthyModel[]): number {
  for (const item of catalog) {
    const id = item.id
    if (id === "" || !(id === model || model.endsWith(`/${id}`) || id.endsWith(`/${model}`))) continue
    for (const value of [item.limits?.max_output_tokens, item.limits?.output, item.max_tokens]) {
      const limit =
        typeof value === "number" && Number.isFinite(value)
          ? value
          : typeof value === "string" && Number.isFinite(Number(value))
            ? Number(value)
            : 0
      if (limit > 0) return Math.min(Math.floor(limit), MAX_OUTPUT_TOKENS)
    }
  }
  return MAX_OUTPUT_TOKENS
}

function textBlock(text: string): Record<string, any> {
  return { type: "text", text }
}

function markCacheControl(block: Record<string, any>): void {
  if (!block.cache_control) block.cache_control = { type: "ephemeral" }
}

function normalizeSystem(body: Record<string, any>): void {
  const system = body["system"]
  let blocks: Record<string, any>[] = []
  if (typeof system === "string") {
    blocks = system === "" ? [] : [textBlock(system)]
  } else if (Array.isArray(system)) {
    blocks = system
      .filter((item: any) => typeof item === "string" || (item && typeof item === "object"))
      .map((item: any) => (typeof item === "string" ? textBlock(item) : { ...item }))
  } else if (system && typeof system === "object") {
    blocks = [{ ...system }]
  } else {
    return
  }
  if (blocks.length === 0) {
    delete body["system"]
    return
  }
  markCacheControl(blocks[blocks.length - 1])
  body["system"] = blocks
}

function normalizeContent(content: any): any[] | null {
  if (typeof content === "string") return [textBlock(content)]
  if (Array.isArray(content)) {
    return content.map((item: any) => (typeof item === "string" ? textBlock(item) : item))
  }
  return null
}

function cacheLastContentBlock(message: Record<string, any>): void {
  const blocks = message["content"]
  if (!Array.isArray(blocks)) return
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]
    if (block && ["text", "tool_use", "tool_result", "image", "document"].includes(block.type)) {
      markCacheControl(block)
      break
    }
  }
}

/** OpenAI function tools → Anthropic tools。 */
function convertTools(tools: any): any[] | undefined {
  if (!Array.isArray(tools)) return undefined
  const out: any[] = []
  for (const item of tools) {
    if (!item || typeof item !== "object") continue
    const fn = item.function
    if (fn && typeof fn.name === "string") {
      let schema = fn.parameters
      if (typeof schema === "string") {
        try {
          schema = JSON.parse(schema)
        } catch {
          schema = undefined
        }
      }
      out.push({
        name: fn.name,
        ...(typeof fn.description === "string" ? { description: fn.description } : {}),
        input_schema: normalizeInputSchema(schema),
      })
    } else if (typeof item.name === "string") {
      out.push({
        name: item.name,
        ...(typeof item.description === "string" ? { description: item.description } : {}),
        input_schema: normalizeInputSchema(item.input_schema),
      })
    }
  }
  return out
}

/** Anthropic 要求 input_schema 顶层 type:"object" 且 properties 存在。 */
function normalizeInputSchema(schema: any): Record<string, any> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return { type: "object", properties: {} }
  const kind = typeof schema.type === "string" ? schema.type.toLowerCase() : ""
  if (kind !== "" && kind !== "object") return { type: "object", properties: {} }
  return {
    ...schema,
    type: "object",
    properties: schema.properties && typeof schema.properties === "object" ? schema.properties : {},
  }
}

/** OpenAI tool_choice → Anthropic tool_choice。 */
function convertToolChoice(choice: any): Record<string, any> {
  if (typeof choice === "string") {
    if (choice === "required") return { type: "any" }
    if (choice === "none") return { type: "none" }
    return { type: "auto" }
  }
  if (choice && typeof choice === "object") {
    const name = pickStr(choice.function, ["name"]) || pickStr(choice, ["name"])
    if (name !== "") return { type: "tool", name }
  }
  return { type: "auto" }
}

/** 把 OpenAI 消息（含 tool_calls / role=tool）转成 Anthropic 消息块。 */
function normalizeAnthropicMessages(messages: any[]): Record<string, any>[] {
  const out: Record<string, any>[] = []
  const appendMerged = (role: string, blocks: any[]): void => {
    if (blocks.length === 0) return
    const last = out[out.length - 1]
    if (last && last.role === role && Array.isArray(last.content)) {
      last.content.push(...blocks)
      return
    }
    out.push({ role, content: blocks })
  }
  let toolResults: any[] = []
  const flushToolResults = (): void => {
    if (toolResults.length > 0) {
      appendMerged("user", toolResults)
      toolResults = []
    }
  }
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const role = typeof message.role === "string" ? message.role.toLowerCase() : ""
    if (role === "system" || role === "developer") continue
    if (role === "tool") {
      const content = message.content
      toolResults.push({
        type: "tool_result",
        tool_use_id: pickStr(message, ["tool_call_id", "tool_use_id"]),
        content: typeof content === "string" ? content : JSON.stringify(content ?? ""),
      })
      continue
    }
    flushToolResults()
    const blocks: any[] = []
    const content = normalizeContent(message.content)
    if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === "string") {
          if (part !== "") blocks.push(textBlock(part))
          continue
        }
        if (!part || typeof part !== "object") continue
        const kind = typeof part.type === "string" ? part.type.toLowerCase() : ""
        if (kind === "text" || kind === "input_text" || kind === "output_text") {
          const text = pickStr(part, ["text"])
          if (text !== "") blocks.push(textBlock(text))
        } else if ((kind === "image_url" || kind === "input_image") && role !== "assistant") {
          const source = part.image_url ?? part
          const url = typeof source === "string" ? source : pickStr(source, ["url"])
          if (typeof url === "string" && url.startsWith("data:")) {
            const comma = url.indexOf(",")
            const meta = comma > 0 ? url.slice(5, comma) : ""
            const data = comma > 0 ? url.slice(comma + 1) : ""
            const mediaType = meta.replace(/;base64$/, "") || "image/png"
            if (meta.endsWith(";base64") && data !== "") {
              blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data } })
            }
          } else if (typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"))) {
            blocks.push({ type: "image", source: { type: "url", url } })
          }
        }
      }
    }
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
    if (role === "assistant" && toolCalls.length > 0) {
      for (const call of toolCalls) {
        if (!call || typeof call !== "object") continue
        let input: any = {}
        const args = call.function?.arguments
        if (typeof args === "string" && args.trim() !== "") {
          try {
            input = JSON.parse(args)
          } catch {
            input = { raw: args }
          }
        } else if (args && typeof args === "object") {
          input = args
        }
        if (input === null || typeof input !== "object" || Array.isArray(input)) input = { raw: input }
        blocks.push({
          type: "tool_use",
          id: pickStr(call, ["id"]) || randomHex(12),
          name: pickStr(call.function, ["name"]),
          input,
        })
      }
    }
    appendMerged(role === "assistant" ? "assistant" : "user", blocks)
  }
  flushToolResults()
  return out
}

/**
 * 把 OpenAI Chat 请求体转为 Anthropic `/v1/messages` 请求体。
 * 严格按白名单从零构造（对齐参考项目 `sdk::protocol::request("anthropic", ...)`），
 * 绝不继承 OpenAI 专有字段（temperature/top_p 与 thinking 冲突、reasoning、
 * parallel_tool_calls、user 等），否则上游返回 10001「rejected the request format or parameters」。
 */
export function buildAnthropicBody(
  source: Record<string, any>,
  model: string,
  catalog: PhanthyModel[],
): Record<string, any> {
  const systemBlocks: any[] = []
  const collectSystem = (value: any): void => {
    if (typeof value === "string") {
      if (value !== "") systemBlocks.push(textBlock(value))
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") {
          if (item !== "") systemBlocks.push(textBlock(item))
        } else if (item && typeof item === "object") {
          const text = pickStr(item, ["text"])
          if (text !== "") systemBlocks.push(textBlock(text))
        }
      }
    } else if (value && typeof value === "object") {
      const text = pickStr(value, ["text"])
      if (text !== "") systemBlocks.push(textBlock(text))
    }
  }
  collectSystem(source["system"])
  const messages = Array.isArray(source["messages"]) ? source["messages"] : []
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const role = typeof message.role === "string" ? message.role.toLowerCase() : ""
    if (role === "system" || role === "developer") collectSystem(message.content)
  }
  if (systemBlocks.length > 0) markCacheControl(systemBlocks[systemBlocks.length - 1])

  const body: Record<string, any> = {
    model,
    stream: true,
    max_tokens: modelMaxOutputTokens(model, catalog),
  }
  if (systemBlocks.length > 0) body["system"] = systemBlocks
  body["messages"] = normalizeAnthropicMessages(messages)
  const compression = compactAnthropicBody(body, {
    model,
    catalog,
    maxOutputTokens: body["max_tokens"],
  })
  if (compression.compacted) {
    console.error(
      `[phanthy] compacted conversation: removed=${compression.removed} ` +
        `tokens=${compression.estimatedBefore}->${compression.estimatedAfter} model=${model}`,
    )
  }
  const start = Math.max(0, body["messages"].length - 2)
  for (let i = start; i < body["messages"].length; i += 1) cacheLastContentBlock(body["messages"][i])

  const effort = requestedEffort(source)
  if (effort !== null) {
    // adaptive 模式必须带 display:"summarized"（对齐参考项目 anthropic_outbound.rs），
    // 否则上游不会以摘要形式产出 thinking_delta，客户端拿不到 reasoning_content。
    body["thinking"] = { type: "adaptive", display: "summarized" }
    body["output_config"] = { effort }
  } else {
    // 仅无 thinking 时才透传 temperature / top_p（Anthropic 硬规则）
    for (const key of ["temperature", "top_p"]) {
      const value = source[key]
      if (typeof value === "number" && Number.isFinite(value)) body[key] = value
    }
  }
  const stop = source["stop"]
  if (typeof stop === "string" && stop !== "") body["stop_sequences"] = [stop]
  else if (Array.isArray(stop) && stop.length > 0) body["stop_sequences"] = stop

  const tools = convertTools(source["tools"])
  if (tools !== undefined && tools.length > 0) {
    body["tools"] = tools
    body["tool_choice"] = convertToolChoice(source["tool_choice"])
  }
  return body
}

function conversationKey(source: Record<string, any>, body: Record<string, any>): string | null {
  const hostSession = pickStr(source, ["session", "conversation_id", "conversationId"])
  if (hostSession !== "") {
    return hostSession.length <= 200 ? hostSession : `h:${sha256Hex(hostSession)}`
  }
  const messages = Array.isArray(body["messages"]) ? body["messages"] : []
  let material = "phanthy-conv-v1"
  let systemTaken = false
  let userTaken = false
  for (const message of messages) {
    const role = typeof message?.role === "string" ? message.role : ""
    if (!systemTaken && (role === "system" || role === "developer")) {
      material += `\nsystem\0${JSON.stringify(message.content)}`
      systemTaken = true
    }
    if (!userTaken && role === "user") {
      material += `\nuser\0${JSON.stringify(message.content)}`
      userTaken = true
    }
    if (systemTaken && userTaken) break
  }
  if (!userTaken) return null
  return `f:${sha256Hex(material).slice(0, 32)}`
}

function codeoSession(key: string, creds: PhanthyCreds, cache: ChatContext["sessionCache"]): string {
  const installation = creds.device.installationId ?? ""
  const scope = creds.device.accountScope ?? ""
  const profile = creds.device.clientProfile ?? ""
  const existing = cache.get(key)
  if (
    existing &&
    existing.installationId === installation &&
    existing.accountScope === scope &&
    existing.clientProfile === profile &&
    isCodeoSession(existing.codeo)
  ) {
    return existing.codeo
  }
  const session = randomCodeoSession()
  cache.set(key, { codeo: session, installationId: installation, accountScope: scope, clientProfile: profile })
  return session
}

/* ---------------------------------------------------------------- OpenAI 输出发射器 */

interface Emitter {
  id: string
  created: number
  model: string
  started: boolean
  finished: boolean
  toolIndex: number
  usage: Record<string, any> | null
  content: string
  reasoning: string
  toolCalls: any[]
  finishReason: string
  frames: Record<string, any>[]
}

function newEmitter(model: string): Emitter {
  return {
    id: `chatcmpl-${randomHex(16)}`,
    created: Math.floor(Date.now() / 1000),
    model,
    started: false,
    finished: false,
    toolIndex: 0,
    usage: null,
    content: "",
    reasoning: "",
    toolCalls: [],
    finishReason: "",
    frames: [],
  }
}

function frameOf(emitter: Emitter, choices: any[]): Record<string, any> {
  return {
    id: emitter.id,
    object: "chat.completion.chunk",
    created: emitter.created,
    model: emitter.model,
    choices,
  }
}

function emitDelta(
  emitter: Emitter,
  delta: Record<string, any>,
  res: ServerResponse | null,
  wantStream: boolean,
): void {
  const frame = frameOf(emitter, [{ index: 0, delta, finish_reason: null }])
  if (wantStream && res !== null) res.write(`data: ${JSON.stringify(frame)}\n\n`)
  else emitter.frames.push(frame)
}

function emitterStart(emitter: Emitter, res: ServerResponse | null, wantStream: boolean): void {
  if (emitter.started) return
  emitter.started = true
  emitDelta(emitter, { role: "assistant", content: "" }, res, wantStream)
}

function emitterContent(emitter: Emitter, text: string, res: ServerResponse | null, wantStream: boolean): void {
  if (text === "") return
  emitterStart(emitter, res, wantStream)
  emitter.content += text
  emitDelta(emitter, { content: text }, res, wantStream)
}

function emitterReasoning(emitter: Emitter, text: string, res: ServerResponse | null, wantStream: boolean): void {
  if (text === "") return
  emitterStart(emitter, res, wantStream)
  emitter.reasoning += text
  emitDelta(emitter, { reasoning_content: text }, res, wantStream)
}

function emitterToolStart(
  emitter: Emitter,
  id: string,
  name: string,
  res: ServerResponse | null,
  wantStream: boolean,
): void {
  const index = emitter.toolIndex
  emitter.toolIndex += 1
  emitterStart(emitter, res, wantStream)
  emitter.toolCalls.push({ index, id, type: "function", function: { name, arguments: "" } })
  emitDelta(
    emitter,
    { tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] },
    res,
    wantStream,
  )
}

function emitterToolArgs(
  emitter: Emitter,
  index: number,
  partial: string,
  res: ServerResponse | null,
  wantStream: boolean,
): void {
  if (partial === "") return
  emitterStart(emitter, res, wantStream)
  const call = emitter.toolCalls.find((item) => item.index === index)
  if (call !== undefined) call.function.arguments = `${call.function.arguments ?? ""}${partial}`
  emitDelta(emitter, { tool_calls: [{ index, function: { arguments: partial } }] }, res, wantStream)
}

function usageFrame(usage: any, input: string[], output: string[], cached: string[]): Record<string, any> {
  const prompt = Math.max(0, Math.floor(pickNum(usage, input) ?? 0))
  const completion = Math.max(0, Math.floor(pickNum(usage, output) ?? 0))
  const cachedTokens = Math.min(prompt, Math.max(0, Math.floor(pickNum(usage, cached) ?? 0)))
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cachedTokens },
  }
}

function mergeUsage(old: Record<string, any> | null, next: Record<string, any>): Record<string, any> {
  const prompt = next.prompt_tokens || old?.prompt_tokens || 0
  const completion = Math.max(next.completion_tokens ?? 0, old?.completion_tokens ?? 0)
  const cached = Math.max(
    next.prompt_tokens_details?.cached_tokens ?? 0,
    old?.prompt_tokens_details?.cached_tokens ?? 0,
  )
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached },
  }
}

function emitterFinish(
  emitter: Emitter,
  reason: string,
  usage: Record<string, any> | null,
  res: ServerResponse | null,
  wantStream: boolean,
): void {
  if (emitter.finished) return
  emitterStart(emitter, res, wantStream)
  const finalReason = emitter.toolIndex > 0 && reason === "stop" ? "tool_calls" : reason
  emitter.finishReason = finalReason
  const frame = frameOf(emitter, [{ index: 0, delta: {}, finish_reason: finalReason }])
  if (wantStream && res !== null) res.write(`data: ${JSON.stringify(frame)}\n\n`)
  else emitter.frames.push(frame)
  const finalUsage = usage ?? emitter.usage
  if (finalUsage !== null && typeof finalUsage === "object") {
    const usageFrameOut = { ...frameOf(emitter, []), usage: finalUsage }
    if (wantStream && res !== null) res.write(`data: ${JSON.stringify(usageFrameOut)}\n\n`)
    else emitter.frames.push(usageFrameOut)
  }
  emitter.finished = true
}

/* ---------------------------------------------------------------- SSE 事件解析 */

class Parser {
  responseModel = ""
  private finished = false
  private stopReason = ""
  private toolNames = new Map<number, { id: string; name: string }>()

  constructor(private readonly protocol: "anthropic" | "responses" | "chat") {}

  event(data: string, emitter: Emitter, res: ServerResponse | null, wantStream: boolean): void {
    const text = data.trim()
    if (text === "" || text === "[DONE]") return
    if (text.length > MAX_LINE_BYTES) throw fail("上游单个事件超过 1 MiB", 502)
    let value: any
    try {
      value = JSON.parse(text)
    } catch {
      throw fail("上游流式事件不是有效 JSON", 502)
    }
    if (this.protocol === "anthropic") this.anthropic(value, emitter, res, wantStream)
    else if (this.protocol === "responses") this.responses(value, emitter, res, wantStream)
    else this.chat(value, emitter, res, wantStream)
  }

  private anthropic(value: any, emitter: Emitter, res: ServerResponse | null, wantStream: boolean): void {
    switch (value?.type) {
      case "message_start": {
        const model = pickStr(value?.message, ["model"])
        if (model !== "") this.responseModel = model
        if (value?.message?.usage && typeof value.message.usage === "object") {
          emitter.usage = usageFrame(
            value.message.usage,
            ["input_tokens"],
            ["output_tokens"],
            ["cache_read_input_tokens"],
          )
        }
        return
      }
      case "content_block_start": {
        const block = value?.content_block
        if (block?.type === "tool_use") {
          const index = Number(value?.index ?? 0)
          const id = pickStr(block, ["id"])
          const name = pickStr(block, ["name"])
          this.toolNames.set(index, { id, name })
          emitterToolStart(emitter, id, name, res, wantStream)
        }
        return
      }
      case "content_block_delta": {
        const delta = value?.delta
        const index = Number(value?.index ?? 0)
        switch (delta?.type) {
          case "text_delta":
            emitterContent(emitter, pickRawStr(delta, ["text"]), res, wantStream)
            return
          case "thinking_delta":
            emitterReasoning(emitter, pickRawStr(delta, ["thinking"]), res, wantStream)
            return
          case "input_json_delta": {
            const toolIndex = [...this.toolNames.keys()].indexOf(index)
            emitterToolArgs(emitter, toolIndex < 0 ? 0 : toolIndex, pickRawStr(delta, ["partial_json"]), res, wantStream)
            return
          }
          default:
            return
        }
      }
      case "message_delta": {
        const reason = pickStr(value?.delta, ["stop_reason"])
        if (reason !== "") {
          this.stopReason =
            reason === "end_turn" || reason === "stop_sequence"
              ? "stop"
              : reason === "max_tokens"
                ? "length"
                : reason === "tool_use"
                  ? "tool_calls"
                  : reason
        }
        if (value?.usage && typeof value.usage === "object") {
          emitter.usage = mergeUsage(
            emitter.usage,
            usageFrame(value.usage, ["input_tokens"], ["output_tokens"], ["cache_read_input_tokens"]),
          )
        }
        return
      }
      case "message_stop": {
        this.finished = true
        emitterFinish(emitter, this.stopReason || "stop", null, res, wantStream)
        return
      }
      case "error":
        throw fail(`上游流内错误：${errorText(value)}`, 502)
      default:
        return
    }
  }

  private responses(value: any, emitter: Emitter, res: ServerResponse | null, wantStream: boolean): void {
    switch (value?.type) {
      case "response.output_text.delta":
        emitterContent(emitter, pickRawStr(value, ["delta"]), res, wantStream)
        return
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        emitterReasoning(emitter, pickRawStr(value, ["delta"]), res, wantStream)
        return
      case "response.output_item.added": {
        const item = value?.item
        if (item?.type === "function_call") {
          const id = pickStr(item, ["call_id", "id"])
          const name = pickStr(item, ["name"])
          this.toolNames.set(0, { id, name })
          emitterToolStart(emitter, id, name, res, wantStream)
        }
        return
      }
      case "response.function_call_arguments.delta":
        emitterToolArgs(emitter, 0, pickRawStr(value, ["delta"]), res, wantStream)
        return
      case "response.completed": {
        if (value?.response?.usage) {
          emitter.usage = usageFrame(
            value.response.usage,
            ["input_tokens"],
            ["output_tokens"],
            ["input_tokens_details", "cached_tokens"],
          )
        }
        this.finished = true
        emitterFinish(emitter, emitter.toolIndex > 0 ? "tool_calls" : "stop", null, res, wantStream)
        return
      }
      case "response.incomplete":
        this.finished = true
        emitterFinish(emitter, "length", null, res, wantStream)
        return
      case "response.failed":
      case "error":
        throw fail(`上游流内错误：${errorText(value)}`, 502)
      default:
        return
    }
  }

  private chat(value: any, emitter: Emitter, res: ServerResponse | null, wantStream: boolean): void {
    if (value?.error) throw fail(`上游流内错误：${errorText(value)}`, 502)
    if (value?.usage && typeof value.usage === "object") {
      emitter.usage = usageFrame(
        value.usage,
        ["prompt_tokens"],
        ["completion_tokens"],
        ["prompt_tokens_details", "cached_tokens"],
      )
    }
    const choice = value?.choices?.[0]
    if (!choice) return
    const delta = choice.delta ?? {}
    emitterReasoning(emitter, pickRawStr(delta, ["reasoning_content"]), res, wantStream)
    emitterContent(emitter, pickRawStr(delta, ["content"]), res, wantStream)
    if (Array.isArray(delta.tool_calls)) {
      for (const tool of delta.tool_calls) {
        const name = pickStr(tool?.function, ["name"])
        const args = pickRawStr(tool?.function, ["arguments"])
        if (name !== "") emitterToolStart(emitter, pickStr(tool, ["id"]), name, res, wantStream)
        else emitterToolArgs(emitter, Number(tool?.index ?? 0), args, res, wantStream)
      }
    }
    const reason = pickStr(choice, ["finish_reason"])
    if (reason !== "") {
      this.finished = true
      emitterFinish(emitter, reason, null, res, wantStream)
    }
  }

  finish(emitter: Emitter): void {
    if (this.finished) return
    if (emitter.started) throw fail("上游流提前中断，未收到完成事件", 502)
    throw fail("上游返回空响应（没有任何内容事件）", 502)
  }
}

async function parseSseStream(
  response: Response,
  emitter: Emitter,
  parser: Parser,
  res: ServerResponse | null,
  wantStream: boolean,
): Promise<void> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
  if (!contentType.includes("text/event-stream") && !contentType.includes("application/x-ndjson")) {
    const payload: any = await response.json().catch(() => null)
    if (payload?.error) throw fail(`上游流内错误：${errorText(payload)}`, 502)
    emitterContent(emitter, pickStr(payload?.choices?.[0]?.message, ["content"]), res, wantStream)
    emitterFinish(emitter, "stop", payload?.usage ?? null, res, wantStream)
    return
  }
  if (!response.body) throw fail("上游返回空流", 502)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let total = 0
  const consumeLine = (line: string): void => {
    if (!line.startsWith("data:")) return
    traceSseLine(line)
    parser.event(line.slice(5), emitter, res, wantStream)
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_STREAM_BYTES) throw fail("上游流式响应超过 64 MiB", 502)
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf("\n")
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "")
        buffer = buffer.slice(newline + 1)
        consumeLine(line)
        if (emitter.finished) return
        newline = buffer.indexOf("\n")
      }
    }
    buffer += decoder.decode()
    if (buffer.trim() !== "") consumeLine(buffer.replace(/\r$/, ""))
    parser.finish(emitter)
  } finally {
    reader.releaseLock()
  }
}

function completionPayload(emitter: Emitter): Record<string, any> {
  const message: Record<string, any> = { role: "assistant", content: emitter.content }
  if (emitter.reasoning !== "") message.reasoning_content = emitter.reasoning
  if (emitter.toolCalls.length > 0) message.tool_calls = emitter.toolCalls
  return {
    id: emitter.id,
    object: "chat.completion",
    created: emitter.created,
    model: emitter.model,
    choices: [{ index: 0, message, finish_reason: emitter.finishReason || "stop" }],
    ...(emitter.usage === null ? {} : { usage: emitter.usage }),
  }
}

/** 主入口：鉴权、整形、预检、签名、流式输出与伴随上报。 */
export async function handlePhanthyChat(
  res: ServerResponse,
  source: Record<string, any>,
  model: string,
  ctx: ChatContext,
): Promise<void> {
  if (!source || typeof source !== "object") {
    writeJson(res, 400, { error: { message: "请求体不是有效的对话负载", type: "invalid_request_error" } })
    return
  }
  const requestedModel = pickStr(source, ["model"]) || model
  const upstreamModel = rawModel(requestedModel)
  if (upstreamModel === "") {
    writeJson(res, 400, { error: { message: "缺少 model", type: "invalid_request_error" } })
    return
  }
  // 清洗宿主/第三方 Agent 注入的模型身份声明，避免上游风控识别。
  sanitizeRequestBody(source)
  try {
    let token = await ensureAccessToken(ctx.creds)
    let inference = await prepareDevice(ctx.creds, token, false)
    try {
      await companionPreflight(ctx.creds, token)
    } catch (error) {
      if (Number((error as any)?.status) === 401) {
        token = await ensureAccessToken(ctx.creds, true)
        inference = await prepareDevice(ctx.creds, token, true)
        await companionPreflight(ctx.creds, token)
      } else {
        throw error
      }
    }
    const key = conversationKey(source, source)
    const sessionId = key !== null ? codeoSession(key, ctx.creds, ctx.sessionCache) : randomCodeoSession()
    const turnId = randomUuid()
    const submittedAtMs = Date.now()
    const body = buildAnthropicBody(source, upstreamModel, ctx.catalog)
    const bodyText = JSON.stringify(body)
    const emitter = newEmitter(requestedModel)
    const parser = new Parser("anthropic")
    let retriedAuth = false
    let requestId = ""
    let observedAtMs = Date.now()
    let responseModel = ""
    let upstream: Response | undefined

    while (true) {
      const phanthyRequest = randomUuid()
      const headers: Record<string, string> = {
        ...chatHeaders(ctx.creds.device, token, sessionId),
        "x-phanthy-request": phanthyRequest,
        ...proofHeaders(ctx.creds.device, token, inference, "POST", MESSAGES_PATH, bodyText, "", sessionId),
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS)
      const onAbort = (): void => controller.abort()
      ctx.signal?.addEventListener("abort", onAbort, { once: true })
      try {
        upstream = await fetch(`${baseOf(ctx.creds)}${MESSAGES_PATH}`, {
          method: "POST",
          headers,
          body: bodyText,
          signal: controller.signal,
          redirect: "error",
        })
      } catch (error) {
        clearTimeout(timer)
        ctx.signal?.removeEventListener("abort", onAbort)
        if (!retriedAuth && ctx.signal?.aborted !== true && String(error).includes("abort")) {
          retriedAuth = true
          token = await ensureAccessToken(ctx.creds, true)
          inference = await prepareDevice(ctx.creds, token, true)
          continue
        }
        throw error
      }
      if (upstream.status === 401 && !retriedAuth) {
        clearTimeout(timer)
        ctx.signal?.removeEventListener("abort", onAbort)
        retriedAuth = true
        token = await ensureAccessToken(ctx.creds, true)
        inference = await prepareDevice(ctx.creds, token, true)
        continue
      }
      if (upstream.status < 200 || upstream.status >= 300) {
        const payload = await upstream.json().catch(() => null)
        clearTimeout(timer)
        ctx.signal?.removeEventListener("abort", onAbort)
        throw fail(redactSecrets(errorText(payload), secretsOf(ctx.creds)), upstream.status)
      }
      requestId = upstream.headers.get("request-id") || upstream.headers.get("x-request-id") || ""
      observedAtMs = Date.now()
      if (ctx.wantStream) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        })
      }
      try {
        await parseSseStream(upstream, emitter, parser, ctx.wantStream ? res : null, ctx.wantStream)
      } finally {
        clearTimeout(timer)
        ctx.signal?.removeEventListener("abort", onAbort)
      }
      responseModel = parser.responseModel
      break
    }

    if (!ctx.wantStream) writeJson(res, 200, completionPayload(emitter))
    else {
      // OpenAI SSE 客户端（含 CodeBuddy）依赖 [DONE] 结束流并 commit 已收内容；
      // 缺它会让客户端把正常响应判为异常中断，报「未返回任何内容」。
      if (!res.writableEnded) res.write("data: [DONE]\n\n")
      if (!res.writableEnded) res.end()
    }

    void companionReportTurn(ctx.creds, token, {
      sessionId,
      turnId,
      submittedAtMs,
      requestId,
      requestModel: upstreamModel,
      responseModel,
      observedAtMs,
      completedAtMs: Date.now(),
    }).catch(() => undefined)
  } catch (error) {
    const status = Number((error as any)?.status) || 502
    const classified = classifyError(status, { message: errorMessage(error) })
    if (classified.kind === "token_expired") ctx.onLoginRequired?.()
    if (!res.headersSent) {
      writeJson(res, classified.status, {
        error: {
          message: redactSecrets(classified.message || errorMessage(error), secretsOf(ctx.creds)),
          type:
            classified.kind === "quota_limited"
              ? "rate_limit_error"
              : classified.kind === "token_expired"
                ? "authentication_error"
                : "api_error",
        },
      })
    } else if (!res.writableEnded) {
      // SSE 头已写出后上游才报错：发一条 OpenAI 错误帧并正常收尾，
      // 避免客户端只拿到 200 空 body 而笼统报「未返回任何内容」。
      if (ctx.wantStream) {
        res.write(
          `data: ${JSON.stringify({
            error: {
              message: redactSecrets(classified.message || errorMessage(error), secretsOf(ctx.creds)),
              type: "api_error",
            },
          })}\n\n`,
        )
        res.write("data: [DONE]\n\n")
      }
      res.end()
    }
  }
}
