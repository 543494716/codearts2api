/**
 * Meoo 每日签到（每日登录积分领取）：GET {apiBase}/api/mc/entitlement/init。
 *
 * - 需要 Cookie（网页登录态）；个人/项目 AK 不能签到。
 * - `dailyLoginSkipReason === "ALREADY_GRANTED_TODAY"` 视为今日已到账（已签/跳过）。
 * - 401/403 标记 Cookie 失效；HTTP 200 但 `success=false` 视为失败。
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import { MEOO_WEB_USER_AGENT } from "./protocol.ts"

export interface CheckinOutcome {
  ok: boolean
  /** 是否今日已到账（skipReason = ALREADY_GRANTED_TODAY）。 */
  alreadyGranted: boolean
  initialized: boolean
  granted: boolean
  amount: number
  skipReason: string
  balanceAfter: number | null
  /** 上游错误信息（失败时）。 */
  error: string
  /** 401/403：Cookie 失效。 */
  credentialInvalid: boolean
}

function toNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

export async function runCheckin(apiBase: string, cookie: string, timeoutMs: number): Promise<CheckinOutcome> {
  const failure = (error: string, credentialInvalid = false): CheckinOutcome => ({
    ok: false,
    alreadyGranted: false,
    initialized: false,
    granted: false,
    amount: 0,
    skipReason: "",
    balanceAfter: null,
    error,
    credentialInvalid,
  })
  if (cookie === "") return failure("该账号没有登录态 Cookie")
  let response: Response
  try {
    response = await fetchWithTimeout(
      `${apiBase.replace(/\/+$/, "")}/api/mc/entitlement/init`,
      {
        method: "GET",
        headers: {
          cookie,
          accept: "application/json",
          referer: "https://meoo.com/",
          "user-agent": MEOO_WEB_USER_AGENT,
        },
        redirect: "error",
      },
      timeoutMs,
    )
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error))
  }
  const raw = await response.text().catch(() => "")
  if (raw.length > 8192) return failure("签到响应过大")
  let payload: any = null
  try {
    payload = raw === "" ? null : JSON.parse(raw)
  } catch {
    return failure("响应不是 JSON")
  }
  if (response.status === 401 || response.status === 403) {
    return failure(`签到失败 HTTP ${response.status}`, true)
  }
  if (response.status !== 200 || payload === null || payload.success !== true) {
    const message =
      typeof payload?.error?.message === "string" && payload.error.message !== ""
        ? payload.error.message
        : `签到失败 HTTP ${response.status}`
    return failure(message)
  }
  const data = payload.data ?? {}
  const skipReason = typeof data.dailyLoginSkipReason === "string" ? data.dailyLoginSkipReason : ""
  return {
    ok: true,
    alreadyGranted: skipReason === "ALREADY_GRANTED_TODAY",
    initialized: data.initialized === true,
    granted: data.dailyLoginGranted === true,
    amount:
      typeof data.dailyLoginGrantAmount === "number" && Number.isFinite(data.dailyLoginGrantAmount)
        ? data.dailyLoginGrantAmount
        : 0,
    skipReason,
    balanceAfter: toNumberOrNull(data.dailyLoginBalanceAfter),
    error: "",
    credentialInvalid: false,
  }
}
