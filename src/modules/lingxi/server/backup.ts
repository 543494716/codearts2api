import { LINGXI_BACKUP_FORMAT, LINGXI_BACKUP_VERSION } from "../shared/constants.ts"
import { open as openBox, seal, secretBoxAad } from "./crypto/secretbox.ts"
import type { StateStore, StoredAccount } from "./store/state.ts"
import { isRecord, randomId, stringField } from "./util.ts"

export interface BackupAccount {
  name: string
  uid: string
  source: string
  enabled: boolean
  /** 明文 wps_sid —— 仅存在于备份文件（密文 AAD 绑本机密钥，跨机解不开）。 */
  sid: string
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
 * 账号凭据在磁盘上是 AES-256-GCM 密文，AAD 绑定了本机 `secret.key` 与账号 id，
 * **换台机器就解不开**。要让备份真的能跨机迁移，只能在导出时解密成明文
 * （与上游把凭据原文写进备份的口径一致）。导入时再用目标机的密钥重新加密。
 */
export function exportBundle(store: StateStore, key: Buffer): BackupBundle {
  const accounts: BackupAccount[] = []
  for (const account of store.accounts) {
    const sid = openBox(account.sidEnc, secretBoxAad(account.id, "sid"), key)
    if (sid === undefined) continue
    const cookie = openBox(account.cookieEnc, secretBoxAad(account.id, "cookie"), key) ?? ""
    accounts.push({
      name: account.name,
      uid: account.uid,
      source: account.source,
      enabled: account.enabled,
      sid,
      cookie,
    })
  }
  return {
    format: LINGXI_BACKUP_FORMAT,
    version: LINGXI_BACKUP_VERSION,
    exported_at: new Date().toISOString(),
    accounts,
  }
}

function extractBundle(raw: unknown): BackupBundle | undefined {
  if (!isRecord(raw)) return undefined
  if (raw["format"] === LINGXI_BACKUP_FORMAT && Array.isArray(raw["accounts"])) {
    return raw as unknown as BackupBundle
  }
  // 直接喂上游整包备份：取其 lingxi 子结构。
  const nested = raw["lingxi"]
  if (isRecord(nested) && nested["format"] === LINGXI_BACKUP_FORMAT && Array.isArray(nested["accounts"])) {
    return nested as unknown as BackupBundle
  }
  if (Array.isArray(raw["accounts"])) {
    return {
      format: LINGXI_BACKUP_FORMAT,
      version: LINGXI_BACKUP_VERSION,
      exported_at: "",
      accounts: raw["accounts"] as BackupAccount[],
    }
  }
  return undefined
}

/**
 * 导入。`merge` 只追加（按 uid 去重），`replace` 先清空再写入。
 */
export function importBundle(raw: unknown, mode: ImportMode, store: StateStore, key: Buffer): ImportOutcome {
  const bundle = extractBundle(raw)
  if (bundle === undefined) throw new Error("不是灵犀账号备份文件")
  const entries = Array.isArray(bundle.accounts) ? bundle.accounts : []
  const valid = entries.filter((entry) => isRecord(entry) && stringField(entry["sid"]) !== "")
  if (valid.length === 0) throw new Error("备份里没有可导入的账号")

  let removed = 0
  if (mode === "replace") {
    removed = store.accounts.length
    for (const account of [...store.accounts]) store.removeAccount(account.id)
  }

  const now = Date.now()
  let imported = 0
  let skipped = 0
  for (const entry of valid) {
    const sid = stringField(entry["sid"])
    const uid = stringField(entry["uid"]) || `sid-${sid.slice(-8)}`
    const existing = store.findByUid(uid)
    if (existing !== undefined) {
      if (mode === "merge") {
        skipped += 1
        continue
      }
      store.removeAccount(existing.id)
    }
    const id = existing?.id ?? randomId("lx")
    const cookie = stringField(entry["cookie"])
    const account: StoredAccount = {
      id,
      name: stringField(entry["name"]) || `灵犀 ${sid.slice(-4)}`,
      uid,
      nickname: "",
      sidEnc: seal(sid, secretBoxAad(id, "sid"), key),
      ...(cookie === "" ? {} : { cookieEnc: seal(cookie, secretBoxAad(id, "cookie"), key) }),
      source: "file-import",
      enabled: entry["enabled"] === false ? false : true,
      sessionOk: false,
      statusNote: "待验活",
      lastError: "",
      credits: 0,
      creditsKnown: false,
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
