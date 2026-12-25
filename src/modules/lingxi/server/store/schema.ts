import { SCHEMA_VERSION } from "../../shared/constants.ts"
import type { SecretBox, Settings } from "../../shared/types.ts"

export type AccountSource = "paste" | "file-import"

export interface StoredAccount {
  id: string
  name: string
  uid: string
  nickname: string
  /** wps_sid（AES-256-GCM 密文）。 */
  sidEnc?: SecretBox
  /** 整段 Cookie（含 wpsua / csrf 等）密文；为空时只发 wps_sid。 */
  cookieEnc?: SecretBox
  source: AccountSource
  enabled: boolean
  sessionOk: boolean
  statusNote: string
  lastError: string
  credits: number
  creditsKnown: boolean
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
    lastCatalogAt?: number
    lastKeepaliveAt?: number
    lastCheckinDay?: string
    /** 已完成「每日首次模型名校验」的本地日期（YYYY-MM-DD）。 */
    lastModelCheckDay?: string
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
