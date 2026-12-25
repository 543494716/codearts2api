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

/**
 * 把上游 OpenAI 兼容响应原样转给客户端：
 * - JSON：解析后把 `model` 改回客户端请求的模型名再返回；
 * - SSE：字节流原样透传（不重排 JSON，保留 usage/工具调用增量）。
 */
export async function relayOpenAiResponse(
  res: ServerResponse,
  upstream: Response,
  requestedModel: string,
): Promise<void> {
  const contentType = upstream.headers.get("content-type") ?? ""
  if (!upstream.ok) {
    const payload = await readBody(upstream).catch(() => null)
    writeJson(res, upstream.status, payload ?? { error: { message: `上游返回 HTTP ${upstream.status}` } })
    return
  }
  if (contentType.includes("text/event-stream")) {
    res.writeHead(200, { "content-type": contentType, "cache-control": "no-cache", connection: "keep-alive" })
    if (upstream.body) {
      await new Promise<void>((resolve) => {
        const stream = Readable.fromWeb(upstream.body as any)
        stream.on("error", () => resolve())
        res.on("close", () => resolve())
        stream.pipe(res)
        stream.on("end", () => {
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
