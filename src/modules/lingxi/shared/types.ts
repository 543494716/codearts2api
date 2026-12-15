/** 灵犀平行渠道的共享类型（服务端与前端共用）。 */

export interface SecretBox {
  v: 1
  iv: string
  tag: string
  ct: string
}

export interface Settings {
  autoCheckin: boolean
  checkinHour: number
  catalogRefreshMinutes: number
  keepaliveMinutes: number
  idleTimeoutSeconds: number
  requestTimeoutSeconds: number
  /** 是否上报 run 生命周期。关闭时上游不结算、不扣智点（默认关闭）。 */
  reportLifecycle: boolean
  /** 流式响应末尾是否附带 usage 块。 */
  includeUsage: boolean
}

export interface AccountPublic {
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
  credentials: {
    sid: boolean
    cookie: boolean
  }
}

export interface ModelInfo {
  slug: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  efforts: string[]
  supportsImages: boolean
  supportsToolCall: boolean
  /** 积分倍率原文（如 "0.12x"），仅展示不参与选号。 */
  multiplier: string
  description: string
  available: boolean
}

export interface CatalogSnapshot {
  fetchedAt: number
  error: string
  models: ModelInfo[]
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

export interface SystemInfo {
  version: string
  startedAt: number
  uptimeSeconds: number
  accounts: number
  models: number
  catalogFetchedAt: number
  catalogError: string
  deviceId: string
}
