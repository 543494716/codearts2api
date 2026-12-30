/**
 * AtomGit OAuth broker 客户端（`https://acs.atomgit.com`）。
 *
 * 流程（对齐 Atom2Api `oauth.go`）：
 *   1. `startLogin` → `GET /auth/login?provider=atomgit` → `{login_url, state}`，
 *      并剥离 `force_login`，让已登录浏览器可直接通过；
 *   2. `checkLogin` → `GET /auth/check?state=…` → `{valid}`，用于轮询；
 *   3. `tokenFor` → `GET /auth/token?state=…` → 令牌 + `user{…}`（`user.id` 参与签名盐）；
 *   4. `refreshTokens` → `POST /oauth/refresh {refresh_token}`，400/401/403 判定会话失效。
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import {
  AtomCodeError,
  DEFAULT_CLIENT_VERSION,
  readCappedResponseText,
  trustedURL,
  userAgentOf,
  withBase,
} from "./protocol.ts"

export interface OAuthRequestOptions {
  clientVersion?: string
  timeoutMs?: number
}

/** 从登录地址剥离 `force_login`，避免强制重新登录打断 SSO。 */
export function stripForceLogin(raw: unknown): string {
  const value = String(raw ?? "")
  try {
    const parsed = new URL(value)
    parsed.searchParams.delete("force_login")
    return parsed.toString()
  } catch {
    return value.replace(/&force_login=true/g, "")
  }
}

async function call(
  base: string,
  path: string,
  {
    method = "GET",
    body,
    clientVersion = DEFAULT_CLIENT_VERSION,
    timeoutMs = 15_000,
  }: OAuthRequestOptions & { method?: string; body?: unknown } = {},
): Promise<any> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": userAgentOf(clientVersion),
  }
  if (body !== undefined) headers["content-type"] = "application/json"

  let res: Response
  try {
    res = await fetchWithTimeout(
      withBase(base, path),
      {
        method,
        redirect: "error",
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      timeoutMs,
    )
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError"
    throw new AtomCodeError(0, aborted ? `OAuth 请求超时（${timeoutMs}ms）` : "OAuth 网络请求失败", error)
  }

  const text = await readCappedResponseText(res, { label: "OAuth broker response" })
  if (!res.ok) {
    throw new AtomCodeError(
      res.status,
      `broker returned ${res.status}: ${text.slice(0, 200) || "empty response"}`,
      text,
    )
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new AtomCodeError(res.status, `broker did not answer JSON: ${text.slice(0, 120) || "empty response"}`, text)
  }
}

export interface LoginSession {
  loginUrl: string
  state: string
}

/** 发起浏览器授权：返回可信登录地址与 state。 */
export async function startLogin(base: string, opts: OAuthRequestOptions = {}): Promise<LoginSession> {
  const r = await call(base, "auth/login?provider=atomgit", opts)
  if (!r?.login_url || !r?.state) {
    throw new AtomCodeError(502, "OAuth broker returned an incomplete login session")
  }
  const loginUrl = trustedURL(stripForceLogin(r.login_url), {
    domains: ["atomgit.com"],
    allowSearch: true,
    allowHash: true,
  })
  if (!loginUrl) throw new AtomCodeError(502, "OAuth broker returned an untrusted login URL")
  return { loginUrl, state: String(r.state) }
}

/** 用户是否已在浏览器端完成授权。 */
export async function checkLogin(base: string, state: string, opts: OAuthRequestOptions = {}): Promise<boolean> {
  const r = await call(base, `auth/check?state=${encodeURIComponent(state)}`, opts)
  return r?.valid === true
}

export interface OAuthTokens {
  accessToken: string
  refreshToken: string | undefined
  expiresIn: number
  tokenType: string
  user: Record<string, any>
}

/** 用已授权的 state 换取令牌与用户信息。 */
export async function tokenFor(base: string, state: string, opts: OAuthRequestOptions = {}): Promise<OAuthTokens> {
  const r = await call(base, `auth/token?state=${encodeURIComponent(state)}`, opts)
  if (!r?.access_token || !r?.user?.id) {
    throw new AtomCodeError(502, "OAuth broker returned incomplete credentials")
  }
  return {
    accessToken: String(r.access_token),
    refreshToken: typeof r.refresh_token === "string" && r.refresh_token ? r.refresh_token : undefined,
    expiresIn: Number(r.expires_in) || 0,
    tokenType: typeof r.token_type === "string" && r.token_type ? r.token_type : "Bearer",
    user: r.user,
  }
}

export interface RefreshedTokens {
  accessToken: string
  refreshToken: string
  expiresIn: number
}

/**
 * 用 refresh token 续期；400/401/403 或空 access token 判定会话失效
 * （`AtomCodeError.signIn = "expired"`）。refresh token 可能不轮换，此时保留旧值。
 */
export async function refreshTokens(
  base: string,
  refreshToken: string,
  opts: OAuthRequestOptions & { fallbackExpiresIn?: number } = {},
): Promise<RefreshedTokens> {
  if (!refreshToken) {
    const error = new AtomCodeError(401, "no refresh token available")
    error.signIn = "expired"
    throw error
  }
  let r: any
  try {
    r = await call(base, "oauth/refresh", { method: "POST", body: { refresh_token: refreshToken }, ...opts })
  } catch (e) {
    if (e instanceof AtomCodeError && (e.status === 400 || e.status === 401 || e.status === 403)) {
      e.signIn = "expired"
    }
    throw e
  }
  if (!r?.access_token) {
    const error = new AtomCodeError(401, "OAuth refresh returned an empty access token")
    error.signIn = "expired"
    throw error
  }
  return {
    accessToken: String(r.access_token),
    refreshToken: typeof r.refresh_token === "string" && r.refresh_token ? r.refresh_token : refreshToken,
    expiresIn: Number(r.expires_in) || opts.fallbackExpiresIn || 0,
  }
}
