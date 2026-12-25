/**
 * SCNet → OpenAI 兼容对话转发。
 *
 * 上游固定流式（`stream: true` + `stream_options.include_usage`）；这里负责：
 * - 流式：逐帧转发 SSE，保证有 finish_reason 与 `[DONE]`；
 * - 非流式：聚合增量成标准 completion JSON；
 * - 上游意外返回 JSON 时，按客户端需求转成 SSE 或 completion。
 */
import type { ServerResponse } from "node:http"

import { completionId, errorMessage, writeJson } from "../parallel-kit/http.ts"
import {
  SCNET_LLM_BASE,
  SCNET_PREFIX,
  joinUrl,
  llmHeaders,
  readJson,
  redactText,
  scnetFail,
  upstreamFail,
  type ScnetCreds,
} from "./protocol.ts"

const MAX_STREAM_BYTES = 64 * 1024 * 1024
const STREAM_TIMEOUT_MS = 600_000

/** 剥掉 `scnet/` 前缀（大小写不敏感）得到上游模型 ID。 */
export function rawModel(model: string): string {
  const prefix = `${SCNET_PREFIX}/`
  return model.toLowerCase().startsWith(prefix) ? model.slice(prefix.length) : model
}

export function matchesScnetModel(model: string): boolean {
  return model.toLowerCase().startsWith(`${SCNET_PREFIX}/`)
}

/** 请求整形：剥前缀、强制流式、补 usage。 */
export function shapeRequest(body: Record<string, any>, model: string): Record<string, any> {
  const next: Record<string, any> = { ...body, model: rawModel(model), stream: true }
  const options =
    typeof next["stream_options"] === "object" && next["stream_options"] !== null
      ? { ...(next["stream_options"] as Record<string, any>) }
      : {}
  options["include_usage"] = true
  next["stream_options"] = options
  return next
}

function secretsOf(creds: ScnetCreds): string[] {
  return [creds.apiKey, creds.accessToken, creds.password ?? ""].filter((item) => item !== "")
}

/* ---------------------------------------------------------------- 聚合 */

interface Aggregated {
  content: string
  reasoning: string
  toolCalls: any[]
  finishReason: string
  usage: any
  id: string
  created: number
  model: string
}

function emptyAggregate(): Aggregated {
  return {
    content: "",
    reasoning: "",
    toolCalls: [],
    finishReason: "",
    usage: undefined,
    id: "",
    created: 0,
    model: "",
  }
}

function mergeToolCalls(target: any[], incoming: any[]): void {
  for (const call of incoming) {
    const index = typeof call?.index === "number" ? call.index : target.length
    const existing = target.find((item) => item?.index === index)
    if (existing === undefined) {
      target.push({ ...call, index })
      continue
    }
    if (typeof call?.id === "string" && call.id !== "") existing.id = call.id
    if (typeof call?.type === "string" && call.type !== "") existing.type = call.type
    const args = call?.function?.arguments
    if (typeof args === "string" && args !== "") {
      existing.function = { ...existing.function }
      existing.function.arguments = `${existing.function.arguments ?? ""}${args}`
    }
    const name = call?.function?.name
    if (typeof name === "string" && name !== "") {
      existing.function = { ...existing.function, name }
    }
  }
}

function absorbChunk(aggregate: Aggregated, chunk: any): void {
  if (typeof chunk?.id === "string" && aggregate.id === "") aggregate.id = chunk.id
  if (typeof chunk?.created === "number" && aggregate.created === 0) aggregate.created = chunk.created
  if (typeof chunk?.model === "string" && aggregate.model === "") aggregate.model = chunk.model
  if (chunk?.usage !== undefined && chunk?.usage !== null) aggregate.usage = chunk.usage
  const choices = Array.isArray(chunk?.choices) ? chunk.choices : []
  for (const choice of choices) {
    const delta = choice?.delta ?? {}
    if (typeof delta?.content === "string") aggregate.content += delta.content
    const reasoning = delta?.reasoning_content ?? delta?.reasoning
    if (typeof reasoning === "string") aggregate.reasoning += reasoning
    if (Array.isArray(delta?.tool_calls)) mergeToolCalls(aggregate.toolCalls, delta.tool_calls)
    if (typeof choice?.finish_reason === "string" && choice.finish_reason !== "") {
      aggregate.finishReason = choice.finish_reason
    }
  }
}

function completionPayload(aggregate: Aggregated, requestedModel: string): Record<string, any> {
  const message: Record<string, any> = { role: "assistant", content: aggregate.content }
  if (aggregate.reasoning !== "") message["reasoning_content"] = aggregate.reasoning
  if (aggregate.toolCalls.length > 0) message["tool_calls"] = aggregate.toolCalls
  return {
    id: aggregate.id !== "" ? aggregate.id : completionId(),
    object: "chat.completion",
    created: aggregate.created !== 0 ? aggregate.created : Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason:
          aggregate.finishReason !== ""
            ? aggregate.finishReason
            : aggregate.toolCalls.length > 0
              ? "tool_calls"
              : "stop",
      },
    ],
    ...(aggregate.usage === undefined ? {} : { usage: aggregate.usage }),
  }
}

/* ---------------------------------------------------------------- SSE */

/** 逐行切 SSE，返回完整 `data:` 载荷（不含前缀）。 */
function createSseParser(): { push(text: string): string[]; flush(): string[] } {
  let buffer = ""
  return {
    push(text: string): string[] {
      buffer += text
      const events: string[] = []
      for (;;) {
        const index = buffer.indexOf("\n\n")
        if (index < 0) break
        const raw = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const data = raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
        if (data !== "") events.push(data)
      }
      return events
    },
    flush(): string[] {
      const rest = buffer.trim()
      buffer = ""
      if (rest === "") return []
      const data = rest
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n")
      return data === "" ? [] : [data]
    },
  }
}

function sseHeaders(res: ServerResponse): void {
  if (res.headersSent) return
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
}

/** 改写首帧：把 `model` 换回客户端请求名（保留其余字段）。 */
function rewire(raw: string, requestedModel: string): string {
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === "object" && parsed !== null) parsed.model = requestedModel
    return JSON.stringify(parsed)
  } catch {
    return raw
  }
}

/* ---------------------------------------------------------------- 主流程 */

export interface ScnetChatOptions {
  creds: ScnetCreds
  signal?: AbortSignal
  /** 客户端是否要求流式（body.stream === true）。 */
  wantStream: boolean
  /** 会话失效回调（401 时触发一次）。 */
  onLoginRequired?: () => void
}

export async function handleScnetChat(
  res: ServerResponse,
  body: Record<string, any>,
  model: string,
  options: ScnetChatOptions,
): Promise<void> {
  const { creds, signal, wantStream } = options
  if (creds.apiKey === "") {
    writeJson(res, 401, {
      error: { message: "scnet 渠道尚未登录账号，请在管理页 /scnet 完成登录", type: "login_required" },
    })
    return
  }
  const secrets = secretsOf(creds)
  const payload = shapeRequest(body, model)

  let upstream: Response
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      upstream = await fetch(joinUrl(SCNET_LLM_BASE, "/chat/completions"), {
        method: "POST",
        headers: llmHeaders(creds.apiKey, "text/event-stream"),
        body: JSON.stringify(payload),
        signal: combined,
      })
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    writeJson(res, 502, {
      error: { message: redactText(`SCNet 请求失败：${errorMessage(error)}`, secrets), type: "upstream_error" },
    })
    return
  }

  if (!upstream.ok) {
    const errorBody = await readJson(upstream).catch(() => null)
    const failure = upstreamFail(upstream.status, errorBody)
    if (failure.code === "login_required") options.onLoginRequired?.()
    writeJson(res, failure.status, {
      error: { message: redactText(failure.message, secrets), type: failure.code, code: failure.code },
    })
    return
  }

  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase()
  if (contentType.includes("text/html")) {
    writeJson(res, 502, {
      error: { message: "SCNet 返回了网页而不是模型回答（可能被网关拦截）", type: "protocol_error" },
    })
    return
  }

  // 上游意外返回一次性 JSON：按客户端需求转换。
  if (contentType.includes("application/json")) {
    const oneShot = await readJson(upstream).catch(() => null)
    if (oneShot?.error !== undefined && oneShot?.error !== null) {
      const failure = upstreamFail(502, oneShot)
      writeJson(res, failure.status, {
        error: { message: redactText(failure.message, secrets), type: failure.code, code: failure.code },
      })
      return
    }
    relayOneShot(res, oneShot, model, wantStream)
    return
  }

  await relayStream(res, upstream, model, { wantStream, secrets, signal })
}

/** 上游直接给完整 completion：非流式原样改 model，流式拆成首帧 + 末帧。 */
function relayOneShot(res: ServerResponse, payload: any, model: string, wantStream: boolean): void {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : undefined
  const message = choice?.message ?? {}
  if (!wantStream) {
    writeJson(res, 200, {
      ...(typeof payload === "object" && payload !== null ? payload : {}),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: typeof message.content === "string" ? message.content : "",
            ...(Array.isArray(message.tool_calls) ? { tool_calls: message.tool_calls } : {}),
          },
          finish_reason: typeof choice?.finish_reason === "string" ? choice.finish_reason : "stop",
        },
      ],
    })
    return
  }
  const base = {
    id: typeof payload?.id === "string" ? payload.id : completionId(),
    object: "chat.completion.chunk",
    created: typeof payload?.created === "number" ? payload.created : Math.floor(Date.now() / 1000),
    model,
  }
  sseHeaders(res)
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: typeof message.content === "string" ? message.content : "",
            ...(Array.isArray(message.tool_calls) ? { tool_calls: message.tool_calls } : {}),
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  )
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: typeof choice?.finish_reason === "string" ? choice.finish_reason : "stop",
        },
      ],
      ...(payload?.usage === undefined ? {} : { usage: payload.usage }),
    })}\n\n`,
  )
  res.write("data: [DONE]\n\n")
  res.end()
}

/** 流式转发：边解析边写；客户端要求非流式时聚合成 completion。 */
async function relayStream(
  res: ServerResponse,
  upstream: Response,
  model: string,
  options: { wantStream: boolean; secrets: string[]; signal?: AbortSignal },
): Promise<void> {
  const parser = createSseParser()
  const aggregate = emptyAggregate()
  let bytes = 0
  let finished = false
  let done = false
  let sawAnyData = false
  let started = false

  const write = (chunk: string): void => {
    if (!options.wantStream || done) return
    if (!started) {
      sseHeaders(res)
      started = true
    }
    res.write(chunk)
  }

  const handleEvent = (raw: string): void => {
    if (done) return
    if (raw.trim() === "[DONE]") {
      done = true
      return
    }
    let parsed: any
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (parsed?.error !== undefined && parsed?.error !== null) {
      const failure = upstreamFail(502, parsed)
      const message = redactText(failure.message, options.secrets)
      if (options.wantStream && started) {
        write(`data: ${JSON.stringify({ error: { message, type: failure.code, code: failure.code } })}\n\n`)
        write("data: [DONE]\n\n")
        done = true
        return
      }
      throw scnetFail(message, failure.status, failure.code)
    }
    sawAnyData = true
    absorbChunk(aggregate, parsed)
    const hasFinish = Array.isArray(parsed?.choices)
      ? parsed.choices.some((choice: any) => typeof choice?.finish_reason === "string" && choice.finish_reason !== "")
      : false
    if (hasFinish) finished = true
    if (options.wantStream) write(`data: ${rewire(raw, model)}\n\n`)
  }

  const reader = upstream.body?.getReader()
  if (reader === undefined) {
    writeJson(res, 502, { error: { message: "SCNet 未返回可读响应体", type: "upstream_error" } })
    return
  }
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done: eof, value } = await reader.read()
      if (eof) break
      bytes += value.byteLength
      if (bytes > MAX_STREAM_BYTES) {
        throw new Error("SCNet 单次回答超过 64 MiB 限制")
      }
      for (const raw of parser.push(decoder.decode(value, { stream: true }))) handleEvent(raw)
      if (done) break
    }
    if (!done) {
      for (const raw of parser.flush()) handleEvent(raw)
    }
  } catch (error) {
    const message = redactText(`SCNet 流中断：${errorMessage(error)}`, options.secrets)
    if (options.wantStream && started && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({ error: { message, type: "upstream_error", code: "scnet_stream_incomplete" } })}\n\n`,
      )
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    writeJson(res, 502, { error: { message, type: "upstream_error", code: "scnet_stream_incomplete" } })
    return
  } finally {
    reader.releaseLock()
  }

  if (!sawAnyData) {
    writeJson(res, 502, {
      error: { message: "SCNet 持续返回空事件，没有有效回答", type: "upstream_error", code: "scnet_empty_stream" },
    })
    return
  }

  if (!options.wantStream) {
    writeJson(res, 200, completionPayload(aggregate, model))
    return
  }

  if (!started) {
    sseHeaders(res)
    started = true
  }
  // 上游缺 finish_reason 时补一帧，保证客户端能正常收尾。
  if (!finished) {
    res.write(
      `data: ${JSON.stringify({
        id: aggregate.id !== "" ? aggregate.id : completionId(),
        object: "chat.completion.chunk",
        created: aggregate.created !== 0 ? aggregate.created : Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: aggregate.toolCalls.length > 0 ? "tool_calls" : "stop",
          },
        ],
      })}\n\n`,
    )
  }
  if (!done) res.write("data: [DONE]\n\n")
  res.end()
}
