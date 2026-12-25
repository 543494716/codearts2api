/**
 * TeleAgent 云端业务接口：积分、签到、实例保活、token 续期、模型目录。
 *
 * 参考 teleagent-ctyun-main/lib/{api,keepalive}.js 与 teleagent-agent2api-main/src/client.rs。
 * 所有接口都只用登录得到的 operationToken（JWT），不依赖本机 TeleAgent.exe。
 */
import {
  SAPI_BASE,
  MGR_BASE,
  MODELS_PATH,
  POINTS_PATH,
  WELFARE_HOME_PATH,
  CHECK_TASK_PATH,
  TOKEN_REFRESH_PATH,
  USER_INFO_PATH,
  LOGIN_UA,
  businessHeaders,
  uuidV7,
} from "./protocol.ts"

export const INSTANCE_STATUS_TEXT: Record<number, string> = {
  100: "运行中",
  4: "运行中",
  3: "已关机",
  5: "排队中",
}

export interface CloudApiOptions {
  token: string
  deviceId: string
  appVersion?: string
  onUnauthorized?: (reason: string) => void | Promise<void>
  timeoutMs?: number
}

export class CloudApi {
  constructor(private readonly opts: CloudApiOptions) {}

  private get token(): string {
    return this.opts.token
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? 20_000
  }

  /** 平台账号门户只读接口（sapi 的 /user/portal/*，Cookie 鉴权）。 */
  private async portalGet(pathname: string, timeoutMs = this.timeoutMs): Promise<any> {
    const base = new URL(SAPI_BASE)
    const basePath = base.pathname.replace(/\/+$/, "")
    const fullPath = basePath + (pathname.startsWith("/") ? pathname : `/${pathname}`)
    if (!this.token) throw new Error("无会话凭据")
    const res = await fetch(`${base.origin}${fullPath}`, {
      method: "GET",
      headers: {
        "User-Agent": LOGIN_UA,
        Accept: "application/json, text/plain, */*",
        Origin: `https://${base.hostname}`,
        Referer: `https://${base.hostname}/teleagent`,
        Cookie: `operationToken=${this.token}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status === 401) {
      void this.opts.onUnauthorized?.("积分接口 401")
      throw new Error("会话已失效(401)，等待客户端续期或重新配置")
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      throw new Error("响应非 JSON")
    }
  }

  /** teleagent-manager 实例接口（Cookie 鉴权）。 */
  private async mgrReq(method: "GET" | "POST", pathname: string, body?: Record<string, any>): Promise<any> {
    if (!this.token) throw new Error("无会话凭据")
    const data = body ? JSON.stringify(body) : null
    const headers: Record<string, string> = {
      "User-Agent": LOGIN_UA,
      "Content-Type": "application/json",
      Cookie: `operationToken=${this.token}`,
      "x-client-platform": "web",
      Referer: "https://agent.teleai.com.cn/teleagent",
    }
    if (data) headers["Content-Length"] = String(Buffer.byteLength(data))
    const res = await fetch(`${MGR_BASE}${pathname}`, {
      method,
      headers,
      body: data ?? undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (res.status === 401) {
      void this.opts.onUnauthorized?.("实例接口 401")
      throw new Error("会话已失效(401)，等待客户端续期")
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error("响应非 JSON")
    }
    if (json?.error && json.error.code !== 0) throw new Error(json.error.message || `code=${json.error.code}`)
    return json
  }

  /** Electron renderer 业务接口（X-Token + Cookie 双鉴权）。 */
  private async businessGet(pathWithQuery: string): Promise<any> {
    if (!this.token) throw new Error("无会话凭据")
    const res = await fetch(`${SAPI_BASE}${pathWithQuery}`, {
      method: "GET",
      headers: businessHeaders(this.token, this.opts.deviceId, this.opts.appVersion),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (res.status === 401) {
      void this.opts.onUnauthorized?.("业务接口 401")
      throw new Error("会话已失效(401)")
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      throw new Error("响应非 JSON")
    }
  }

  async fetchPoints(): Promise<{ balance: number | null; plan: string | null }> {
    let uc: any
    try {
      uc = await this.portalGet(POINTS_PATH)
    } catch {
      // 门户 Cookie 路径失败时回退到桌面端 X-Token 业务头（agent2api 插件验证过）
      uc = await this.businessGet(POINTS_PATH)
    }
    const d = uc?.data ?? {}
    const raw = d.current_points_balance
    let balance: number | null = null
    if (raw !== undefined && raw !== null && raw !== "") {
      const n = typeof raw === "number" ? raw : Number(raw)
      if (Number.isFinite(n)) balance = n
    }
    return { balance, plan: d.plan_display_name || null }
  }

  async fetchProfile(): Promise<Record<string, any>> {
    return this.businessGet(USER_INFO_PATH)
  }

  /** 每日任务数据（用于判断是否已领取）。 */
  async dayTaskRaw(): Promise<any> {
    return this.portalGet(WELFARE_HOME_PATH).catch((e) => ({ error: e.message }))
  }

  /** 每日登录积分领取。 */
  async claimDailyLogin(): Promise<any> {
    return this.portalGet(CHECK_TASK_PATH)
  }

  /** 模型目录（model-options?language=zh-CN，data.models）。 */
  async fetchCatalog(): Promise<any> {
    return this.businessGet(MODELS_PATH)
  }

  /** 续期 access token（空 body，POST）。 */
  async refreshAccessToken(): Promise<{ accessToken: string; expiresAt: number | null }> {
    const headers = businessHeaders(this.token, this.opts.deviceId, this.opts.appVersion)
    const res = await fetch(`${SAPI_BASE}${TOKEN_REFRESH_PATH}`, {
      method: "POST",
      headers,
      body: "",
      signal: AbortSignal.timeout(10_000),
    })
    if (res.status === 404 || res.status === 405) throw new Error(`服务端不支持 token-refresh（HTTP ${res.status}）`)
    if (res.status !== 200) throw new Error(`续期失败 HTTP ${res.status}`)
    const text = await res.text()
    let parsed: any
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error("续期失败：响应非 JSON")
    }
    const data = parsed?.data && typeof parsed.data === "object" ? parsed.data : parsed
    const access = [data.accessToken, data.access_token, data.token, data.xToken, data.x_token].find(
      (v: any) => typeof v === "string" && v.trim() !== "",
    )
    if (!access) throw new Error("续期失败：响应里没有新的 accessToken")
    const expiresIn = [
      data.expiresIn,
      data.expires_in,
      data.ttl,
      data.expiresInSeconds,
      data.validSeconds,
      data.expireIn,
    ].find((v: any) => Number(v) > 0)
    const expiresAt = expiresIn
      ? Date.now() + (Number(expiresIn) > 100_000 ? Number(expiresIn) : Number(expiresIn) * 1000)
      : null
    return { accessToken: String(access).trim(), expiresAt }
  }

  // ---------- 实例保活（teleagent-manager/v1） ----------

  async listInstances(): Promise<any[]> {
    const j = await this.mgrReq("GET", "/instance/list")
    return Array.isArray(j?.data) ? j.data : []
  }

  async createInstance(): Promise<any> {
    return this.mgrReq("POST", "/instance/create", {})
  }

  async startInstance(id: string): Promise<any> {
    return this.mgrReq("POST", "/instance/start", { id })
  }

  async refreshInstance(id: string): Promise<any> {
    return this.mgrReq("POST", "/instance/refresh", { id })
  }

  async heartbeatInstance(id: string): Promise<any> {
    return this.mgrReq("POST", "/instance/heartbeat", { id })
  }

  async connectTicket(id: string): Promise<string> {
    const c = await this.mgrReq("POST", "/instance/connect", { id })
    const url = c?.data?.connectURL
    if (!url) throw new Error("connect 未返回 connectURL")
    return String(url)
  }

  async serviceStatus(): Promise<any> {
    return this.mgrReq("GET", "/service/status")
  }
}

/** 从 checkDayTask 的 activity_data 里判断今日登录积分是否已领取。 */
export function dailyLoginCompleted(dayTask: any): boolean {
  const activities = dayTask?.data?.activity_data
  if (!Array.isArray(activities)) return false
  const act = activities.find((a: any) => String(a?.jump_url ?? "").includes("checkTask"))
  return act?.action_status === "completed"
}

/** 内容预检请求头（UA Go-http-client/2.0，只带 x-token / x-timestamp / x-nonce）。 */
export function checkContentHeaders(token: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "*/*",
    "User-Agent": "Go-http-client/2.0",
    "x-token": token,
    "x-timestamp": String(Math.floor(Date.now() / 1000)),
    "x-nonce": uuidV7(),
  }
}
