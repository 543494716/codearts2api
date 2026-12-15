import { SCHEMA_VERSION } from "../../shared/constants.ts"
import type { SecretBox, Settings } from "../../shared/types.ts"

export type AccountSource = "browser" | "file-import"

export interface StoredAccount {
  id: string
  name: string
  /** 百度用户 id；未验活时为空串。 */
  uk: string
  nickname: string
  /** 8 项鉴权 Cookie 拼好的 Cookie 头（AES-256-GCM 密文）。 */
  cookieEnc?: SecretBox
  source: AccountSource
  enabled: boolean
  sessionOk: boolean
  statusNote: string
  lastError: string
  points: number
  pointsKnown: boolean
  lastCheckedAt: number
  lastClaimAt: number
  successes: number
  failures: number
  lastUsedAt: number
  createdAt: number
  updatedAt: number
}

export interface CheckinRecord {
  day: string
  result: string
  delta: number
  at: number
}

export interface State {
  schemaVersion: number
  settings: Settings
  accounts: StoredAccount[]
  modelVisibility: { hidden: string[] }
  checkin: Record<string, CheckinRecord>
  scheduler: {
    lastKeepaliveAt?: number
    lastCheckinDay?: string
  }
}

export function emptyState(settings: Settings): State {
  return {
    schemaVersion: SCHEMA_VERSION,
    settings,
    accounts: [],
    modelVisibility: { hidden: [] },
    checkin: {},
    scheduler: {},
  }
}
