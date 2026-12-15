/** 百度搭子平行渠道管理接口（/admin/api/dumate/*）。 */
const API = "/admin/api/dumate"

export interface DumateAccount {
  id: string
  name: string
  uk: string
  nickname: string
  enabled: boolean
  sessionOk: boolean
  statusNote: string
  lastError: string
  points: number
  pointsKnown: boolean
  lastCheckedAt: number
  lastClaimAt: number
  lastCheckinDay: string
  lastCheckinResult: string
  successes: number
  failures: number
  lastUsedAt: number
  createdAt: number
  updatedAt: number
  credentials: { cookie: boolean }
}

export interface DumateModel {
  slug: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  efforts: string[]
  supportsImages: boolean
  supportsToolCall: boolean
  description: string
  available: boolean
}

export interface DumateSettings {
  autoCheckin: boolean
  checkinHour: number
  keepaliveMinutes: number
  requestTimeoutSeconds: number
}

export interface DumateSystem {
  version: string
  startedAt: number
  uptimeSeconds: number
  accounts: number
  models: number
  tokenOk: boolean
  lastKeepaliveAt: number
  nextKeepaliveAt: number
  lastCheckinDay: string
}

export interface DumateEndpoint {
  baseUrl: string
  baseUrls: string[]
  apiKey: string
  modelsPath: string
  chatPath: string
}

export interface DumateTask {
  key: string
  name: string
  status: string
  claimable: number
  claimed: boolean
  actionable: boolean
}

export interface DumateBoard {
  accountId: string
  accountName: string
  tasks: DumateTask[]
  claimable: number
  error: string
}

export interface DumateCheckinResult {
  accountId: string
  name: string
  points: number
  pointsDelta: number
  claimed: string[]
  error: string
}

export interface DumateTestResult {
  ok: boolean
  model: string
  status: number
  latencyMs: number
  message: string
}

export interface DumateBrowserLoginState {
  ok: boolean
  status: "idle" | "waiting" | "need_login" | "done" | "timeout" | "closed" | "error"
  hint: string
  uk?: string
  account?: DumateAccount
  browser?: string
  port?: number
}

async function request<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(API + path, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  })
  const text = await res.text()
  let payload: any = null
  try {
    payload = text === "" ? null : JSON.parse(text)
  } catch {
    payload = null
  }
  if (!res.ok) {
    const message = payload?.error ?? `请求失败（HTTP ${res.status}）`
    throw new Error(typeof message === "string" ? message : JSON.stringify(message))
  }
  return payload as T
}

export const dumateApi = {
  system: () => request<DumateSystem>("/system"),
  endpoint: () => request<DumateEndpoint>("/endpoint"),
  settings: () => request<DumateSettings>("/settings"),
  saveSettings: (patch: Partial<DumateSettings>) =>
    request<DumateSettings>("/settings", { method: "PUT", body: JSON.stringify(patch) }),

  accounts: () => request<{ accounts: DumateAccount[] }>("/accounts"),
  setEnabled: (id: string, enabled: boolean) =>
    request<DumateAccount>(`/accounts/${id}`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
  rename: (id: string, name: string) =>
    request<DumateAccount>(`/accounts/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  remove: (id: string) => request<{ ok: boolean }>(`/accounts/${id}`, { method: "DELETE" }),
  refresh: (id: string) => request<DumateAccount>(`/accounts/${id}/refresh`, { method: "POST" }),
  test: (id: string) => request<DumateTestResult>(`/accounts/${id}/test`, { method: "POST" }),

  startBrowserLogin: () => request<DumateBrowserLoginState>("/accounts/browser/start", { method: "POST" }),
  pollBrowserLogin: () => request<DumateBrowserLoginState>("/accounts/browser/poll"),
  cancelBrowserLogin: () => request<{ ok: boolean }>("/accounts/browser/cancel", { method: "POST" }),

  board: (id: string) => request<DumateBoard>(`/accounts/${id}/board`),
  checkin: (id: string) => request<DumateCheckinResult>(`/accounts/${id}/checkin`, { method: "POST" }),
  checkinAll: () => request<{ results: DumateCheckinResult[] }>("/checkin", { method: "POST" }),

  models: () => request<{ models: DumateModel[]; hidden: string[] }>("/models"),
  setVisibility: (slug: string, hidden: boolean) =>
    request<{ models: DumateModel[]; hidden: string[] }>("/models/visibility", {
      method: "POST",
      body: JSON.stringify({ slug, hidden }),
    }),

  exportBundle: () => request<any>("/export"),
  importBundle: (payload: unknown, mode: "merge" | "replace") =>
    request<{ imported: number; skipped: number; removed: number }>("/import", {
      method: "POST",
      body: JSON.stringify({ bundle: payload, mode }),
    }),
}
