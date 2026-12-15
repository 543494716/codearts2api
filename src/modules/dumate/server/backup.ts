import { DUMATE_BACKUP_FORMAT, DUMATE_BACKUP_VERSION } from "../shared/constants.ts"
import { open as openBox, seal, secretBoxAad } from "./crypto/secretbox.ts"
import type { StateStore, StoredAccount } from "./store/state.ts"
import { normalizeCookie } from "./upstream/cookie.ts"
import { isRecord, randomId, stringField } from "./util.ts"

export interface BackupAccount {
  name: string
  uk: string
  source: string
  enabled: boolean
  /** 明文 Cookie —— 仅存在于备份文件（磁盘上的密文 AAD 绑本机密钥，跨机解不开）。 */
  cookie: string
}

export interface BackupBundle {
  format: string
  version: number
  exported_at: string
  accounts: BackupAccount[]
}

export type ImportMode = "merge" | "replace"

export interface ImportOutcome {
  imported: number
  skipped: number
  removed: number
  mode: ImportMode
}

/**
 * 导出：凭据解成明文写进备份。
 *
 * 磁盘上是 AES-256-GCM 密文（AAD 绑本机 `secret.key` 与账号 id），换机器解不开；
 * 要让备份真能迁移，只能在导出时解密（与上游把凭据原文写进备份的口径一致）。
 */
export function exportBundle(store: StateStore, key: Buffer): BackupBundle {
  const accounts: BackupAccount[] = []
  for (const account of store.accounts) {
    const cookie = openBox(account.cookieEnc, secretBoxAad(account.id, "cookie"), key)
    if (cookie === undefined || cookie === "") continue
    accounts.push({
      name: account.name,
      uk: account.uk,
      source: account.source,
      enabled: account.enabled,
      cookie,
    })
  }
  return {
    format: DUMATE_BACKUP_FORMAT,
    version: DUMATE_BACKUP_VERSION,
    exported_at: new Date().toISOString(),
    accounts,
  }
}

function extractBundle(raw: unknown): BackupBundle | undefined {
  if (!isRecord(raw)) return undefined
  if (raw["format"] === DUMATE_BACKUP_FORMAT && Array.isArray(raw["accounts"])) {
    return raw as unknown as BackupBundle
  }
  // 直接喂上游整包备份：取其 dumate 子结构。
  const nested = raw["dumate"]
  if (isRecord(nested) && Array.isArray(nested["accounts"])) {
    return nested as unknown as BackupBundle
  }
  if (Array.isArray(raw["accounts"])) {
    return {
      format: DUMATE_BACKUP_FORMAT,
      version: DUMATE_BACKUP_VERSION,
      exported_at: "",
      accounts: raw["accounts"] as BackupAccount[],
    }
  }
  return undefined
}

/**
 * 导入：`merge` 按 uk 去重只追加，`replace` 先清空再写入。
 *
 * 这里**不验活**（导入是同步操作，且备份可能来自离线环境）：账号先标 `sessionOk=false`，
 * 由「探活 / 保活」把它们转正；Cookie 无效会在第一次请求时暴露。
 */
export function importBundle(raw: unknown, mode: ImportMode, store: StateStore, key: Buffer): ImportOutcome {
  const bundle = extractBundle(raw)
  if (bundle === undefined) throw new Error("不是百度搭子账号备份文件")
  const entries = Array.isArray(bundle.accounts) ? bundle.accounts : []
  const valid = entries
    .filter((entry): entry is BackupAccount => isRecord(entry))
    .map((entry) => ({ ...entry, cookie: normalizeCookie(stringField(entry.cookie)) }))
    .filter((entry) => entry.cookie !== "")
  if (valid.length === 0) throw new Error("备份里没有可导入的账号")

  let removed = 0
  if (mode === "replace") {
    // 先取 id 快照：get accounts 返回的是活数组，边删边迭代会漏项。
    const staleIds = store.accounts.map((account) => account.id)
    removed = staleIds.length
    for (const id of staleIds) store.removeAccount(id)
  }

  const now = Date.now()
  let imported = 0
  let skipped = 0
  for (const entry of valid) {
    const uk = stringField(entry.uk) || `cookie-${entry.cookie.slice(-8)}`
    const existing = store.findByUk(uk)
    if (existing !== undefined) {
      if (mode === "merge") {
        skipped += 1
        continue
      }
      store.removeAccount(existing.id)
    }
    const id = existing?.id ?? randomId("dumate")
    const account: StoredAccount = {
      id,
      name: stringField(entry.name) || `搭子 ${uk.slice(-4)}`,
      uk,
      nickname: "",
      cookieEnc: seal(entry.cookie, secretBoxAad(id, "cookie"), key),
      source: "file-import",
      enabled: entry.enabled === false ? false : true,
      sessionOk: false,
      statusNote: "待探活",
      lastError: "",
      points: 0,
      pointsKnown: false,
      lastCheckedAt: 0,
      lastClaimAt: 0,
      successes: 0,
      failures: 0,
      lastUsedAt: 0,
      createdAt: now,
      updatedAt: now,
    }
    store.upsertAccount(account)
    imported += 1
  }
  return { imported, skipped, removed, mode }
}
