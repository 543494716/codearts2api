/**
 * astudio2 账号的导出 / 导入（并入上游「备份与恢复」）。
 *
 * ## 为什么导出的是**明文**凭据
 *
 * 账号凭据在 `state.json` 里是 `SecretBox`（AES-256-GCM），AAD 绑定了
 * `astudio2:<accountId>:<field>`，密钥是本机 `data/secret.key`。直接搬运密文
 * 只有**同一台机器**能解开，换机就等于导出一堆解不开的字节 —— 与上游
 * `dsh-providers-hub` 的备份口径（`credentials` 里存凭据原文）一致，
 * 这里也存明文，由外层备份文件的加密（浏览器侧 PBKDF2 + AES-GCM）负责保护。
 *
 * ⚠️ 导入时必须用**本机** masterKey 重新 seal：AAD 里的 accountId 可能变，
 * 原密文即使同机也可能因 id 变化而解不开。
 */
import { randomUUID } from "node:crypto"
import { open, seal, secretBoxAad } from "./crypto/secretbox.ts"
import type { StoredAccount } from "./store/schema.ts"
import type { StateStore } from "./store/state.ts"

/** 与上游 `dsh-codearts-auth/backup` 并列的独立子结构，互不干扰。 */
export const ASTUDIO_BACKUP_FORMAT = "astudio2/accounts"
export const ASTUDIO_BACKUP_VERSION = 1

export interface AstudioBackupCredentials {
  token: string
  ssoSessionId: string
  modelBearerToken: string
}

export interface AstudioBackupAccount {
  id: string
  name: string
  accountId: string
  uid: string
  mobile: string
  nickname: string
  domainAccount: string
  source: string
  enabled: boolean
  planCode: string
  planName: string
  planActive: boolean
  credentials: AstudioBackupCredentials
}

export interface AstudioBackupBundle {
  format: typeof ASTUDIO_BACKUP_FORMAT
  version: typeof ASTUDIO_BACKUP_VERSION
  exportedAt: string
  accounts: AstudioBackupAccount[]
}

export interface AstudioImportResult {
  /** 真正写入账号池的条数。 */
  accountsImported: number
  /** 因已存在（merge 模式）或数据非法而跳过的账号标识。 */
  accountsSkipped: string[]
  /** 写入的非空凭据条数。 */
  credentialsImported: number
  warnings: string[]
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/** 导出全部 astudio2 账号（含明文凭据）。 */
export function exportAstudioBackup(store: StateStore, masterKey: Buffer): AstudioBackupBundle {
  const accounts = store.accounts.map((account): AstudioBackupAccount => ({
    id: account.id,
    name: account.name,
    accountId: account.accountId,
    uid: account.uid,
    mobile: account.mobile,
    nickname: account.nickname,
    domainAccount: account.domainAccount,
    source: account.source,
    enabled: account.enabled,
    planCode: account.planCode,
    planName: account.planName,
    planActive: account.planActive,
    credentials: {
      token: open(account.tokenEnc, secretBoxAad(account.id, "token"), masterKey) ?? "",
      ssoSessionId: open(account.ssoSessionEnc, secretBoxAad(account.id, "ssoSession"), masterKey) ?? "",
      modelBearerToken: open(account.modelBearerEnc, secretBoxAad(account.id, "modelBearer"), masterKey) ?? "",
    },
  }))
  return {
    format: ASTUDIO_BACKUP_FORMAT,
    version: ASTUDIO_BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    accounts,
  }
}

/** 校验子结构格式；不合法时抛错（由调用方决定是整体拒绝还是忽略）。 */
export function assertAstudioBackup(value: unknown): AstudioBackupBundle {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("astudio2 备份内容不是对象")
  }
  const record = value as Record<string, unknown>
  if (record["format"] !== ASTUDIO_BACKUP_FORMAT) {
    throw new Error(`不是 ${ASTUDIO_BACKUP_FORMAT} 备份（format=${String(record["format"])}）`)
  }
  if (record["version"] !== ASTUDIO_BACKUP_VERSION) {
    throw new Error(`不支持的 astudio2 备份版本：${String(record["version"])}`)
  }
  if (!Array.isArray(record["accounts"])) {
    throw new Error("astudio2 备份 accounts 字段无效")
  }
  return record as unknown as AstudioBackupBundle
}

/** 空字符串一律存 undefined，避免把「没有这把凭据」写成解不开的空密文。 */
function sealIfPresent(value: string, accountId: string, field: string, masterKey: Buffer) {
  return value === "" ? undefined : seal(value, secretBoxAad(accountId, field), masterKey)
}

/**
 * 导入 astudio2 账号。
 *
 * - `replace`（默认）：**整体替换** astudio2 账号池，与上游「恢复」一致；
 * - `merge`：只追加，按 `accountId`（其次 `id`）跳过已存在的账号，不删任何东西。
 */
export async function importAstudioBackup(
  store: StateStore,
  masterKey: Buffer,
  raw: unknown,
  mode: "merge" | "replace" = "replace",
): Promise<AstudioImportResult> {
  const bundle = assertAstudioBackup(raw)
  const warnings: string[] = []
  const accountsSkipped: string[] = []
  let credentialsImported = 0

  if (mode === "replace") {
    // 先清空：与上游 replaceAll 的语义一致（还原快照）。
    for (const existing of [...store.accounts]) store.removeAccount(existing.id)
  }

  const usedIds = new Set(store.accounts.map((account) => account.id))
  const usedAccountIds = new Set(store.accounts.map((account) => account.accountId).filter((value) => value !== ""))
  const accepted: StoredAccount[] = []

  for (const entry of bundle.accounts) {
    if (typeof entry !== "object" || entry === null) continue
    const accountId = textOf(entry.accountId)
    const label = accountId !== "" ? accountId : textOf(entry.id)
    const credentials = entry.credentials ?? { token: "", ssoSessionId: "", modelBearerToken: "" }
    const token = textOf(credentials.token)
    const ssoSessionId = textOf(credentials.ssoSessionId)
    const modelBearerToken = textOf(credentials.modelBearerToken)

    if (accountId !== "" && usedAccountIds.has(accountId)) {
      accountsSkipped.push(label !== "" ? label : accountId)
      continue
    }
    const wantedId = textOf(entry.id)
    if (wantedId !== "" && usedIds.has(wantedId) && mode === "merge") {
      accountsSkipped.push(label !== "" ? label : wantedId)
      continue
    }
    if (token === "" && ssoSessionId === "" && modelBearerToken === "") {
      warnings.push(`${label !== "" ? label : "（无标识）"}: 备份里没有可用凭据（已跳过）`)
      accountsSkipped.push(label !== "" ? label : "（无标识）")
      continue
    }

    const id = wantedId !== "" && !usedIds.has(wantedId) ? wantedId : randomUUID()
    const now = Date.now()
    const account: StoredAccount = {
      id,
      name: textOf(entry.name) !== "" ? textOf(entry.name) : accountId !== "" ? accountId : "AStudio 账号",
      accountId,
      uid: textOf(entry.uid),
      mobile: textOf(entry.mobile),
      nickname: textOf(entry.nickname),
      domainAccount: textOf(entry.domainAccount),
      source: "file-import",
      enabled: entry.enabled !== false,
      sessionOk: false,
      statusNote: "",
      lastError: "",
      lastUsedAt: 0,
      cooldownUntil: 0,
      successes: 0,
      failures: 0,
      pointsKnown: false,
      pointsBalance: 0,
      sparkBalance: 0,
      planCode: textOf(entry.planCode),
      planName: textOf(entry.planName),
      planActive: entry.planActive === true,
      pendingPopups: 0,
      lastCheckedAt: 0,
      lastClaimAt: 0,
      createdAt: now,
      updatedAt: now,
      tokenEnc: sealIfPresent(token, id, "token", masterKey),
      ssoSessionEnc: sealIfPresent(ssoSessionId, id, "ssoSession", masterKey),
      modelBearerEnc: sealIfPresent(modelBearerToken, id, "modelBearer", masterKey),
    }

    usedIds.add(id)
    if (accountId !== "") usedAccountIds.add(accountId)
    accepted.push(account)
    credentialsImported += [token, ssoSessionId, modelBearerToken].filter((value) => value !== "").length
  }

  for (const account of accepted) store.upsertAccount(account)
  if (accepted.length > 0) await store.flush()

  return { accountsImported: accepted.length, accountsSkipped, credentialsImported, warnings }
}
