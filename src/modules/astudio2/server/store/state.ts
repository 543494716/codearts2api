import { randomBytes } from "node:crypto"
import { copyFile, mkdir, readdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import type { ApiKeyPublic, ProbeRecord, Settings } from "../../shared/types.ts"
import { hashPassword } from "../crypto/password.ts"
import { ensureDir, readJsonFile, writeFileAtomic } from "./atomic.ts"
import { emptyState, SCHEMA_VERSION, type State, type StoredAccount, type StoredApiKey } from "./schema.ts"

const BACKUP_KEEP = 5

/**
 * Single-document state store.
 *
 * All mutations go through this object so writes are serialised and debounced;
 * the on-disk file is replaced atomically. Credentials are stored as SecretBox
 * values and never appear in the document as plaintext.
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

  async load(): Promise<{ generatedPassword?: string }> {
    await ensureDir(this.dataDir)
    const raw = await readJsonFile<State>(this.path)
    if (raw !== undefined) await this.backup()
    this.state = raw === undefined ? emptyState(this.initialSettings) : migrate(raw, this.initialSettings)
    this.loaded = true

    let generatedPassword: string | undefined
    if (this.state.auth.passwordHash === "") {
      generatedPassword = await this.resetPassword(undefined, true)
    }
    await this.saveNow()
    return generatedPassword === undefined ? {} : { generatedPassword }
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

  findAccountByAccountId(accountId: string): StoredAccount | undefined {
    return accountId === "" ? undefined : this.state.accounts.find((account) => account.accountId === accountId)
  }

  upsertAccount(account: StoredAccount): StoredAccount {
    const index = this.state.accounts.findIndex(
      (existing) =>
        (account.accountId !== "" && existing.accountId === account.accountId) ||
        (account.accountId === "" && existing.id === account.id),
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
    if (removed) {
      this.state.apiKeys = this.state.apiKeys.map((key) =>
        key.boundAccountId === id ? { ...key, boundAccountId: null } : key,
      )
      this.scheduleSave()
    }
    return removed
  }

  get apiKeys(): StoredApiKey[] {
    return this.state.apiKeys
  }

  addApiKey(key: StoredApiKey): void {
    this.state.apiKeys.push(key)
    this.scheduleSave()
  }

  updateApiKey(id: string, patch: Partial<StoredApiKey>): StoredApiKey | undefined {
    const index = this.state.apiKeys.findIndex((key) => key.id === id)
    const existing = this.state.apiKeys[index]
    if (index === -1 || existing === undefined) return undefined
    const next = { ...existing, ...patch }
    this.state.apiKeys[index] = next
    this.scheduleSave()
    return next
  }

  removeApiKey(id: string): boolean {
    const before = this.state.apiKeys.length
    this.state.apiKeys = this.state.apiKeys.filter((key) => key.id !== id)
    const removed = this.state.apiKeys.length !== before
    if (removed) this.scheduleSave()
    return removed
  }

  publicApiKeys(): ApiKeyPublic[] {
    return this.state.apiKeys.map(({ keyHmac: _keyHmac, ...rest }) => rest)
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

  setAliases(aliases: Record<string, string>): void {
    this.state.modelAliases = { ...aliases }
    this.scheduleSave()
  }

  get aliases(): Record<string, string> {
    return this.state.modelAliases
  }

  putProbe(record: ProbeRecord): void {
    this.state.probes = this.state.probes.filter(
      (item) => !(item.accountId === record.accountId && item.slug === record.slug && item.effort === record.effort),
    )
    this.state.probes.push(record)
    const now = Date.now()
    this.state.probes = this.state.probes.filter((item) => item.expiresAt > now)
    this.scheduleSave()
  }

  probesFor(slug: string): ProbeRecord[] {
    const now = Date.now()
    return this.state.probes.filter((item) => item.slug === slug && item.expiresAt > now)
  }

  recordCheckin(accountId: string, day: string, result: string, delta: number): void {
    this.state.checkin[accountId] = { day, result, delta, at: Date.now() }
    this.scheduleSave()
  }

  checkinFor(accountId: string): { day: string; result: string; delta: number; at: number } | undefined {
    return this.state.checkin[accountId]
  }

  setScheduler(patch: Partial<State["scheduler"]>): void {
    this.state.scheduler = { ...this.state.scheduler, ...patch }
    this.scheduleSave()
  }

  get scheduler(): State["scheduler"] {
    return this.state.scheduler
  }

  authVersion(): number {
    return this.state.auth.authVersion
  }

  passwordHash(): string {
    return this.state.auth.passwordHash
  }

  passwordGenerated(): boolean {
    return this.state.auth.passwordGenerated
  }

  /** Replace the panel password. Returns the plaintext when generating one. */
  async resetPassword(password: string | undefined, generated = false): Promise<string | undefined> {
    const plaintext = password ?? randomBytes(16).toString("hex")
    this.state.auth.passwordHash = hashPassword(plaintext)
    this.state.auth.passwordGenerated = generated
    this.state.auth.authVersion += 1
    this.state.auth.createdAt = Date.now()
    await this.saveNow()
    return password === undefined ? plaintext : undefined
  }

  async setPassword(password: string): Promise<void> {
    await this.resetPassword(password, false)
  }

  /** Debounced save; callers can mutate state then return. */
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

  /** Copy the current document into data/backups before loading a newer schema. */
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
      // A backup failure must not prevent the service from starting.
    }
  }
}

function migrate(raw: State, settings: Settings): State {
  const state: State = { ...emptyState(settings), ...raw }
  state.settings = { ...settings, ...raw.settings }
  // 旧默认 studioVersion=3.4.4：缺少 clientVersion 语义且版本过低，上游可能不下发每日积分；
  // 仅迁移仍停留在旧默认值的安装，不覆盖用户显式设置。
  if (raw.settings?.studioVersion === "3.4.4") state.settings.studioVersion = settings.studioVersion
  // v1 → v2：旧文档里 autoCheckin 的默认值是 false，升级后统一按「默认启用」处理；
  // 用户之后手动关掉不会反复被改回来（版本号已是最新）。
  if (raw.schemaVersion !== SCHEMA_VERSION) state.settings.autoCheckin = true
  state.schemaVersion = SCHEMA_VERSION
  state.accounts = Array.isArray(raw.accounts) ? raw.accounts : []
  state.apiKeys = Array.isArray(raw.apiKeys) ? raw.apiKeys : []
  state.probes = Array.isArray(raw.probes) ? raw.probes : []
  state.modelVisibility = { hidden: raw.modelVisibility?.hidden ?? [] }
  state.modelAliases = raw.modelAliases ?? {}
  state.checkin = raw.checkin ?? {}
  state.scheduler = raw.scheduler ?? {}
  const blank = emptyState(settings).stats
  state.stats = {
    total: raw.stats?.total ?? blank.total,
    byModel: raw.stats?.byModel ?? {},
    byHour: raw.stats?.byHour ?? {},
    byAccount: raw.stats?.byAccount ?? {},
    byKey: raw.stats?.byKey ?? {},
  }
  return state
}
