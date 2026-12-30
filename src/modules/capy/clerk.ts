/**
 * Clerk frontend API 交互：邮箱 + 密码 / 邮箱验证码登录，以及 client JWT → session JWT 换取。
 *
 * 两个最容易做错的细节（来自参考实现 docs/PROTOCOL.md §1）：
 * 1. 登录请求必须 **form 编码**（JSON 会被静默忽略 identifier）且**不带 Origin**（带 Origin 时
 *    Clerk 不再在响应头返回轮换后的 client JWT）。
 * 2. 换 session JWT 时必须把 client JWT 放进 `Cookie: __client=...` 且带 `Origin: capy://app`，
 *    否则拿到的 token 没有 `azp` 声明，业务 API 一律 401。
 *
 * 所有 HTTP 请求都通过可注入的 `FetchLike` 发出，便于渠道级代理（KroWork 国际版同款）接管出网。
 */
import {
  CapyError,
  CAPY_ORIGIN,
  CAPY_USER_AGENT,
  CAPY_WEB_ORIGIN,
  decodeJwtPayload,
  jwtExpiryMs,
  truncateText,
  type FetchLike,
} from "./protocol.ts"

const USE_MARGIN_MS = 8_000
const PREWARM_MARGIN_MS = 20_000

interface ClerkEnvelope {
  response?: Record<string, any>
  client?: {
    id?: string
    sessions?: Array<{ id?: string; user_id?: string; status?: string }>
    sign_in?: { id?: string; status?: string }
  }
  errors?: Array<{ message?: string; long_message?: string; code?: string }>
}

function clerkError(op: string, status: number, env: ClerkEnvelope): CapyError {
  const first = env.errors?.[0]
  const message = first?.long_message || first?.message || `HTTP ${status}`
  const code = first?.code || "clerk_error"
  return new CapyError(`${op}: ${message} (${code})`, 502, code)
}

function rotatedJwtFrom(header: string | null): string {
  const raw = String(header ?? "").trim()
  if (raw === "") return ""
  return raw.replace(/^Bearer\s+/i, "").trim()
}

async function clerkFapi(
  clerkBase: string,
  path: string,
  contentType: string,
  body: string,
  timeoutMs: number,
  clientJwt = "",
  fetchImpl: FetchLike = fetch,
): Promise<{ status: number; env: ClerkEnvelope; rotated: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = {
      "content-type": contentType,
      accept: "application/json",
      "user-agent": CAPY_USER_AGENT,
    }
    // 登录调用刻意不带 Origin，否则 Clerk 不返回轮换后的 client JWT。
    if (clientJwt !== "") headers["authorization"] = `Bearer ${clientJwt}`
    let response: Response
    try {
      response = await fetchImpl(`${clerkBase.replace(/\/+$/, "")}${path}`, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
        redirect: "error",
      })
    } catch (error) {
      throw new CapyError(
        `Clerk 请求失败：${error instanceof Error ? error.message : String(error)}`,
        502,
        "clerk_transport",
      )
    }
    const text = await response.text().catch(() => "")
    let env: ClerkEnvelope = {}
    try {
      env = text === "" ? {} : (JSON.parse(text) as ClerkEnvelope)
    } catch {
      env = {}
    }
    return { status: response.status, env, rotated: rotatedJwtFrom(response.headers.get("authorization")) }
  } finally {
    clearTimeout(timer)
  }
}

export interface ClerkSignInResult {
  clientJwt: string
  sessionId: string
  userId: string
  status: string
  email?: string
}

function looksLikeEmail(value: string): boolean {
  const text = value.trim()
  const at = text.lastIndexOf("@")
  if (at <= 0 || at === text.length - 1) return false
  return text.slice(at + 1).includes(".") && !/[\s]/.test(text)
}

export async function signInWithPassword(
  clerkBase: string,
  email: string,
  password: string,
  timeoutMs = 45_000,
  fetchImpl: FetchLike = fetch,
): Promise<ClerkSignInResult> {
  const identifier = email.trim()
  if (!looksLikeEmail(identifier)) throw new CapyError("请输入有效的邮箱地址", 400, "invalid_email")
  if (password === "") throw new CapyError("请输入密码", 400, "missing_password")

  // Step 1：提交 identifier（只创建 attempt，不发信）。
  const step1 = await clerkFapi(
    clerkBase,
    "/v1/client/sign_ins",
    "application/x-www-form-urlencoded",
    new URLSearchParams({ identifier }).toString(),
    timeoutMs,
    "",
    fetchImpl,
  )
  if (step1.status !== 200) throw clerkError("sign_in(identify)", step1.status, step1.env)
  const attempt = step1.env.response ?? {}
  const attemptId = String(attempt.id ?? "").trim()
  if (attemptId === "") throw new CapyError("Clerk 未返回登录尝试 id", 502, "clerk_no_attempt")
  if (attempt.status === "needs_identifier") {
    throw new CapyError("Capy 不认识这个邮箱（status=needs_identifier），请确认账号是否存在", 400, "account_not_found")
  }
  if (step1.rotated === "") throw new CapyError("Clerk 未返回 client token", 502, "no_client_token")

  // Step 2：提交密码作为第一因子。
  const step2 = await clerkFapi(
    clerkBase,
    `/v1/client/sign_ins/${encodeURIComponent(attemptId)}/attempt_first_factor`,
    "application/x-www-form-urlencoded",
    new URLSearchParams({ strategy: "password", password }).toString(),
    timeoutMs,
    step1.rotated,
    fetchImpl,
  )
  if (step2.status !== 200) throw clerkError("attempt_first_factor(password)", step2.status, step2.env)
  return parseSignInResult(step2.env, step2.rotated || step1.rotated, identifier)
}

export interface EmailCodeStart {
  attemptId: string
  clientJwt: string
  status: string
  factors: string[]
}

export async function startEmailCode(
  clerkBase: string,
  email: string,
  timeoutMs = 45_000,
  fetchImpl: FetchLike = fetch,
): Promise<EmailCodeStart> {
  const identifier = email.trim()
  if (!looksLikeEmail(identifier)) throw new CapyError("请输入有效的邮箱地址", 400, "invalid_email")
  const result = await clerkFapi(
    clerkBase,
    "/v1/client/sign_ins",
    "application/x-www-form-urlencoded",
    new URLSearchParams({ identifier, strategy: "email_code" }).toString(),
    timeoutMs,
    "",
    fetchImpl,
  )
  if (result.status !== 200) throw clerkError("sign_in(email_code)", result.status, result.env)
  const attempt = result.env.response ?? {}
  const attemptId = String(attempt.id ?? "").trim()
  if (attemptId === "") throw new CapyError("Clerk 未返回登录尝试 id", 502, "clerk_no_attempt")
  const factors = Array.isArray(attempt.supported_first_factors)
    ? (attempt.supported_first_factors as any[]).map((item) => String(item?.strategy ?? "")).filter((x) => x !== "")
    : []
  return { attemptId, clientJwt: result.rotated, status: String(attempt.status ?? ""), factors }
}

export async function verifyEmailCode(
  clerkBase: string,
  attemptId: string,
  clientJwt: string,
  code: string,
  timeoutMs = 45_000,
  fetchImpl: FetchLike = fetch,
): Promise<ClerkSignInResult> {
  const value = code.trim()
  if (attemptId === "" || clientJwt === "")
    throw new CapyError("登录会话不存在或已过期，请重新发送验证码", 400, "login_not_found")
  if (value === "") throw new CapyError("请填写邮箱验证码", 400, "missing_code")
  const result = await clerkFapi(
    clerkBase,
    `/v1/client/sign_ins/${encodeURIComponent(attemptId)}/attempt_first_factor`,
    "application/x-www-form-urlencoded",
    new URLSearchParams({ strategy: "email_code", code: value }).toString(),
    timeoutMs,
    clientJwt,
    fetchImpl,
  )
  if (result.status !== 200) throw clerkError("attempt_first_factor(email_code)", result.status, result.env)
  return parseSignInResult(result.env, result.rotated || clientJwt)
}

function parseSignInResult(env: ClerkEnvelope, clientJwt: string, emailHint = ""): ClerkSignInResult {
  const resp = env.response ?? {}
  let status = String(resp.status ?? "")
  let sessionId = String(resp.created_session_id ?? "")
  let userId = ""
  for (const session of env.client?.sessions ?? []) {
    if (!session?.id) continue
    if (sessionId === "") sessionId = String(session.id)
    if (String(session.id) === sessionId) userId = String(session.user_id ?? "")
  }
  if (status === "" && env.client?.sign_in) status = String(env.client.sign_in.status ?? "")
  if (status !== "complete") {
    throw new CapyError(
      `账号需要额外验证（status=${status || "unknown"}），请改用桌面端导入或粘贴凭据`,
      400,
      "sign_in_incomplete",
    )
  }
  if (sessionId === "") throw new CapyError("登录已完成但未返回 session id", 502, "clerk_no_session")
  if (clientJwt === "") throw new CapyError("登录已完成但未返回 client token", 502, "no_client_token")
  return { clientJwt, sessionId, userId, status, email: emailHint }
}

export interface ClerkClientSession {
  sessionId: string
  userId: string
}

/**
 * 用网页登录抓到的 client token（`__client` Cookie）解析当前活跃 session：
 * 先看 client token 自身声明（部分 Clerk 版本带 sid/sub），拿不到再问 FAPI `GET /v1/client`。
 * 未登录 / 没有活跃 session 时返回 null。
 */
export async function resolveClientSession(
  clerkBase: string,
  clientJwt: string,
  timeoutMs = 30_000,
  fetchImpl: FetchLike = fetch,
): Promise<ClerkClientSession | null> {
  if (clientJwt.trim() === "") return null
  const claims = decodeJwtPayload(clientJwt)
  const directSid = String(claims["sid"] ?? "").trim()
  if (directSid !== "") return { sessionId: directSid, userId: String(claims["sub"] ?? "").trim() }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let response: Response
    try {
      response = await fetchImpl(`${clerkBase.replace(/\/+$/, "")}/v1/client?_clerk_js_version=5.0.0`, {
        method: "GET",
        headers: {
          cookie: `__client=${clientJwt}`,
          origin: CAPY_WEB_ORIGIN,
          accept: "application/json",
          "user-agent": CAPY_USER_AGENT,
        },
        signal: controller.signal,
        redirect: "error",
      })
    } catch {
      return null
    }
    if (response.status !== 200) return null
    const text = await response.text().catch(() => "")
    let payload: any = null
    try {
      payload = text === "" ? null : JSON.parse(text)
    } catch {
      payload = null
    }
    const client: Record<string, any> = payload?.response ?? payload?.client ?? {}
    const sessions: Array<Record<string, any>> = Array.isArray(client["sessions"]) ? client["sessions"] : []
    const activeId = String(client["last_active_session_id"] ?? "").trim()
    const pick =
      sessions.find((item) => String(item["id"] ?? "") === activeId && item["status"] === "active") ??
      sessions.find((item) => item["status"] === "active") ??
      sessions.find((item) => String(item["id"] ?? "") === activeId) ??
      sessions[0]
    const sessionId = String(pick?.["id"] ?? "").trim()
    if (sessionId === "") return null
    return { sessionId, userId: String(pick?.["user_id"] ?? "").trim() }
  } finally {
    clearTimeout(timer)
  }
}

/** 缓存的 session JWT（约 60 秒有效期，单飞换取、临近过期提前预热）。 */
export class SessionJwtManager {
  private readonly cache = new Map<string, { jwt: string; expiryMs: number }>()
  private readonly inflight = new Map<string, Promise<string>>()
  private readonly prewarming = new Set<string>()

  constructor(
    private readonly clerkBase: string,
    private readonly timeoutMs: () => number = () => 30_000,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  async get(userId: string, sessionId: string, clientJwt: string): Promise<string> {
    if (sessionId === "" || clientJwt === "") {
      throw new CapyError("账号缺少 Clerk 会话凭据（sessionId / clientJwt），请重新登录", 401, "login_required")
    }
    const cached = this.cache.get(userId)
    if (cached) {
      const remaining = cached.expiryMs - Date.now()
      if (remaining > USE_MARGIN_MS) {
        if (remaining <= PREWARM_MARGIN_MS && !this.prewarming.has(userId)) {
          this.prewarming.add(userId)
          void this.fetchJwt(userId, sessionId, clientJwt)
            .then(() => this.prewarming.delete(userId))
            .catch(() => this.prewarming.delete(userId))
        }
        return cached.jwt
      }
    }
    const existing = this.inflight.get(userId)
    if (existing) return existing
    const task = (async () => {
      try {
        return await this.fetchJwt(userId, sessionId, clientJwt)
      } finally {
        this.inflight.delete(userId)
      }
    })()
    this.inflight.set(userId, task)
    return task
  }

  invalidate(userId: string): void {
    this.cache.delete(userId)
  }

  private async fetchJwt(userId: string, sessionId: string, clientJwt: string): Promise<string> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs())
    try {
      // 桌面端 client token 用 Origin: capy://app；浏览器网页登录抓到的 client token 可能只认网页
      // Origin（https://capy.ai），首个 Origin 被 Clerk 拒绝时自动换网页 Origin 重试。
      const origins = [CAPY_ORIGIN, CAPY_WEB_ORIGIN]
      let lastError: CapyError | null = null
      for (const origin of origins) {
        let response: Response
        try {
          response = await this.fetchImpl(
            `${this.clerkBase.replace(/\/+$/, "")}/v1/client/sessions/${encodeURIComponent(sessionId)}/tokens`,
            {
              method: "POST",
              headers: {
                // client JWT 必须在 Cookie 里且 Origin 必须存在，才会写出 azp 声明。
                cookie: `__client=${clientJwt}`,
                origin,
                "content-type": "application/json",
                accept: "*/*",
                "user-agent": CAPY_USER_AGENT,
              },
              body: "{}",
              signal: controller.signal,
              redirect: "error",
            },
          )
        } catch (error) {
          throw new CapyError(
            `Clerk 换取会话令牌失败：${error instanceof Error ? error.message : String(error)}`,
            502,
            "clerk_transport",
          )
        }
        const text = await response.text().catch(() => "")
        if (response.status !== 200) {
          lastError = new CapyError(
            `Clerk 换取会话令牌返回 HTTP ${response.status}：${truncateText(text, 200)}`,
            502,
            "clerk_token_failed",
          )
          // 4xx 才值得换 Origin 重试；5xx 直接放弃。
          if (response.status >= 500) break
          continue
        }
        let payload: any = null
        try {
          payload = text === "" ? null : JSON.parse(text)
        } catch {
          payload = null
        }
        const jwt = String(payload?.jwt ?? "").trim()
        if (jwt === "") throw new CapyError("Clerk 返回了空会话令牌", 502, "clerk_token_empty")
        const claims = decodeJwtPayload(jwt)
        if (claims["azp"] === undefined) {
          lastError = new CapyError(
            "Clerk 返回的会话令牌缺少 azp 声明（需 Origin: capy://app）",
            502,
            "clerk_token_azp",
          )
          continue
        }
        if (claims["azp"] !== origin) {
          lastError = new CapyError(
            `Clerk 返回的会话令牌 azp 声明不正确（${String(claims["azp"])}）`,
            502,
            "clerk_token_azp",
          )
          continue
        }
        let expiryMs = jwtExpiryMs(jwt)
        if (expiryMs === 0 || expiryMs - Date.now() > 60 * 60_000) expiryMs = Date.now() + 10 * 60_000
        this.cache.set(userId, { jwt, expiryMs })
        return jwt
      }
      throw lastError ?? new CapyError("Clerk 换取会话令牌失败", 502, "clerk_token_failed")
    } finally {
      clearTimeout(timer)
    }
  }
}
