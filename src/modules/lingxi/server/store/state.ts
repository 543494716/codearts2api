import { copyFile, mkdir, readdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import { DEFAULT_KEEPALIVE_MINUTES, SCHEMA_VERSION } from "../../shared/constants.ts"
import type { AccountPublic, Settings } from "../../shared/types.ts"
import { ensureDir, readJsonFile, writeFileAtomic } from "./atomic.ts"
import { emptyState, type CheckinRecord, type State, type StoredAccount } from "./schema.ts"

const BACKUP_KEEP = 5

/**
 * 单文档状态存储。
 *
 * 所有写入都经过本对象，落盘串行化 + 防抖，文件原子替换。
 * 凭据以 SecretBox 形式存储，文档中不出现明文。
 */
export class StateStore {
  readonly path: string
  private state: State
  private saveTimer: NodeJS.Timeout | undefined
  private saveChain: Promise<void> = Promise.resolve()
  private loaded = false

  constructor(
    readonly dataDir: string,
    private readonly initialSettings: Settings,
  ) {
    this.path = join(dataDir, "state.json")
    this.state = emptyState(initialSettings)
  }

  async load(): Promise<void> {
    await ensureDir(this.dataDir)
    const raw = await readJsonFile<State>(this.path)
    if (raw !== undefined) await this.backup()
    this.state = raw === undefined ? emptyState(this.initialSettings) : migrate(raw, this.initialSettings)
    this.loaded = true
    await this.saveNow()
  }

  get current(): State {
    return this.state
  }

  get settings(): Settings {
    return this.state.settings
  }

  setSettings(patch: Partial<Settings>): Settings {
    this.state.settings = { ...this.state.settings, ...patch }
    this.scheduleSave()
    return this.state.settings
  }

  get accounts(): StoredAccount[] {
    return this.state.accounts
  }

  account(id: string): StoredAccount | undefined {
    return this.state.accounts.find((account) => account.id === id)
  }

  findByUid(uid: string): StoredAccount | undefined {
    return uid === "" ? undefined : this.state.accounts.find((account) => account.uid === uid)
  }

  upsertAccount(account: StoredAccount): StoredAccount {
    const index = this.state.accounts.findIndex(
      (existing) => (account.uid !== "" && existing.uid === account.uid) || existing.id === account.id,
    )
    if (index === -1) {
      this.state.accounts.push(account)
      this.scheduleSave()
      return account
    }
    const existing = this.state.accounts[index] as StoredAccount
    const next: StoredAccount = { ...account, id: existing.id, createdAt: existing.createdAt }
    this.state.accounts[index] = next
    this.scheduleSave()
    return next
  }

  updateAccount(id: string, patch: Partial<StoredAccount>): StoredAccount | undefined {
    const index = this.state.accounts.findIndex((account) => account.id === id)
    const existing = this.state.accounts[index]
    if (index === -1 || existing === undefined) return undefined
    const next = { ...existing, ...patch, updatedAt: Date.now() }
    this.state.accounts[index] = next
    this.scheduleSave()
    return next
  }

  removeAccount(id: string): boolean {
    const before = this.state.accounts.length
    this.state.accounts = this.state.accounts.filter((account) => account.id !== id)
    const removed = this.state.accounts.length !== before
    if (removed) this.scheduleSave()
    return removed
  }

  setModelHidden(slug: string, hidden: boolean): void {
    const set = new Set(this.state.modelVisibility.hidden)
    if (hidden) set.add(slug)
    else set.delete(slug)
    this.state.modelVisibility = { hidden: [...set] }
    this.scheduleSave()
  }

  get hiddenModels(): readonly string[] {
    return this.state.modelVisibility.hidden
  }

  recordCheckin(accountId: string, record: CheckinRecord): void {
    this.state.checkin[accountId] = record
    this.scheduleSave()
  }

  checkinFor(accountId: string): CheckinRecord | undefined {
    return this.state.checkin[accountId]
  }

  setScheduler(patch: Partial<State["scheduler"]>): void {
    this.state.scheduler = { ...this.state.scheduler, ...patch }
    this.scheduleSave()
  }

  get scheduler(): State["scheduler"] {
    return this.state.scheduler
  }

  /** 防抖保存；调用方改完状态即可返回。 */
  scheduleSave(): void {
    if (!this.loaded) return
    if (this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.saveNow()
    }, 1000)
    this.saveTimer.unref?.()
  }

  async saveNow(): Promise<void> {
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    const snapshot = JSON.stringify(this.state, null, 2)
    const run = async (): Promise<void> => {
      await ensureDir(this.dataDir)
      await writeFileAtomic(this.path, `${snapshot}\n`)
    }
    this.saveChain = this.saveChain.then(run, run)
    await this.saveChain
  }

  async flush(): Promise<void> {
    await this.saveNow()
  }

  /** 加载前把旧文档复制到 data/backups，保留最近 5 份。 */
  async backup(): Promise<void> {
    try {
      const backups = join(this.dataDir, "backups")
      await mkdir(backups, { recursive: true, mode: 0o700 })
      const stamp = new Date().toISOString().replace(/[:.]/g, "-")
      await copyFile(this.path, join(backups, `state-${stamp}.json`))
      const entries = (await readdir(backups)).filter((name) => name.startsWith("state-")).sort()
      for (const stale of entries.slice(0, Math.max(0, entries.length - BACKUP_KEEP))) {
        await unlink(join(backups, stale)).catch(() => undefined)
      }
    } catch {
      // 备份失败不应阻止服务启动。
    }
  }
}

function migrate(raw: State, settings: Settings): State {
  const state: State = { ...emptyState(settings), ...raw }
  state.settings = { ...settings, ...raw.settings }
  const from = Number.isFinite(raw.schemaVersion) ? Number(raw.schemaVersion) : 1
  // v1 → v2：旧文档里 autoCheckin 的默认值是 false，升级后统一按「默认启用」处理；
  // 用户之后手动关掉不会自动升级（版本号已是最新），不会被反复改回来。
  if (from < 2) state.settings.autoCheckin = true
  // v2 → v3：三渠道保活统一 100 分钟，老实例落盘的 0（当时表示关闭）一次性提到 100。
  // 版本标记只让迁移跑一次，之后用户手动设 0 仍能真正关掉。
  if (from < 3 && (state.settings.keepaliveMinutes ?? 0) === 0) {
    state.settings.keepaliveMinutes = DEFAULT_KEEPALIVE_MINUTES
  }
  state.schemaVersion = SCHEMA_VERSION
  state.accounts = Array.isArray(raw.accounts) ? raw.accounts : []
  state.modelVisibility = { hidden: raw.modelVisibility?.hidden ?? [] }
  state.checkin = raw.checkin ?? {}
  state.scheduler = raw.scheduler ?? {}
  return state
}

/** 账号的就绪判定：启用且有 sid。 */
export function isUsable(account: StoredAccount): boolean {
  return account.enabled && account.sidEnc !== undefined
}

export type { AccountPublic, StoredAccount }
