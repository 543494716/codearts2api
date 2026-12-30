/**
 * Capy 业务 API 客户端（`https://api.capy.ai/app/*`）。
 *
 * 所有业务路径都带 `/app` 前缀；请求需要一整族桌面端头（Origin / client surface /
 * feature / timezone / client-id / traceparent / b3 / UA）。鉴权用 Clerk session JWT
 * （约 60 秒有效，由 `SessionJwtManager` 换取）。
 */
import {
  CAPY_CLIENT_FEATURES,
  CAPY_CLIENT_SURFACE,
  CAPY_CLIENT_TIMEZONE,
  CAPY_ORIGIN,
  CAPY_USER_AGENT,
  CapyError,
  CAPY_ADS_SUFFIX,
  newJamId,
  newUuid,
  randomHex,
  truncateText,
  ulid,
  type FetchLike,
} from "./protocol.ts"

export interface CapyMe {
  id: string
  email: string
  firstName: string
  lastName: string
}

export interface CapyOrganization {
  id: string
  name: string
  accessLevel?: string
}

export interface CapyDevice {
  id: string
  connected?: boolean
  lastConnectedAt?: string
  revokedAt?: string
}

export interface CapyPricing {
  input?: number
  output?: number
  cacheRead?: number
}

export interface CapyModel {
  id: string
  name?: string
  provider?: string
  auth?: string
  pricing?: CapyPricing | null
  ads?: boolean | null
  unavailable?: string | null
}

export interface CapyFreeModel {
  id: string
  name: string
  ads: boolean
  provider: string
}

export interface CapyEvent {
  id: string
  jamId?: string
  kind: string
  state?: string
  payload?: any
}

export interface CapyJamStatus {
  id: string
  status: string
  runStatus?: string
  title?: string
}

export interface AssistantBlock {
  id?: string
  type?: string
  text?: string
  toolName?: string
  toolCallId?: string
  args?: any
}

export interface AssistantPayload {
  actor?: { type?: string; jamId?: string }
  blocks?: AssistantBlock[]
  stopReason?: string
  model?: { modelId?: string; providerModelId?: string }
  createdAt?: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    reasoningTokens?: number
  }
}

export interface CapyUsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

const clientId = randomHex(16)

function traceIds(): { traceparent: string; b3: string } {
  const trace = randomHex(16)
  const span = randomHex(8)
  return { traceparent: `00-${trace}-${span}-01`, b3: `${trace}-${span}-1` }
}

export class CapyUpstreamClient {
  constructor(
    private readonly apiBase: string,
    private readonly timeoutMs: () => number = () => 60_000,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private url(path: string): string {
    return `${this.apiBase.replace(/\/+$/, "")}/app${path}`
  }

  async request<T = any>(method: string, path: string, jwt: string, body?: unknown, timeoutMs?: number): Promise<T> {
    if (jwt === "") throw new CapyError("缺少 session JWT，请重新登录", 401, "login_required")
    const controller = new AbortController()
    const limit = timeoutMs ?? this.timeoutMs()
    const timer = setTimeout(() => controller.abort(), limit)
    const { traceparent, b3 } = traceIds()
    try {
      let response: Response
      try {
        response = await this.fetchImpl(this.url(path), {
          method,
          headers: {
            authorization: `Bearer ${jwt}`,
            "user-agent": CAPY_USER_AGENT,
            accept: "*/*",
            origin: CAPY_ORIGIN,
            "x-capy-client-surface": CAPY_CLIENT_SURFACE,
            "x-capy-client-features": CAPY_CLIENT_FEATURES,
            "x-capy-client-timezone": CAPY_CLIENT_TIMEZONE,
            "x-capy-client-id": clientId,
            traceparent,
            b3,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
          redirect: "error",
        })
      } catch (error) {
        if ((error as any)?.name === "AbortError") {
          throw new CapyError(`Capy 请求超时（${method} /app${path}）`, 504, "upstream_timeout")
        }
        throw new CapyError(
          `Capy 请求失败（${method} /app${path}）：${error instanceof Error ? error.message : String(error)}`,
          502,
          "upstream_transport",
        )
      }
      const text = await response.text().catch(() => "")
      let payload: any = null
      if (text !== "") {
        try {
          payload = JSON.parse(text)
        } catch {
          payload = text
        }
      }
      if (!response.ok) {
        const detail =
          (typeof payload?.message === "string" && payload.message) ||
          (typeof payload?.error?.message === "string" && payload.error.message) ||
          (typeof payload === "string" ? payload : "") ||
          `HTTP ${response.status}`
        throw new CapyError(
          `Capy ${method} /app${path} 返回 HTTP ${response.status}：${truncateText(detail, 240)}`,
          response.status,
          String(payload?._tag ?? payload?.code ?? "upstream_error"),
        )
      }
      return payload as T
    } finally {
      clearTimeout(timer)
    }
  }

  async getMe(jwt: string): Promise<CapyMe> {
    const payload = await this.request<Record<string, any>>("GET", "/me", jwt)
    return {
      id: String(payload?.id ?? ""),
      email: String(payload?.email ?? ""),
      firstName: String(payload?.firstName ?? ""),
      lastName: String(payload?.lastName ?? ""),
    }
  }

  async listOrganizations(jwt: string): Promise<CapyOrganization[]> {
    const payload = await this.request<any>("GET", "/organizations", jwt)
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : []
    return list.map((item: any) => ({
      id: String(item?.id ?? ""),
      name: String(item?.name ?? ""),
      accessLevel: typeof item?.accessLevel === "string" ? item.accessLevel : undefined,
    }))
  }

  async listDevices(jwt: string, orgId: string): Promise<CapyDevice[]> {
    const payload = await this.request<any>("GET", `/orgs/${encodeURIComponent(orgId)}/devices`, jwt)
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : []
    return list.map((item: any) => ({
      id: String(item?.id ?? ""),
      connected: item?.connected === true,
      lastConnectedAt: typeof item?.lastConnectedAt === "string" ? item.lastConnectedAt : undefined,
      revokedAt: typeof item?.revokedAt === "string" ? item.revokedAt : undefined,
    }))
  }

  async mintApiKey(jwt: string, orgId: string, name = "codearts2api-capy"): Promise<string> {
    if (orgId === "") throw new CapyError("缺少组织 id，无法签发 API Key", 400, "no_org")
    const payload = await this.request<Record<string, any>>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/api-keys`,
      jwt,
      { name },
    )
    const plaintext = String(payload?.plaintext ?? "").trim()
    if (!plaintext.startsWith("capy_")) throw new CapyError("上游未返回 capy_ 开头的 API Key", 502, "no_api_key")
    return plaintext
  }

  async listModels(jwt: string): Promise<CapyModel[]> {
    const payload = await this.request<any>("GET", "/models", jwt)
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.models)
        ? payload.models
        : Array.isArray(payload?.items)
          ? payload.items
          : Array.isArray(payload?.data)
            ? payload.data
            : []
    return list.map((item: any) => ({
      id: String(item?.id ?? ""),
      name: typeof item?.name === "string" ? item.name : undefined,
      provider: typeof item?.provider === "string" ? item.provider : undefined,
      auth: typeof item?.auth === "string" ? item.auth : undefined,
      pricing:
        item?.pricing && typeof item.pricing === "object"
          ? {
              input: Number(item.pricing.input ?? 0),
              output: Number(item.pricing.output ?? 0),
              cacheRead: Number(item.pricing.cacheRead ?? 0),
            }
          : null,
      ads: typeof item?.ads === "boolean" ? item.ads : null,
      unavailable: typeof item?.unavailable === "string" ? item.unavailable : null,
    }))
  }

  /** 路由表里的 `-ads` 广告支持免费模型。 */
  async listRoutingAds(jwt: string, orgId: string): Promise<CapyFreeModel[]> {
    const payload = await this.request<any>("GET", `/orgs/${encodeURIComponent(orgId)}/models/routing`, jwt)
    const out: CapyFreeModel[] = []
    const credentials = Array.isArray(payload?.credentials) ? payload.credentials : []
    for (const cred of credentials) {
      const ticks = Array.isArray(cred?.ticks) ? cred.ticks : []
      for (const tick of ticks) {
        const label = String(tick?.lab ?? cred?.provider ?? "")
        const models = Array.isArray(tick?.models) ? tick.models : []
        for (const m of models) {
          const entryId = String(m?.entryId ?? "")
          if (!entryId.endsWith(CAPY_ADS_SUFFIX)) continue
          if (m?.ticked !== true) continue
          out.push({
            id: entryId,
            name: String(m?.name ?? entryId),
            ads: true,
            provider: label,
          })
        }
      }
    }
    return out
  }

  /**
   * 免费模型双源合并（与桌面端判定一致）：
   * - `/app/models`：`auth === "capy"` 且 `pricing != null && input === 0 && output === 0`；
   * - `/app/orgs/{org}/models/routing`：`ticked && entryId 以 -ads 结尾`。
   */
  async listFreeModels(jwt: string, orgId: string): Promise<CapyFreeModel[]> {
    const out: CapyFreeModel[] = []
    const seen = new Map<string, CapyFreeModel>()
    let catalogErr: unknown = null
    let routingErr: unknown = null

    try {
      const catalog = await this.listModels(jwt)
      for (const m of catalog) {
        const free =
          m.auth === "capy" &&
          m.pricing !== null &&
          m.pricing !== undefined &&
          (m.pricing.input ?? 0) === 0 &&
          (m.pricing.output ?? 0) === 0
        if (!free || m.id === "" || seen.has(m.id)) continue
        const entry: CapyFreeModel = {
          id: m.id,
          name: m.name || m.id,
          ads: m.ads === true,
          provider: m.provider ?? "",
        }
        seen.set(m.id, entry)
        out.push(entry)
      }
    } catch (error) {
      catalogErr = error
    }

    try {
      for (const a of await this.listRoutingAds(jwt, orgId)) {
        const existing = seen.get(a.id)
        if (existing) {
          existing.ads = true
          continue
        }
        seen.set(a.id, a)
        out.push(a)
      }
    } catch (error) {
      routingErr = error
    }

    if (catalogErr !== null && routingErr !== null) {
      throw new CapyError(
        `免费模型发现失败：models=${truncateText(String((catalogErr as Error)?.message ?? catalogErr), 120)}；routing=${truncateText(String((routingErr as Error)?.message ?? routingErr), 120)}`,
        502,
        "free_models_failed",
      )
    }
    return out
  }

  /* ------------------------------------------------ 设备绑定码流程 */

  async startDeviceCode(
    jwt: string,
    hostname: string,
    osName: string,
    arch: string,
  ): Promise<{ userCode: string; deviceCode: string; verificationUrl: string; pollIntervalSeconds: number }> {
    const payload = await this.request<Record<string, any>>("POST", "/devices/code", jwt, {
      hostname: hostname || "capy2api",
      os: osName || "linux",
      arch: arch || "x86_64",
    })
    const userCode = String(payload?.userCode ?? "")
    const deviceCode = String(payload?.deviceCode ?? "")
    if (userCode === "" || deviceCode === "") {
      throw new CapyError("设备绑定码接口未返回 userCode / deviceCode", 502, "device_code_missing")
    }
    return {
      userCode,
      deviceCode,
      verificationUrl: String(payload?.verificationUrl ?? ""),
      pollIntervalSeconds: Number(payload?.pollIntervalSeconds) > 0 ? Number(payload.pollIntervalSeconds) : 5,
    }
  }

  async approveDeviceCode(jwt: string, orgId: string, userCode: string, name: string): Promise<void> {
    if (orgId === "") throw new CapyError("缺少组织 id，无法绑定设备", 400, "no_org")
    await this.request("POST", `/orgs/${encodeURIComponent(orgId)}/devices/code/approve`, jwt, { userCode, name })
  }

  async pollDeviceCode(
    jwt: string,
    deviceCode: string,
  ): Promise<{
    status: string
    enrolled?: { orgId: string; token: string; deviceId: string; deviceName: string }
  }> {
    const payload = await this.request<Record<string, any>>("POST", "/devices/code/poll", jwt, { deviceCode })
    const status = String(payload?.status ?? "")
    if (status !== "approved") return { status }
    const enrolled = payload?.enrolled
    const deviceId = String(enrolled?.device?.id ?? "")
    if (deviceId === "") throw new CapyError("绑定码已批准但未返回设备信息", 502, "device_enroll_empty")
    return {
      status,
      enrolled: {
        orgId: String(enrolled?.orgId ?? ""),
        token: String(enrolled?.token ?? "").trim(),
        deviceId,
        deviceName: String(enrolled?.device?.name ?? ""),
      },
    }
  }

  /* ------------------------------------------------ 线程 / 消息 / 事件 */

  async createJam(
    jwt: string,
    orgId: string,
    input: {
      jamId?: string
      message: string
      modelId: string
      reasoningMode?: string
      deviceId?: string
      title?: string
      files?: unknown[]
    },
  ): Promise<{ id: string; jamId: string }> {
    const jamId = input.jamId || newJamId()
    const payload: Record<string, any> = {
      jamId,
      requestId: ulid(),
      title: input.title && input.title.trim() !== "" ? input.title.trim() : null,
      message: input.message,
      model: input.modelId
        ? {
            modelId: input.modelId,
            reasoningMode: input.reasoningMode ?? null,
            modes: null,
          }
        : null,
      mentions: null,
      files: input.files && input.files.length > 0 ? input.files : null,
      clientKey: newUuid(),
      machineSize: null,
      device: input.deviceId ? { deviceId: input.deviceId, workspace: { kind: "worktree" } } : undefined,
      branches: null,
      environmentVariables: null,
      slackChannelId: null,
      promptVariant: null,
      personal: null,
      memberIds: null,
    }
    const result = await this.request<Record<string, any>>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/jams`,
      jwt,
      payload,
    )
    const id = String(result?.id ?? jamId)
    return { id, jamId: id }
  }

  async sendMessage(
    jwt: string,
    orgId: string,
    jamId: string,
    input: { text: string; modelId?: string; reasoningMode?: string; delivery?: string; files?: unknown[] },
  ): Promise<string> {
    const payload: Record<string, any> = {
      text: input.text,
      mentions: [],
      model: input.modelId ? { modelId: input.modelId, reasoningMode: input.reasoningMode ?? null, modes: null } : null,
      delivery: input.delivery || "queue",
      files: input.files && input.files.length > 0 ? input.files : null,
      clientKey: newUuid(),
      editOf: null,
      switchTo: null,
      retryOf: null,
    }
    const result = await this.request<Record<string, any>>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/jams/${encodeURIComponent(jamId)}/message`,
      jwt,
      payload,
    )
    return String(result?.id ?? "")
  }

  async getJam(jwt: string, orgId: string, jamId: string): Promise<CapyJamStatus> {
    const payload = await this.request<Record<string, any>>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/jams/${encodeURIComponent(jamId)}`,
      jwt,
    )
    return {
      id: String(payload?.id ?? jamId),
      status: String(payload?.status ?? ""),
      runStatus: typeof payload?.runStatus === "string" ? payload.runStatus : undefined,
      title: typeof payload?.title === "string" ? payload.title : undefined,
    }
  }

  async listEvents(jwt: string, orgId: string, jamId: string, limit = 50): Promise<CapyEvent[]> {
    const payload = await this.request<any>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/jams/${encodeURIComponent(jamId)}/events?limit=${limit}`,
      jwt,
    )
    const items = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : []
    return items.map((item: any) => ({
      id: String(item?.id ?? ""),
      jamId: typeof item?.jamId === "string" ? item.jamId : undefined,
      kind: String(item?.kind ?? ""),
      state: typeof item?.state === "string" ? item.state : undefined,
      payload: item?.payload,
    }))
  }

  async interrupt(jwt: string, orgId: string, jamId: string): Promise<void> {
    await this.request(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/jams/${encodeURIComponent(jamId)}/interrupt`,
      jwt,
      {},
    )
  }

  /** 批量删除 jam/thread（对齐参考 `DeleteJams`：POST /app/orgs/{org}/jams/delete）。 */
  async deleteJams(jwt: string, orgId: string, jamIds: string[]): Promise<Record<string, string>> {
    if (orgId === "") throw new CapyError("org id required", 400, "invalid_org")
    const clean = [...new Set(jamIds.map((id) => id.trim()).filter((id) => id !== ""))]
    if (clean.length === 0) return {}
    const payload = await this.request<Record<string, any>>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/jams/delete`,
      jwt,
      { jamIds: clean },
    )
    const outcomes: Record<string, string> = {}
    const list = Array.isArray(payload?.outcomes) ? payload.outcomes : []
    for (const item of list) {
      const jamId = typeof item?.jamId === "string" ? item.jamId : ""
      const outcome = typeof item?.outcome === "string" ? item.outcome : ""
      if (jamId !== "") outcomes[jamId] = outcome
    }
    return outcomes
  }
}

/* ---------------------------------------------------------- 事件解析辅助 */

export const TOOL_MESSAGE_USER = "message_user"
export const MESSAGE_USER_FINAL = "final"
export const MESSAGE_USER_NEEDS_YOU = "needs_you"

function assistantPayload(payload: any): AssistantPayload | null {
  if (payload === null || typeof payload !== "object") return null
  return payload as AssistantPayload
}

/** 取 `message_user` 工具投递给用户的文本（真正答案所在）。 */
export function extractMessageUserText(payload: any): string {
  const p = assistantPayload(payload)
  if (!p || !Array.isArray(p.blocks)) return ""
  const parts: string[] = []
  for (const block of p.blocks) {
    if (block?.type !== "tool_use" || block?.toolName !== TOOL_MESSAGE_USER) continue
    const text = typeof block.args?.text === "string" ? block.args.text : ""
    if (text !== "") parts.push(text)
  }
  return parts.join("")
}

/** 仅取 `type === "text"` 的正文块（部分模型会先发正文块、再用 message_user 重发）。 */
export function extractProseBlocks(payload: any): string {
  const p = assistantPayload(payload)
  if (!p || !Array.isArray(p.blocks)) return ""
  const parts: string[] = []
  for (const block of p.blocks) {
    if (block?.type === "text" && typeof block.text === "string" && block.text !== "") parts.push(block.text)
  }
  return parts.join("")
}

export function extractThinking(payload: any): string {
  const p = assistantPayload(payload)
  if (!p || !Array.isArray(p.blocks)) return ""
  const parts: string[] = []
  for (const block of p.blocks) {
    if (block?.type === "thinking" && typeof block.text === "string" && block.text !== "") parts.push(block.text)
  }
  return parts.join("")
}

/** 取 assistant 事件里的原生 tool_use 块（排除 message_user；可能是模型直接调用客户端工具）。 */
export function extractToolUseBlocks(payload: any): Array<{ id: string; name: string; args: any }> {
  const p = assistantPayload(payload)
  if (!p || !Array.isArray(p.blocks)) return []
  const out: Array<{ id: string; name: string; args: any }> = []
  for (const block of p.blocks) {
    if (block?.type !== "tool_use") continue
    const name = typeof block.toolName === "string" ? block.toolName : ""
    if (name === "" || name === TOOL_MESSAGE_USER) continue
    out.push({
      id: typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : "",
      name,
      args: block.args,
    })
  }
  return out
}

export function messageUserStates(payload: any): string[] {
  const p = assistantPayload(payload)
  if (!p || !Array.isArray(p.blocks)) return []
  const out: string[] = []
  for (const block of p.blocks) {
    if (block?.type !== "tool_use" || block?.toolName !== TOOL_MESSAGE_USER) continue
    const state = typeof block.args?.state === "string" ? block.args.state : ""
    if (state !== "") out.push(state)
  }
  return out
}

/** `message_user` 的 state 为 final / needs_you 时表示本轮结束（progress 不算）。 */
export function isFinalMessage(payload: any): boolean {
  return messageUserStates(payload).some((state) => state === MESSAGE_USER_FINAL || state === MESSAGE_USER_NEEDS_YOU)
}

export function assistantUsageOf(payload: any): CapyUsageTokens | null {
  const p = assistantPayload(payload)
  const usage = p?.usage
  if (!usage || (Number(usage.inputTokens ?? 0) <= 0 && Number(usage.outputTokens ?? 0) <= 0)) return null
  return {
    inputTokens: Number(usage.inputTokens ?? 0) || 0,
    outputTokens: Number(usage.outputTokens ?? 0) || 0,
    cacheReadTokens: Number(usage.cacheReadTokens ?? 0) || 0,
    cacheWriteTokens: Number(usage.cacheWriteTokens ?? 0) || 0,
    reasoningTokens: Number(usage.reasoningTokens ?? 0) || 0,
  }
}

/** 从设备列表里挑一台可用的：优先 connected、未撤销、最近连接。 */
export function pickDevice(devices: CapyDevice[]): CapyDevice | null {
  let best: CapyDevice | null = null
  for (const device of devices) {
    if (!device.id || device.revokedAt) continue
    if (best === null) {
      best = device
      continue
    }
    if (device.connected === true && best.connected !== true) {
      best = device
      continue
    }
    if (device.connected === best.connected && (device.lastConnectedAt ?? "") > (best.lastConnectedAt ?? "")) {
      best = device
    }
  }
  return best
}
