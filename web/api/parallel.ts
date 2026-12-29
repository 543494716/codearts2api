/** 平行渠道统一管理接口（`/admin/api/<slug>/*`）。 */
export interface ParallelAccount {
  id: string
  name: string
  enabled: boolean
  models?: number
  error?: string
  lastCheckedAt?: number
  createdAt?: number
  updatedAt?: number
  /** 账号是否支持签到（SCNet 纯 API Key 账号为 false）。 */
  checkinSupported?: boolean
  [key: string]: unknown
}

export interface ParallelModel {
  id: string
  slug: string
  name: string
  available: boolean
  /** 刷新目录时的最小对话探针是否失败（失败原因见 probeError）。 */
  probeFailed?: boolean
  probeError?: string
  probeAt?: number
  [key: string]: unknown
}

export interface ParallelSystem {
  slug: string
  prefix: string
  displayName: string
  accounts?: number
  models?: number
  supportsCheckin?: boolean
  supportsLocalImport?: boolean
  supportsBrowserLogin?: boolean
  bridge?: boolean
  connected?: boolean
  baseUrl?: string
  apiKeyConfigured?: boolean
  aliases?: string[]
  modelPrefixes?: string[]
  error?: string
  region?: string
  [key: string]: unknown
}

export interface ParallelEndpoint {
  baseUrl: string
  baseUrls: string[]
  apiKey: string
  modelsPath: string
  chatPath: string
  prefix: string
}

export interface ParallelLoginState {
  status: string
  error?: string
  url?: string
  code?: string
  browser?: string
  expiresAt?: number
  expires?: number
  interval?: number
  choices?: string[]
  account?: ParallelAccount
  [key: string]: unknown
}

export interface ParallelChannelApi {
  slug: string
  system(): Promise<ParallelSystem>
  endpoint(): Promise<ParallelEndpoint>
  settings(): Promise<Record<string, any>>
  saveSettings(patch: Record<string, any>): Promise<Record<string, any>>
  testProxy(
    config: Record<string, any>,
  ): Promise<{ ok: boolean; status?: number; latencyMs?: number; message?: string }>
  testConnection(config: Record<string, any>): Promise<{
    ok: boolean
    connected?: boolean
    status?: number
    latencyMs?: number
    baseUrl?: string
    models?: number
    apiKeyConfigured?: boolean
    message?: string
  }>
  accounts(): Promise<{ accounts: ParallelAccount[]; selectedId?: string }>
  selectAccount(id: string): Promise<{ selectedId: string }>
  importAccount(
    body: Record<string, any>,
  ): Promise<{ accounts: ParallelAccount[]; imported?: number; errors?: string[] }>
  importLocal(body?: Record<string, any>): Promise<{ accounts: ParallelAccount[] }>
  updateAccount(
    id: string,
    patch: { name?: string; enabled?: boolean; clearRestriction?: boolean; cookie?: string },
  ): Promise<{ account: ParallelAccount }>
  removeAccount(id: string): Promise<{ ok: boolean }>
  clearRequestBlocklist(): Promise<{ ok: boolean; cleared?: number }>
  /** 清空会话-账号绑定表（强制会话绑定的渠道实现）。 */
  clearSessionBindings(): Promise<{ ok: boolean; cleared?: number }>
  refreshAccount(id: string): Promise<any>
  testAccount(id: string): Promise<any>
  checkinAccount(id: string): Promise<any>
  checkinAll(): Promise<{ results: any[] }>
  models(): Promise<{ models: ParallelModel[]; hidden: string[] }>
  refreshModels(): Promise<{ models: ParallelModel[]; hidden: string[] }>
  setVisibility(slug: string, hidden: boolean): Promise<{ models: ParallelModel[]; hidden: string[] }>
  loginStart(body?: Record<string, any>): Promise<ParallelLoginState>
  loginPoll(): Promise<ParallelLoginState>
  loginChoice(body: Record<string, any>): Promise<ParallelLoginState>
  loginCancel(): Promise<{ ok: boolean }>
  /** 浏览器网页登录并自动抓取 Cookie（如 Meoo 补充/更新 Cookie）。 */
  cookieLoginStart(id: string): Promise<ParallelLoginState>
  cookieLoginPoll(id: string): Promise<ParallelLoginState>
  cookieLoginCancel(id: string): Promise<{ ok: boolean }>
  /** 发送短信验证码（多方式登录渠道）；返回 `smsId` 供 verify 复用会话快照。 */
  loginSmsSend(body: {
    phone: string
    captchaVerifyParam?: string
  }): Promise<{ ok: boolean; smsId: string; phone: string; expiresAt: number }>
  /** 校验短信验证码并完成登录。 */
  loginSmsVerify(body: { smsId?: string; phone?: string; code: string; name?: string }): Promise<ParallelLoginState>
  importBundle(bundle: unknown, mode: "merge" | "replace"): Promise<any>
}

export function createParallelApi(slug: string): ParallelChannelApi {
  const API = `/admin/api/${slug}`
  async function request<T = any>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(API + path, {
      credentials: "same-origin",
      ...init,
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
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
      const message = payload?.error ?? payload?.error?.message ?? `请求失败（HTTP ${res.status}）`
      throw new Error(typeof message === "string" ? message : JSON.stringify(message))
    }
    return payload as T
  }
  const post = <T = any>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) })

  return {
    slug,
    system: () => request("/system"),
    endpoint: () => request("/endpoint"),
    settings: () => request("/settings"),
    saveSettings: (patch) => request("/settings", { method: "PUT", body: JSON.stringify(patch) }),
    testProxy: (config) => post("/proxy/test", config),
    testConnection: (config) => post("/connection/test", config),
    accounts: () => request("/accounts"),
    selectAccount: (id) => post(`/accounts/${encodeURIComponent(id)}/select`),
    importAccount: (body) => post("/accounts/import", body),
    importLocal: (body) => post("/accounts/import-local", body ?? {}),
    updateAccount: (id, patch) =>
      request(`/accounts/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    removeAccount: (id) => request(`/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    clearRequestBlocklist: () => post("/request-blocklist/clear"),
    clearSessionBindings: () => post("/session-bindings/clear"),
    refreshAccount: (id) => post(`/accounts/${encodeURIComponent(id)}/refresh`),
    testAccount: (id) => post(`/accounts/${encodeURIComponent(id)}/test`),
    checkinAccount: (id) => post(`/accounts/${encodeURIComponent(id)}/checkin`),
    checkinAll: () => post("/checkin"),
    models: () => request("/models"),
    refreshModels: () => post("/models/refresh"),
    setVisibility: (modelSlug, hidden) => post("/models/visibility", { slug: modelSlug, hidden }),
    loginStart: (body) => post("/login/start", body ?? {}),
    loginPoll: () => request("/login/poll"),
    loginChoice: (body) => post("/login/choice", body),
    loginCancel: () => post("/login/cancel"),
    cookieLoginStart: (id) => post(`/accounts/${encodeURIComponent(id)}/cookie/start`),
    cookieLoginPoll: (id) => request(`/accounts/${encodeURIComponent(id)}/cookie/poll`),
    cookieLoginCancel: (id) => post(`/accounts/${encodeURIComponent(id)}/cookie/cancel`),
    loginSmsSend: (body) => post("/login/sms/send", body),
    loginSmsVerify: (body) => post("/login/sms/verify", body),
    importBundle: (bundle, mode) => post("/import", { bundle, mode }),
  }
}
