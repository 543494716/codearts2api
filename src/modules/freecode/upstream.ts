/**
 * freecode 上游 REST 客户端：会话校验、模型目录、额度、云项目/子对话与 prompt 提交。
 *
 * 全部请求带 Cookie（`__Secure-freecode.session_token`）与 Origin/Referer，
 * 并吸收响应 `Set-Cookie` 回写（Better Auth 会续期 Cookie）。
 * 所有 HTTP 错误按协议层 `classifyFreecodeError` 归一为 `FreecodeApiError`。
 */
import { fetchViaProxy, type ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"
import {
  absorbSetCookies,
  freecodeErrorFromPayload,
  freecodeNetworkError,
  freecodeTimeoutError,
  FreecodeApiError,
  newFreecodeUuid,
  normalizeFundedModels,
  parseTimeMs,
  type FreecodeModelInfo,
  type FreecodeUpstreamConfig,
  type PluginsMode,
} from "./protocol.ts"

export const FREECODE_PROJECT_NAME = "api-workspace"

export interface FreecodePlugins {
  enabled: string[]
  custom: unknown[]
}

export const FREECODE_DEFAULT_PLUGINS: FreecodePlugins = {
  enabled: ["chrome", "debugging", "react"],
  custom: [],
}

export const FREECODE_EMPTY_PLUGINS: FreecodePlugins = { enabled: [], custom: [] }

export function pluginsForMode(mode: PluginsMode): FreecodePlugins {
  return mode === "empty" ? FREECODE_EMPTY_PLUGINS : FREECODE_DEFAULT_PLUGINS
}

export interface FreecodeClientOptions {
  config: FreecodeUpstreamConfig
  cookie: string
  /** 响应携带 `Set-Cookie` 且 Cookie 变化时回调（持久化续期后的 Cookie）。 */
  onCookie?: (cookie: string) => void
  /** 渠道级代理（解析后的代理描述）；不传则直连。 */
  proxy?: ParsedProxyUrl
  /** 单次 HTTP 请求超时（毫秒）。 */
  timeoutMs?: number
  /** 测试注入。 */
  fetchImpl?: typeof fetch
  /** 可选日志（代理失败回退直连时提示）。 */
  logger?: { warn?(message: string): void; info?(message: string): void }
}

export interface FreecodeSessionInfo {
  userId: string
  email: string
  expiresAt: number
}

export interface FreecodeUsageToday {
  usedRatio: number
  resetsAt: number
  messages: number
  tokens: number
}

export interface FreecodeCloudTime {
  usedMs: number
  limitMs: number
  resetsAt: number
  canStart: boolean
}

export interface FreecodeProjectInfo {
  id: string
  name: string
  scratch: boolean
}

export interface FreecodeSnapshot {
  status: Record<string, any>
  messages: any[]
  epoch: number
  seq: number
}

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

function extractList(payload: unknown, keys: string[]): any[] {
  if (Array.isArray(payload)) return payload
  const body = asRecord(payload)
  for (const key of keys) {
    if (Array.isArray(body[key])) return body[key] as any[]
  }
  return []
}

export class FreecodeClient {
  private cookieValue: string

  constructor(private readonly options: FreecodeClientOptions) {
    this.cookieValue = options.cookie
  }

  get cookie(): string {
    return this.cookieValue
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? 30_000
  }

  /** 吸收响应 Set-Cookie；有变化就更新并回调。 */
  private absorbCookie(response: Response): void {
    let setCookies: string[] = []
    const headers = response.headers as Headers & { getSetCookie?: () => string[] }
    if (typeof headers.getSetCookie === "function") {
      try {
        setCookies = headers.getSetCookie()
      } catch {
        setCookies = []
      }
    }
    if (setCookies.length === 0) {
      const single = response.headers.get("set-cookie")
      if (single !== null && single !== "") setCookies = [single]
    }
    if (setCookies.length === 0) return
    const merged = absorbSetCookies(this.cookieValue, setCookies)
    if (merged !== this.cookieValue) {
      this.cookieValue = merged
      this.options.onCookie?.(merged)
    }
  }

  private async request<T = any>(
    path: string,
    init: {
      method?: string
      body?: unknown
      signal?: AbortSignal
      accept?: string
    } = {},
  ): Promise<T> {
    const method = init.method ?? "GET"
    const url = `${this.options.config.authBase}${path}`
    const headers: Record<string, string> = {
      accept: init.accept ?? "application/json, text/plain, */*",
      origin: this.options.config.origin,
      referer: `${this.options.config.origin}/`,
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      cookie: this.cookieValue,
    }
    let body: string | undefined
    if (init.body !== undefined) {
      body = JSON.stringify(init.body)
      headers["content-type"] = "application/json"
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    timer.unref?.()
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
    const fetchInit: RequestInit = { method, headers, body, signal, redirect: "manual" }
    const runOnce = async (useProxy: boolean): Promise<{ response: Response; text: string }> => {
      let response: Response
      if (useProxy && this.options.proxy !== undefined) {
        response = await fetchViaProxy(url, fetchInit, this.options.proxy, {
          connectTimeoutMs: Math.min(this.timeoutMs, 15_000),
        })
      } else if (this.options.fetchImpl !== undefined) {
        response = await this.options.fetchImpl(url, fetchInit)
      } else {
        response = await fetch(url, fetchInit)
      }
      this.absorbCookie(response)
      const text = await response.text()
      return { response, text }
    }
    try {
      let result: { response: Response; text: string }
      if (this.options.proxy !== undefined) {
        try {
          result = await runOnce(true)
        } catch (proxyError) {
          if (controller.signal.aborted || init.signal?.aborted) throw proxyError
          // 本地代理节点/隧道不稳定时（aborted、socket hang up、TLS 失败等）自动回退直连，
          // 避免单账号请求因代理瞬时断连直接进入冷却并返回 503。
          const message = proxyError instanceof Error ? proxyError.message : String(proxyError)
          this.options.logger?.warn?.(`[freecode] 代理请求失败（${message}），回退直连重试`)
          result = await runOnce(false)
        }
      } else {
        result = await runOnce(false)
      }
      const { response, text } = result
      let payload: any = null
      if (text !== "") {
        try {
          payload = JSON.parse(text)
        } catch {
          payload = { raw: text.slice(0, 500) }
        }
      }
      if (!response.ok) {
        const retryAfter = Number(response.headers.get("retry-after") ?? "") || 0
        throw freecodeErrorFromPayload(payload, response.status, retryAfter)
      }
      return payload as T
    } catch (error) {
      if (error instanceof FreecodeApiError) throw error
      const aborted = controller.signal.aborted
      const externalAborted = init.signal?.aborted === true
      const name = (error as { name?: string } | null)?.name ?? ""
      const message = error instanceof Error ? error.message : String(error)
      if (aborted && !externalAborted) throw freecodeTimeoutError()
      if (externalAborted || name === "AbortError") throw freecodeNetworkError("请求已取消")
      throw freecodeNetworkError(`网络请求失败：${message}`)
    } finally {
      clearTimeout(timer)
    }
  }

  /** GET /api/auth/get-session：校验登录态并返回用户与会话到期时间。 */
  async getSession(signal?: AbortSignal): Promise<FreecodeSessionInfo> {
    const payload = await this.request<any>("/api/auth/get-session", { signal })
    const body = asRecord(payload)
    const user = asRecord(body["user"])
    const session = asRecord(body["session"])
    const userId = str(user["id"]) || str(session["userId"])
    if (userId === "" || Object.keys(session).length === 0) {
      throw freecodeErrorFromPayload({ code: "invalid_session", message: "登录态无效或已过期，请重新登录账号" }, 401)
    }
    const expiresAt = parseTimeMs(session["expiresAt"])
    return {
      userId,
      email: str(user["email"]),
      expiresAt,
    }
  }

  /** GET /api/workspace/funded-models?launches=1 */
  async getFundedModels(signal?: AbortSignal): Promise<{ models: FreecodeModelInfo[]; defaultModel: string }> {
    const payload = await this.request<any>("/api/workspace/funded-models?launches=1", { signal })
    return normalizeFundedModels(payload)
  }

  /** GET /api/workspace/usage?view=today */
  async getUsageToday(signal?: AbortSignal): Promise<FreecodeUsageToday> {
    const payload = await this.request<any>("/api/workspace/usage?view=today", { signal })
    const body = asRecord(payload)
    const usage = asRecord(body["usage"])
    const today = asRecord(usage["today"])
    const totals = asRecord(usage["totals"])
    return {
      usedRatio: num(today["usedRatio"] ?? body["usedRatio"]),
      resetsAt: parseTimeMs(today["resetsAt"] ?? body["resetsAt"] ?? body["resets_at"]),
      messages: num(totals["messages"] ?? body["messages"]),
      tokens: num(totals["tokens"] ?? body["tokens"]),
    }
  }

  /** GET /api/workspace/cloud-time */
  async getCloudTime(signal?: AbortSignal): Promise<FreecodeCloudTime> {
    const payload = await this.request<any>("/api/workspace/cloud-time", { signal })
    const body = asRecord(payload)
    const data = asRecord(body["data"] ?? body)
    return {
      usedMs: num(data["usedMs"]),
      limitMs: num(data["limitMs"]),
      resetsAt: parseTimeMs(data["resetsAt"]),
      canStart: data["canStart"] !== false,
    }
  }

  /** GET /api/workspace/storage */
  async getStorage(signal?: AbortSignal): Promise<{ fill: number }> {
    const payload = await this.request<any>("/api/workspace/storage", { signal })
    const body = asRecord(payload)
    const data = asRecord(body["data"] ?? body)
    return { fill: num(data["fill"] ?? body["fill"]) }
  }

  /** GET /api/workspace/projects */
  async listProjects(signal?: AbortSignal): Promise<FreecodeProjectInfo[]> {
    const payload = await this.request<any>("/api/workspace/projects", { signal })
    const list = extractList(payload, ["projects", "items", "data"])
    const out: FreecodeProjectInfo[] = []
    for (const item of list) {
      const raw = asRecord(item)
      const id = str(raw["id"])
      if (id === "") continue
      out.push({ id, name: str(raw["name"]), scratch: raw["scratch"] === true })
    }
    return out
  }

  /** POST /api/workspace/projects（带 scratch 被拒时去掉重试一次） */
  async createProject(options: { scratch?: boolean; name?: string } = {}, signal?: AbortSignal): Promise<string> {
    const id = newFreecodeUuid()
    const base = {
      readablePreviewHost: true,
      id,
      name: options.name ?? FREECODE_PROJECT_NAME,
    }
    const body: Record<string, any> = options.scratch === true ? { ...base, scratch: true } : base
    let payload: any
    try {
      payload = await this.request<any>("/api/workspace/projects", { method: "POST", body, signal })
    } catch (error) {
      if (
        options.scratch === true &&
        error instanceof FreecodeApiError &&
        (error.info.clientStatus === 400 || error.info.clientStatus === 422)
      ) {
        payload = await this.request<any>("/api/workspace/projects", { method: "POST", body: base, signal })
      } else {
        throw error
      }
    }
    const created = asRecord(payload)
    return str(created["id"]) || str(asRecord(created["project"])["id"]) || id
  }

  /** DELETE /api/workspace/projects/{id} */
  async deleteProject(projectId: string, signal?: AbortSignal): Promise<void> {
    await this.request<any>(`/api/workspace/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
      signal,
    })
  }

  /** POST /api/workspace/projects/{pid}/chats（reset:true 新建子对话） */
  async createChat(projectId: string, signal?: AbortSignal): Promise<string> {
    const id = newFreecodeUuid()
    const payload = await this.request<any>(`/api/workspace/projects/${encodeURIComponent(projectId)}/chats`, {
      method: "POST",
      body: { id, reset: true },
      signal,
    })
    const created = asRecord(payload)
    return str(created["id"]) || str(asRecord(created["chat"])["id"]) || id
  }

  private conversationPath(projectId: string, chatId?: string): string {
    const project = encodeURIComponent(projectId)
    return chatId && chatId !== projectId
      ? `/api/workspace/projects/${project}/chats/${encodeURIComponent(chatId)}`
      : `/api/workspace/projects/${project}`
  }

  /**
   * POST prompt：提交一条提示词（plugins 为 JSON 字符串）。
   * 默认 plugins 被拒绝（400/422）时自动回退为空 plugins 重试一次。
   */
  async submitPrompt(
    projectId: string,
    chatId: string | undefined,
    input: {
      text: string
      fundedModel: string
      pluginsMode: PluginsMode
      files?: Array<{ name: string; uri: string }>
    },
    signal?: AbortSignal,
  ): Promise<{ submittedPromptId: string; operationId: string }> {
    const operationId = newFreecodeUuid()
    const build = (plugins: FreecodePlugins) => ({
      plugins: JSON.stringify(plugins),
      text: input.text,
      operationId,
      fundedModel: input.fundedModel,
      ...(Array.isArray(input.files) && input.files.length > 0 ? { files: input.files.slice(0, 4) } : {}),
    })
    const view = newFreecodeUuid()
    const path = `${this.conversationPath(projectId, chatId)}/prompt?view=${encodeURIComponent(view)}`
    let payload: any
    try {
      payload = await this.request<any>(path, {
        method: "POST",
        body: build(pluginsForMode(input.pluginsMode)),
        signal,
      })
    } catch (error) {
      const blob = error instanceof FreecodeApiError ? `${error.info.code} ${error.info.message}` : ""
      const retryableFallback =
        error instanceof FreecodeApiError &&
        (error.info.clientStatus === 400 || error.info.clientStatus === 422) &&
        /plugin/i.test(blob)
      if (!retryableFallback) throw error
      const altPlugins = input.pluginsMode === "empty" ? FREECODE_DEFAULT_PLUGINS : FREECODE_EMPTY_PLUGINS
      payload = await this.request<any>(path, { method: "POST", body: build(altPlugins), signal })
    }
    const body = asRecord(payload)
    const submitted = asRecord(body["submittedPrompt"])
    const submittedPromptId = str(submitted["id"]) || str(body["submittedPromptId"]) || str(submitted["promptId"])
    if (submittedPromptId === "") {
      throw freecodeErrorFromPayload({ code: "internal_error", message: "上游未返回 submittedPrompt.id" }, 502)
    }
    return { submittedPromptId, operationId: str(body["operationId"]) || operationId }
  }

  /** POST cancel：取消当前回合。 */
  async cancelConversation(projectId: string, chatId?: string, signal?: AbortSignal): Promise<void> {
    await this.request<any>(`${this.conversationPath(projectId, chatId)}/cancel`, {
      method: "POST",
      body: {},
      signal,
    })
  }

  /** GET snapshot：`projects/{pid}?history=page` 或 `chats/{cid}?history=page`。 */
  async getSnapshot(projectId: string, chatId?: string, signal?: AbortSignal): Promise<FreecodeSnapshot> {
    const payload = await this.request<any>(`${this.conversationPath(projectId, chatId)}?history=page`, { signal })
    return normalizeSnapshot(payload)
  }

  /** WebSocket 事件地址（只收不发）。 */
  wsUrl(projectId: string, chatId?: string, resume?: { epoch?: number; seq?: number }): string {
    const base = this.conversationPath(projectId, chatId)
    const params = new URLSearchParams({ history: "page", v: "2" })
    if (resume !== undefined && resume.epoch !== undefined && resume.epoch > 0) {
      params.set("epoch", String(resume.epoch))
      if (resume.seq !== undefined && resume.seq > 0) params.set("afterSeq", String(resume.seq))
    }
    return `${this.options.config.wsBase}${base}/events?${params.toString()}`
  }

  /** 握手头（WS 与测试共用）。 */
  wsHeaders(): Record<string, string> {
    return {
      cookie: this.cookieValue,
      origin: this.options.config.origin,
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    }
  }
}

/** 规范化 snapshot（兼容直接 `{status,messages,epoch,seq}` 与嵌套 `{project}/{chat}/{snapshot}`）。 */
export function normalizeSnapshot(payload: unknown): FreecodeSnapshot {
  const body = asRecord(payload)
  const nested = asRecord(body["snapshot"])
  const source =
    Object.keys(nested).length > 0
      ? nested
      : Object.keys(asRecord(body["chat"])).length > 0
        ? { ...body, ...asRecord(body["chat"]) }
        : Object.keys(asRecord(body["project"])).length > 0
          ? { ...body, ...asRecord(body["project"]) }
          : body
  const history = asRecord(source["history"])
  const messages = Array.isArray(source["messages"])
    ? (source["messages"] as any[])
    : Array.isArray(history["items"])
      ? (history["items"] as any[])
      : []
  const status = asRecord(source["status"])
  return {
    status,
    messages,
    epoch: num(source["epoch"]),
    seq: num(source["seq"]),
  }
}
