import type { ServerResponse } from "node:http"
import type { LogEntry } from "../../shared/types.ts"
import type { StoredAccount, StoredApiKey } from "../store/schema.ts"
import { SseDecoder, sseFrame } from "./sse.ts"
import { usageFrom, type CallResult, type UsageShape } from "./engine.ts"
import { ResponsesChatTranslator, responsesJsonToChat } from "./responses.ts"
import { truncate } from "../util.ts"

export interface RelayMeta {
  requestId: string
  key: StoredApiKey
  model: string
  upstreamModel: string
  startedAt: number
  idleMs: number
  account?: StoredAccount
}

function logOf(
  meta: RelayMeta,
  input: {
    status: number
    usage?: UsageShape
    firstTokenAt?: number
    error?: string
    account?: StoredAccount
  },
): LogEntry {
  const account = input.account ?? meta.account
  return {
    time: meta.startedAt,
    requestId: meta.requestId,
    model: meta.model,
    upstreamModel: meta.upstreamModel,
    keyId: meta.key.id,
    keyPrefix: meta.key.prefix,
    accountId: account?.id ?? "",
    accountName: account === undefined ? "" : account.nickname || account.name || account.accountId,
    stream: true,
    status: input.status,
    promptTokens: input.usage?.prompt ?? 0,
    completionTokens: input.usage?.completion ?? 0,
    cachedTokens: input.usage?.cached ?? 0,
    reasoningTokens: input.usage?.reasoning ?? 0,
    firstTokenMs: input.firstTokenAt === undefined ? 0 : input.firstTokenAt - meta.startedAt,
    durationMs: Date.now() - meta.startedAt,
    error: input.error ?? "",
  }
}

function streamHeaders(res: ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  })
}

function emptyStream(res: ServerResponse, meta: RelayMeta, result: CallResult): LogEntry {
  const out = JSON.stringify({
    error: { message: "上游没有返回流式响应体", type: "upstream_error", code: "empty_stream" },
  })
  res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" })
  res.end(out)
  return logOf(meta, { status: 502, error: "empty upstream stream", account: result.account })
}

/** Relay an OpenAI chat completion SSE stream to the client. */
export async function relayChatStream(res: ServerResponse, result: CallResult, meta: RelayMeta): Promise<LogEntry> {
  const reader = result.response.body?.getReader()
  if (reader === undefined) return emptyStream(res, meta, result)
  streamHeaders(res)
  const decoder = new SseDecoder()
  const textDecoder = new TextDecoder()
  let idleTimer: NodeJS.Timeout | undefined
  let sawDone = false
  let usage: UsageShape | undefined
  let firstTokenAt: number | undefined
  let error = ""
  const resetIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      result.controller.abort()
    }, meta.idleMs)
    idleTimer.unref?.()
  }
  resetIdle()

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      resetIdle()
      for (const event of decoder.push(textDecoder.decode(value, { stream: true }))) {
        if (event.data.trim() === "[DONE]") {
          sawDone = true
          res.write(event.raw)
          continue
        }
        let payload: unknown
        try {
          payload = JSON.parse(event.data)
        } catch {
          res.write(event.raw)
          continue
        }
        if (typeof payload === "object" && payload !== null) {
          const record = payload as Record<string, unknown>
          const parsedUsage = usageFrom(record)
          if (parsedUsage !== undefined) usage = parsedUsage
          if (firstTokenAt === undefined && hasContent(record)) firstTokenAt = Date.now()
          if (typeof record["model"] === "string" && record["model"] !== meta.model) {
            record["model"] = meta.model
          }
          res.write(sseFrame(record))
        } else {
          res.write(event.raw)
        }
      }
    }
    for (const event of decoder.flush()) {
      if (event.data.trim() === "[DONE]") sawDone = true
      res.write(event.raw)
    }
    if (!sawDone) res.write(sseFrame("[DONE]"))
    res.end()
    return logOf(meta, {
      status: 200,
      usage,
      ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
      account: result.account,
    })
  } catch (caught: unknown) {
    error = caught instanceof Error ? caught.message : String(caught)
    if (!res.writableEnded) {
      if (!sawDone) {
        res.write(sseFrame({ error: { message: truncate(error, 300), type: "upstream_stream_error" } }))
        res.write(sseFrame("[DONE]"))
      }
      res.end()
    }
    return logOf(meta, {
      status: 502,
      usage,
      error,
      account: result.account,
      ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
    })
  } finally {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    void reader.cancel().catch(() => undefined)
  }
}

/** Relay an OpenAI Responses SSE stream, parsing usage but preserving events. */
export async function relayResponsesStream(
  res: ServerResponse,
  result: CallResult,
  meta: RelayMeta,
): Promise<LogEntry> {
  const reader = result.response.body?.getReader()
  if (reader === undefined) return emptyStream(res, meta, result)
  streamHeaders(res)
  const decoder = new SseDecoder()
  const textDecoder = new TextDecoder()
  let idleTimer: NodeJS.Timeout | undefined
  let usage: UsageShape | undefined
  let firstTokenAt: number | undefined
  let error = ""
  const resetIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => result.controller.abort(), meta.idleMs)
    idleTimer.unref?.()
  }
  resetIdle()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      resetIdle()
      for (const event of decoder.push(textDecoder.decode(value, { stream: true }))) {
        res.write(event.raw)
        if (event.data.trim() === "[DONE]" || event.data.trim() === "") continue
        try {
          const payload = JSON.parse(event.data) as Record<string, unknown>
          const parsedUsage = usageFrom(payload)
          if (parsedUsage !== undefined) usage = parsedUsage
          if (
            firstTokenAt === undefined &&
            (payload["type"] === "response.output_text.delta" || payload["type"] === "response.output_item.added")
          ) {
            firstTokenAt = Date.now()
          }
        } catch {
          // Non-JSON data is forwarded verbatim.
        }
      }
    }
    for (const event of decoder.flush()) res.write(event.raw)
    res.end()
    return logOf(meta, {
      status: 200,
      usage,
      ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
      account: result.account,
    })
  } catch (caught: unknown) {
    error = caught instanceof Error ? caught.message : String(caught)
    if (!res.writableEnded) res.end()
    return logOf(meta, { status: 502, usage, error, account: result.account })
  } finally {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    void reader.cancel().catch(() => undefined)
  }
}

function hasContent(record: Record<string, unknown>): boolean {
  const choices = Array.isArray(record["choices"]) ? record["choices"] : []
  const first = choices[0]
  if (typeof first !== "object" || first === null) return false
  const delta = (first as Record<string, unknown>)["delta"]
  if (typeof delta !== "object" || delta === null) return false
  const d = delta as Record<string, unknown>
  return (
    (typeof d["content"] === "string" && d["content"] !== "") ||
    (typeof d["reasoning_content"] === "string" && d["reasoning_content"] !== "") ||
    Array.isArray(d["tool_calls"])
  )
}

export interface ResponsesChatRelayOptions {
  /** 客户端请求里是否要求流式返回 usage（stream_options.include_usage）。 */
  includeUsage: boolean
}

function writeJsonSse(res: ServerResponse, payload: unknown, meta: RelayMeta, includeUsage: boolean): void {
  const data = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {}
  const id = typeof data["id"] === "string" && data["id"] !== "" ? data["id"] : `chatcmpl-${meta.requestId}`
  const created =
    typeof data["created"] === "number" && Number.isFinite(data["created"])
      ? Math.floor(data["created"])
      : Math.floor(meta.startedAt / 1000)
  const chunk = (
    delta: Record<string, unknown>,
    finish: string | null = null,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    object: "chat.completion.chunk",
    created,
    model: meta.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })
  res.write(sseFrame(chunk({ role: "assistant" })))
  const choices = Array.isArray(data["choices"]) ? data["choices"] : []
  const message =
    typeof choices[0] === "object" && choices[0] !== null
      ? (choices[0] as Record<string, unknown>)["message"]
      : undefined
  const msg = typeof message === "object" && message !== null ? (message as Record<string, unknown>) : {}
  const content = typeof msg["content"] === "string" ? msg["content"] : ""
  const reasoning = typeof msg["reasoning_content"] === "string" ? msg["reasoning_content"] : ""
  if (reasoning !== "") res.write(sseFrame(chunk({ reasoning_content: reasoning })))
  if (content !== "") res.write(sseFrame(chunk({ content })))
  if (Array.isArray(msg["tool_calls"])) {
    res.write(sseFrame(chunk({ tool_calls: msg["tool_calls"] })))
  }
  const finishReason =
    typeof choices[0] === "object" &&
    choices[0] !== null &&
    typeof (choices[0] as Record<string, unknown>)["finish_reason"] === "string"
      ? ((choices[0] as Record<string, unknown>)["finish_reason"] as string)
      : "stop"
  const usage = typeof data["usage"] === "object" && data["usage"] !== null ? data["usage"] : undefined
  const extra = usage !== undefined && includeUsage ? { usage } : {}
  res.write(sseFrame(chunk({}, finishReason, extra)))
  res.write(sseFrame("[DONE]"))
}

/**
 * 把上游 Responses 流翻译成 chat.completion.chunk SSE。
 * 上游返回 JSON（非 SSE）时同样转成 SSE，保证客户端拿到的协议一致。
 */
export async function relayResponsesToChatStream(
  res: ServerResponse,
  result: CallResult,
  meta: RelayMeta,
  options: ResponsesChatRelayOptions,
): Promise<LogEntry> {
  const reader = result.response.body?.getReader()
  if (reader === undefined) return emptyStream(res, meta, result)
  const contentType = result.response.headers.get("content-type") ?? ""
  if (contentType.includes("application/json")) {
    const text = await readBodyText(reader)
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      payload = undefined
    }
    if (typeof payload === "object" && payload !== null) {
      const record = payload as Record<string, unknown>
      if (record["error"] !== undefined) {
        streamHeadersSafe(res)
        res.write(sseFrame({ error: record["error"] }))
        res.write(sseFrame("[DONE]"))
        res.end()
        return logOf(meta, {
          status: 502,
          error: truncate(JSON.stringify(record["error"]), 300),
          account: result.account,
        })
      }
      streamHeaders(res)
      const converted =
        typeof record["object"] === "string" && record["object"] === "chat.completion"
          ? record
          : responsesJsonToChat(record, meta.model, `chatcmpl-${meta.requestId}`)
      writeJsonSse(res, converted, meta, options.includeUsage)
      res.end()
      const usage = usageFrom(converted)
      return logOf(meta, { status: 200, usage, firstTokenAt: Date.now(), account: result.account })
    }
    return emptyStream(res, meta, result)
  }

  streamHeaders(res)
  const translator = new ResponsesChatTranslator({
    id: `chatcmpl-${meta.requestId}`,
    created: Math.floor(meta.startedAt / 1000),
    model: meta.model,
    includeUsage: options.includeUsage,
  })
  res.write(sseFrame(translator.role()))
  const decoder = new SseDecoder()
  const textDecoder = new TextDecoder()
  let idleTimer: NodeJS.Timeout | undefined
  let finished = false
  let usage: UsageShape | undefined
  let firstTokenAt: number | undefined
  let error = ""
  const resetIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => result.controller.abort(), meta.idleMs)
    idleTimer.unref?.()
  }
  resetIdle()
  const handle = (eventType: string, data: string): void => {
    const translated = translator.push(eventType, data)
    for (const payload of translated.payloads) {
      if (typeof payload === "string") {
        res.write(sseFrame(payload))
        if (payload === "[DONE]") finished = true
        continue
      }
      if (firstTokenAt === undefined && hasContent(payload)) firstTokenAt = Date.now()
      if (payload["error"] !== undefined) {
        finished = true
        error = truncate(JSON.stringify(payload["error"]), 300)
      }
      res.write(sseFrame(payload))
    }
    if (translated.done) finished = true
    if (translator.usage !== undefined) usage = translator.usage
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      resetIdle()
      for (const event of decoder.push(textDecoder.decode(value, { stream: true }))) {
        if (event.data.trim() === "[DONE]") continue
        handle(event.event, event.data)
      }
    }
    for (const event of decoder.flush()) {
      if (event.data.trim() !== "[DONE]") handle(event.event, event.data)
    }
    if (!finished) {
      for (const payload of translator.finish().payloads) {
        res.write(sseFrame(payload))
      }
      if (translator.usage !== undefined) usage = translator.usage
    }
    res.end()
    return logOf(meta, {
      status: error === "" ? 200 : 502,
      usage,
      ...(error === "" ? {} : { error }),
      ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
      account: result.account,
    })
  } catch (caught: unknown) {
    error = caught instanceof Error ? caught.message : String(caught)
    if (!res.writableEnded) {
      if (!finished) {
        res.write(sseFrame({ error: { message: truncate(error, 300), type: "upstream_stream_error" } }))
        res.write(sseFrame("[DONE]"))
      }
      res.end()
    }
    return logOf(meta, {
      status: 502,
      usage,
      error,
      account: result.account,
      ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
    })
  } finally {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    void reader.cancel().catch(() => undefined)
  }
}

async function readBodyText(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value !== undefined) out += decoder.decode(value, { stream: true })
  }
  out += decoder.decode()
  return out
}

function streamHeadersSafe(res: ServerResponse): void {
  if (!res.headersSent) res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" })
}
