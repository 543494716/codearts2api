/** astudio 平行渠道管理接口（/admin/api/astudio2/*）。 */
const API = "/admin/api/astudio2"

export interface AstudioAccount {
  id: string
  name: string
  accountId: string
  uid: string
  mobileMasked: string
  nickname: string
  source: string
  enabled: boolean
  sessionOk: boolean
  statusNote: string
  lastError: string
  pointsBalance: number
  sparkBalance: number
  planName: string
  planActive: boolean
  pendingPopups: number
  lastUsedAt: number
  lastClaimAt: number
  successes: number
  failures: number
  credentials: { cookie: boolean; modelBearer: boolean }
}

export interface AstudioSettings {
  autoCheckin: boolean
  checkinHour: number
  checkinCompletePopups: boolean
  checkinClaimDownload: boolean
  checkinClaimBeta: boolean
  keepaliveMinutes: number
}

export interface CheckinStatus {
  day: string
  lastRunDay: string
  doneToday: boolean
  perAccount: Array<{ id: string; day: string; result: string; delta: number }>
}

export interface CheckinResult {
  accountId: string
  name: string
  points: number
  spark: number
  pointsDelta: number
  plan: string
  popups: number
  actions: string[]
  error: string
}

export interface GeetestConfig {
  gt: string
  challenge: string
  success: boolean
  new_captcha: boolean
}

async function request<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(API + path, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as any)?.error?.message ?? (data as any)?.error ?? "HTTP " + res.status)
  return data as T
}

export const geetest = () => request<{ geetest: GeetestConfig }>("/login/geetest")
export const sendSms = (input: { mobile: string; challenge: string; validate: string; seccode: string }) =>
  request("/login/sms", {
    method: "POST",
    body: JSON.stringify({
      mobile: input.mobile,
      geetest_challenge: input.challenge,
      geetest_validate: input.validate,
      geetest_seccode: input.seccode,
    }),
  })
export const verifySms = (mobile: string, verifyCode: string) =>
  request<{ account: AstudioAccount; is_new: boolean }>("/login/verify", {
    method: "POST",
    body: JSON.stringify({ mobile, verify_code: verifyCode }),
  })

export interface AstudioQrAccount {
  accountId: string
  username?: string
}

export type AstudioQrStart =
  | { status: "ok"; fd: string; image: string; expiresAtMs: number }
  | { status: "unavailable" }

export type AstudioQrPoll =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "unbound" }
  | { status: "select-account"; accounts: AstudioQrAccount[]; avatar?: string }
  | { status: "authenticated"; account: AstudioAccount }
  | { status: "no-credential" }
  | { status: "unavailable" }

/** 领取微信扫码登录的二维码票据；`status: unavailable` 表示上游暂不可用，可直接重试。 */
export const startQrLogin = () => request<AstudioQrStart>("/login/qr", { method: "POST" })
/** 轮询扫码状态；一个微信绑定多个 AStudio 账号时传 accountId 选定。 */
export const pollQrLogin = (fd: string, accountId?: string) =>
  request<AstudioQrPoll>("/login/qr/poll", {
    method: "POST",
    body: JSON.stringify(accountId === undefined ? { fd } : { fd, accountId }),
  })

export const listAccounts = () => request<{ accounts: AstudioAccount[] }>("/accounts")
/** 立即向上游刷新模型目录；`error` 为部分账号拉取失败时的汇总信息（非空也可能已更新成功）。 */
export const refreshModels = () =>
  request<{ models: unknown[]; fetchedAt: number; error: string }>("/models/refresh", { method: "POST" })
export const importAccount = (input: Record<string, string>) =>
  request<{ account: AstudioAccount }>("/accounts/import", { method: "POST", body: JSON.stringify(input) })
export const importFile = (input: Record<string, string>) =>
  request<{ account: AstudioAccount }>("/accounts/import-file", { method: "POST", body: JSON.stringify(input) })
export const removeAccount = (id: string) => request("/accounts/" + encodeURIComponent(id), { method: "DELETE" })

/** astudio2 账号整包（明文凭据，与「备份与恢复」里的 astudio2 子结构同一格式）。 */
export interface AstudioBackupBundle {
  format: string
  version: number
  exportedAt: string
  accounts: unknown[]
}

export const exportBackup = () => request<AstudioBackupBundle>("/backup/export", { method: "POST" })

export const importBackup = (payload: unknown, mode: "merge" | "replace") =>
  request<{
    accountsImported: number
    accountsSkipped: string[]
    credentialsImported: number
    warnings: string[]
  }>("/backup/import", { method: "POST", body: JSON.stringify({ payload, mode }) })
export const refreshStatus = (id: string) =>
  request<{ account: AstudioAccount }>("/accounts/" + encodeURIComponent(id) + "/status", { method: "POST" })
export const checkinOne = (id: string) =>
  request<CheckinResult>("/accounts/" + encodeURIComponent(id) + "/checkin", { method: "POST" })
export const checkinAll = () => request<{ ok: boolean }>("/accounts/checkin-all", { method: "POST" })
export const refreshCredential = (id: string) =>
  request<{ account: AstudioAccount }>("/accounts/" + encodeURIComponent(id) + "/refresh", { method: "POST" })

export const getSettings = () => request<{ settings: AstudioSettings; status: CheckinStatus }>("/settings")
export const putSettings = (patch: Partial<AstudioSettings>) =>
  request<{ settings: AstudioSettings }>("/settings", { method: "PUT", body: JSON.stringify(patch) })

export const benefitsSummary = () => request<any>("/benefits/summary")
export const systemInfo = () => request<any>("/system")

export interface AstudioEndpointModel {
  id: string
  slug: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  inputModalities: string[]
  source: string
}

export interface AstudioEndpoint {
  baseUrl: string
  /** 宿主机局域网可达的完整 v1 地址（后端枚举本机 IPv4 拼成），可为空。 */
  baseUrls: string[]
  apiKey: string
  modelsPath: string
  chatPath: string
  models: AstudioEndpointModel[]
}

/** 接入信息：v1 Base URL + 网关 Key + 本渠道可用模型。 */
export const endpointInfo = () => request<AstudioEndpoint>("/endpoint")
