import { randomUUID } from "node:crypto"
import {
  KUKU_ALLOCATE,
  KUKU_APP_ID,
  KUKU_BASE,
  KUKU_CHANNEL,
  KUKU_QUERY_BASE,
  KUKU_REFERER,
  KUKU_SENDMSG,
  KUKU_SESSIONSWITCH,
  KUKU_SSE,
  KUKU_THINK_MODE,
  KUKU_TOKEN_TTL_SECONDS,
  KUKU_USER_AGENT,
  KUKU_USERREPORT,
} from "../../shared/constants.ts"
import { capitalize, isRecord, numberField, stringField, truncate } from "../util.ts"
import { logger } from "../logger.ts"

/** 本渠道的统一错误类型：`status` 直接映射到 HTTP，`code` 供上层分支判断。 */
export class KukuError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly code: string = "upstream_error",
  ) {
    super(message)
    this.name = "KukuError"
  }
}

export interface KukuAuth {
  /** 账号 id（token 缓存的键）。 */
  accountId: string
  /** 已过白名单的 Cookie 头。 */
  cookie: string
}

/** `userreport` 换来的三件套，有效期 600s。 */
export interface KukuToken {
  bdstoken: string
  uinfo: string
  uk: string
  at: number
}

export interface KukuSession {
  sessionId: string
  replyId: string
  clientSessionId: string
}

export interface KukuClientOptions {
  /** 单次上游请求的超时（秒），来自设置页。 */
  requestTimeoutSeconds: () => number
}

const TOKEN_TIMEOUT_MS = 30_000
const SEND_TIMEOUT_MS = 60_000
const ALLOCATE_TIMEOUT_MS = 30_000
const SWITCH_TIMEOUT_MS = 20_000

function describeErrno(errno: number, raws: string): string {
  if (errno === -6) return "上游判定未登录（errno=-6）：Cookie 已失效或带了非白名单项，请重新浏览器登录"
  return `userreport 返回 errno=${errno}：${truncate(raws, 200)}`
}

/**
 * 酷酷上游客户端。
 *
 * 所有出站请求都从这里走：**指纹相关的唯一收口点**。参考实现用 `curl_cffi`
 * 伪造 Chrome TLS 指纹，这里用原生 fetch —— 若未来被百度风控拦下，只改本文件
 * 的 `send()` 即可（例如换成 curl 子进程），不要把这层复杂度散出去。
 */
export class KukuClient {
  private tokens = new Map<string, KukuToken>()
  private inflight = new Map<string, Promise<KukuToken>>()
  private readonly log = logger.child({ module: "client" })

  constructor(private readonly options: KukuClientOptions) {}

  private timeoutMs(seconds: number, fallbackMs: number): number {
    const value = seconds > 0 ? seconds * 1000 : fallbackMs
    return Math.min(Math.max(value, 5_000), 600_000)
  }

  private signal(signal: AbortSignal | undefined, ms: number): AbortSignal {
    const timer = AbortSignal.timeout(ms)
    return signal === undefined ? timer : AbortSignal.any([signal, timer])
  }

  headers(auth: KukuAuth, sse = false): Record<string, string> {
    return {
      cookie: auth.cookie,
      "content-type": "application/json",
      referer: KUKU_REFERER,
      origin: KUKU_BASE,
      accept: sse ? "text/event-stream" : "application/json, text/plain, */*",
      "accept-language": "zh-CN,zh;q=0.9",
      "user-agent": KUKU_USER_AGENT,
    }
  }

  /** 鉴权参数：只有拿到三件套之后才追加，未刷新前 userreport 本身也要用裸 query。 */
  query(token?: KukuToken): string {
    if (token === undefined || token.bdstoken === "") return KUKU_QUERY_BASE
    return `${KUKU_QUERY_BASE}&bdstoken=${encodeURIComponent(token.bdstoken)}&uinfo=${encodeURIComponent(token.uinfo)}&uk=${encodeURIComponent(token.uk)}`
  }

  /** 丢掉某账号的缓存（Cookie 更新或验活失败时调用）。 */
  forget(accountId: string): void {
    this.tokens.delete(accountId)
    this.inflight.delete(accountId)
  }

  /**
   * 取三件套。600s 内复用，同账号并发单飞 —— 否则并发请求会把 uk 刷成不同值，
   * 上游随后按「会话与 uk 不匹配」拒掉其中一路。
   */
  async ensureToken(auth: KukuAuth, signal?: AbortSignal, force = false): Promise<KukuToken> {
    const cached = this.tokens.get(auth.accountId)
    if (!force && cached !== undefined && Date.now() - cached.at < KUKU_TOKEN_TTL_SECONDS * 1000) {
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

  private async fetchToken(auth: KukuAuth, signal?: AbortSignal): Promise<KukuToken> {
    const url = `${KUKU_BASE}${KUKU_USERREPORT}?${KUKU_QUERY_BASE}`
    let response: Response
    try {
      response = await fetch(url, {
        headers: this.headers(auth),
        signal: this.signal(signal, TOKEN_TIMEOUT_MS),
      })
    } catch (error) {
      throw new KukuError(`连接上游失败：${error instanceof Error ? error.message : String(error)}`, 502, "network")
    }
    const text = await response.text()
    let payload: unknown
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      throw new KukuError(
        `userreport 返回非 JSON（HTTP ${response.status}）：${truncate(text, 200)}`,
        502,
        "bad_response",
      )
    }
    const body = isRecord(payload) ? payload : {}
    const errno = numberField(body["errno"])
    if (errno !== 0) throw new KukuError(describeErrno(errno, text), 401, "auth_invalid")
    const data = isRecord(body["data"]) ? body["data"] : {}
    const token: KukuToken = {
      bdstoken: stringField(data["bdstoken"]),
      uinfo: typeof data["uinfo"] === "string" ? data["uinfo"] : JSON.stringify(data["uinfo"] ?? ""),
      uk: stringField(data["uk"]),
      at: Date.now(),
    }
    if (token.bdstoken === "") throw new KukuError("userreport 未返回 bdstoken", 401, "auth_invalid")
    this.tokens.set(auth.accountId, token)
    this.log.debug("token 已刷新", { account: auth.accountId, uk: token.uk })
    return token
  }

  /** 建会话 + 分配算力 + 切会话，返回下游可用的 id 对。 */
  async createSession(auth: KukuAuth, prompt: string, model: string, signal?: AbortSignal): Promise<KukuSession> {
    const token = await this.ensureToken(auth, signal)
    const clientSessionId = randomUUID()
    const body = {
      type: "message",
      sub_type: "chat_create",
      client_session_id: clientSessionId,
      session_id: "",
      uk: "",
      cid: 0,
      channel: KUKU_CHANNEL,
      device_type: 400,
      created_at: Date.now(),
      msg_type: 1,
      sync_type: 0,
      sync_id: "",
      v: randomUUID().replaceAll("-", "").slice(0, 24),
      data: this.chatData(prompt, model, token, clientSessionId),
    }

    const url = `${KUKU_BASE}${KUKU_SENDMSG}?${this.query(token)}`
    const response = await this.send(url, {
      method: "POST",
      headers: this.headers(auth),
      body: JSON.stringify(body),
      signal: this.signal(signal, this.timeoutMs(this.options.requestTimeoutSeconds(), SEND_TIMEOUT_MS)),
    })
    const text = await response.text()
    const payload = parseJson(text)
    const status = isRecord(payload["status"]) ? payload["status"] : {}
    const code = numberField(status["code"])
    if (code !== 0) {
      const message = stringField(status["msg"]) || stringField(status["message"]) || truncate(text, 300)
      throw new KukuError(`sendmsg 失败（code=${code}）：${message}`, 502, "upstream_error")
    }
    const data = isRecord(payload["data"]) ? payload["data"] : {}
    const sessionId = stringField(data["session_id"])
    const replyId = stringField(data["reply_id"])
    if (sessionId === "" || replyId === "") {
      throw new KukuError(`sendmsg 未返回会话标识：${truncate(text, 300)}`, 502, "bad_response")
    }

    await this.allocate(auth, token, signal)
    await this.switchSession(auth, token, sessionId, signal)
    return { sessionId, replyId, clientSessionId }
  }

  /** 取 SSE 流（调用方负责逐帧解析）。 */
  async stream(
    auth: KukuAuth,
    session: KukuSession,
    prompt: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const token = await this.ensureToken(auth, signal)
    const body = {
      ...this.chatData(prompt, model, token, session.clientSessionId),
      session_id: session.sessionId,
      reply_id: session.replyId,
    }
    const url = `${KUKU_BASE}${KUKU_SSE}?${this.query(token)}`
    const response = await this.send(url, {
      method: "POST",
      headers: this.headers(auth, true),
      body: JSON.stringify(body),
      signal: this.signal(signal, this.timeoutMs(this.options.requestTimeoutSeconds(), 300_000)),
    })
    if (response.body === null) throw new KukuError("上游未返回数据流", 502, "bad_response")
    return response
  }

  /** 带三件套的 GET（freepoint 面板等）。 */
  async getJson(relativePath: string, auth: KukuAuth, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const token = await this.ensureToken(auth, signal)
    const response = await this.send(`${KUKU_BASE}${relativePath}?${this.query(token)}`, {
      method: "GET",
      headers: this.headers(auth),
      signal: this.signal(signal, TOKEN_TIMEOUT_MS),
    })
    return this.readJson(response, relativePath)
  }

  /** 带三件套的 form 提交（taskComplete 只认 form 编码）。 */
  async postForm(
    relativePath: string,
    form: Record<string, string>,
    auth: KukuAuth,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureToken(auth, signal)
    const response = await this.send(`${KUKU_BASE}${relativePath}?${this.query(token)}`, {
      method: "POST",
      headers: { ...this.headers(auth), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      signal: this.signal(signal, TOKEN_TIMEOUT_MS),
    })
    return this.readJson(response, relativePath)
  }

  private async readJson(response: Response, label: string): Promise<Record<string, unknown>> {
    const text = await response.text()
    try {
      const parsed = JSON.parse(text) as unknown
      return isRecord(parsed) ? parsed : {}
    } catch {
      throw new KukuError(
        `${label} 返回非 JSON（HTTP ${response.status}）：${truncate(text, 200)}`,
        502,
        "bad_response",
      )
    }
  }

  private async allocate(auth: KukuAuth, token: KukuToken, signal?: AbortSignal): Promise<void> {
    // 结果不影响后续流程，失败只记日志（参考实现同样不校验）。
    try {
      const response = await this.send(`${KUKU_BASE}${KUKU_ALLOCATE}?${this.query(token)}`, {
        method: "POST",
        headers: this.headers(auth),
        body: JSON.stringify({ channel: KUKU_CHANNEL, gen_type: 2 }),
        signal: this.signal(signal, ALLOCATE_TIMEOUT_MS),
      })
      await response.text()
    } catch (error) {
      if (signal?.aborted === true) throw error
      this.log.warn("idallochstr 失败（忽略）", error instanceof Error ? error.message : String(error))
    }
  }

  private async switchSession(
    auth: KukuAuth,
    token: KukuToken,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const response = await this.send(`${KUKU_BASE}${KUKU_SESSIONSWITCH}?${this.query(token)}`, {
        method: "POST",
        headers: this.headers(auth),
        body: JSON.stringify({ session_id: sessionId, op: 1, full_access_enabled: 0 }),
        signal: this.signal(signal, SWITCH_TIMEOUT_MS),
      })
      await response.text()
    } catch (error) {
      if (signal?.aborted === true) throw error
      this.log.debug("sessionswitch 失败（忽略）", error instanceof Error ? error.message : String(error))
    }
  }

  /** sendmsg 与 getchatcontent 共用的 `data` 结构（两边必须完全一致）。 */
  private chatData(prompt: string, model: string, token: KukuToken, clientSessionId: string): Record<string, unknown> {
    const display = capitalize(model)
    return {
      project_type: 1,
      text: prompt,
      rich_input_params: [{ id: "textId", version: "1.0", type: "text", text: prompt, data: { content: prompt } }],
      fsid: [],
      quotes: [],
      skills: [],
      experts: [],
      model_name: model,
      model_display_name: display,
      think_mode: KUKU_THINK_MODE,
      show_text: JSON.stringify({
        skills: [],
        experts: [],
        model_name: model,
        model_display_name: display,
        think_mode: KUKU_THINK_MODE,
        richInputContent: [{ type: "text", text: prompt }],
        fileInfo: [],
      }),
      premake_data: {},
      custom_instructions: "",
      memory_sign: true,
      skill_dig_sign: true,
      client_added: JSON.stringify({
        client_session_id: clientSessionId,
        permission_type: 0,
        clienttype: 400,
        app_id: KUKU_APP_ID,
        web: 1,
        channel: "chunlei",
        version: "1.4.4",
        bdstoken: token.bdstoken,
        uinfo: token.uinfo,
        uk: token.uk,
      }),
    }
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, init)
  }
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch {
    throw new KukuError(`上游返回非 JSON：${truncate(text, 300)}`, 502, "bad_response")
  }
}
