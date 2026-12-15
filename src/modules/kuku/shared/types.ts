/** 酷酷平行渠道的共享类型（服务端与前端共用）。 */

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
  /** 百度用户 id（上游 `userreport` 返回），未验活时为空串。 */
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
  /** 已带 `kuku/` 前缀的对外 id。 */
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
  /** `LOGIN` / `CHAT` / `INVITE_VISIT` … */
  key: string
  name: string
  /** 上游原始 `task_status`（如 `FINISHED` / `UNFINISHED`）。 */
  status: string
  /** 该任务当前可领积分数。 */
  claimable: number
  /** 已领过（`task_status` 判定）。 */
  claimed: boolean
  /** 是否支持一键领取（只在 `KUKU_CLAIM_TASKS` 里）。 */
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
  /** 本次实际领到的任务（`LOGIN` / `CHAT`）。 */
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
  /** 是否至少有一个账号拿到了可用三件套。 */
  tokenOk: boolean
  lastKeepaliveAt: number
  nextKeepaliveAt: number
  lastCheckinDay: string
}
