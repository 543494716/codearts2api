/** 百度搭子（Dumate）平行渠道的共享类型（服务端与前端共用）。 */

export interface SecretBox {
  v: 1
  iv: string
  tag: string
  ct: string
}

export interface Settings {
  autoCheckin: boolean
  checkinHour: number
  /** 自动保活间隔（分钟），0 表示关闭。 */
  keepaliveMinutes: number
  requestTimeoutSeconds: number
}

export interface AccountPublic {
  id: string
  name: string
  /** 账号标识：`BDUSS` 的稳定摘要，用来给同一份登录态去重。 */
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
  credentials: {
    cookie: boolean
  }
}

export interface ModelInfo {
  /** 已带 `dumate/` 前缀的对外 id。 */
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

export interface CheckinTask {
  /** 上游任务 id（`task_id`），提交任务时要用它。 */
  key: string
  name: string
  /** 上游原始 `task_status`。 */
  status: string
  /** 该任务当前可领积分数。 */
  claimable: number
  /** 已完成（不可重复提交）。 */
  claimed: boolean
  /** 是否还能提交。 */
  actionable: boolean
}

export interface CheckinBoard {
  accountId: string
  accountName: string
  tasks: CheckinTask[]
  claimable: number
  error: string
}

export interface CheckinResult {
  accountId: string
  name: string
  points: number
  pointsDelta: number
  /** 本次实际完成的项（「每日签到」与各任务名）。 */
  claimed: string[]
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
  /** 是否至少有一个账号的 Cookie 能换到 token。 */
  tokenOk: boolean
  lastKeepaliveAt: number
  nextKeepaliveAt: number
  lastCheckinDay: string
}
