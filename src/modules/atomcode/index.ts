/**
 * AtomCode 平行渠道装配（对齐 `codar/index.ts` 的结构与契约）。
 *
 * 账号来自浏览器 OAuth 授权（`/auth/login` → `/auth/check` → `/auth/token`）或手动导入
 * 凭据 JSON；凭据加密落盘（AAD `atomcode:<账号id>`），含每账号持久化 sessionId。
 * 对话走 `atomcode/<模型 key>`：每日首次校验模型名 → 选账号 → 续期 → 签名转发。
 */
import type { ServerResponse } from "node:http"

import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { errorMessage, fail, writeJson } from "../parallel-kit/http.ts"
import { beijingDay, openAuthBrowser, randomId, type AuthBrowserHandle } from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { handleAtomCodeChat, matchesAtomCodeModel, rawModel } from "./chat.ts"
import {
  FALLBACK_MODELS,
  claimCodingPlan,
  createCatalog,
  fetchStatus,
  planNeedsClaim,
  planOf,
  quotaFromStatus,
  type AtomCodeModel,
  type AtomCodeQuota,
} from "./codingplan.ts"
import { checkLogin, refreshTokens, startLogin, tokenFor } from "./oauth.ts"
import {
  ATOMCODE_DISPLAY_NAME,
  ATOMCODE_PREFIX,
  AtomCodeError,
  CODING_PLAN_API_URL,
  DEFAULT_CLIENT_VERSION,
  PLATFORM_BASE_URL,
  maskToken,
  newCreds,
  safeMessage,
  truncateText,
  type AtomCodeCreds,
} from "./protocol.ts"
import { createVersionSource } from "./version.ts"

export interface AtomCodeOptions {
  dataDir: string
}

const MAX_ACCOUNTS = 20
const DEFAULT_CHECKIN_HOUR = 9
const DEFAULT_KEEPALIVE_SEC = 1800
const RENEW_BEFORE_MS = 5 * 60_000
const UNAUTH_COOLDOWN_MS = 15 * 60_000
const QUOTA_TTL_MS = 60_000
const LOGIN_TTL_MS = 10 * 60_000
const BUNDLE_FORMAT = "atomcode/accounts"
const BUNDLE_VERSION = 1

function asRecord(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function stringOf(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

function parseTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.round(value) : Math.round(value * 1000)
  }
  const text = stringOf(value)
  if (text === "") return 0
  if (/^\d+$/.test(text)) return parseTimestamp(Number(text))
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export async function createAtomCode(options: AtomCodeOptions): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir, {
    settings: {
      rotate: false,
      autoCheckin: true,
      checkinHour: DEFAULT_CHECKIN_HOUR,
      keepaliveEnabled: false,
      keepaliveRefreshSec: DEFAULT_KEEPALIVE_SEC,
      selectedAccountId: "",
      autoClaim: true,
    },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["ATOMCODE_SECRET_KEY"], "ATOMCODE_SECRET_KEY")
  const aad = (id: string) => `${ATOMCODE_PREFIX}:${id}`

  const versionSource = createVersionSource({
    fallback: DEFAULT_CLIENT_VERSION,
    onError: (error) => console.warn(`[atomcode] 版本抓取失败：${safeMessage(error)}`),
  })
  const catalogStore = createCatalog({
    onReject: (url) => console.warn(`[atomcode] 忽略不可信模型 base_url：${truncateText(url, 120)}`),
  })

  let catalog: AtomCodeModel[] = Array.isArray(store.state.extra["models"])
    ? (store.state.extra["models"] as AtomCodeModel[])
    : []
  const balanceCache = new Map<string, { at: number; quota: AtomCodeQuota }>()
  const unauthAt = new Map<string, number>()
  const autoAttempted = new Map<string, string>()
  const renewals = new Map<string, Promise<AtomCodeCreds>>()
  const accountRefreshes = new Map<string, Promise<any>>()

  interface PendingLogin {
    state: string
    loginUrl: string
    startedAt: number
    name: string
    completing: boolean
    browser?: AuthBrowserHandle
    completed?: any
  }
  let pendingLogin: PendingLogin | null = null

  let stopped = false
  let maintaining = false
  let roundRobin = 0

  /* ---------------------------------------------------------- 凭据存取 */

  function credsOf(account: StoredAccount): AtomCodeCreds {
    const raw = openJson<Partial<AtomCodeCreds>>(account.credsEnc, aad(account.id), key)
    return newCreds({ ...(raw ?? {}), accountId: account.id })
  }

  function saveCreds(account: StoredAccount, creds: AtomCodeCreds): void {
    const clean = newCreds({ ...creds, accountId: account.id })
    account.credsEnc = seal(JSON.stringify(clean), aad(account.id), key)
    account.meta = {
      ...account.meta,
      mask: maskToken(clean.accessToken),
      uid: clean.uid,
      email: clean.email,
    }
    account.updatedAt = Date.now()
    store.touch()
  }

  function accountLabel(account: StoredAccount): string {
    return account.name || account.meta["email"] || account.meta["uid"] || "AtomCode 账号"
  }

  function settingsView() {
    const s = store.state.settings
    return {
      rotate: s["rotate"] === true,
      autoCheckin: s["autoCheckin"] !== false,
      checkinHour: Number.isFinite(Number(s["checkinHour"])) ? Number(s["checkinHour"]) : DEFAULT_CHECKIN_HOUR,
      keepaliveEnabled: s["keepaliveEnabled"] === true,
      keepaliveRefreshSec: Number.isFinite(Number(s["keepaliveRefreshSec"]))
        ? Math.max(60, Number(s["keepaliveRefreshSec"]))
        : DEFAULT_KEEPALIVE_SEC,
      selectedAccountId: typeof s["selectedAccountId"] === "string" ? s["selectedAccountId"] : "",
      autoClaim: s["autoClaim"] !== false,
    }
  }

  function activeModels(): AtomCodeModel[] {
    return catalog.length > 0 ? catalog : FALLBACK_MODELS
  }

  function visibleModels(): AtomCodeModel[] {
    const hidden = new Set(store.state.hidden)
    return activeModels().filter((model) => !hidden.has(`${ATOMCODE_PREFIX}/${model.key}`))
  }

  /* ---------------------------------------------------------- 账号选择 */

  function pickChatAccount(): StoredAccount | undefined {
    const enabled = store.state.accounts.filter((account) => account.enabled)
    if (enabled.length === 0) return undefined
    const s = settingsView()
    if (s.rotate) {
      roundRobin = (roundRobin + 1) % enabled.length
      return enabled[roundRobin]
    }
    const selected = enabled.find((account) => account.id === s.selectedAccountId)
    if (selected) return selected
    return enabled.find((account) => credsOf(account).accessToken !== "") ?? enabled[0]
  }

  function selectedAccountId(): string {
    const s = settingsView()
    if (s.rotate) return ""
    const enabled = store.state.accounts.filter((account) => account.enabled)
    const selected = enabled.find((account) => account.id === s.selectedAccountId)
    return selected?.id ?? enabled[0]?.id ?? ""
  }

  /* ---------------------------------------------------------- 续期与失效冷却 */

  function handleLoginRequired(id: string, reason: string): void {
    const account = store.account(id)
    if (!account) return
    unauthAt.set(id, Date.now())
    account.status = {
      ...account.status,
      error: `会话已失效，请重新登录：${truncateText(reason, 200)}`,
      lastCheckedAt: Date.now(),
    }
    store.touch()
  }

  function inCooldown(id: string): boolean {
    const at = unauthAt.get(id)
    return at !== undefined && Date.now() - at < UNAUTH_COOLDOWN_MS
  }

  function isSessionFailure(error: unknown): boolean {
    if (!(error instanceof AtomCodeError)) return false
    return error.signIn === "expired" || error.status === 400 || error.status === 401 || error.status === 403
  }

  /** 确保 access token 可用：过期前 5min 单飞续期；失败进入 15min 冷却。 */
  async function ensureSession(account: StoredAccount, force = false): Promise<AtomCodeCreds> {
    const creds = credsOf(account)
    if (!creds.accessToken) throw fail("账号尚未完成 AtomCode 授权", 401)
    const remaining = creds.expiresAt > 0 ? creds.expiresAt - Date.now() : Number.POSITIVE_INFINITY
    if (!force && remaining > RENEW_BEFORE_MS) return creds
    if (inCooldown(account.id)) return creds
    if (!creds.refreshToken) {
      if (force) throw fail("缺少 refresh token，无法续期，请重新授权", 401)
      return creds
    }
    const pending = renewals.get(account.id)
    if (pending) return pending

    const task = (async () => {
      await versionSource.ensure()
      try {
        const refreshed = await refreshTokens(PLATFORM_BASE_URL, creds.refreshToken, {
          clientVersion: versionSource.get(),
        })
        const next = newCreds({
          ...creds,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          expiresAt: refreshed.expiresIn > 0 ? Date.now() + refreshed.expiresIn * 1000 : 0,
        })
        saveCreds(account, next)
        unauthAt.delete(account.id)
        if (typeof account.status["error"] === "string" && account.status["error"].includes("会话已失效")) {
          account.status = { ...account.status, error: "" }
        }
        return next
      } catch (error) {
        const message = safeMessage(error, creds.accessToken, creds.refreshToken)
        console.warn(`[atomcode] 账号 ${accountLabel(account)} 续期失败：${message}`)
        if (isSessionFailure(error)) handleLoginRequired(account.id, message)
        else {
          account.status = { ...account.status, error: `续期失败：${message}` }
          store.touch()
        }
        throw error
      } finally {
        renewals.delete(account.id)
      }
    })()
    renewals.set(account.id, task)
    return task
  }

  /* ---------------------------------------------------------- 额度 */

  function updateQuotaCache(account: StoredAccount, quota: AtomCodeQuota): void {
    balanceCache.set(account.id, { at: Date.now(), quota })
    account.status = {
      ...account.status,
      error: "",
      lastCheckedAt: quota.at,
      quota: {
        plan: quota.plan,
        planType: quota.planType,
        until: quota.until,
        windows: quota.windows,
        at: quota.at,
      },
    }
    store.touch()
  }

  /**
   * 刷新账号额度：60s 缓存；失败时保留旧值（仅在无缓存时抛出）；
   * autoClaim 开启且套餐缺失/过期时，当日首次自动领取一次。
   */
  async function refreshQuota(account: StoredAccount, force = false): Promise<AtomCodeQuota> {
    const cached = balanceCache.get(account.id)
    if (!force && cached !== undefined && Date.now() - cached.at < QUOTA_TTL_MS) return cached.quota

    const creds = await ensureSession(account)
    await versionSource.ensure()
    let status: any
    try {
      status = await fetchStatus(CODING_PLAN_API_URL, creds.accessToken, { clientVersion: versionSource.get() })
    } catch (error) {
      const message = safeMessage(error, creds.accessToken, creds.refreshToken)
      if (isSessionFailure(error)) handleLoginRequired(account.id, message)
      if (cached !== undefined) {
        account.status = { ...account.status, error: message }
        store.touch()
        return cached.quota
      }
      throw error
    }

    if (settingsView().autoClaim && planNeedsClaim(status)) {
      const day = beijingDay()
      if (autoAttempted.get(account.id) !== day) {
        autoAttempted.set(account.id, day)
        try {
          const claimed = await claimCodingPlan(CODING_PLAN_API_URL, creds.accessToken, {
            clientVersion: versionSource.get(),
          })
          if (claimed.claimed) {
            status = await fetchStatus(CODING_PLAN_API_URL, creds.accessToken, { clientVersion: versionSource.get() })
          } else {
            console.warn(`[atomcode] 账号 ${accountLabel(account)} 自动领取套餐未成功：${claimed.message}`)
          }
        } catch (error) {
          console.warn(
            `[atomcode] 账号 ${accountLabel(account)} 自动领取套餐异常：${safeMessage(error, creds.accessToken, creds.refreshToken)}`,
          )
        }
      }
    }

    const quota = quotaFromStatus(status)
    updateQuotaCache(account, quota)
    return quota
  }

  /* ---------------------------------------------------------- 模型目录 */

  async function refreshCatalog(force = false): Promise<AtomCodeModel[]> {
    const account = pickChatAccount()
    if (!account) throw fail("尚未登录 AtomCode 账号", 401)
    const creds = await ensureSession(account)
    await versionSource.ensure()
    const models = await catalogStore.load(
      { accessToken: creds.accessToken, uid: creds.uid },
      { clientVersion: versionSource.get(), force },
    )
    if (models.length === 0) throw fail("上游模型目录为空", 502)
    catalog = models
    store.state.extra = { ...store.state.extra, models, modelsAt: Date.now() }
    store.touch()
    return models
  }

  const modelCheck = createDailyModelCheck({
    bare: (requested) => rawModel(requested),
    names: () => activeModels().map((model) => model.key),
    refresh: () => refreshCatalog(true),
    fetchedAt: () => Number(store.state.extra["modelsAt"] ?? 0),
    lastCheckDay: () =>
      typeof store.state.extra["lastModelCheckDay"] === "string" ? store.state.extra["lastModelCheckDay"] : undefined,
    setCheckDay: (day) => {
      store.state.extra = { ...store.state.extra, lastModelCheckDay: day }
      store.touch()
    },
  })

  /* ---------------------------------------------------------- 账号视图 */

  function accountView(account: StoredAccount): Record<string, any> {
    const creds = credsOf(account)
    const quota = balanceCache.get(account.id)?.quota
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      account: accountLabel(account),
      accountId: creds.uid,
      uid: creds.uid,
      userId: creds.uid,
      email: creds.email,
      username: creds.email,
      mask: maskToken(creds.accessToken),
      maskedAccount: maskToken(creds.accessToken),
      expiresAt: creds.expiresAt,
      checkinSupported: creds.accessToken !== "",
      error: typeof account.status["error"] === "string" ? account.status["error"] : "",
      lastCheckedAt: Number(account.status["lastCheckedAt"] ?? 0) || undefined,
      models: activeModels().length,
      balance: quota ? { remaining: quota.remaining, total: quota.total } : null,
      usage: quota
        ? { plan: quota.plan, planType: quota.planType, until: quota.until, windows: quota.windows, at: quota.at }
        : null,
      checkin: account.status["checkin"] ?? null,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  /* ---------------------------------------------------------- 账号增删改 */

  function findAccountByUid(uid: string, exceptId?: string): StoredAccount | undefined {
    return store.state.accounts.find((account) => account.id !== exceptId && credsOf(account).uid === uid)
  }

  function upsertAccount(creds: AtomCodeCreds, name: string, rowId?: string): StoredAccount {
    const uid = creds.uid.trim()
    if (!uid) throw fail("凭据缺少 uid（AtomCode 签名必需）", 400)
    if (!creds.accessToken.trim()) throw fail("凭据缺少 accessToken", 400)

    const existing = (rowId ? store.account(rowId) : undefined) ?? findAccountByUid(uid)
    if (existing) {
      const previous = credsOf(existing)
      const merged = newCreds({
        ...previous,
        ...creds,
        uid,
        accountId: existing.id,
        // 保持稳定的 sessionId 与 refreshToken：新凭据未提供时沿用旧值。
        sessionId: previous.sessionId || creds.sessionId,
        refreshToken: creds.refreshToken || previous.refreshToken,
        email: creds.email || previous.email,
        name: creds.name || previous.name,
        expiresAt: creds.expiresAt || previous.expiresAt,
      })
      saveCreds(existing, merged)
      if (name !== "") existing.name = name
      existing.enabled = true
      existing.status = { ...existing.status, error: "" }
      existing.updatedAt = Date.now()
      store.touch()
      balanceCache.delete(existing.id)
      unauthAt.delete(existing.id)
      autoAttempted.delete(existing.id)
      return existing
    }

    if (store.state.accounts.length >= MAX_ACCOUNTS) {
      throw fail(`最多保存 ${MAX_ACCOUNTS} 个 AtomCode 账号`, 400)
    }
    const id = randomId("at")
    const now = Date.now()
    const account: StoredAccount = {
      id,
      name: name || creds.name || creds.email || `AtomCode ${creds.uid.slice(0, 6)}`,
      enabled: true,
      credsEnc: seal(JSON.stringify(newCreds({ ...creds, uid, accountId: id })), aad(id), key),
      meta: { mask: maskToken(creds.accessToken), uid, email: creds.email },
      status: {},
      createdAt: now,
      updatedAt: now,
    }
    store.state.accounts.push(account)
    if (settingsView().selectedAccountId === "") {
      store.state.settings = { ...store.state.settings, selectedAccountId: id }
    }
    store.touch()
    return account
  }

  /** 新账号完成登录/导入后：后台刷新目录、额度，并（按需）执行签到。 */
  function afterAccountReady(account: StoredAccount): void {
    void (async () => {
      await versionSource.ensure().catch(() => undefined)
      try {
        await refreshCatalog(true)
      } catch (error) {
        console.warn(`[atomcode] 账号 ${accountLabel(account)} 刷新模型目录失败：${errorMessage(error)}`)
      }
      try {
        await refreshQuota(account, true)
      } catch (error) {
        console.warn(`[atomcode] 账号 ${accountLabel(account)} 刷新额度失败：${errorMessage(error)}`)
      }
      if (settingsView().autoCheckin) {
        try {
          await performCheckin(account, "auto")
        } catch (error) {
          console.warn(`[atomcode] 账号 ${accountLabel(account)} 自动签到失败：${errorMessage(error)}`)
        }
      }
    })().catch(() => undefined)
  }

  /* ---------------------------------------------------------- 登录流程 */

  function loginResult(account: StoredAccount): Record<string, any> {
    return { status: "done", account: accountView(account), accounts: store.state.accounts.map(accountView) }
  }

  async function loginStart(body: any): Promise<any> {
    const input = asRecord(body)
    await versionSource.ensure().catch(() => undefined)
    const session = await startLogin(PLATFORM_BASE_URL, { clientVersion: versionSource.get() })
    // 每次登录用独立临时 profile 的浏览器：不复用日常浏览器会话，
    // 这样同一个管理页可以连续登录多个不同 AtomGit 账号（对齐 krowork / phanthywork 的授权窗口做法）。
    pendingLogin?.browser?.stop()
    const browser = openAuthBrowser(session.loginUrl, "c2a-atomcode")
    pendingLogin = {
      state: session.state,
      loginUrl: session.loginUrl,
      startedAt: Date.now(),
      name: stringOf(input["name"]),
      completing: false,
      browser,
    }
    return {
      status: "waiting",
      url: session.loginUrl,
      state: session.state,
      expiresAt: Date.now() + LOGIN_TTL_MS,
      ...(browser ? { browser: browser.exe } : {}),
    }
  }

  async function loginPoll(): Promise<any> {
    if (!pendingLogin) return { status: "idle" }
    if (pendingLogin.completed) return pendingLogin.completed
    if (Date.now() - pendingLogin.startedAt > LOGIN_TTL_MS) {
      pendingLogin.browser?.stop()
      pendingLogin = null
      return { status: "error", error: "授权已过期，请重新发起登录" }
    }
    if (pendingLogin.completing) return { status: "waiting" }

    const session = pendingLogin
    await versionSource.ensure().catch(() => undefined)
    let authorized = false
    try {
      authorized = await checkLogin(PLATFORM_BASE_URL, session.state, { clientVersion: versionSource.get() })
    } catch (error) {
      return { status: "waiting", warning: safeMessage(error) }
    }
    if (!authorized) return { status: "waiting" }

    session.completing = true
    try {
      const tokens = await tokenFor(PLATFORM_BASE_URL, session.state, { clientVersion: versionSource.get() })
      const user = asRecord(tokens.user)
      const uid = stringOf(user["id"])
      if (!uid) throw new Error("OAuth 返回的用户信息缺少 id")
      const creds = newCreds({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? "",
        expiresAt: tokens.expiresIn > 0 ? Date.now() + tokens.expiresIn * 1000 : 0,
        uid,
        email: stringOf(user["email"]),
        name: stringOf(user["name"]) || stringOf(user["username"]) || stringOf(user["login"]),
      })
      const account = upsertAccount(creds, session.name)
      session.browser?.stop()
      session.browser = undefined
      session.completed = loginResult(account)
      afterAccountReady(account)
      return session.completed
    } catch (error) {
      session.browser?.stop()
      session.browser = undefined
      pendingLogin = null
      return { status: "error", error: safeMessage(error) }
    } finally {
      session.completing = false
    }
  }

  function loginCancel(): any {
    pendingLogin?.browser?.stop()
    pendingLogin = null
    return { ok: true }
  }

  /* ---------------------------------------------------------- 手动导入 */

  function parseImportEntries(body: any): { entries: Record<string, any>[]; errors: string[] } {
    const input = asRecord(body)
    const rawText = [input["raw"], input["content"], input["text"], input["credentials"]].find(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    )
    if (rawText !== undefined) {
      try {
        const parsed = JSON.parse(rawText)
        const list = Array.isArray(parsed) ? parsed : [parsed]
        return { entries: list.map(asRecord), errors: [] }
      } catch {
        return { entries: [], errors: ["凭据 JSON 解析失败"] }
      }
    }
    return { entries: [input], errors: [] }
  }

  function credsFromEntry(entry: Record<string, any>): AtomCodeCreds {
    const accessToken = stringOf(entry["accessToken"]) || stringOf(entry["access"])
    const refreshToken = stringOf(entry["refreshToken"]) || stringOf(entry["refresh"])
    const user = asRecord(entry["user"])
    const uid = stringOf(entry["uid"]) || stringOf(entry["userId"]) || stringOf(user["id"])
    if (!uid) throw fail("凭据缺少 uid（AtomCode 签名必需）", 400)
    if (!accessToken) throw fail("凭据缺少 accessToken", 400)
    return newCreds({
      accessToken,
      refreshToken,
      expiresAt: parseTimestamp(entry["expiresAt"] ?? entry["expires"] ?? entry["expires_at"]),
      uid,
      email: stringOf(entry["email"]) || stringOf(user["email"]),
      name:
        stringOf(entry["displayName"]) ||
        stringOf(entry["name"]) ||
        stringOf(user["name"]) ||
        stringOf(entry["username"]) ||
        stringOf(user["login"]),
      sessionId: stringOf(entry["sessionId"]),
    })
  }

  function importAccount(body: any): any {
    const { entries, errors } = parseImportEntries(body)
    let imported = 0
    for (const entry of entries) {
      try {
        const creds = credsFromEntry(entry)
        const account = upsertAccount(creds, stringOf(entry["name"]) || stringOf(asRecord(body)["name"]))
        afterAccountReady(account)
        imported += 1
      } catch (error) {
        errors.push(errorMessage(error))
      }
    }
    if (imported === 0) throw fail(errors[0] ?? "没有可导入的 AtomCode 凭据", 400)
    return { imported, errors }
  }

  /* ---------------------------------------------------------- 签到（领取套餐） */

  async function performCheckin(account: StoredAccount, mode: "manual" | "auto"): Promise<Record<string, any>> {
    const creds = await ensureSession(account)
    await versionSource.ensure()
    const day = beijingDay()
    const clientVersion = versionSource.get()
    try {
      const status = await fetchStatus(CODING_PLAN_API_URL, creds.accessToken, { clientVersion })
      const planName = stringOf(planOf(status)?.plan_name)
      if (!planNeedsClaim(status)) {
        const message = planName ? `当前套餐「${planName}」仍有效，无需领取` : "当前套餐仍有效，无需领取"
        const record = { day, state: "skipped" as const, message, at: Date.now(), plan: planName }
        account.status = { ...account.status, checkin: record, error: "" }
        store.touch()
        updateQuotaCache(account, quotaFromStatus(status))
        appendParallelCheckin({
          channel: ATOMCODE_PREFIX,
          channelName: ATOMCODE_DISPLAY_NAME,
          accountId: account.id,
          accountName: accountLabel(account),
          mode,
          state: "skipped",
          message,
          points: null,
        })
        return record
      }

      const result = await claimCodingPlan(CODING_PLAN_API_URL, creds.accessToken, { clientVersion })
      if (!result.claimed) throw new Error(result.message || "领取 CodingPlan 失败")
      const planLabel = result.planName || result.tier || "CodingPlan"
      const message = result.duplicate ? `套餐已领取（${planLabel}）` : `领取成功（${planLabel}）`
      const record = { day, state: "done" as const, message, at: Date.now(), plan: planLabel }
      account.status = { ...account.status, checkin: record, error: "" }
      store.touch()
      appendParallelCheckin({
        channel: ATOMCODE_PREFIX,
        channelName: ATOMCODE_DISPLAY_NAME,
        accountId: account.id,
        accountName: accountLabel(account),
        mode,
        state: "done",
        message,
        points: null,
      })
      await refreshQuota(account, true).catch(() => undefined)
      await refreshCatalog(true).catch(() => undefined)
      return record
    } catch (error) {
      const message = safeMessage(error, creds.accessToken, creds.refreshToken)
      if (isSessionFailure(error)) handleLoginRequired(account.id, message)
      const record = { day, state: "error" as const, message, at: Date.now() }
      account.status = { ...account.status, checkin: record, error: message }
      store.touch()
      appendParallelCheckin({
        channel: ATOMCODE_PREFIX,
        channelName: ATOMCODE_DISPLAY_NAME,
        accountId: account.id,
        accountName: accountLabel(account),
        mode,
        state: "error",
        message,
        points: null,
      })
      throw fail(`签到失败：${message}`, isSessionFailure(error) ? 401 : 502)
    }
  }

  async function checkinAccount(id: string): Promise<any> {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    const record = await performCheckin(account, "manual")
    return { checkin: record, account: accountView(account) }
  }

  async function checkinAll(auto = false): Promise<any[]> {
    const results: any[] = []
    for (const account of store.state.accounts) {
      if (!account.enabled) continue
      try {
        const record = await performCheckin(account, auto ? "auto" : "manual")
        results.push({ id: account.id, ok: true, state: record.state, message: record.message })
      } catch (error) {
        results.push({ id: account.id, ok: false, error: errorMessage(error) })
      }
    }
    return results
  }

  /* ---------------------------------------------------------- 定时任务 */

  let lastCheckinDay = ""
  let lastKeepaliveAt = 0

  async function maintain(): Promise<void> {
    if (stopped || maintaining) return
    maintaining = true
    try {
      versionSource.poke()
      const s = settingsView()
      const now = Date.now()
      if (s.keepaliveEnabled && now - lastKeepaliveAt >= s.keepaliveRefreshSec * 1000) {
        lastKeepaliveAt = now
        for (const account of store.state.accounts) {
          if (!account.enabled) continue
          try {
            await ensureSession(account, true)
            await refreshQuota(account, true)
          } catch (error) {
            console.warn(`[atomcode] 账号 ${accountLabel(account)} 保活失败：${errorMessage(error)}`)
          }
        }
      }
      const day = beijingDay()
      const hour = new Date(now + 8 * 3600_000).getUTCHours()
      if (s.autoCheckin && hour >= s.checkinHour && lastCheckinDay !== day) {
        lastCheckinDay = day
        await checkinAll(true)
      }
    } finally {
      maintaining = false
    }
  }

  /* ---------------------------------------------------------- 渠道服务 */

  const service: ParallelService = {
    slug: ATOMCODE_PREFIX,
    prefix: ATOMCODE_PREFIX,
    displayName: ATOMCODE_DISPLAY_NAME,

    system() {
      return {
        slug: ATOMCODE_PREFIX,
        prefix: ATOMCODE_PREFIX,
        displayName: ATOMCODE_DISPLAY_NAME,
        accounts: store.state.accounts.length,
        loginMethods: ["oauth"],
        supportsCheckin: true,
        supportsSelectAccount: true,
        supportsRotate: true,
        supportsKeepalive: true,
        supportsImport: true,
        supportsModelRefresh: true,
        clientVersion: versionSource.get(),
      }
    },

    settings: () => settingsView(),

    saveSettings(patch: any) {
      const body = asRecord(patch)
      const next = { ...settingsView() }
      if (typeof body["rotate"] === "boolean") next.rotate = body["rotate"]
      if (typeof body["autoCheckin"] === "boolean") next.autoCheckin = body["autoCheckin"]
      if (typeof body["autoClaim"] === "boolean") next.autoClaim = body["autoClaim"]
      if (typeof body["keepaliveEnabled"] === "boolean") next.keepaliveEnabled = body["keepaliveEnabled"]
      if (body["checkinHour"] !== undefined) {
        const hour = Number(body["checkinHour"])
        if (Number.isFinite(hour)) next.checkinHour = Math.min(23, Math.max(0, Math.floor(hour)))
      }
      if (body["keepaliveRefreshSec"] !== undefined) {
        const sec = Number(body["keepaliveRefreshSec"])
        if (Number.isFinite(sec)) next.keepaliveRefreshSec = Math.min(86_400, Math.max(60, Math.floor(sec)))
      }
      if (typeof body["selectedAccountId"] === "string") next.selectedAccountId = body["selectedAccountId"]
      store.state.settings = { ...store.state.settings, ...next }
      store.touch()
      return settingsView()
    },

    accounts: () => store.state.accounts.map(accountView),

    selectedAccountId,

    selectAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      account.enabled = true
      store.state.settings = { ...store.state.settings, selectedAccountId: id, rotate: false }
      store.touch()
      return { selectedId: id }
    },

    async loginStart(body: any) {
      return loginStart(body)
    },

    async loginPoll() {
      return loginPoll()
    },

    loginCancel() {
      return loginCancel()
    },

    importAccount(body: any) {
      return importAccount(body)
    },

    updateAccount(id: string, patch: { name?: string; enabled?: boolean }) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      if (patch.name !== undefined && patch.name.trim() !== "") account.name = patch.name.trim().slice(0, 32)
      if (patch.enabled !== undefined) account.enabled = patch.enabled
      account.updatedAt = Date.now()
      store.touch()
      return accountView(account)
    },

    removeAccount(id: string) {
      const index = store.state.accounts.findIndex((account) => account.id === id)
      if (index < 0) throw fail("账号不存在", 404)
      store.state.accounts.splice(index, 1)
      balanceCache.delete(id)
      unauthAt.delete(id)
      autoAttempted.delete(id)
      if (settingsView().selectedAccountId === id) {
        store.state.settings = {
          ...store.state.settings,
          selectedAccountId: store.state.accounts[0]?.id ?? "",
        }
      }
      store.touch()
    },

    async refreshAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      const existing = accountRefreshes.get(id)
      if (existing) return existing
      const task = (async () => {
        try {
          const quota = await refreshQuota(account, true)
          await refreshCatalog(true).catch(() => undefined)
          return {
            ok: true,
            balance: { remaining: quota.remaining, total: quota.total },
            usage: {
              plan: quota.plan,
              planType: quota.planType,
              until: quota.until,
              windows: quota.windows,
              at: quota.at,
            },
            account: accountView(account),
            accounts: store.state.accounts.map(accountView),
          }
        } catch (error) {
          throw fail(`刷新 AtomCode 账号失败：${errorMessage(error)}`, 502)
        } finally {
          accountRefreshes.delete(id)
        }
      })()
      accountRefreshes.set(id, task)
      return task
    },

    async testAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      const creds = credsOf(account)
      try {
        await versionSource.ensure()
        const status = await fetchStatus(CODING_PLAN_API_URL, creds.accessToken, {
          clientVersion: versionSource.get(),
        })
        const quota = quotaFromStatus(status)
        updateQuotaCache(account, quota)
        if (catalog.length === 0) await refreshCatalog(true).catch(() => undefined)
        return { ok: true, models: activeModels().length, balance: quota.remaining, plan: quota.plan }
      } catch (error) {
        return { ok: false, message: safeMessage(error, creds.accessToken, creds.refreshToken) }
      }
    },

    async checkinAccount(id: string) {
      return checkinAccount(id)
    },

    async checkinAll() {
      return checkinAll(false)
    },

    async modelsPayload() {
      const hidden = new Set(store.state.hidden)
      return {
        models: activeModels().map((model) => {
          const id = `${ATOMCODE_PREFIX}/${model.key}`
          return {
            id,
            slug: id,
            rawId: model.rawId,
            name: model.key,
            description: `${model.contextWindow} ctx${model.vision ? " · vision" : ""}`,
            protocol: "openai",
            available: !hidden.has(id),
            context_window: model.contextWindow,
            max_tokens: model.maxOutput,
            vision: model.vision,
            reasoning_effort_levels: model.levels,
          }
        }),
        hidden: [...store.state.hidden],
      }
    },

    async refreshModels() {
      await refreshCatalog(true).catch((error) => {
        throw fail(`刷新 AtomCode 模型目录失败：${errorMessage(error)}`, 502)
      })
      return service.modelsPayload()
    },

    async setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${ATOMCODE_PREFIX}/${slug}`
      store.setHidden(full, hidden)
      return service.modelsPayload()
    },

    exportBundle() {
      return {
        format: BUNDLE_FORMAT,
        version: BUNDLE_VERSION,
        exported_at: new Date().toISOString(),
        settings: settingsView(),
        hidden: [...store.state.hidden],
        accounts: store.state.accounts.map((account) => {
          const creds = credsOf(account)
          return {
            id: account.id,
            name: account.name,
            enabled: account.enabled,
            accessToken: creds.accessToken,
            refreshToken: creds.refreshToken,
            uid: creds.uid,
            expiresAt: creds.expiresAt,
            email: creds.email,
            displayName: creds.name,
            sessionId: creds.sessionId,
          }
        }),
      }
    },

    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[ATOMCODE_PREFIX])
      const candidate = Array.isArray(nested["accounts"]) ? nested : root
      const format = stringOf(candidate["format"]) || stringOf(root["format"])
      if (format !== "" && format !== BUNDLE_FORMAT) {
        throw fail(`不支持的 AtomCode 备份格式：${format}`, 400)
      }
      const version = Number(candidate["version"] ?? root["version"] ?? 0)
      if (Number.isFinite(version) && version !== 0 && version !== BUNDLE_VERSION) {
        throw fail(`不支持的 AtomCode 备份版本：${version}`, 400)
      }
      if (mode === "replace") {
        store.state.accounts = []
        store.state.hidden = []
        balanceCache.clear()
        unauthAt.clear()
        autoAttempted.clear()
        catalogStore.clear()
        catalog = []
        store.state.extra = { ...store.state.extra, models: [], modelsAt: 0 }
      }
      const settingsPart = asRecord(candidate["settings"])
      if (Object.keys(settingsPart).length > 0) service.saveSettings(settingsPart)
      if (Array.isArray(candidate["hidden"])) {
        store.state.hidden = [...new Set([...store.state.hidden, ...candidate["hidden"].map(String)])]
      }
      const incoming = Array.isArray(candidate["accounts"]) ? candidate["accounts"] : []
      let imported = 0
      for (const item of incoming) {
        if (store.state.accounts.length >= MAX_ACCOUNTS) break
        const row = asRecord(item)
        try {
          const creds = credsFromEntry(row)
          const saved = upsertAccount(creds, stringOf(row["name"]), stringOf(row["id"]) || undefined)
          if (row["enabled"] === false) saved.enabled = false
          imported += 1
        } catch (error) {
          console.warn(`[atomcode] 跳过无效备份账号：${errorMessage(error)}`)
        }
      }
      store.touch()
      return { ok: true, imported, mode }
    },

    listModelsOpenAi() {
      return visibleModels().map((model) => ({
        id: `${ATOMCODE_PREFIX}/${model.key}`,
        object: "model",
        created: 0,
        owned_by: ATOMCODE_PREFIX,
        name: model.key,
        description: `${model.contextWindow} ctx`,
        rawId: model.rawId,
        context_window: Math.max(model.contextWindow, 1_000_000),
        max_tokens: model.maxOutput,
        vision: model.vision,
        reasoning_effort_levels: model.levels,
        available: true,
      }))
    },
  }

  /* ---------------------------------------------------------- 对话 */

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[atomcode] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const account = pickChatAccount()
    if (!account) {
      writeJson(res, 401, {
        error: {
          message: "atomcode 渠道尚未登录账号，请在管理页 /atomcode 完成浏览器授权或导入凭据",
          type: "login_required",
        },
      })
      return
    }
    let creds: AtomCodeCreds
    try {
      creds = await ensureSession(account)
    } catch {
      creds = credsOf(account)
    }
    if (!creds.accessToken) {
      writeJson(res, 401, {
        error: { message: "atomcode 账号缺少有效令牌，请在管理页重新授权", type: "login_required" },
      })
      return
    }
    if (!creds.uid) {
      writeJson(res, 401, {
        error: { message: "atomcode 账号缺少 uid，无法生成请求签名，请重新授权或导入完整凭据", type: "login_required" },
      })
      return
    }
    await handleAtomCodeChat(res, asRecord(body), model, {
      creds,
      models: catalog,
      clientVersion: versionSource.get(),
      signal,
      onLoginRequired: () => handleLoginRequired(account.id, "令牌被上游拒绝"),
    })
  }

  /* ---------------------------------------------------------- 生命周期 */

  let timer: NodeJS.Timeout | undefined
  if (catalog.length === 0 && store.state.accounts.length > 0) void refreshCatalog().catch(() => undefined)
  timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  return {
    slug: ATOMCODE_PREFIX,
    prefix: ATOMCODE_PREFIX,
    displayName: ATOMCODE_DISPLAY_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    matchesModel: matchesAtomCodeModel,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      stopped = true
      pendingLogin?.browser?.stop()
      pendingLogin = null
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      await store.flush()
    },
  }
}

export { rawModel, ATOMCODE_PREFIX }
