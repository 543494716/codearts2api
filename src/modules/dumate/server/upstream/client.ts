import {
  DUMATE_CLIENT_TYPE,
  DUMATE_GATEWAY_BASE,
  DUMATE_GATEWAY_PREFIX,
  DUMATE_PROD_WEB_HOSTS,
  DUMATE_TOKEN_FALLBACK_TTL_MS,
  DUMATE_TOKEN_HOSTS,
  DUMATE_TOKEN_PATH,
  DUMATE_TOKEN_REFRESH_AHEAD_MS,
  DUMATE_USER_AGENT,
  DUMATE_WEB_BASE,
  DUMATE_WEB_CLIENT_TYPE,
  DUMATE_WEB_FALLBACK,
} from "../../shared/constants.ts"
import { logger } from "../logger.ts"
import { isRecord, stringField, truncate } from "../util.ts"
import { ukFromCookie } from "./cookie.ts"

/** 本渠道的统一错误类型：`status` 直接映射到 HTTP，`code` 供上层分支判断。 */
export class DumateError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly code: string = "upstream_error",
  ) {
    super(message)
    this.name = "DumateError"
  }
}

export interface DumateAuth {
  /** 账号 id（token 缓存的键）。 */
  accountId: string
  /** 已过白名单的 Cookie 头。 */
  cookie: string
}

/** `.../token/get` 换来的 bearer token。 */
export interface DumateToken {
  token: string
  /** 绝对到期时间（毫秒）。 */
  expireAt: number
  /** 账号标识：`BDUSS` 的稳定摘要，用来给同名账号去重。 */
  uk: string
}

export interface DumateClientOptions {
  /** 单次上游请求的超时（秒），来自设置页。 */
  requestTimeoutSeconds: () => number
  webBase?: string
  gatewayBase?: string
}

const TOKEN_TIMEOUT_MS = 20_000
const WEB_TIMEOUT_MS = 20_000

/**
 * 从 `{result|data|顶层}` 三种包装里取出业务体。
 *
 * 云端不同端点包装不一致：token/get 用 `result`，积分用 `data`，任务列表直接顶层。
 */
export function unwrap(payload: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(payload["result"])) return payload["result"]
  if (isRecord(payload["data"])) return payload["data"]
  return payload
}

/**
 * 百度搭子上游客户端。
 *
 * 与酷酷那种「私有 RPC + 自制 SSE」不同，这里的模型网关是**标准 OpenAI 协议**
 * （`/gateway/apis/v1/chat/completions`），所以聊天走直通，不需要压平 prompt、
 * 也不需要把工具调用编码进正文。
 *
 * 唯一的上游私有部分是鉴权：用网页 Cookie 换一把约 1 小时的 bearer token。
 */
export class DumateClient {
  private readonly tokens = new Map<string, DumateToken>()
  private readonly inflight = new Map<string, Promise<DumateToken>>()
  private readonly log = logger.child({ module: "client" })
  private readonly webBase: string
  private readonly gatewayBase: string

  constructor(private readonly options: DumateClientOptions) {
    this.webBase = options.webBase ?? DUMATE_WEB_BASE
    this.gatewayBase = options.gatewayBase ?? DUMATE_GATEWAY_BASE
  }

  private timeoutMs(seconds: number, fallbackMs: number): number {
    const value = seconds > 0 ? seconds * 1000 : fallbackMs
    return Math.min(Math.max(value, 5_000), 600_000)
  }

  private signal(signal: AbortSignal | undefined, ms: number): AbortSignal {
    const timer = AbortSignal.timeout(ms)
    return signal === undefined ? timer : AbortSignal.any([signal, timer])
  }

  private webHeaders(auth: DumateAuth, base = this.webBase, sse = false): Record<string, string> {
    return {
      cookie: auth.cookie,
      // 与网页端一致：Referer 落在 `/app`、Origin 是站点根。
      referer: `${base}/app`,
      origin: base,
      "accept-language": "zh-CN,zh;q=0.9",
      "user-agent": DUMATE_USER_AGENT,
      accept: sse ? "text/event-stream" : "application/json, text/plain, */*",
      // 缺这个头上游直接回 `403 {"error":"forbidden"}`（与 Cookie 无关）。
      "x-dumate-client-type": DUMATE_WEB_CLIENT_TYPE,
    }
  }

  /**
   * 网页接口的候选域：本 base + 生产容灾域。
   *
   * 只有本 base 属于生产域时才追加回落 —— 自建/测试环境把 Cookie 发到
   * `dumate.baidu.com` 等于跨环境重放凭证。
   */
  private webBases(): string[] {
    const base = this.webBase.replace(/\/+$/u, "")
    const out = [base]
    try {
      const host = new URL(base).hostname
      if (
        DUMATE_PROD_WEB_HOSTS.includes(host as (typeof DUMATE_PROD_WEB_HOSTS)[number]) &&
        base !== DUMATE_WEB_FALLBACK
      ) {
        out.push(DUMATE_WEB_FALLBACK)
      }
    } catch {
      // base 非法时只用它自己，让下面的 URL 构造报出原始错误。
    }
    return out
  }

  /** 丢掉某账号的缓存（Cookie 更新或验活失败时调用）。 */
  forget(accountId: string): void {
    this.tokens.delete(accountId)
    this.inflight.delete(accountId)
  }

  /**
   * 取 bearer token。到期前 5 分钟即视为过期，同账号并发单飞。
   *
   * 单飞很重要：同账号并发两次签票会各自拿到不同的票，上游对同一账号的旧票
   * 不保证一直可用（别处重新登录也可能顶掉旧票）。
   */
  async ensureToken(auth: DumateAuth, signal?: AbortSignal, force = false): Promise<DumateToken> {
    const cached = this.tokens.get(auth.accountId)
    if (!force && cached !== undefined && Date.now() < cached.expireAt - DUMATE_TOKEN_REFRESH_AHEAD_MS) {
      return cached
    }
    const pending = this.inflight.get(auth.accountId)
    if (pending !== undefined) return pending
    const task = this.fetchToken(auth, signal).finally(() => {
      this.inflight.delete(auth.accountId)
    })
    this.inflight.set(auth.accountId, task)
    return task
  }

  private async fetchToken(auth: DumateAuth, signal?: AbortSignal): Promise<DumateToken> {
    const tried: string[] = []
    let lastError = ""
    for (const host of DUMATE_TOKEN_HOSTS) {
      const url = `${host}${DUMATE_TOKEN_PATH}`
      let response: Response
      try {
        response = await fetch(url, {
          method: "GET",
          headers: this.webHeaders(auth),
          signal: this.signal(signal, TOKEN_TIMEOUT_MS),
        })
      } catch (error) {
        tried.push(`${host}=网络错误`)
        lastError = error instanceof Error ? error.message : String(error)
        continue
      }
      const text = await response.text()
      tried.push(`${host}=${response.status}`)
      if (response.status === 401) {
        // 凭证问题换域没用，直接把 Cookie 失效报上去。
        throw new DumateError("取 token 失败：Cookie 已失效，请重新浏览器登录", 401, "auth_invalid")
      }
      if (response.status === 403) {
        // 403 是网关层拒绝（来源头/域名），不是凭证失效：换下一个域再试。
        lastError = `HTTP 403：${truncate(text, 160)}`
        continue
      }
      let payload: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(text)
        payload = isRecord(parsed) ? parsed : {}
      } catch {
        // 2xx 却不是 JSON 通常是被跳到了登录页/风控页，值得换域再试。
        lastError = `返回非 JSON（HTTP ${response.status}）：${truncate(text, 160)}`
        if (response.status >= 200 && response.status < 300) continue
        break
      }
      const body = unwrap(payload)
      const token = stringField(body["token"])
      if (response.ok && token !== "") {
        const parsedExpire = Date.parse(stringField(body["expired_at"]))
        const expireAt = Number.isFinite(parsedExpire) ? parsedExpire : Date.now() + DUMATE_TOKEN_FALLBACK_TTL_MS
        const value: DumateToken = { token, expireAt, uk: ukFromCookie(auth.cookie) }
        this.tokens.set(auth.accountId, value)
        this.log.debug("token 已刷新", { account: auth.accountId, host, uk: value.uk })
        return value
      }
      lastError = stringField(body["message"]) || stringField(payload["message"]) || truncate(text, 200)
      if (response.status >= 500) continue
      break
    }
    throw new DumateError(
      `取 token 失败：${lastError || "无可用签发域"}（尝试过 ${tried.join("、")}）`,
      502,
      "upstream_error",
    )
  }

  /**
   * 调模型网关，返回**未解析的原始响应**。
   *
   * 不做 401 重试：调用方要区分「token 被顶掉」（强刷一次即可）与「Cookie 失效」
   * （换号），把重试放在上层才看得见这两者的差别。
   */
  async chat(
    auth: DumateAuth,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    forceToken = false,
  ): Promise<Response> {
    const token = await this.ensureToken(auth, signal, forceToken)
    const url = `${this.gatewayBase}${DUMATE_GATEWAY_PREFIX}/chat/completions`
    const body = JSON.stringify(payload)
    try {
      return await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // 与桌面客户端一致：标记来源与账号域，缺了网关会拒。
          "x-dumate-client-type": DUMATE_CLIENT_TYPE,
          "x-dumate-account-id": "global",
          authorization: `Bearer ${token.token}`,
          accept: payload["stream"] === true ? "text/event-stream" : "application/json",
          "user-agent": DUMATE_USER_AGENT,
        },
        body,
        signal: this.signal(signal, this.timeoutMs(this.options.requestTimeoutSeconds(), 300_000)),
      })
    } catch (error) {
      if (signal?.aborted === true) throw error
      throw new DumateError(
        `连接模型网关失败：${error instanceof Error ? error.message : String(error)}`,
        502,
        "network",
      )
    }
  }

  /** 网页站 GET（签到 / 积分 / 任务），只带 Cookie，不需要 token。 */
  async webJson(relativePath: string, auth: DumateAuth, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.webCall(relativePath, auth, { method: "GET" }, signal)
  }

  /**
   * 网页站 POST。
   *
   * `body` 省略时不带请求体（签到 `/points/loginBonus` 就是这样：网页端是空 POST，
   * 带上 `{}` + `content-type` 会让上游按另一条分支处理）。
   */
  async webPost(
    relativePath: string,
    body: Record<string, unknown> | undefined,
    auth: DumateAuth,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (body === undefined) return this.webCall(relativePath, auth, { method: "POST" }, signal)
    return this.webCall(
      relativePath,
      auth,
      { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } },
      signal,
    )
  }

  private async webCall(
    relativePath: string,
    auth: DumateAuth,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const bases = this.webBases()
    const method = (init.method ?? "GET").toUpperCase()
    const tried: string[] = []
    let lastStatus = 0
    let lastText = ""

    for (const base of bases) {
      const url = `${base}${relativePath}`
      let response: Response
      try {
        response = await fetch(url, {
          ...init,
          headers: { ...this.webHeaders(auth, base), ...(init.headers as Record<string, string> | undefined) },
          signal: this.signal(signal, WEB_TIMEOUT_MS),
        })
      } catch (error) {
        if (signal?.aborted === true) throw error
        tried.push(`${base}=网络错误`)
        lastText = error instanceof Error ? error.message : String(error)
        continue
      }
      const text = await response.text()
      tried.push(`${base}=${response.status}`)
      lastStatus = response.status
      lastText = text

      // 401 才算凭证失效；403 是网关层拒绝（缺来源头/域名被挡），换域有意义。
      if (response.status === 401) {
        throw new DumateError(`${relativePath} 返回 HTTP 401：Cookie 已失效，请重新浏览器登录`, 401, "auth_invalid")
      }
      if (this.shouldFailoverWeb(response.status, text, method)) continue
      if (response.status === 403) {
        throw new DumateError(
          `${relativePath} 返回 HTTP 403：上游网关拒绝（Cookie 未失效，多为来源头/域名限制）`,
          403,
          "forbidden",
        )
      }
      if (!response.ok) {
        throw new DumateError(
          `${relativePath} 返回 HTTP ${response.status}：${truncate(text, 200) || "无响应体"}`,
          502,
          "upstream_error",
        )
      }
      if (text.trim() === "") {
        throw new DumateError(`${relativePath} 返回空响应（HTTP ${response.status}）`, 502, "empty_response")
      }
      try {
        const parsed: unknown = JSON.parse(text)
        return isRecord(parsed) ? parsed : {}
      } catch {
        throw new DumateError(
          `${relativePath} 返回非 JSON（HTTP ${response.status}）：${truncate(text, 200)}`,
          502,
          "bad_response",
        )
      }
    }

    throw new DumateError(
      `${relativePath} 取数失败：${truncate(lastText, 160) || `HTTP ${lastStatus}`}（尝试过 ${tried.join("、")}）`,
      502,
      "upstream_error",
    )
  }

  /**
   * 该响应是否值得换另一个域重试。
   *
   * 两种都是「网关层挡了这一条入口」，换域就好（同一份 Cookie）：
   * - 裸 403：`{"error":"forbidden"}`，没有业务 code/message；
   * - GET 空 200：`quota_overview` 在新域上才有正文，空体不能当成功——
   *   否则下游会把「查不到」显示成「0 积分」。
   *
   * POST 有副作用（签到/任务），空体不换域，避免动作被重放两次。
   */
  private shouldFailoverWeb(status: number, text: string, method: string): boolean {
    if (status === 403) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return false
      }
      if (!isRecord(parsed)) return false
      return (
        parsed["error"] === "forbidden" &&
        parsed["code"] === undefined &&
        parsed["message"] === undefined &&
        parsed["msg"] === undefined
      )
    }
    return method === "GET" && status === 200 && text.trim() === ""
  }

  /**
   * 验活：只签一张票。
   *
   * 不用真实对话（会消耗积分），签票成功就说明 Cookie 与鉴权链路可用。
   */
  async probe(auth: DumateAuth, signal?: AbortSignal): Promise<DumateToken> {
    this.forget(auth.accountId)
    return this.ensureToken(auth, signal, true)
  }
}
