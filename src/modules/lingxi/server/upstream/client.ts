import { createHash, randomBytes } from "node:crypto"
import {
  LX_AGENT_VERSION,
  LX_APP_VERSION,
  LX_BALANCE,
  LX_BASES,
  LX_CHAT,
  LX_CHECKIN_TASK,
  LX_CLIENT_LANG,
  LX_CLIENT_TYPE,
  LX_CONTAINER_VERSION,
  LX_DEFAULT_MODEL,
  LX_IMCHAT_CHANNELS,
  LX_PLANS,
  LX_RUNS,
  LX_SESSIONS,
  LX_TASKS,
  LX_USER_AGENT,
} from "../../shared/constants.ts"
import type { ModelInfo } from "../../shared/types.ts"
import { truncate } from "../util.ts"
import type { ParsedCookie } from "./cookie.ts"
import { WsClient } from "./ws.ts"

/** 出站请求所需的账号凭据（已解密）。 */
export interface LingxiAuth {
  uid: string
  sid: string
  /** 整段 Cookie；为空时只拼 wps_sid。 */
  cookie: string
}

export class LingxiError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly code = "upstream_error",
  ) {
    super(message)
    this.name = "LingxiError"
  }
}

interface Envelope {
  result?: string
  v7code?: number
  hint?: string
  msg?: string
  data?: unknown
}

export interface LingxiRun {
  sessionId: string
  runId: string
  groupId: string
  base: string
}

export interface LingxiClientOptions {
  bases?: readonly string[]
  fetchImpl?: typeof fetch
  /** 是否上报 run 生命周期（决定上游是否扣智点）。 */
  lifecycle?: () => boolean
  /** 设备 ID 覆盖值；空则按账号派生。 */
  deviceId?: string
}

/** 任务中心的一条任务（`GET /api/public/v1/tasks` 的 tasks[] 项）。 */
export interface LingxiTask {
  key: string
  type: string
  title: string
  description: string
  reward: number
  /** incomplete / claimable / claimed。 */
  status: string
  action: string
}

export interface LingxiTaskBoard {
  tasks: LingxiTask[]
  /** 该账号累计已领任务智点。 */
  totalClaimed: number
}

function requestId(): string {
  const b = randomBytes(16)
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/**
 * 设备 ID 必须**按账号派生**：同一账号永远同一个设备，不同账号看起来是不同机器。
 * 一个设备 ID 挂在多个账号上，在上游眼里就是「同一台客户端反复切换账号」，
 * 容易被判异常并顶掉旧会话。
 */
export function deviceFor(uid: string, override: string): string {
  if (override !== "") return override
  if (uid === "") return createHash("sha256").update("lingxi2api:anonymous").digest("hex").slice(0, 32)
  return createHash("sha256").update(`lingxi2api:${uid}`).digest("hex").slice(0, 32)
}

/** 去掉渠道前缀，得到上游真实模型名。 */
export function bareModel(model: string): string {
  let name = model.trim()
  for (const prefix of ["wps-lingxi/", "lingxi/", "lingxi-"]) {
    if (name.startsWith(prefix)) name = name.slice(prefix.length)
  }
  if (name === "" || name === "default") return LX_DEFAULT_MODEL
  return name
}

/** 取最后一条用户消息作为 run 的 agent_input.text（上游用它当会话标题）。 */
export function lastUserText(body: unknown): string {
  if (typeof body !== "object" || body === null) return ""
  const messages = (body as { messages?: unknown }).messages
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: string; content?: unknown }
    if (message?.role !== "user") continue
    const content = message.content
    if (typeof content === "string" && content.trim() !== "") {
      return [...content.trim()].slice(0, 40).join("")
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        const p = part as { type?: string; text?: string }
        if (p?.type === "text" && typeof p.text === "string" && p.text.trim() !== "") {
          return [...p.text.trim()].slice(0, 40).join("")
        }
      }
    }
  }
  return ""
}

export class LingxiClient {
  private readonly bases: readonly string[]
  private readonly fetchImpl: typeof fetch
  private readonly lifecycle: () => boolean
  private readonly deviceOverride: string
  /** uid|model → sessionId。会话只承载上下文、不计费，复用安全。 */
  private readonly sessions = new Map<string, string>()

  constructor(options: LingxiClientOptions = {}) {
    this.bases = options.bases ?? LX_BASES
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.lifecycle = options.lifecycle ?? (() => false)
    this.deviceOverride = options.deviceId ?? ""
  }

  cookieOf(auth: LingxiAuth): string {
    let base =
      auth.cookie !== ""
        ? auth.cookie.includes("wps_sid=")
          ? auth.cookie
          : `wps_sid=${auth.sid}; ${auth.cookie}`
        : `wps_sid=${auth.sid}`
    const parts = [
      base,
      "x-kso-app-name=win-lingxi-desktop",
      `x-kso-app-version=${LX_APP_VERSION}`,
      `x-kso-device-id=${deviceFor(auth.uid, this.deviceOverride)}`,
    ]
    if (auth.uid !== "" && !base.includes("uid=")) parts.push(`uid=${auth.uid}`)
    return parts.join("; ")
  }

  private headers(auth: LingxiAuth, base: string, extra: Record<string, string> = {}): Record<string, string> {
    return {
      cookie: this.cookieOf(auth),
      "content-type": "application/json",
      "x-client-type": LX_CLIENT_TYPE,
      "x-client-lang": LX_CLIENT_LANG,
      "x-cc-agent-type": LX_CLIENT_TYPE,
      "x-request-id": requestId(),
      referer: `${base}/`,
      "user-agent": LX_USER_AGENT,
      ...extra,
    }
  }

  /** 拿到原始响应（逐域回退）；非 2xx 由调用方决定如何还原错误。 */
  private async raw(
    auth: LingxiAuth,
    method: string,
    path: string,
    payload: unknown,
    extra: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const body = payload === undefined ? undefined : JSON.stringify(payload)
    let lastError: unknown = new Error("灵犀上游不可达")
    for (const base of this.bases) {
      try {
        const response = await this.fetchImpl(`${base}${path}`, {
          method,
          headers: this.headers(auth, base, extra),
          ...(body === undefined ? {} : { body }),
          ...(signal === undefined ? {} : { signal }),
        })
        // 换域重试：客户端两个域都部署。
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          lastError = await this.errorOf(response)
          continue
        }
        return response
      } catch (error) {
        if (signal?.aborted) throw error
        lastError = error
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  private async errorOf(response: Response): Promise<LingxiError> {
    const text = await response.text().catch(() => "")
    let envelope: Envelope = {}
    try {
      envelope = JSON.parse(text) as Envelope
    } catch {
      // 非 JSON 响应按原文处理。
    }
    const message = envelope.hint || envelope.msg || truncate(text, 200) || `上游返回 HTTP ${response.status}`
    return new LingxiError(
      message,
      response.status,
      classify(response.status, `${envelope.hint ?? ""}${envelope.msg ?? ""}`),
    )
  }

  /** 统一信封调用，返回 `data` 字段。 */
  async call<T = unknown>(
    auth: LingxiAuth,
    method: string,
    path: string,
    payload?: unknown,
    extra: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.raw(auth, method, path, payload, extra, signal)
    if (!response.ok) throw await this.errorOf(response)
    const text = await response.text()
    let envelope: Envelope
    try {
      envelope = JSON.parse(text) as Envelope
    } catch {
      throw new LingxiError(`解析上游响应失败：${truncate(text, 120)}`, response.status, "bad_response")
    }
    if (envelope.result !== undefined && envelope.result !== "" && !/^(ok|success)$/iu.test(envelope.result)) {
      throw new LingxiError(
        envelope.hint || envelope.msg || `上游返回 ${envelope.result}`,
        response.status,
        classify(response.status, `${envelope.hint ?? ""}${envelope.msg ?? ""}`),
      )
    }
    return envelope.data as T
  }

  /** 取（或新建）账号在该模型下的会话并缓存。 */
  async ensureSession(auth: LingxiAuth, model: string, signal?: AbortSignal): Promise<string> {
    const key = `${auth.uid}|${model}`
    const cached = this.sessions.get(key)
    if (cached !== undefined && cached !== "") return cached
    const data = await this.call<{ session_id?: string }>(
      auth,
      "POST",
      LX_SESSIONS,
      {
        session_type: "cowork_client",
        agent_version: LX_AGENT_VERSION,
        env: {
          device_id: deviceFor(auth.uid, this.deviceOverride),
          device_name: "lingxi2api",
          work_space_dir: "/tmp",
        },
      },
      {},
      signal,
    )
    const sessionId = typeof data?.session_id === "string" ? data.session_id : ""
    if (sessionId === "") throw new LingxiError("建会话失败：未返回 session_id", 502, "session_failed")
    this.sessions.set(key, sessionId)
    return sessionId
  }

  dropSession(uid: string, model: string): void {
    this.sessions.delete(`${uid}|${model}`)
  }

  /** 在指定会话里领一个新 run（每轮一个，计费单元）。 */
  async newRun(
    auth: LingxiAuth,
    model: string,
    sessionId: string,
    text: string,
    signal?: AbortSignal,
    effort?: string,
  ): Promise<LingxiRun> {
    const data = await this.call<{ run_id?: string; group_id?: string }>(
      auth,
      "POST",
      LX_RUNS,
      {
        client_request_id: String(Date.now()),
        session_id: sessionId,
        model_provider: "lingxi",
        model_id: model,
        agent_input: {
          text: text === "" ? "hi" : text,
          files: [],
          file_ids: [],
          expect_model: model,
          refs: [],
          permission_mode: "default",
          current_mode: "agent",
          browser_plugin_enabled: false,
          ...(effort !== undefined ? { reasoning_effort: effort } : {}),
        },
      },
      {},
      signal,
    )
    const runId = typeof data?.run_id === "string" ? data.run_id : ""
    if (runId === "") throw new LingxiError("领 run 失败：未返回 run_id", 502, "run_failed")
    const groupId = typeof data?.group_id === "string" && data.group_id !== "" ? data.group_id : runId
    return { sessionId, runId, groupId, base: this.bases[0] ?? "" }
  }

  /** 取会话（缓存）+ 领新 run，并上报 running。 */
  async startRun(auth: LingxiAuth, model: string, text: string, signal?: AbortSignal): Promise<LingxiRun> {
    let sessionId: string
    try {
      sessionId = await this.ensureSession(auth, model, signal)
    } catch (error) {
      throw error
    }
    let run: LingxiRun
    try {
      run = await this.newRun(auth, model, sessionId, text, signal)
    } catch {
      // 会话可能已被上游回收：丢缓存重建一次。
      this.dropSession(auth.uid, model)
      const fresh = await this.ensureSession(auth, model, signal)
      run = await this.newRun(auth, model, fresh, text, signal)
    }
    void this.reportStatus(auth, run, "running")
    return run
  }

  /**
   * 上报 run 执行状态。
   *
   * 这是上游结算扣费的唯一触发点：缺了 `completed` 就不扣费。默认关闭（只管用不扣分），
   * 需要在设置里显式打开 `reportLifecycle` 才与真实客户端一致。
   * `force` 用于任务中心：体验任务必须在「真实对话」后上报 completed 才会翻转状态，
   * 与是否上报计费生命周期无关。
   * 必须用独立 signal：客户端断开时上游请求会被取消，而 completed 恰恰是结算点。
   */
  reportStatus(
    auth: LingxiAuth,
    run: LingxiRun,
    status: "running" | "completed",
    reason?: string,
    force = false,
  ): Promise<void> {
    if (!force && !this.lifecycle()) return Promise.resolve()
    const body: Record<string, unknown> = {
      group_id: run.groupId,
      status,
      run_token: run.groupId,
    }
    if (status === "running") body["lease_seconds"] = 90
    if (reason !== undefined && reason !== "") body["terminal_reason"] = reason
    return this.call(
      auth,
      "PUT",
      `/api/public/v1/sessions/${run.sessionId}/execution_status`,
      body,
      {},
      AbortSignal.timeout(8000),
    ).then(
      () => undefined,
      () => undefined,
    )
  }

  /** 发一次对话，返回上游 SSE 原始响应。 */
  async chatOnce(auth: LingxiAuth, run: LingxiRun, body: string, signal?: AbortSignal): Promise<Response> {
    const response = await this.raw(
      auth,
      "POST",
      LX_CHAT,
      JSON.parse(body) as unknown,
      {
        "x-cc-session-id": run.sessionId,
        "x-cc-run-id": run.runId,
        accept: "text/event-stream",
      },
      signal,
    )
    if (!response.ok) throw await this.errorOf(response)
    return response
  }

  /** 模型目录（sessions/plans）。 */
  async models(auth: LingxiAuth, signal?: AbortSignal): Promise<ModelInfo[]> {
    const data = await this.call<{ models?: Array<Record<string, unknown>> }>(
      auth,
      "GET",
      LX_PLANS,
      undefined,
      {},
      signal,
    )
    const list = Array.isArray(data?.models) ? data.models : []
    const models = parsePlansModels(list)
    if (models.length === 0) throw new LingxiError("模型目录为空", 502, "empty_catalog")
    return models
  }

  /** 剩余智点（total_balance）。 */
  async balance(auth: LingxiAuth, signal?: AbortSignal): Promise<number> {
    const data = await this.call<{ total_balance?: number }>(auth, "GET", LX_BALANCE, undefined, {}, signal)
    const total = typeof data?.total_balance === "number" ? data.total_balance : 0
    return Number.isFinite(total) ? total : 0
  }

  /** 任务中心列表（已类型化）。 */
  async tasks(auth: LingxiAuth, signal?: AbortSignal): Promise<LingxiTaskBoard> {
    const data = await this.call<{ tasks?: unknown; total_claimed_credits?: number }>(
      auth,
      "GET",
      LX_TASKS,
      undefined,
      {},
      signal,
    )
    const raw = Array.isArray(data?.tasks) ? data.tasks : []
    const tasks: LingxiTask[] = []
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue
      const row = item as Record<string, unknown>
      const key = typeof row["task_key"] === "string" ? row["task_key"] : ""
      if (key === "") continue
      tasks.push({
        key,
        type: typeof row["type"] === "string" ? row["type"] : "",
        title: typeof row["title"] === "string" ? row["title"] : key,
        description: typeof row["description"] === "string" ? row["description"] : "",
        reward: typeof row["reward_amount"] === "number" ? row["reward_amount"] : 0,
        status: typeof row["status"] === "string" ? row["status"] : "",
        action: typeof row["action"] === "string" ? row["action"] : "",
      })
    }
    const total = typeof data?.total_claimed_credits === "number" ? data.total_claimed_credits : 0
    return { tasks, totalClaimed: total }
  }

  /** 领取指定任务的奖励，返回本次到账智点。 */
  async claimTask(auth: LingxiAuth, key: string, signal?: AbortSignal): Promise<number> {
    const data = await this.call<{ reward_amount?: number }>(
      auth,
      "POST",
      `${LX_TASKS}/${encodeURIComponent(key)}/claim`,
      {},
      {},
      signal,
    )
    return typeof data?.reward_amount === "number" ? data.reward_amount : 0
  }

  /** 签到 = 领取 daily_check_in。 */
  async checkin(auth: LingxiAuth, signal?: AbortSignal): Promise<void> {
    await this.claimTask(auth, LX_CHECKIN_TASK, signal)
  }

  /** 建「任务专用」会话：不走缓存，生命周期独立于网关正常请求。 */
  async createTaskSession(
    auth: LingxiAuth,
    sessionType: "cowork_client" | "cowork_web",
    signal?: AbortSignal,
  ): Promise<string> {
    // cowork_client 是桌面端口径，必须带 agent_version 与 env；cowork_web（建群前）只带 session_type。
    const body: Record<string, unknown> =
      sessionType === "cowork_client"
        ? {
            session_type: sessionType,
            agent_version: LX_AGENT_VERSION,
            env: {
              device_id: deviceFor(auth.uid, this.deviceOverride),
              device_name: "lingxi2api",
              work_space_dir: "/tmp",
            },
          }
        : { session_type: sessionType }
    return this.createSession(auth, body, signal)
  }

  /** 建会话（可指定 session_type 与额外字段）；任务用独立会话，不进缓存。 */
  async createSession(auth: LingxiAuth, body: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const data = await this.call<{ session_id?: string }>(auth, "POST", LX_SESSIONS, body, {}, signal)
    const sessionId = typeof data?.session_id === "string" ? data.session_id : ""
    if (sessionId === "") throw new LingxiError("建会话失败：未返回 session_id", 502, "session_failed")
    return sessionId
  }

  /**
   * 群聊任务：cowork_web 会话 → completions WS 上发一次 user.input → 建群 → 解散。
   *
   * 上游要求该会话先在 WS completions 通道收到过 user.input（网页端建群前的固定动作），
   * 只走 REST 对话再建群会直接 400；建群的 expect_model 也必须是 `plan_pro`。
   */
  async groupChannelTask(auth: LingxiAuth, text: string, signal?: AbortSignal): Promise<string> {
    const base = this.bases[0] ?? ""
    const planModel = "plan_pro"
    const sessionId = await this.createSession(auth, { session_type: "cowork_web" }, signal)
    const socket = await WsClient.connect({
      url: `${base.replace(/^http/u, "ws")}/api/aioffice/v1/sessions/${sessionId}/completions/ws`,
      headers: {
        Cookie: this.cookieOf(auth),
        "User-Agent": LX_USER_AGENT,
        Origin: base,
      },
      timeoutMs: 20_000,
    })
    try {
      socket.send(
        JSON.stringify({
          event: "user.input",
          data: {
            agent_input: {
              text,
              files: [],
              refs: [],
              expect_model: planModel,
              reasoning_effort: "low",
              permission_mode: "default",
              current_mode: "agent",
              browser_plugin_enabled: false,
            },
            headers: { client_type: LX_CLIENT_TYPE, open_position: "clawapp" },
          },
        }),
      )
      const event = await socket.waitForEvent(["run.end", "stream.end", "done", "error", "force.stop"], 90_000)
      if (event === "error" || event === "force.stop") {
        throw new LingxiError(`群聊对话被上游中断（${event}）`, 502, "task_interrupted")
      }
    } finally {
      socket.close()
    }

    const created = await this.call<{ channel_id?: string }>(
      auth,
      "POST",
      LX_IMCHAT_CHANNELS,
      { session_id: sessionId, expect_model: planModel },
      {},
      signal,
    )
    const channelId = typeof created?.channel_id === "string" ? created.channel_id : ""
    if (channelId === "") return "对话完成，但建群未返回 channel_id（任务可能已点亮）"
    await this.call(auth, "DELETE", `${LX_IMCHAT_CHANNELS}/${channelId}`, undefined, {}, signal).catch(() => undefined)
    return "已建群并解散（判定完成）"
  }
}

function classify(status: number, message: string): string {
  if (status === 401 || status === 403) return "auth_invalid"
  if (status === 429) return "rate_limited"
  if (/审核|审计|audit/iu.test(message)) return "content_filter"
  if (/余额|积分|credits/iu.test(message)) return "insufficient_credits"
  return status >= 500 ? "upstream_error" : "upstream_rejected"
}

/** 解析 sessions/plans 的 models 数组（纯函数）。 */
export function parsePlansModels(models: Array<Record<string, unknown>>): ModelInfo[] {
  const out: ModelInfo[] = []
  for (const raw of models) {
    if (typeof raw !== "object" || raw === null) continue
    let slug = ""
    if (typeof raw["key"] === "string") slug = raw["key"]
    if (slug === "") {
      for (const key of ["model_id", "id", "model"]) {
        const value = raw[key]
        if (typeof value === "string" && value !== "") {
          slug = value
          break
        }
      }
    }
    if (slug === "" || slug.startsWith("plan_") || slug === "auto") continue

    let contextWindow = 0
    for (const key of ["max_context_tokens", "max_input_tokens", "context_window"]) {
      const value = raw[key]
      if (typeof value === "number" && value > 0) {
        contextWindow = value
        break
      }
    }
    const maxOutput = typeof raw["max_new_tokens"] === "number" ? raw["max_new_tokens"] : 0
    const efforts = Array.isArray(raw["reasoning_efforts"])
      ? raw["reasoning_efforts"].filter((item): item is string => typeof item === "string" && item !== "")
      : []
    out.push({
      slug,
      name: typeof raw["name"] === "string" && raw["name"] !== "" ? raw["name"] : slug,
      contextWindow,
      maxOutputTokens: maxOutput,
      efforts,
      supportsImages: raw["support_multimodal"] === true,
      supportsToolCall: true,
      multiplier: typeof raw["multiplier"] === "string" ? raw["multiplier"] : "",
      description: typeof raw["intro"] === "string" ? raw["intro"] : "",
      available: true,
    })
  }
  return out
}

export { LX_CONTAINER_VERSION }
export type { ParsedCookie }
