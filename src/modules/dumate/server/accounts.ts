import { DUMATE_ENDPOINTS } from "../shared/constants.ts"
import type { AccountPublic, AccountTestResult } from "../shared/types.ts"
import { open, seal, secretBoxAad } from "./crypto/secretbox.ts"
import type { Logger } from "./logger.ts"
import type { StateStore, StoredAccount } from "./store/state.ts"
import { DumateClient, DumateError, type DumateAuth } from "./upstream/client.ts"
import { cookieCount, hasAuthCookie, normalizeCookie, ukFromCookie } from "./upstream/cookie.ts"
import { pointsOf } from "./upstream/points.ts"
import { randomId, truncate } from "./util.ts"

/** `add` 的可选行为开关。 */
export interface AddAccountOptions {
  /**
   * 是否入库前先向上游验活（默认 `true`）。
   *
   * 置 `false` 时用 `BDUSS` 摘要直接定号：浏览器登录刚拿到的 Cookie 一定是新鲜的，
   * 卡在验活上只会让「登录成功但账号池是空的」。
   */
  verify?: boolean
  /** Cookie 已由可信来源去重，跳过白名单裁剪（浏览器 CDP 抓取路径）。 */
  raw?: boolean
}

export interface AccountServiceDeps {
  store: StateStore
  client: DumateClient
  masterKey: Buffer
  log: Logger
  /** 面板「最近一次执行结果」的落点。 */
  now?: () => number
}

/** 账号池：Cookie 加解密、选号、状态回写。 */
export class AccountService {
  private readonly store: StateStore
  private readonly client: DumateClient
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
    if (account === undefined) throw new DumateError("账号不存在", 404, "not_found")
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
  authOf(account: StoredAccount): DumateAuth {
    const cookie = open(account.cookieEnc, secretBoxAad(account.id, "cookie"), this.masterKey)
    if (cookie === undefined || cookie === "") {
      throw new DumateError("账号 Cookie 无法解密，请重新浏览器登录", 401, "auth_invalid")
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
    if (updated === undefined) throw new DumateError("账号不存在", 404, "not_found")
    return this.toPublic(updated)
  }

  remove(id: string): boolean {
    this.client.forget(id)
    return this.store.removeAccount(id)
  }

  /**
   * 用一段 Cookie（浏览器抓取或备份导入）入池。
   *
   * 默认先过白名单再验活：验不过直接抛，不会在池子里留死号。
   * 浏览器登录走 `{ verify: false, raw: true }`：Cookie 是刚登录拿到的、且已由
   * `fromBrowserCookies` 去重，直接入池——**入库不该被一次验活卡住**，否则用户
   * 明明登录成功，账号池里却什么都没有。
   */
  async add(rawCookie: string, name?: string, options: AddAccountOptions = {}): Promise<AccountPublic> {
    const cookie = options.raw === true ? rawCookie.trim() : normalizeCookie(rawCookie)
    if (cookie === "" || !hasAuthCookie(cookie)) {
      throw new DumateError("Cookie 缺少 BDUSS，请重新登录后再导入", 400, "invalid_cookie")
    }
    const provisionalId = randomId("dumate")
    let uk = options.verify === false ? ukFromCookie(cookie) : ""
    if (uk === "") {
      const probeAuth: DumateAuth = { accountId: provisionalId, cookie }
      uk = (await this.client.ensureToken(probeAuth, undefined, true)).uk
    }
    const existing = this.store.findByUk(uk)
    const accountId = existing?.id ?? provisionalId
    const label = name?.trim() !== undefined && name?.trim() !== "" ? name.trim() : `搭子 ${uk.slice(-4)}`
    const now = Date.now()
    const account: StoredAccount = {
      id: accountId,
      name: label,
      uk,
      nickname: existing?.nickname ?? "",
      // 直接按最终 id 封（AAD 绑定了 account.id），复用旧号时才算对。
      cookieEnc: seal(cookie, secretBoxAad(accountId, "cookie"), this.masterKey),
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
      let patch: Partial<StoredAccount> = {
        uk: token.uk,
        sessionOk: true,
        statusNote: "已刷新",
        lastError: "",
        lastCheckedAt: Date.now(),
      }
      // 顺手把余额取回来：面板上的「刷新」就是用户想看到积分的那一下，
      // 只签票不查积分会让按钮看起来毫无作用。查不到不影响刷新结论。
      try {
        const overview = await this.client.webJson(DUMATE_ENDPOINTS.quotaOverview, auth, signal)
        const points = pointsOf(overview)
        if (points !== null) patch = { ...patch, points, pointsKnown: true }
      } catch {
        // 积分端点异常（403/空体）不该把整次刷新判成失败。
      }
      const updated = this.store.updateAccount(id, patch)
      this.log.debug("账号刷新成功", { id, ms: Date.now() - started })
      return this.toPublic(updated ?? account)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const invalid = error instanceof DumateError && error.code === "auth_invalid"
      this.markFailure(id, message, { invalid })
      throw error instanceof DumateError ? error : new DumateError(message, 502, "upstream_error")
    }
  }

  /**
   * 探活：只签一张票。
   *
   * 不用真实对话（会消耗积分），签票成功就说明 Cookie 与鉴权链路可用。
   */
  async probe(id: string, signal?: AbortSignal): Promise<AccountTestResult> {
    const account = this.require(id)
    const auth = this.authOf(account)
    const started = Date.now()
    try {
      const token = await this.client.probe(auth, signal)
      this.store.updateAccount(id, { uk: token.uk })
      const expiresIn = Math.max(0, Math.round((token.expireAt - Date.now()) / 60_000))
      this.markSuccess(id, { statusNote: "探活通过", lastCheckedAt: Date.now() })
      return {
        ok: true,
        model: "token/get",
        status: 200,
        latencyMs: Date.now() - started,
        message: `鉴权正常，token 约 ${expiresIn} 分钟后到期`,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const invalid = error instanceof DumateError && error.code === "auth_invalid"
      this.markFailure(id, message, { invalid })
      return { ok: false, model: "token/get", status: invalid ? 401 : 502, latencyMs: Date.now() - started, message }
    }
  }
}
