import type { AccountPublic, AccountTestResult, CheckinResult } from "../shared/types.ts"
import { secretBoxAad, open as openBox, seal } from "./crypto/secretbox.ts"
import { isUsable, type StateStore, type StoredAccount } from "./store/state.ts"
import { localDayKey, maskSecret, randomId, truncate } from "./util.ts"
import { bareModel, LingxiError, type LingxiAuth, type LingxiClient } from "./upstream/client.ts"
import { fallbackUid, parseCookieLine } from "./upstream/cookie.ts"
import { appendParallelCheckin } from "../../parallel-kit/checkin-log.ts"

export interface ImportOutcome {
  account: AccountPublic
  created: boolean
  notice: string
}

export class AccountService {
  constructor(
    private readonly store: StateStore,
    private readonly key: Buffer,
    private readonly client: LingxiClient,
  ) {}

  private accountOrThrow(id: string): StoredAccount {
    const account = this.store.account(id)
    if (account === undefined) throw new LingxiError("账号不存在", 404, "not_found")
    return account
  }

  /** 解密出站凭据；sid 缺失或解不开时抛 401。 */
  authFor(account: StoredAccount): LingxiAuth {
    const sid = openBox(account.sidEnc, secretBoxAad(account.id, "sid"), this.key)
    if (sid === undefined || sid === "") {
      throw new LingxiError(`账号「${account.name}」的 wps_sid 无法解密（可能来自别的密钥）`, 401, "auth_invalid")
    }
    const cookie = openBox(account.cookieEnc, secretBoxAad(account.id, "cookie"), this.key) ?? ""
    return { uid: account.uid, sid, cookie }
  }

  toPublic(account: StoredAccount): AccountPublic {
    return {
      id: account.id,
      name: account.name,
      uid: account.uid,
      nickname: account.nickname,
      source: account.source,
      enabled: account.enabled,
      sessionOk: account.sessionOk,
      statusNote: account.statusNote,
      lastError: account.lastError,
      credits: account.credits,
      creditsKnown: account.creditsKnown,
      lastCheckedAt: account.lastCheckedAt,
      lastClaimAt: account.lastClaimAt,
      lastCheckinDay: this.store.checkinFor(account.id)?.day ?? "",
      lastCheckinResult: this.store.checkinFor(account.id)?.result ?? "",
      successes: account.successes,
      failures: account.failures,
      lastUsedAt: account.lastUsedAt,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      credentials: { sid: account.sidEnc !== undefined, cookie: account.cookieEnc !== undefined },
    }
  }

  list(): AccountPublic[] {
    return this.store.accounts.map((account) => this.toPublic(account))
  }

  /** 最少使用的可用账号（负载摊平，避免总压同一个号）。 */
  pick(): StoredAccount | undefined {
    return this.store.accounts.filter(isUsable).sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0]
  }

  anyAuth(): LingxiAuth | undefined {
    const account = this.pick()
    if (account === undefined) return undefined
    try {
      return this.authFor(account)
    } catch {
      return undefined
    }
  }

  markUsed(id: string, ok: boolean): void {
    const account = this.store.account(id)
    if (account === undefined) return
    this.store.updateAccount(id, {
      lastUsedAt: Date.now(),
      successes: account.successes + (ok ? 1 : 0),
      failures: account.failures + (ok ? 0 : 1),
    })
  }

  markInvalid(id: string, message: string): void {
    this.store.updateAccount(id, {
      sessionOk: false,
      statusNote: "凭据失效",
      lastError: truncate(message, 200),
    })
  }

  /**
   * 导入一行 Cookie / 裸 wps_sid。
   *
   * 导入时会立刻用余额接口验活：验不过的 sid 直接拒收，免得账号池里躺一堆死号。
   */
  async importLine(line: string, name: string): Promise<ImportOutcome> {
    const parsed = parseCookieLine(line)
    if (parsed.sid === "") {
      throw new LingxiError("未识别到 wps_sid（可粘贴裸 sid 或整段 Cookie）", 400, "bad_request")
    }
    const uid = parsed.uid !== "" ? parsed.uid : fallbackUid(parsed.sid)
    const existing = this.store.findByUid(uid)
    const id = existing?.id ?? randomId("lx")
    const auth: LingxiAuth = { uid, sid: parsed.sid, cookie: parsed.raw }

    let credits = 0
    let creditsKnown = false
    let notice = ""
    try {
      credits = await this.client.balance(auth, AbortSignal.timeout(20_000))
      creditsKnown = true
    } catch (error) {
      if (error instanceof LingxiError && error.code === "auth_invalid") {
        throw new LingxiError(`账号未通过验活：${error.message}`, 400, "auth_invalid")
      }
      notice = `已导入，但验活失败：${error instanceof Error ? error.message : String(error)}`
    }

    const now = Date.now()
    const account: StoredAccount = {
      id,
      name: name.trim() !== "" ? name.trim() : (existing?.name ?? `灵犀 ${maskSecret(parsed.sid)}`),
      uid,
      nickname: existing?.nickname ?? "",
      sidEnc: seal(parsed.sid, secretBoxAad(id, "sid"), this.key),
      ...(parsed.raw === "" ? {} : { cookieEnc: seal(parsed.raw, secretBoxAad(id, "cookie"), this.key) }),
      source: "paste",
      enabled: true,
      sessionOk: creditsKnown,
      statusNote: creditsKnown ? "就绪" : notice,
      lastError: "",
      credits,
      creditsKnown,
      lastCheckedAt: creditsKnown ? now : 0,
      lastClaimAt: existing?.lastClaimAt ?? 0,
      successes: existing?.successes ?? 0,
      failures: existing?.failures ?? 0,
      lastUsedAt: 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    const saved = this.store.upsertAccount(account)
    return {
      account: this.toPublic(saved),
      created: existing === undefined,
      notice,
    }
  }

  update(id: string, patch: { name?: string; enabled?: boolean }): AccountPublic {
    this.accountOrThrow(id)
    const next: Partial<StoredAccount> = {}
    if (patch.name !== undefined) next.name = patch.name.trim()
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (next.name === "") delete next.name
    const saved = this.store.updateAccount(id, next)
    if (saved === undefined) throw new LingxiError("账号不存在", 404, "not_found")
    return this.toPublic(saved)
  }

  remove(id: string): void {
    if (!this.store.removeAccount(id)) throw new LingxiError("账号不存在", 404, "not_found")
  }

  /** 刷新余额与存活状态。 */
  async refresh(id: string): Promise<AccountPublic> {
    const account = this.accountOrThrow(id)
    const auth = this.authFor(account)
    try {
      const credits = await this.client.balance(auth, AbortSignal.timeout(20_000))
      const saved = this.store.updateAccount(id, {
        credits,
        creditsKnown: true,
        sessionOk: true,
        statusNote: "就绪",
        lastError: "",
        lastCheckedAt: Date.now(),
      })
      return this.toPublic(saved ?? account)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const saved = this.store.updateAccount(id, {
        sessionOk: false,
        statusNote: "验活失败",
        lastError: truncate(message, 200),
        lastCheckedAt: Date.now(),
      })
      return this.toPublic(saved ?? account)
    }
  }

  /** 签到：余额前后差值即本次所得智点。 */
  async checkin(id: string, mode: "manual" | "auto" = "manual"): Promise<CheckinResult> {
    const account = this.accountOrThrow(id)
    const auth = this.authFor(account)
    let before = account.credits
    if (!account.creditsKnown) {
      before = await this.client.balance(auth, AbortSignal.timeout(20_000)).catch(() => account.credits)
    }
    try {
      await this.client.checkin(auth, AbortSignal.timeout(20_000))
      const after = await this.client.balance(auth, AbortSignal.timeout(20_000)).catch(() => before)
      const delta = after - before
      const now = Date.now()
      this.store.updateAccount(id, {
        credits: after,
        creditsKnown: true,
        sessionOk: true,
        statusNote: "就绪",
        lastError: "",
        lastClaimAt: now,
        lastCheckedAt: now,
      })
      this.store.recordCheckin(id, { day: localDayKey(), result: "ok", delta, at: now })
      appendParallelCheckin({
        channel: "lingxi",
        channelName: "灵犀",
        accountId: id,
        accountName: account.name,
        mode,
        state: "done",
        message: delta > 0 ? `签到成功，+${delta} 智点` : "今日已签到",
        points: delta,
      })
      return { accountId: id, name: account.name, credits: after, creditsDelta: delta, error: "" }
    } catch (error) {
      const message = truncate(error instanceof Error ? error.message : String(error), 200)
      this.store.recordCheckin(id, { day: localDayKey(), result: "fail", delta: 0, at: Date.now() })
      appendParallelCheckin({
        channel: "lingxi",
        channelName: "灵犀",
        accountId: id,
        accountName: account.name,
        mode,
        state: "error",
        message,
        points: 0,
      })
      if (error instanceof LingxiError && error.code === "auth_invalid") this.markInvalid(id, message)
      return { accountId: id, name: account.name, credits: before, creditsDelta: 0, error: message }
    }
  }

  /** 真实对话探活：建会话 → 领 run → 发一句话并读首包。 */
  async test(id: string, model: string): Promise<AccountTestResult> {
    const account = this.accountOrThrow(id)
    const auth = this.authFor(account)
    const slug = bareModel(model)
    const started = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    try {
      const run = await this.client.startRun(auth, slug, "ping", controller.signal)
      const response = await this.client.chatOnce(
        auth,
        run,
        JSON.stringify({ model: slug, stream: true, messages: [{ role: "user", content: "ping" }], max_tokens: 16 }),
        controller.signal,
      )
      const reader = response.body?.getReader()
      await reader?.read()
      await reader?.cancel().catch(() => undefined)
      this.store.updateAccount(id, { sessionOk: true, statusNote: "就绪", lastCheckedAt: Date.now() })
      return { ok: true, model: slug, status: 200, latencyMs: Date.now() - started, message: "ok" }
    } catch (error) {
      const message = truncate(error instanceof Error ? error.message : String(error), 200)
      this.store.updateAccount(id, { sessionOk: false, statusNote: "探活失败", lastError: message })
      return { ok: false, model: slug, status: 0, latencyMs: Date.now() - started, message }
    } finally {
      clearTimeout(timer)
      this.client.dropSession(auth.uid, slug)
    }
  }
}
