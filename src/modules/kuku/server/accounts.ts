import { KUKU_FREEPOINT } from "../shared/constants.ts"
import type { AccountPublic, AccountTestResult } from "../shared/types.ts"
import { open, seal, secretBoxAad } from "./crypto/secretbox.ts"
import type { Logger } from "./logger.ts"
import type { StateStore, StoredAccount } from "./store/state.ts"
import { KukuClient, KukuError, type KukuAuth } from "./upstream/client.ts"
import { cookieCount, hasAuthCookie, normalizeCookie } from "./upstream/cookie.ts"
import { numberField, randomId, truncate } from "./util.ts"

export interface AccountServiceDeps {
  store: StateStore
  client: KukuClient
  masterKey: Buffer
  log: Logger
  /** 面板「最近一次执行结果」的落点。 */
  now?: () => number
}

/** 账号池：Cookie 加解密、选号、状态回写。 */
export class AccountService {
  private readonly store: StateStore
  private readonly client: KukuClient
  private readonly masterKey: Buffer
  private readonly log: Logger

  constructor(deps: AccountServiceDeps) {
    this.store = deps.store
    this.client = deps.client
    this.masterKey = deps.masterKey
    this.log = deps.log
  }

  list(): AccountPublic[] {
    return this.store.accounts.map((account) => this.toPublic(account))
  }

  get(id: string): StoredAccount | undefined {
    return this.store.account(id)
  }

  require(id: string): StoredAccount {
    const account = this.store.account(id)
    if (account === undefined) throw new KukuError("账号不存在", 404, "not_found")
    return account
  }

  toPublic(account: StoredAccount): AccountPublic {
    return {
      id: account.id,
      name: account.name,
      uk: account.uk,
      nickname: account.nickname,
      enabled: account.enabled,
      sessionOk: account.sessionOk,
      statusNote: account.statusNote,
      lastError: account.lastError,
      points: account.points,
      pointsKnown: account.pointsKnown,
      lastCheckedAt: account.lastCheckedAt,
      lastClaimAt: account.lastClaimAt,
      lastCheckinDay: this.store.checkinFor(account.id)?.day ?? "",
      lastCheckinResult: this.store.checkinFor(account.id)?.result ?? "",
      successes: account.successes,
      failures: account.failures,
      lastUsedAt: account.lastUsedAt,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      credentials: { cookie: account.cookieEnc !== undefined },
    }
  }

  /** 解出 Cookie 头，拼成上游鉴权对象。 */
  authOf(account: StoredAccount): KukuAuth {
    const cookie = open(account.cookieEnc, secretBoxAad(account.id, "cookie"), this.masterKey)
    if (cookie === undefined || cookie === "") {
      throw new KukuError("账号 Cookie 无法解密，请重新浏览器登录", 401, "auth_invalid")
    }
    return { accountId: account.id, cookie }
  }

  /**
   * 选号：优先登录态正常、最久未用的账号。
   * `exclude` 用于同一次请求内失败重试时跳过已试过的账号。
   */
  pick(exclude: ReadonlySet<string> = new Set()): StoredAccount | undefined {
    const candidates = this.store.accounts.filter(
      (account) => account.enabled && account.cookieEnc !== undefined && !exclude.has(account.id),
    )
    if (candidates.length === 0) return undefined
    const rank = (account: StoredAccount): number => (account.sessionOk ? 0 : 1)
    return [...candidates].sort((a, b) => rank(a) - rank(b) || a.lastUsedAt - b.lastUsedAt)[0]
  }

  markUsed(id: string): void {
    this.store.updateAccount(id, { lastUsedAt: Date.now() })
  }

  markSuccess(id: string, patch: Partial<StoredAccount> = {}): void {
    const account = this.store.account(id)
    if (account === undefined) return
    this.store.updateAccount(id, {
      successes: account.successes + 1,
      sessionOk: true,
      statusNote: patch.statusNote ?? "正常",
      lastError: "",
      lastCheckedAt: Date.now(),
      ...patch,
    })
  }

  markFailure(id: string, message: string, options: { invalid?: boolean } = {}): void {
    const account = this.store.account(id)
    if (account === undefined) return
    this.store.updateAccount(id, {
      failures: account.failures + 1,
      lastError: truncate(message, 300),
      statusNote: options.invalid === true ? "凭据失效" : "请求异常",
      sessionOk: options.invalid === true ? false : account.sessionOk,
      lastCheckedAt: Date.now(),
    })
    if (options.invalid === true) this.client.forget(id)
  }

  setEnabled(id: string, enabled: boolean): AccountPublic {
    const updated = this.store.updateAccount(id, { enabled, statusNote: enabled ? "已启用" : "已停用" })
    if (updated === undefined) throw new KukuError("账号不存在", 404, "not_found")
    return this.toPublic(updated)
  }

  remove(id: string): boolean {
    this.client.forget(id)
    return this.store.removeAccount(id)
  }

  /**
   * 用一段 Cookie（浏览器抓取或备份导入）入池。
   *
   * 先过白名单再验活：验不过直接抛，不会在池子里留死号。
   */
  async add(rawCookie: string, name?: string): Promise<AccountPublic> {
    const cookie = normalizeCookie(rawCookie)
    if (cookie === "" || !hasAuthCookie(cookie)) {
      throw new KukuError("Cookie 缺少 BDUSS，请重新登录后再导入", 400, "invalid_cookie")
    }
    const accountId = randomId("kuku")
    const sealed = seal(cookie, secretBoxAad(accountId, "cookie"), this.masterKey)
    const probeAuth: KukuAuth = { accountId, cookie }
    const token = await this.client.ensureToken(probeAuth, undefined, true)
    const existing = this.store.findByUk(token.uk)
    const label = name?.trim() !== undefined && name?.trim() !== "" ? name.trim() : `酷酷 ${token.uk.slice(-4)}`
    const now = Date.now()
    const account: StoredAccount = {
      id: existing?.id ?? accountId,
      name: label,
      uk: token.uk,
      nickname: existing?.nickname ?? "",
      cookieEnc: sealed,
      source: "browser",
      enabled: true,
      sessionOk: true,
      statusNote: existing !== undefined ? "已更新凭据" : "已登录",
      lastError: "",
      points: existing?.points ?? 0,
      pointsKnown: existing?.pointsKnown ?? false,
      lastCheckedAt: now,
      lastClaimAt: existing?.lastClaimAt ?? 0,
      successes: existing?.successes ?? 0,
      failures: existing?.failures ?? 0,
      lastUsedAt: existing?.lastUsedAt ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    // 复用旧 id 时要按最终 id 重新封一次（AAD 绑定了 account.id）。
    if (account.id !== accountId) {
      account.cookieEnc = seal(cookie, secretBoxAad(account.id, "cookie"), this.masterKey)
    }
    const saved = this.store.upsertAccount(account)
    this.client.forget(account.id)
    this.log.info("账号已入池", { id: saved.id, uk: saved.uk, cookies: cookieCount(cookie) })
    return this.toPublic(saved)
  }

  /** 强制刷新三件套（保活、手动刷新、定时签到前都走这里）。 */
  async refresh(id: string, signal?: AbortSignal): Promise<AccountPublic> {
    const account = this.require(id)
    const auth = this.authOf(account)
    this.client.forget(id)
    const started = Date.now()
    try {
      const token = await this.client.ensureToken(auth, signal, true)
      const updated = this.store.updateAccount(id, {
        uk: token.uk,
        sessionOk: true,
        statusNote: "已刷新",
        lastError: "",
        lastCheckedAt: Date.now(),
      })
      this.log.debug("账号刷新成功", { id, ms: Date.now() - started })
      return this.toPublic(updated ?? account)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const invalid = error instanceof KukuError && error.code === "auth_invalid"
      this.markFailure(id, message, { invalid })
      throw error instanceof KukuError ? error : new KukuError(message, 502, "upstream_error")
    }
  }

  /**
   * 探活：刷新三件套 + 拉一次积分面板。
   * 不用真实对话（会消耗积分），但足以确认 Cookie 与鉴权链路可用。
   */
  async probe(id: string, signal?: AbortSignal): Promise<AccountTestResult> {
    const account = this.require(id)
    const auth = this.authOf(account)
    this.client.forget(id)
    const started = Date.now()
    try {
      await this.client.ensureToken(auth, signal, true)
      const panel = await this.client.getJson(`${KUKU_FREEPOINT}/homenew`, auth, signal)
      const errno = numberField(panel["errno"])
      if (errno !== 0) throw new KukuError(`积分面板返回 errno=${errno}`, 502, "upstream_error")
      const claimable = sumClaimable(panel)
      this.markSuccess(id, { points: claimable, pointsKnown: true, statusNote: "探活通过" })
      return {
        ok: true,
        model: "userreport",
        status: 200,
        latencyMs: Date.now() - started,
        message: `鉴权正常，当前可领 ${claimable} 积分`,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const invalid = error instanceof KukuError && error.code === "auth_invalid"
      this.markFailure(id, message, { invalid })
      return { ok: false, model: "userreport", status: invalid ? 401 : 502, latencyMs: Date.now() - started, message }
    }
  }
}

/** 系数：面板里所有任务 `claimable_point` 之和。 */
export function sumClaimable(panel: Record<string, unknown>): number {
  let total = 0
  const data =
    typeof panel["data"] === "object" && panel["data"] !== null ? (panel["data"] as Record<string, unknown>) : {}
  const list = Array.isArray(data["activities"]) ? data["activities"] : []
  for (const activity of list) {
    if (typeof activity !== "object" || activity === null) continue
    const tabs = (activity as Record<string, unknown>)["tabs"]
    if (!Array.isArray(tabs)) continue
    for (const tab of tabs) {
      if (typeof tab !== "object" || tab === null) continue
      const tasks = (tab as Record<string, unknown>)["tasks"]
      if (!Array.isArray(tasks)) continue
      for (const task of tasks) {
        if (typeof task !== "object" || task === null) continue
        total += Math.max(0, numberField((task as Record<string, unknown>)["claimable_point"]))
      }
    }
  }
  return total
}
