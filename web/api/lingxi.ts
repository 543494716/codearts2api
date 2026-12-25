/** 灵犀平行渠道管理接口（/admin/api/lingxi/*）。 */
const API = "/admin/api/lingxi"

export interface LingxiAccount {
  id: string
  name: string
  uid: string
  nickname: string
  source: string
  enabled: boolean
  sessionOk: boolean
  statusNote: string
  lastError: string
  credits: number
  creditsKnown: boolean
  lastCheckedAt: number
  lastClaimAt: number
  lastCheckinDay: string
  lastCheckinResult: string
  successes: number
  failures: number
  lastUsedAt: number
  createdAt: number
  updatedAt: number
  credentials: { sid: boolean; cookie: boolean }
}

export interface LingxiSettings {
  autoCheckin: boolean
  checkinHour: number
  catalogRefreshMinutes: number
  keepaliveMinutes: number
  idleTimeoutSeconds: number
  requestTimeoutSeconds: number
  reportLifecycle: boolean
  includeUsage: boolean
}

export interface LingxiModel {
  slug: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  efforts: string[]
  supportsImages: boolean
  supportsToolCall: boolean
  multiplier: string
  description: string
  available: boolean
}

export interface LingxiSystem {
  version: string
  startedAt: number
  uptimeSeconds: number
  accounts: number
  models: number
  catalogFetchedAt: number
  catalogError: string
  deviceId: string
}

export interface CheckinResult {
  accountId: string
  name: string
  credits: number
  creditsDelta: number
  error: string
}

export interface AccountTestResult {
  ok: boolean
  model: string
  status: number
  latencyMs: number
  message: string
}

export interface BackupBundle {
  format: string
  version: number
  exported_at: string
  accounts: unknown[]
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

export const systemInfo = () => request<LingxiSystem>("/system")

export const getSettings = () => request<LingxiSettings>("/settings")
export const putSettings = (patch: Partial<LingxiSettings>) =>
  request<LingxiSettings>("/settings", { method: "PUT", body: JSON.stringify(patch) })

export type BrowserLoginStatus = "idle" | "waiting" | "need_login" | "done" | "timeout" | "closed" | "error"

export interface BrowserLoginState {
  ok: boolean
  status: BrowserLoginStatus
  hint: string
  browser?: string
  profile?: string
  port?: number
  uid?: string
  credits?: number
  account?: LingxiAccount
}

/** 拉起独立 profile 的 Chrome/Edge，用户在窗口里登录，后端用 CDP 抓 wps_sid。 */
export const browserLoginStart = () => request<BrowserLoginState>("/accounts/browser/start", { method: "POST" })
export const browserLoginPoll = () => request<BrowserLoginState>("/accounts/browser/poll")
export const browserLoginCancel = () => request<{ ok: boolean }>("/accounts/browser/cancel", { method: "POST" })

export interface LingxiTaskBoardItem {
  code: string
  title: string
  description: string
  reward: number
  status: string
  claimable: boolean
  claimed: boolean
  auto: boolean
  hint: string
}

export interface LingxiTaskBoardAccount {
  id: string
  uid: string
  name: string
  credits: number
  tasks: LingxiTaskBoardItem[]
  error: string
}

export interface LingxiTaskSummary {
  accounts: number
  incomplete: number
  claimable: number
  claimed: number
  pendingCredit: number
  claimedCredit: number
}

export interface LingxiTaskBoard {
  accounts: LingxiTaskBoardAccount[]
  summary: LingxiTaskSummary
}

export interface LingxiTaskRunItem {
  code: string
  title: string
  status: "done" | "skipped" | "error"
  credit: number
  message: string
}

export interface LingxiTaskAccountResult {
  id: string
  name: string
  items: LingxiTaskRunItem[]
  error: string
}

export interface LingxiTaskRunResult {
  results: LingxiTaskAccountResult[]
  done: number
  failed: number
  claimedCredit: number
  mode: "claim" | "auto"
}

export const getTasks = () => request<LingxiTaskBoard>("/tasks")
export const runTasks = (mode: "claim" | "auto", ids: string[] = []) =>
  request<LingxiTaskRunResult>("/tasks/run", { method: "POST", body: JSON.stringify({ mode, ids }) })
export const claimAccountTasks = (id: string) =>
  request<LingxiTaskAccountResult>(`/accounts/${id}/tasks/claim`, { method: "POST" })
export const autoAccountTasks = (id: string) =>
  request<LingxiTaskAccountResult>(`/accounts/${id}/tasks/auto`, { method: "POST" })

export const listAccounts = () => request<{ accounts: LingxiAccount[] }>("/accounts")
export const importAccounts = (text: string, name = "") =>
  request<{ accounts: LingxiAccount[]; notice: string; errors: string[] }>("/accounts/import", {
    method: "POST",
    body: JSON.stringify({ text, name }),
  })
export const updateAccount = (id: string, patch: { name?: string; enabled?: boolean }) =>
  request<LingxiAccount>("/accounts/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify(patch) })
export const removeAccount = (id: string) =>
  request<{ ok: boolean }>("/accounts/" + encodeURIComponent(id), { method: "DELETE" })
export const refreshAccount = (id: string) =>
  request<LingxiAccount>("/accounts/" + encodeURIComponent(id) + "/refresh", { method: "POST" })
export const checkinOne = (id: string) =>
  request<CheckinResult>("/accounts/" + encodeURIComponent(id) + "/checkin", { method: "POST" })
export const testAccount = (id: string, model: string) =>
  request<AccountTestResult>("/accounts/" + encodeURIComponent(id) + "/test", {
    method: "POST",
    body: JSON.stringify({ model }),
  })
export const checkinAll = () => request<{ results: CheckinResult[] }>("/checkin", { method: "POST" })

export const listModels = () =>
  request<{ models: LingxiModel[]; fetchedAt: number; error: string; hidden: string[] }>("/models")

export interface LingxiEndpoint {
  /** 相对路径，永远可用。 */
  baseUrl: string
  /** 后端枚举的本机局域网地址（http://<ip>:<port>/v1），可能为空。 */
  baseUrls: string[]
  apiKey: string
  modelsPath: string
  chatPath: string
}

/** 接入信息：局域网可达的 v1 地址与网关 Key。 */
export const endpointInfo = () => request<LingxiEndpoint>("/endpoint")
export const refreshModels = () =>
  request<{ models: LingxiModel[]; fetchedAt: number; error: string }>("/models/refresh", { method: "POST" })
export const setModelVisibility = (slug: string, hidden: boolean) =>
  request<{ models: LingxiModel[]; hidden: string[] }>("/models/visibility", {
    method: "POST",
    body: JSON.stringify({ slug, hidden }),
  })

export const exportBackup = () => request<BackupBundle>("/export")

export const importBackup = (bundle: unknown, mode: "merge" | "replace") =>
  request<{ imported: number; skipped: number; removed: number; mode: string; accounts: LingxiAccount[] }>("/import", {
    method: "POST",
    body: JSON.stringify({ bundle, mode }),
  })
