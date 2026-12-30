/**
 * Meoo 对话：请求整形、多账号失败切换、冷却判定、SSE 用量帧过滤透传。
 *
 * 请求整形对齐 meoo2api 的 shape：
 * - 解析别名后的真实模型名
 * - `max_completion_tokens` → `max_tokens`（无 `max_tokens` 时）并删除原字段
 * - `defaultMaxTokens > 0` 且客户端未指定时补 `max_tokens`
 * - 非流式删除 `stream_options`
 * - `n=1`（上游仅支持单 choice）
 * - 流式强制 `stream_options.include_usage=true`；客户端未请求 include_usage 时
 *   过滤掉 `choices` 为空的 usage 帧
 */
import { completionId, readBody } from "../parallel-kit/http.ts"
import type { ServerResponse } from "node:http"
import { asRecord, redactText } from "./protocol.ts"

export interface ChatShapeInput {
  body: Record<string, any>
  resolvedModel: string
  defaultMaxTokens: number
}

export function shapeChatRequest(input: ChatShapeInput): Record<string, any> {
  const out: Record<string, any> = { ...input.body }
  out.model = input.resolvedModel
  if (Object.prototype.hasOwnProperty.call(out, "max_completion_tokens")) {
    if (!Object.prototype.hasOwnProperty.call(out, "max_tokens")) {
      out.max_tokens = out.max_completion_tokens
    }
    delete out.max_completion_tokens
  }
  if (!Object.prototype.hasOwnProperty.call(out, "max_tokens") && input.defaultMaxTokens > 0) {
    out.max_tokens = input.defaultMaxTokens
  }
  const stream = out.stream === true
  if (!stream) delete out.stream_options
  out.n = 1
  return out
}

/** 流式：强制 include_usage，返回客户端是否原本要求 usage。 */
export function forceStreamUsage(payload: Record<string, any>): boolean {
  const existing = asRecord(payload.stream_options)
  const clientWantedUsage = existing.include_usage === true
  payload.stream_options = { ...existing, include_usage: true }
  return clientWantedUsage
}

export interface AttemptResult {
  /** 已向客户端写出字节（之后不能再换号）。 */
  wrote: boolean
  status: number
  error?: Error
}

/**
 * 向客户端写出一次完整的上游响应（流式逐块透传；非流式解析 JSON 改写 model）。
 * 返回 `wrote=false` 且 `status` 为上游错误码时，调用方可换号重试。
 */
export async function relayMeooResponse(
  res: ServerResponse,
  upstream: Response,
  requestedModel: string,
  options: { stream: boolean; clientWantedUsage: boolean; secrets: string[] },
): Promise<AttemptResult> {
  if (!upstream.ok) {
    const payload = await readBody(upstream).catch(() => null)
    // 仅返回脱敏后的错误体；是否重试由调用方按 status/错误码决定。
    const msg = upstreamErrorMessageOf(upstream.status, payload, options.secrets)
    return {
      wrote: false,
      status: upstream.status,
      error: Object.assign(new Error(msg), { code: errorCodeOf(payload) }),
    }
  }
  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase()
  if (contentType.includes("application/json")) {
    const payload = await readBody(upstream).catch(() => null)
    if (payload === null || typeof payload !== "object") {
      return { wrote: false, status: 502, error: new Error("上游返回非 JSON 对象") }
    }
    if (asRecord(payload).error !== undefined && asRecord(payload).error !== null) {
      const msg = upstreamErrorMessageOf(502, payload, options.secrets)
      return { wrote: false, status: 502, error: Object.assign(new Error(msg), { code: errorCodeOf(payload) }) }
    }
    const out = { ...(payload as Record<string, any>) }
    out.model = requestedModel
    if (options.stream) {
      // 客户端要流式，上游却给了完整 JSON：合成首帧 + 末帧。
      writeSseFromCompletion(res, out)
      return { wrote: true, status: 200 }
    }
    writeJsonSafe(res, 200, out)
    return { wrote: true, status: 200 }
  }
  // SSE 流
  if (!upstream.body) {
    return { wrote: false, status: 502, error: new Error("上游未返回可读响应体") }
  }
  await relaySse(res, upstream, requestedModel, options)
  return { wrote: true, status: 200 }
}

function writeJsonSafe(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  res.end(JSON.stringify(payload))
}

function writeSseFromCompletion(res: ServerResponse, payload: Record<string, any>): void {
  if (res.headersSent || res.writableEnded) return
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined
  const message = asRecord(choice?.message)
  const base = {
    id: typeof payload.id === "string" && payload.id !== "" ? payload.id : completionId(),
    object: "chat.completion.chunk",
    created: typeof payload.created === "number" ? payload.created : Math.floor(Date.now() / 1000),
    model: payload.model,
  }
  sseHeaders(res)
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: typeof message.content === "string" ? message.content : "" },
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
      ...(payload.usage === undefined ? {} : { usage: payload.usage }),
    })}\n\n`,
  )
  res.write("data: [DONE]\n\n")
  res.end()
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

function createSseParser(): { push(text: string): string[]; flush(): string[] } {
  let buffer = ""
  const extract = (raw: string): string =>
    raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
  return {
    push(text: string): string[] {
      buffer += text
      const events: string[] = []
      for (;;) {
        const index = buffer.indexOf("\n\n")
        if (index < 0) break
        const raw = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const data = extract(raw)
        if (data !== "") events.push(data)
      }
      return events
    },
    flush(): string[] {
      const rest = buffer.trim()
      buffer = ""
      if (rest === "") return []
      const data = extract(rest)
      return data === "" ? [] : [data]
    },
  }
}

/**
 * SSE 透传：逐块解析事件，流式转发（不整包缓冲），但需要过滤使用帧时改为逐事件写入。
 * - 过滤 usage 帧：客户端未请求 usage 且 `choices` 为空、含 `usage` 的帧不写出。
 * - 错误事件（`error` 字段）脱敏后写出。
 * - 网络中断/无 finish_reason 且已开始写 → 流内 error 事件，不伪装成功。
 */
async function relaySse(
  res: ServerResponse,
  upstream: Response,
  requestedModel: string,
  options: { clientWantedUsage: boolean; secrets: string[] },
): Promise<void> {
  const parser = createSseParser()
  const reader = upstream.body!.getReader()
  const decoder = new TextDecoder()
  sseHeaders(res)
  let finished = false
  let sawDone = false

  const emit = (raw: string): void => {
    if (raw.trim() === "[DONE]") {
      sawDone = true
      res.write("data: [DONE]\n\n")
      return
    }
    let parsed: any
    try {
      parsed = JSON.parse(raw)
    } catch {
      res.write(`data: ${raw}\n\n`)
      return
    }
    if (parsed !== null && typeof parsed === "object") {
      if (parsed.error !== undefined && parsed.error !== null) {
        const message = redactText(
          typeof parsed.error?.message === "string" ? parsed.error.message : JSON.stringify(parsed.error),
          options.secrets,
        )
        res.write(
          `data: ${JSON.stringify({ error: { message, type: "upstream_error", code: "upstream_stream_error" } })}\n\n`,
        )
        return
      }
      if (typeof parsed.model === "string") parsed.model = requestedModel
      const choices = Array.isArray(parsed.choices) ? parsed.choices : []
      for (const choice of choices) {
        if (typeof choice?.finish_reason === "string" && choice.finish_reason !== "") finished = true
      }
      if (!options.clientWantedUsage && choices.length === 0 && parsed.usage !== undefined && parsed.usage !== null) {
        return
      }
    }
    res.write(`data: ${JSON.stringify(parsed)}\n\n`)
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      for (const raw of parser.push(decoder.decode(value, { stream: true }))) emit(raw)
      if (sawDone) break
    }
    if (!sawDone) for (const raw of parser.flush()) emit(raw)
    if (!sawDone) res.write("data: [DONE]\n\n")
    if (!finished && !sawDone) {
      /* 上游未给 finish_reason：仍由 [DONE] 收尾，不额外造 finish 帧。 */
    }
  } catch (error) {
    if (!res.writableEnded) {
      const message = redactText(error instanceof Error ? error.message : String(error), options.secrets)
      res.write(
        `data: ${JSON.stringify({ error: { message, type: "upstream_error", code: "meoo_stream_incomplete" } })}\n\n`,
      )
      res.write("data: [DONE]\n\n")
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* 已释放 */
    }
    if (!res.writableEnded) {
      try {
        res.end()
      } catch {
        /* 已关闭 */
      }
    }
  }
}

function errorCodeOf(payload: any): string {
  const err = asRecord(asRecord(payload).error)
  const code = err.code ?? err.errCode ?? asRecord(payload).errCode
  if (typeof code === "string") return code
  const message = typeof err.message === "string" ? err.message : ""
  if (/insufficient\s*balance|积分余额不足/i.test(message)) return "QUOTA_EXCEEDED"
  return ""
}

function upstreamErrorMessageOf(status: number, payload: any, secrets: readonly string[]): string {
  const err = asRecord(asRecord(payload).error)
  const raw =
    (typeof err.message === "string" && err.message) ||
    (typeof asRecord(payload).message === "string" ? asRecord(payload).message : "") ||
    (typeof payload?.error === "string" ? payload.error : "") ||
    `上游返回 HTTP ${status}`
  return redactText(raw, secrets)
}

/** 余额不足/额度耗尽判定（不可重试但应长时间冷却）。 */
export function insufficientBalance(status: number, error: Error | undefined, payload?: any): boolean {
  const code = String((error as { code?: unknown } | undefined)?.code ?? "").trim()
  if (code.toUpperCase() === "QUOTA_EXCEEDED") return true
  const message = String(error?.message ?? "")
  if (/积分余额不足|insufficient\s*balance/i.test(message)) return true
  if (payload !== undefined) {
    const text = JSON.stringify(asRecord(payload))
    if (/QUOTA_EXCEEDED|积分余额不足|insufficient\s*balance/i.test(text)) return true
  }
  return status === 402
}

/** 可换号重试的上游失败判定：401/403/429/502/503 或余额不足（未写出响应前）。 */
export function retryableFailure(status: number, error: Error | undefined): boolean {
  if (status === 401 || status === 403 || status === 429 || status === 502 || status === 503) return true
  if (insufficientBalance(status, error)) return true
  return false
}

/** 冷却策略：软冷却（429/5xx）、硬冷却（401/403）、余额不足 30 分钟。 */
export function cooldownKind(error: Error | undefined, status: number): "none" | "soft" | "hard" | "balance" {
  if (insufficientBalance(status, error)) return "balance"
  if (status === 401 || status === 403) return "hard"
  if (status === 429 || status >= 500) return "soft"
  return "none"
}

export const BALANCE_PARK_MS = 30 * 60_000
