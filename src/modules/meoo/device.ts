/**
 * Meoo 设备码登录：创建会话、串行轮询、终态缓存与取消。
 *
 * 上游 `approved` 响应里的个人 AK 只能读取一次：这里按会话串行化轮询并缓存
 * 终态结果，重复 poll 不会再次消费上游会话；`consumeTerminal` 由渠道层在
 * 建号成功后调用，避免同一会话重复建号。
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import { parseBusinessError } from "./protocol.ts"

export const MEOO_DEVICE_TTL_MS = 15 * 60_000
export const MEOO_DEVICE_POLL_INTERVAL_MS = 1_000
const MAX_DEVICE_SESSIONS = 256

export type DeviceStatus = "pending" | "expired" | "denied" | "approved"

export interface DeviceState {
  status: DeviceStatus
  userId: string
  username: string
  /** 仅 approved 时存在；不返回给前端。 */
  apiKey: string
}

interface DeviceSession {
  sessionId: string
  url: string
  expiresAt: number
  nextPollAt: number
  state: DeviceState | null
  /** 串行化轮询与消费。 */
  chain: Promise<unknown>
  accountId: string
  result: Record<string, any> | null
}

function urlOf(apiBase: string, path: string): string {
  return `${apiBase.replace(/\/+$/, "")}${path}`
}

function parseDeviceResponse(payload: any, status: number): DeviceState {
  if (status !== 200 || payload === null || typeof payload !== "object") {
    throw new Error(`查询授权状态失败 HTTP ${status}`)
  }
  const business = parseBusinessError(payload)
  if (business !== null) {
    throw new Error(business.message || business.code || `查询授权状态失败 HTTP ${status}`)
  }
  const data = payload.data ?? {}
  const raw = typeof data.status === "string" ? data.status : ""
  if (raw !== "pending" && raw !== "expired" && raw !== "denied" && raw !== "approved") {
    throw new Error("授权响应状态无效")
  }
  const apiKey = typeof data.apiKey === "string" ? data.apiKey : ""
  if (raw === "approved" && apiKey === "") throw new Error("授权响应缺少个人凭证")
  return {
    status: raw,
    userId: typeof data.userId === "string" ? data.userId : "",
    username: typeof data.username === "string" ? data.username : "",
    apiKey: raw === "approved" ? apiKey : "",
  }
}

export class DeviceSessionManager {
  private readonly sessions = new Map<string, DeviceSession>()

  constructor(
    private readonly apiBase: string,
    private readonly timeoutMs: number,
  ) {}

  private prune(now = Date.now()): void {
    for (const [id, session] of this.sessions) {
      if (now >= session.expiresAt) this.sessions.delete(id)
    }
  }

  /** 发起设备授权会话。 */
  async start(): Promise<{ sessionId: string; url: string; expiresAt: number }> {
    this.prune()
    if (this.sessions.size >= MAX_DEVICE_SESSIONS) throw new Error("设备授权会话数量已达上限")
    let response: Response
    try {
      response = await fetchWithTimeout(
        urlOf(this.apiBase, "/api/v1/cli/auth/session"),
        {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: "{}",
          redirect: "error",
        },
        this.timeoutMs,
      )
    } catch (error) {
      throw new Error(`创建授权会话失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const text = await response.text().catch(() => "")
    let payload: any = null
    try {
      payload = text === "" ? null : JSON.parse(text)
    } catch {
      payload = null
    }
    const business = payload !== null ? parseBusinessError(payload) : null
    const sessionId = typeof payload?.data?.sessionId === "string" ? payload.data.sessionId : ""
    if (business !== null || response.status !== 200 || sessionId === "") {
      throw new Error(business?.message || `创建授权会话失败 HTTP ${response.status}`)
    }
    if (this.sessions.has(sessionId)) throw new Error("上游重复返回设备授权会话")
    const expiresAt = Date.now() + MEOO_DEVICE_TTL_MS
    const url = `https://meoo.com/cli/login?session_id=${encodeURIComponent(sessionId)}`
    this.sessions.set(sessionId, {
      sessionId,
      url,
      expiresAt,
      nextPollAt: 0,
      state: null,
      chain: Promise.resolve(),
      accountId: "",
      result: null,
    })
    return { sessionId, url, expiresAt }
  }

  get(
    sessionId: string,
  ): { url: string; expiresAt: number; accountId: string; result: Record<string, any> | null } | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    if (Date.now() >= session.expiresAt) {
      this.sessions.delete(sessionId)
      return undefined
    }
    return {
      url: session.url,
      expiresAt: session.expiresAt,
      accountId: session.accountId,
      result: session.result,
    }
  }

  /** 串行轮询；终态（approved/expired/denied）只拉取一次并缓存。 */
  async poll(sessionId: string): Promise<DeviceState> {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error("设备授权会话不存在或已过期")
    const run = session.chain.then(() => this.pollSerial(session))
    session.chain = run.catch(() => undefined)
    return run
  }

  private async pollSerial(session: DeviceSession): Promise<DeviceState> {
    if (Date.now() >= session.expiresAt) {
      session.state = { status: "expired", userId: "", username: "", apiKey: "" }
      return { ...session.state }
    }
    if (session.state !== null && (session.state.status !== "pending" || Date.now() < session.nextPollAt)) {
      return { ...session.state }
    }
    let response: Response
    try {
      response = await fetchWithTimeout(
        urlOf(this.apiBase, `/api/v1/cli/auth/session/${encodeURIComponent(session.sessionId)}`),
        { method: "GET", headers: { accept: "application/json" }, redirect: "error" },
        this.timeoutMs,
      )
    } catch (error) {
      throw new Error(`查询授权状态失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const text = await response.text().catch(() => "")
    let payload: any = null
    try {
      payload = text === "" ? null : JSON.parse(text)
    } catch {
      payload = null
    }
    const state = parseDeviceResponse(payload, response.status)
    session.state = state
    session.nextPollAt = Date.now() + MEOO_DEVICE_POLL_INTERVAL_MS
    return { ...state }
  }

  /** 读取会话已缓存的终态状态（不触发网络）。 */
  cachedState(sessionId: string): DeviceState | null {
    const session = this.sessions.get(sessionId)
    if (!session || session.state === null) return null
    return { ...session.state }
  }

  /** 建号成功后记录结果并清空一次性 AK。 */
  consumeTerminal(sessionId: string, accountId: string, result: Record<string, any>): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.accountId = accountId
    session.result = { ...result }
    if (session.state !== null) session.state = { ...session.state, apiKey: "" }
  }

  /** 会话是否已建过账号。 */
  consumed(sessionId: string): { accountId: string; result: Record<string, any> | null } | null {
    const session = this.sessions.get(sessionId)
    if (!session || session.accountId === "") return null
    return { accountId: session.accountId, result: session.result === null ? null : { ...session.result } }
  }

  cancel(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  cancelAll(): void {
    this.sessions.clear()
  }
}
