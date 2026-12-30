/**
 * Capy 公开 API 客户端（`https://api.capy.ai/api/v1/*`，Bearer org API Key `capy_...`）。
 *
 * 与业务 API 完全独立：API Key 不轮换，用于原生 SSE 读流（`/threads/{id}/stream`）与用量/余额查询。
 * 线程创建仍走 `/app`（公开端点创建无 project 线程不可用）。
 */
import { CapyError, CAPY_USER_AGENT, asRecord, str, truncateText, type FetchLike } from "./protocol.ts"

export interface CapySseFrame {
  event: string
  data: string
  id: string
}

/** 一行 SSE 流解析器：按空行分帧，多行 data 以换行拼接（与参考实现 ReadSSE 一致）。 */
export function createSseFrameParser(): {
  push(chunk: string): CapySseFrame[]
  flush(): CapySseFrame[]
} {
  let buffer = ""
  let cur: CapySseFrame = { event: "", data: "", id: "" }
  let dataLines: string[] = []
  let seen = false

  const flushFrame = (): CapySseFrame | null => {
    if (!seen) return null
    const frame: CapySseFrame = { event: cur.event, data: dataLines.join("\n"), id: cur.id }
    cur = { event: "", data: "", id: "" }
    dataLines = []
    seen = false
    return frame
  }

  const consumeLines = (): CapySseFrame[] => {
    const frames: CapySseFrame[] = []
    for (;;) {
      const index = buffer.indexOf("\n")
      if (index < 0) break
      let line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      if (line === "") {
        const frame = flushFrame()
        if (frame !== null) frames.push(frame)
        continue
      }
      if (line.startsWith(":")) continue // 注释 / keep-alive
      const colon = line.indexOf(":")
      if (colon < 0) continue
      const field = line.slice(0, colon)
      const value = line.slice(colon + 1).replace(/^ /, "")
      seen = true
      if (field === "event") cur.event = value
      else if (field === "data") dataLines.push(value)
      else if (field === "id") cur.id = value
    }
    return frames
  }

  return {
    push(chunk: string): CapySseFrame[] {
      buffer += chunk
      return consumeLines()
    },
    flush(): CapySseFrame[] {
      const frames: CapySseFrame[] = []
      if (buffer.trim() !== "") {
        // 末尾没有换行的残余行也按一行处理
        const lines = buffer.split(/\r?\n/)
        buffer = ""
        for (const line of lines) {
          if (line === "") continue
          const colon = line.indexOf(":")
          if (colon < 0) continue
          const field = line.slice(0, colon)
          const value = line.slice(colon + 1).replace(/^ /, "")
          seen = true
          if (field === "event") cur.event = value
          else if (field === "data") dataLines.push(value)
          else if (field === "id") cur.id = value
        }
      }
      const last = flushFrame()
      if (last !== null) frames.push(last)
      return frames
    },
  }
}

/**
 * 公开 SSE 的增量累加器（对齐参考实现 `publicapi.Accumulator`）：
 * - `assistant` 帧的文本可能是累计快照或独立分片，按前缀判断；
 * - `transcript` 帧的已提交文本是权威结果；
 * - `error` 帧记录错误，`done` 标记结束。
 */
export class PublicAccumulator {
  private readonly perCall = new Map<string, string>()
  private live = ""
  private final = ""
  private done = false
  private err: CapyError | null = null

  frame(frame: CapySseFrame): string {
    if (frame.event === "assistant") {
      let parsed: any = null
      try {
        parsed = JSON.parse(frame.data)
      } catch {
        return ""
      }
      const text = typeof parsed?.text === "string" ? parsed.text : ""
      const callId = typeof parsed?.callId === "string" ? parsed.callId : ""
      if (text === "") return ""
      const prev = this.perCall.get(callId) ?? ""
      let delta: string
      if (text.startsWith(prev)) {
        this.perCall.set(callId, text)
        delta = text.slice(prev.length)
      } else {
        this.perCall.set(callId, prev + text)
        delta = text
      }
      this.live += delta
      return delta
    }
    if (frame.event === "transcript") {
      let parsed: any = null
      try {
        parsed = JSON.parse(frame.data)
      } catch {
        return ""
      }
      if (parsed?.source !== "assistant") return ""
      const text = typeof parsed?.text === "string" ? parsed.text : ""
      if (text === "") return ""
      const grew = text.startsWith(this.live)
      this.final = text
      if (grew && text.length > this.live.length) {
        const delta = text.slice(this.live.length)
        this.live = text
        return delta
      }
      if (!grew && this.live === "") {
        this.live = text
        return text
      }
      return ""
    }
    if (frame.event === "error") {
      let parsed: any = null
      try {
        parsed = JSON.parse(frame.data)
      } catch {
        parsed = {}
      }
      const message =
        typeof parsed?.message === "string" && parsed.message !== "" ? parsed.message : "upstream stream error"
      const code = typeof parsed?.code === "string" ? parsed.code : "stream_error"
      this.err = new CapyError(`${code}: ${message}`, 502, code)
      return ""
    }
    if (frame.event === "done") {
      this.done = true
      return ""
    }
    return ""
  }

  text(): string {
    return this.final !== "" ? this.final : this.live
  }

  isDone(): boolean {
    return this.done
  }

  error(): CapyError | null {
    return this.err
  }
}

export interface CapyUsage {
  from?: string
  to?: string
  totals?: Record<string, any>
  tokens?: Record<string, any>
}

export interface CapyBalance {
  currency?: string
  remainingDollars?: number | null
  unlimited?: boolean
  periodStart?: string | null
  periodEnd?: string | null
}

export interface StreamOptions {
  /** 事件游标（不含）：该游标及之前的事件不会重放。 */
  after?: string
  /** 当前轮结束时关闭流。 */
  untilRun?: boolean
}

export class CapyPublicClient {
  constructor(
    private readonly apiBase: string,
    private readonly apiKey: string,
    private readonly timeoutMs: () => number = () => 30_000,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private base(): string {
    return `${this.apiBase.replace(/\/+$/, "")}/api/v1`
  }

  async json<T = any>(path: string): Promise<T> {
    if (this.apiKey === "") throw new CapyError("账号缺少 org API Key", 400, "no_api_key")
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs())
    try {
      let response: Response
      try {
        response = await this.fetchImpl(`${this.base()}${path}`, {
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            accept: "application/json",
            "user-agent": CAPY_USER_AGENT,
          },
          signal: controller.signal,
          redirect: "error",
        })
      } catch (error) {
        throw new CapyError(
          `公开 API 请求失败：${error instanceof Error ? error.message : String(error)}`,
          502,
          "public_transport",
        )
      }
      const text = await response.text().catch(() => "")
      if (!response.ok) {
        throw new CapyError(
          `公开 API ${path} 返回 HTTP ${response.status}：${truncateText(text, 200)}`,
          response.status,
          "public_error",
        )
      }
      try {
        return (text === "" ? {} : JSON.parse(text)) as T
      } catch {
        throw new CapyError(`公开 API ${path} 返回非 JSON`, 502, "public_bad_json")
      }
    } finally {
      clearTimeout(timer)
    }
  }

  getUsage(): Promise<CapyUsage> {
    return this.json<CapyUsage>("/usage")
  }

  getBalance(): Promise<CapyBalance> {
    return this.json<CapyBalance>("/usage/balance")
  }

  /**
   * 打开线程 SSE 流并逐帧回调；连接断开 / 非 200 抛错。
   * `signal` 用于取消（客户端断开 / 超时）。
   */
  async streamThread(
    threadId: string,
    options: StreamOptions,
    onFrame: (frame: CapySseFrame) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.apiKey === "") throw new CapyError("账号缺少 org API Key", 400, "no_api_key")
    const params = new URLSearchParams()
    if (options.untilRun === true) params.set("until", "run")
    if (options.after !== undefined && options.after !== "") params.set("after", options.after)
    const query = params.toString()
    const url = `${this.base()}/threads/${encodeURIComponent(threadId)}/stream${query === "" ? "" : `?${query}`}`
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      accept: "text/event-stream",
      "user-agent": CAPY_USER_AGENT,
    }
    if (options.after !== undefined && options.after !== "") headers["last-event-id"] = options.after

    let response: Response
    try {
      response = await this.fetchImpl(url, { headers, signal, redirect: "error" })
    } catch (error) {
      if ((error as any)?.name === "AbortError") throw new CapyError("公开 SSE 已取消", 499, "aborted")
      throw new CapyError(
        `公开 SSE 连接失败：${error instanceof Error ? error.message : String(error)}`,
        502,
        "public_stream_transport",
      )
    }
    if (response.status !== 200) {
      const text = await response.text().catch(() => "")
      throw new CapyError(
        `公开 SSE 返回 HTTP ${response.status}：${truncateText(text, 200)}`,
        response.status,
        "public_stream_error",
      )
    }
    const body = response.body
    if (body === null) throw new CapyError("公开 SSE 未返回可读响应体", 502, "public_stream_empty")
    const reader = body.getReader()
    const decoder = new TextDecoder()
    const parser = createSseFrameParser()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
          await onFrame(frame)
        }
      }
      for (const frame of parser.flush()) await onFrame(frame)
    } catch (error) {
      void reader.cancel().catch(() => undefined)
      if ((error as any)?.name === "AbortError") throw new CapyError("公开 SSE 已取消", 499, "aborted")
      throw error
    } finally {
      try {
        reader.releaseLock()
      } catch {
        /* 已释放 */
      }
    }
  }

  /** 通过公开 API 向已有 thread 发送消息（对齐参考 `SendMessage`；用于 send_via=public/auto）。 */
  async sendMessage(
    threadId: string,
    body: {
      text: string
      files?: Array<{ fileId: string; name: string }>
      modelId?: string
      reasoningMode?: string
      delivery?: string
    },
  ): Promise<void> {
    if (this.apiKey === "") throw new CapyError("账号缺少 org API Key", 400, "no_api_key")
    if (threadId === "") throw new CapyError("thread id required", 400, "invalid_thread")
    if (body.text.trim() === "") throw new CapyError("message text required", 400, "invalid_message")
    const payload: Record<string, any> = {
      text: body.text,
      delivery: body.delivery ?? "queue",
    }
    if (body.files !== undefined && body.files.length > 0) {
      payload["files"] = body.files.map((file) => ({ fileId: file.fileId, name: file.name }))
    }
    if (body.modelId !== undefined && body.modelId !== "") {
      payload["model"] = { modelId: body.modelId, ...(body.reasoningMode ? { reasoningMode: body.reasoningMode } : {}) }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs())
    let response: Response
    try {
      response = await this.fetchImpl(`${this.base()}/threads/${encodeURIComponent(threadId)}/message`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": CAPY_USER_AGENT,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: "error",
      })
    } catch (error) {
      if ((error as any)?.name === "AbortError") throw new CapyError("公开 API 发送消息超时", 504, "timeout")
      throw new CapyError(
        `公开 API 发送消息失败：${error instanceof Error ? error.message : String(error)}`,
        502,
        "send_transport",
      )
    } finally {
      clearTimeout(timer)
    }
    const text = await response.text().catch(() => "")
    if (!response.ok) {
      throw new CapyError(
        `公开 API 发送消息返回 HTTP ${response.status}：${truncateText(text, 200)}`,
        response.status,
        "send_error",
      )
    }
  }

  /**
   * 声明并上传一个附件（对齐参考 `publicapi.Client.UploadFile`）：
   * POST /api/v1/files 获取预签名 PUT 目标，再以准确的 Content-Type 上传字节
   * （不带 Authorization，只重试幂等的 PUT）。
   */
  async uploadFile(name: string, mediaType: string, data: Buffer): Promise<{ fileId: string; name: string }> {
    if (this.apiKey === "") throw new CapyError("账号缺少 org API Key", 400, "no_api_key")
    const trimmedName = String(name ?? "").trim()
    const trimmedType = String(mediaType ?? "").trim()
    if (trimmedName === "" || trimmedType === "" || data.length === 0) {
      throw new CapyError("upload file: name, media type and non-empty data are required", 400, "invalid_media")
    }
    const declareController = new AbortController()
    const declareTimer = setTimeout(() => declareController.abort(), this.timeoutMs())
    let declared: Response
    try {
      declared = await this.fetchImpl(`${this.base()}/files`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": CAPY_USER_AGENT,
        },
        body: JSON.stringify({
          files: [{ name: trimmedName, mediaType: trimmedType, sizeBytes: data.length }],
        }),
        signal: declareController.signal,
        redirect: "error",
      })
    } catch (error) {
      throw new CapyError(
        `声明上传失败：${error instanceof Error ? error.message : String(error)}`,
        502,
        "media_declare_transport",
      )
    } finally {
      clearTimeout(declareTimer)
    }
    const declareText = await declared.text().catch(() => "")
    if (!declared.ok) {
      throw new CapyError(
        `声明上传返回 HTTP ${declared.status}：${truncateText(declareText, 200)}`,
        declared.status,
        "media_declare_error",
      )
    }
    let target: Record<string, any>
    try {
      const parsed = asRecord(JSON.parse(declareText))
      const targets = Array.isArray(parsed["targets"]) ? parsed["targets"] : []
      target = asRecord(targets[0])
    } catch {
      throw new CapyError("声明上传响应不是合法 JSON", 502, "media_declare_bad_json")
    }
    const fileId = str(target["fileId"])
    const targetUrl = str(target["url"])
    if (fileId === "" || targetUrl === "") {
      throw new CapyError("上传目标缺少 fileId 或 url", 502, "media_declare_error")
    }
    let parsedTarget: URL
    try {
      parsedTarget = new URL(targetUrl)
    } catch {
      throw new CapyError("上传目标 URL 非法", 502, "media_declare_error")
    }
    if ((parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") || parsedTarget.host === "") {
      throw new CapyError("上传目标 URL 非法", 502, "media_declare_error")
    }
    const attempts = 3
    let lastError: unknown = null
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const putController = new AbortController()
      const putTimer = setTimeout(() => putController.abort(), 40_000)
      try {
        const put = await this.fetchImpl(targetUrl, {
          method: "PUT",
          headers: { "content-type": trimmedType, "content-length": String(data.length) },
          body: data,
          signal: putController.signal,
          redirect: "manual",
        })
        await put.body?.cancel().catch(() => undefined)
        if (put.ok) {
          return { fileId, name: trimmedName }
        }
        const retryable = put.status >= 500 || put.status === 408 || put.status === 429
        lastError = new CapyError(`上传字节返回 HTTP ${put.status}`, 502, "media_upload_failed")
        if (!retryable || attempt === attempts) break
      } catch (error) {
        lastError = error
        if (attempt === attempts) break
      } finally {
        clearTimeout(putTimer)
      }
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt))
    }
    throw new CapyError(
      `上传字节失败：${lastError instanceof Error ? lastError.message : String(lastError)}`,
      502,
      "media_upload_failed",
    )
  }
}
