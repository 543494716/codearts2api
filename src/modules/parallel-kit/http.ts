/** 平行渠道共用的 HTTP / SSE 辅助。 */
import { Readable } from "node:stream"
import type { ServerResponse } from "node:http"

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function errorStatus(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === "number" && status >= 400 && status < 600 ? status : 500
}

export function fail(message: string, status = 500): Error {
  return Object.assign(new Error(message), { status })
}

export function writeJson(res: any, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  res.end(JSON.stringify(payload))
}

export async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
    return await fetch(url, { ...init, signal, redirect: init.redirect ?? "error" })
  } finally {
    clearTimeout(timer)
  }
}

export async function readBody(response: Response): Promise<any> {
  const text = await response.text()
  if (text === "") return null
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, 500) }
  }
}

export function upstreamErrorMessage(response: Response, payload: any, label: string): string {
  const raw =
    payload?.error?.message ??
    payload?.message ??
    payload?.errorMsg ??
    payload?.error_description ??
    (typeof payload?.error === "string" ? payload.error : "")
  const detail = typeof raw === "string" && raw.trim() !== "" ? `：${raw.trim().slice(0, 300)}` : ""
  const hints: Record<number, string> = {
    400: "请求未被接受（检查模型与参数）",
    401: "授权无效或已过期，请重新登录或更新凭据",
    402: "积分不足或计费权限受限",
    403: "访问被拒绝，请检查账号权限",
    429: "请求频率或用量受限，请稍后重试",
    504: "上游响应超时，请稍后重试",
  }
  const hint = hints[response.status] ?? (response.status >= 500 ? "上游服务异常，请稍后重试" : "请求失败")
  return `${label} 返回 HTTP ${response.status}（${hint}）${detail}`
}

/** 与上游 `@deepseek-ai/dsh-llm` 的 `CONTEXT_WINDOW_EXCEEDED_CODE` 对齐。 */
export const CONTEXT_WINDOW_EXCEEDED_CODE = "CONTEXT_WINDOW_EXCEEDED"

/** Structured provider code / phrase explicitly naming a context bound being exceeded. */
const STRUCTURED_CONTEXT_OVERFLOW = new RegExp(
  String.raw `(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-]` +
    String.raw `(?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])`,
  "i",
)
/** Request-size wording that ties "too large" directly to model context capacity. */
const TOO_LARGE_FOR_CONTEXT = new RegExp(
  String.raw `\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?` +
    String.raw `too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?` +
    String.raw `(?:model(?:'s)?\s+)?context(?:\s+window)?\b`,
  "i",
)
/** "Exceeds" wording is safe only when its object is explicitly the model context. */
const EXCEEDS_MODEL_CONTEXT = new RegExp(
  String.raw `\b(?:input|prompt|request|messages?)\b.{0,40}` +
    String.raw `\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}` +
    String.raw `\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b`,
  "i",
)

/** 判据照搬上游 `dsh-llm/lib/types/error.js:isContextWindowExceededError`。 */
export function isContextWindowExceededError(detail: string): boolean {
  return (
    STRUCTURED_CONTEXT_OVERFLOW.test(detail) ||
    /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i.test(detail) ||
    TOO_LARGE_FOR_CONTEXT.test(detail) ||
    /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i.test(detail) ||
    EXCEEDS_MODEL_CONTEXT.test(detail)
  )
}

/** 递归收集错误体里的所有字符串（code / type / message / extError.code …），口径对齐上游 `errorDetailForClassify`。 */
export function errorDetailText(payload: unknown): string {
  if (payload == null) return ""
  if (typeof payload === "string") return payload
  const parts: string[] = []
  const collect = (value: unknown) => {
    if (typeof value === "string") parts.push(value)
    else if (Array.isArray(value)) value.forEach(collect)
    else if (value && typeof value === "object") Object.values(value).forEach(collect)
  }
  collect(payload)
  return parts.join(" ")
}

/**
 * 对齐上游 `llm-adapter.js:httpErrorCode`：仅 `status === 400` 且上下文超限措辞命中时，
 * 把错误归一为带 `error.code = CONTEXT_WINDOW_EXCEEDED` 的 OpenAI 错误体，
 * 让 IDE / agent 据此触发自动压缩重试而不是硬失败；其余情况返回 null（沿用原错误体）。
 */
export function contextWindowErrorBody(status: number, payload: any): Record<string, unknown> | null {
  if (status !== 400) return null
  if (!isContextWindowExceededError(errorDetailText(payload))) return null
  const raw =
    payload?.error?.message ??
    payload?.message ??
    payload?.errorMsg ??
    payload?.error_description ??
    (typeof payload?.error === "string" ? payload.error : "")
  const message =
    typeof raw === "string" && raw.trim() !== "" ? raw : "上下文超出模型窗口，请压缩对话后重试"
  return {
    error: { message, type: "invalid_request_error", code: CONTEXT_WINDOW_EXCEEDED_CODE },
  }
}

/**
 * 渠道本地错误体的统一构造：对齐上游 `httpErrorCode`，在 `status === 400` 且
 * 措辞命中上下文超限时把 `code` 升级为 `CONTEXT_WINDOW_EXCEEDED`（让 agent 触发
 * 自动压缩重试），其余沿用传入的 `code`。
 */
export function channelErrorBody(
  status: number,
  message: string,
  code = "upstream_error",
): Record<string, unknown> {
  const classified = contextWindowErrorBody(status, message)
  if (classified) return classified
  return { error: { message, type: code, code } }
}

/** 响应旁路观察器：只读检测，不改写透传字节；回调异常不影响转发。 */
export interface OpenAiRelayObserver {
  json?: (payload: any, status: number) => void
  sse?: (data: string) => void
}

function safeObserve(fn: (() => void) | undefined): void {
  if (fn === undefined) return
  try {
    fn()
  } catch {
    /* 观察器失败不能中断上游响应 */
  }
}

/** 按 SSE 空行分帧提取 data 字段（多行 data 以换行拼接），供旁路检测。 */
function createSseDataObserver(onData: (data: string) => void): {
  feed: (chunk: Buffer) => void
  finish: () => void
} {
  let buffer = ""
  let data: string[] = []
  const maxBytes = 256 * 1024
  const emit = (): void => {
    if (data.length === 0) return
    const payload = data.join("\n")
    data = []
    if (payload !== "" && payload !== "[DONE]") safeObserve(() => onData(payload))
  }
  return {
    feed(chunk: Buffer) {
      buffer += chunk.toString("utf8")
      if (buffer.length > maxBytes) buffer = buffer.slice(-maxBytes)
      let index = buffer.indexOf("\n")
      while (index >= 0) {
        let line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.endsWith("\r")) line = line.slice(0, -1)
        if (line === "") emit()
        else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""))
          if (data.join("\n").length > maxBytes) data = []
        }
        index = buffer.indexOf("\n")
      }
    },
    finish() {
      emit()
    },
  }
}

/**
 * 把上游 OpenAI 兼容响应原样转给客户端：
 * - JSON：解析后把 `model` 改回客户端请求的模型名再返回；
 * - SSE：字节流原样透传（不重排 JSON，保留 usage/工具调用增量）。
 * 可选 observer 用于渠道旁路检测（如账号受限），默认行为不变。
 */
export async function relayOpenAiResponse(
  res: ServerResponse,
  upstream: Response,
  requestedModel: string,
  observer?: OpenAiRelayObserver,
): Promise<void> {
  const contentType = upstream.headers.get("content-type") ?? ""
  if (!upstream.ok) {
    const payload = await readBody(upstream).catch(() => null)
    safeObserve(() => observer?.json?.(payload, upstream.status))
    writeJson(
      res,
      upstream.status,
      contextWindowErrorBody(upstream.status, payload) ??
        payload ?? { error: { message: `上游返回 HTTP ${upstream.status}` } },
    )
    return
  }
  if (contentType.includes("text/event-stream")) {
    res.writeHead(200, { "content-type": contentType, "cache-control": "no-cache", connection: "keep-alive" })
    if (upstream.body) {
      const sse = observer?.sse === undefined ? undefined : createSseDataObserver(observer.sse)
      await new Promise<void>((resolve) => {
        const stream = Readable.fromWeb(upstream.body as any)
        stream.on("error", () => resolve())
        res.on("close", () => resolve())
        if (sse !== undefined) stream.on("data", (chunk: Buffer) => sse.feed(chunk))
        stream.pipe(res)
        stream.on("end", () => {
          sse?.finish()
          try {
            res.end()
          } catch {
            /* 已关闭 */
          }
          resolve()
        })
      })
    } else {
      res.end()
    }
    return
  }
  const payload = await readBody(upstream)
  safeObserve(() => observer?.json?.(payload, upstream.status))
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload) && "model" in payload) {
    payload.model = requestedModel
  }
  writeJson(res, 200, payload)
}

/** 将一段完整文本按 OpenAI 协议输出（流式时切成一个 delta + 末帧）。 */
export function sendOpenAiText(
  res: ServerResponse,
  options: { id: string; model: string; content: string; stream: boolean; usage?: unknown },
): void {
  const created = Math.floor(Date.now() / 1000)
  if (!options.stream) {
    writeJson(res, 200, {
      id: options.id,
      object: "chat.completion",
      created,
      model: options.model,
      choices: [{ index: 0, message: { role: "assistant", content: options.content }, finish_reason: "stop" }],
      ...(options.usage === undefined ? {} : { usage: options.usage }),
    })
    return
  }
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  })
  const chunk = (delta: Record<string, unknown>, finish: string | null) => {
    res.write(
      `data: ${JSON.stringify({
        id: options.id,
        object: "chat.completion.chunk",
        created,
        model: options.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    )
  }
  chunk({ role: "assistant", content: options.content }, null)
  chunk({}, "stop")
  res.write("data: [DONE]\n\n")
  res.end()
}

/** 供合成流式响应的计数器（`chatcmpl-...`）。 */
export function completionId(prefix = "chatcmpl"): string {
  return `${prefix}-${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`
}

export function maskSecret(value: string): string {
  const text = value.trim()
  if (text === "") return ""
  if (text.length <= 8) return "***"
  return `${text.slice(0, 4)}***${text.slice(-4)}`
}
