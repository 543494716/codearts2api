/**
 * PhanthyWork 自包含平行渠道（前缀 `phanthy/`）。
 *
 * - 登录：OAuth 2.1 + PKCE 粘贴授权码 / refresh_token / credentials.json；
 * - 账号池：加密落盘、轮换或指定当前、多账号、令牌自动续期；
 * - 模型目录：`/api/phanthy_code/models`，统一暴露为 `phanthy/<模型>`；
 * - 额度：积分钱包与套餐来源聚合；
 * - 签到：每日登录积分，支持手动/自动与签到日志；
 * - 对话：Anthropic `/v1/messages` + desktop-inference-v2 证明，输出 OpenAI 兼容流/JSON。
 */
import type { ServerResponse } from "node:http"

import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { errorMessage, fail, maskSecret, writeJson } from "../parallel-kit/http.ts"
import { beijingDay, openAuthBrowser, randomId, type AuthBrowserHandle } from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { handlePhanthyChat, matchesPhanthyModel, rawModel } from "./chat.ts"
import { checkinInfo, claimCheckin, fetchModels, fetchQuota, type PhanthyModel, type PhanthyQuota } from "./features.ts"
import { PHANTHY_DISPLAY_NAME, PHANTHY_PREFIX, newCreds, redactSecrets, tail, type PhanthyCreds } from "./protocol.ts"
import {
  codeFromInput,
  displayName,
  ensureAccessToken,
  extractSecrets,
  identityOf,
  loginWithSecret,
  startLogin,
  stateFromInput,
  type PendingLogin,
} from "./session.ts"

const MAX_ACCOUNTS = 20
const DEFAULT_CHECKIN_HOUR = 9
const LOGIN_TTL_MS = 10 * 60 * 1000
const UNAUTH_COOLDOWN_MS = 15 * 60 * 1000
const DEFAULT_KEEPALIVE_SEC = 1800
/** 并行待完成的授权流程上限；多账号连续登录时旧标签页的授权码仍然可用。 */
const MAX_PENDING_LOGINS = 6

function clampKeepaliveSec(value: unknown, fallback = DEFAULT_KEEPALIVE_SEC): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(7200, Math.max(120, Math.floor(parsed)))
}

export function asRecord(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function bool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === "") return fallback
  return value === true || value === "true" || value === 1 || value === "1"
}

function clampHour(value: unknown, fallback = DEFAULT_CHECKIN_HOUR): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(23, Math.max(0, Math.floor(parsed)))
}

export async function createPhanthywork(options: { dataDir: string }): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir, {
    settings: {
      rotate: false,
      autoCheckin: false,
      checkinHour: DEFAULT_CHECKIN_HOUR,
      keepaliveEnabled: false,
      keepaliveRefreshSec: DEFAULT_KEEPALIVE_SEC,
      selectedAccountId: "",
    },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["PHANTHY_SECRET_KEY"], "PHANTHY_SECRET_KEY")

  const quotaCache = new Map<string, PhanthyQuota>()
  const modelsCache = new Map<string, PhanthyModel[]>()
  const refreshes = new Map<string, Promise<unknown>>()
  const unauthAt = new Map<string, number>()
  const autoAttempted = new Map<string, string>()
  const sessionCache = new Map<
    string,
    { codeo: string; installationId: string; accountScope: string; clientProfile: string }
  >()
  interface PendingFlow {
    pending: PendingLogin
    browser?: AuthBrowserHandle
    createdAt: number
  }
  // 多账号登录时可能同时存在多个待完成的授权流程，按 OAuth state 索引。
  const pendingFlows = new Map<string, PendingFlow>()
  let roundRobin = 0
  let timer: NodeJS.Timeout | undefined
  let maintaining = false
  let lastKeepaliveAt = 0

  const aadOf = (id: string): string => `phanthy:${id}`

  function credsOf(account: StoredAccount): PhanthyCreds {
    const raw = openJson<PhanthyCreds>(account.credsEnc, aadOf(account.id), key)
    if (raw === undefined) return newCreds()
    return {
      ...newCreds(raw.clientProfile || raw.device?.clientProfile),
      ...raw,
      device: { ...raw.device },
    }
  }

  function saveCreds(account: StoredAccount, creds: PhanthyCreds): void {
    account.credsEnc = seal(JSON.stringify(creds), aadOf(account.id), key)
    account.meta = {
      ...account.meta,
      mask: maskSecret(creds.refreshToken || creds.accessToken || ""),
      accountId: creds.accountId,
    }
    store.touch()
  }

  function settingsView(): Record<string, any> {
    const settings = store.state.settings
    return {
      rotate: bool(settings["rotate"], false),
      autoCheckin: bool(settings["autoCheckin"], false),
      checkinHour: clampHour(settings["checkinHour"], DEFAULT_CHECKIN_HOUR),
      keepaliveEnabled: bool(settings["keepaliveEnabled"], false),
      keepaliveRefreshSec: clampKeepaliveSec(settings["keepaliveRefreshSec"], DEFAULT_KEEPALIVE_SEC),
    }
  }

  function accountView(account: StoredAccount): Record<string, any> {
    const creds = credsOf(account)
    const status = account.status ?? {}
    const quota = quotaCache.get(account.id)
    const identity =
      creds.displayName || creds.email || (creds.accountId !== "" ? `phanthy-${tail(creds.accountId, 6)}` : "")
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      maskedAccount: maskSecret(creds.refreshToken || creds.accessToken || ""),
      account: identity,
      accountId: creds.accountId,
      email: creds.email,
      clientProfile: creds.device.clientProfile || creds.clientProfile || "macos-arm64",
      checkinSupported: creds.refreshToken !== "",
      balance:
        quota === undefined || quota.availablePoints === null
          ? null
          : { remaining: quota.availablePoints, total: quota.totalPoints },
      plan: quota?.plan ?? "",
      credits: quota?.credits ?? [],
      quotaNote: quota?.note ?? "",
      checkin: status["checkin"] ?? null,
      error: typeof status["error"] === "string" ? status["error"] : "",
      lastCheckedAt: Number(status["lastCheckedAt"] ?? 0),
      models: modelsCache.get(account.id)?.length ?? 0,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function accountViews(): Record<string, any>[] {
    return store.state.accounts.map(accountView)
  }

  function viewOf(id: string): Record<string, any> | undefined {
    const account = store.account(id)
    return account === undefined ? undefined : accountView(account)
  }

  function enabledAccounts(): StoredAccount[] {
    return store.state.accounts.filter((account) => account.enabled && credsOf(account).accessToken !== "")
  }

  function cachedModels(): PhanthyModel[] {
    const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
    return modelsCache.get(selected) ?? [...modelsCache.values()][0] ?? []
  }

  function handleLoginRequired(id: string, reason: string): void {
    const now = Date.now()
    if (now - (unauthAt.get(id) ?? 0) < UNAUTH_COOLDOWN_MS) return
    unauthAt.set(id, now)
    const account = store.account(id)
    if (account === undefined) return
    account.status = { ...account.status, error: `会话失效：${reason}` }
    store.touch()
  }

  /* ------------------------------------------------------------ 账号写入 */

  function upsert(creds: PhanthyCreds, name = "", rowId?: string): StoredAccount {
    const identity = identityOf(creds)
    const existing =
      store.state.accounts.find((account) => rowId !== undefined && account.id === rowId) ??
      store.state.accounts.find((account) => {
        const current = identityOf(credsOf(account))
        return identity !== "" && current !== "" && identity === current
      })
    if (existing !== undefined) {
      const current = credsOf(existing)
      saveCreds(existing, {
        ...creds,
        device: Object.keys(creds.device).length > 0 ? { ...current.device, ...creds.device } : current.device,
        accountId: creds.accountId || current.accountId,
        email: creds.email || current.email,
        displayName: creds.displayName || current.displayName,
        orgName: creds.orgName || current.orgName,
        clientProfile: creds.clientProfile || current.clientProfile,
      })
      if (name.trim() !== "") existing.name = name.trim().slice(0, 32)
      existing.enabled = true
      existing.updatedAt = Date.now()
      existing.status = { ...existing.status, error: "" }
      store.touch()
      return existing
    }
    if (store.state.accounts.length >= MAX_ACCOUNTS) throw fail(`最多支持 ${MAX_ACCOUNTS} 个 PhanthyWork 账号`, 400)
    const id = randomId("ph")
    const createdAt = Date.now()
    const account: StoredAccount = {
      id,
      name: name.trim() !== "" ? name.trim().slice(0, 32) : displayName(creds),
      enabled: true,
      credsEnc: seal(JSON.stringify(creds), aadOf(id), key),
      meta: { mask: maskSecret(creds.refreshToken || creds.accessToken || ""), accountId: creds.accountId },
      status: {},
      createdAt,
      updatedAt: createdAt,
    }
    store.state.accounts.push(account)
    if (String(store.state.settings?.["selectedAccountId"] ?? "") === "") {
      store.state.settings = { ...store.state.settings, selectedAccountId: id }
    }
    store.touch()
    return account
  }

  /* ------------------------------------------------------------ 刷新 */

  async function ensureSession(account: StoredAccount): Promise<PhanthyCreds> {
    const creds = credsOf(account)
    try {
      await ensureAccessToken(creds)
    } catch (error) {
      handleLoginRequired(account.id, errorMessage(error))
      throw error
    }
    saveCreds(account, creds)
    return creds
  }

  async function refreshQuota(account: StoredAccount): Promise<PhanthyQuota> {
    const creds = await ensureSession(account)
    const quota = await fetchQuota(creds)
    quotaCache.set(account.id, quota)
    account.status = {
      ...account.status,
      lastCheckedAt: Date.now(),
      ...(quota.availablePoints !== null ? { balance: quota.availablePoints, error: "" } : {}),
    }
    account.updatedAt = Date.now()
    store.touch()
    return quota
  }

  async function refreshCatalog(account: StoredAccount): Promise<PhanthyModel[]> {
    const creds = credsOf(account)
    if (creds.accessToken === "" && creds.refreshToken === "") throw fail("账号尚未登录 PhanthyWork", 401)
    const models = await fetchModels(creds)
    modelsCache.set(account.id, models)
    account.updatedAt = Date.now()
    store.touch()
    return models
  }

  function dedupe<T>(id: string, task: () => Promise<T>): Promise<T> {
    const running = refreshes.get(id)
    if (running !== undefined) return running as Promise<T>
    const started = task().finally(() => refreshes.delete(id))
    refreshes.set(id, started)
    return started
  }

  async function refreshAccountState(id: string): Promise<Record<string, any>> {
    const account = store.account(id)
    if (account === undefined) throw fail("账号不存在", 404)
    return dedupe(id, async () => {
      await refreshCatalog(account).catch(() => undefined)
      // 「刷新账号 / 刷新额度」只刷新目录与额度，不再顺带签到：
      // 旧实现每次刷新都会真实提交一次每日签到，上游幂等重放返回 2xx 后被记成
      // 「签到成功」，于是同一天签到日志被反复刷屏。签到只由自动任务与签到按钮触发。
      await refreshQuota(account).catch(() => undefined)
      return viewOf(id) ?? {}
    })
  }

  /* ------------------------------------------------------------ 签到 */

  function logCheckin(
    account: StoredAccount,
    mode: "manual" | "auto",
    state: "done" | "skipped" | "unavailable" | "error",
    message: string,
    points: number | null = null,
  ): void {
    appendParallelCheckin({
      channel: PHANTHY_PREFIX,
      channelName: PHANTHY_DISPLAY_NAME,
      accountId: account.id,
      accountName: account.name,
      mode,
      state,
      message,
      points,
    })
  }

  /**
   * 当天已到账的签到记录。`status.checkin` 落盘在 state.json，
   * 所以进程重启后依然知道「今天已经签过」，不会再去上游重复提交。
   */
  function cachedCheckinRecord(account: StoredAccount, day: string): Record<string, any> | null {
    const record = account.status?.["checkin"]
    if (record === null || typeof record !== "object" || Array.isArray(record)) return null
    const row = record as Record<string, any>
    if (String(row["day"] ?? "") !== day) return null
    const state = String(row["state"] ?? "")
    // 只有「已到账 / 今日已签」才阻止再次提交；失败记录允许重试。
    if (state !== "done" && state !== "skipped") return null
    return row
  }

  async function performCheckin(
    account: StoredAccount,
    mode: "manual" | "auto",
    options: { force?: boolean } = {},
  ): Promise<Record<string, any>> {
    const day = beijingDay()
    const cached = cachedCheckinRecord(account, day)
    if (cached !== null && options.force !== true) {
      const points = typeof cached["points"] === "number" && Number.isFinite(cached["points"]) ? cached["points"] : null
      const record = { ...cached, state: "skipped", message: "今天已经签到过了", skipped: true }
      logCheckin(account, mode, "skipped", record.message, points)
      return record
    }
    const creds = credsOf(account)
    try {
      const outcome = await claimCheckin(creds)
      saveCreds(account, creds)
      const state = outcome.outcome === "claimed" ? "done" : outcome.outcome === "done" ? "skipped" : "error"
      const record = {
        day,
        state,
        message: outcome.message,
        at: Date.now(),
        points: outcome.credit,
        detail: outcome,
      }
      account.status = { ...account.status, checkin: record, ...(state === "done" ? { error: "" } : {}) }
      account.updatedAt = Date.now()
      store.touch()
      logCheckin(account, mode, state, outcome.message, outcome.credit)
      // 签到领到积分后立刻刷新额度缓存，避免界面仍显示旧余额。
      if (state === "done") await refreshQuota(account).catch(() => undefined)
      return record
    } catch (error) {
      const message = redactSecrets(errorMessage(error), [creds.accessToken, creds.refreshToken])
      const record = { day, state: "error", message, at: Date.now() }
      account.status = { ...account.status, checkin: record }
      store.touch()
      logCheckin(account, mode, "error", message)
      throw error
    }
  }

  async function checkinOne(id: string, automatic: boolean): Promise<Record<string, any>> {
    const account = store.account(id)
    if (account === undefined) throw fail("账号不存在", 404)
    return performCheckin(account, automatic ? "auto" : "manual")
  }

  async function checkinEvery(automatic: boolean): Promise<Record<string, any>[]> {
    const day = beijingDay()
    const results: Record<string, any>[] = []
    for (const account of store.state.accounts) {
      if (!account.enabled) continue
      const creds = credsOf(account)
      if (creds.refreshToken === "" && creds.accessToken === "") continue
      if (automatic) {
        // 今天已经签过：自动任务静默跳过，不再写「已跳过」日志（否则每分钟一条）。
        if (cachedCheckinRecord(account, day) !== null) continue
        if (autoAttempted.get(account.id) === day) continue
        autoAttempted.set(account.id, day)
      }
      try {
        results.push({
          id: account.id,
          name: account.name,
          ...(await performCheckin(account, automatic ? "auto" : "manual")),
        })
      } catch (error) {
        results.push({ id: account.id, name: account.name, state: "error", message: errorMessage(error) })
      }
    }
    return results
  }

  /** 保活：提前续期 access_token、维持设备注册与推理票，并刷新额度缓存。 */
  async function keepaliveAll(): Promise<void> {
    const { prepareDevice } = await import("./session.ts")
    for (const account of enabledAccounts()) {
      try {
        const creds = credsOf(account)
        const token = await ensureAccessToken(creds)
        // 维持设备注册与推理票有效（失败如 409 绑定冲突时仅影响推理面，不阻断其余账号）。
        await prepareDevice(creds, token, false).catch(() => undefined)
        saveCreds(account, creds)
        await refreshQuota(account).catch(() => undefined)
      } catch {
        /* 单账号保活失败不影响其它账号 */
      }
    }
  }

  async function maintain(): Promise<void> {
    if (maintaining) return
    maintaining = true
    try {
      const view = settingsView()
      if (view.keepaliveEnabled) {
        const intervalMs = view.keepaliveRefreshSec * 1000
        if (Date.now() - lastKeepaliveAt >= intervalMs) {
          lastKeepaliveAt = Date.now()
          await keepaliveAll()
        }
      }
      if (view.autoCheckin) {
        const hour = new Date(Date.now() + 8 * 3600_000).getUTCHours()
        if (hour >= view.checkinHour) await checkinEvery(true)
      }
    } catch {
      /* 后台任务失败不影响主流程 */
    } finally {
      maintaining = false
    }
  }

  /* ------------------------------------------------------------ 登录 */

  function stopPending(flow: PendingFlow): void {
    flow.browser?.stop()
    flow.browser = undefined
  }

  function prunePendings(): void {
    const now = Date.now()
    for (const [key, flow] of pendingFlows) {
      if (now - flow.createdAt > LOGIN_TTL_MS) {
        stopPending(flow)
        pendingFlows.delete(key)
      }
    }
  }

  function latestPending(): PendingFlow | undefined {
    prunePendings()
    let latest: PendingFlow | undefined
    for (const flow of pendingFlows.values()) {
      if (latest === undefined || flow.createdAt >= latest.createdAt) latest = flow
    }
    return latest
  }

  /** 按粘贴内容里的 state 找到对应授权流程；没有 state 或找不到时退回最近一次。 */
  function resolvePending(raw: string): PendingFlow | undefined {
    prunePendings()
    const state = stateFromInput(raw)
    if (state !== null) {
      const matched = pendingFlows.get(state)
      if (matched !== undefined) return matched
    }
    return latestPending()
  }

  function clearPendings(): void {
    for (const flow of pendingFlows.values()) stopPending(flow)
    pendingFlows.clear()
  }

  async function loginWithCreds(creds: PhanthyCreds, name = ""): Promise<Record<string, any>> {
    const account = upsert(creds, name)
    void refreshCatalog(account).catch(() => undefined)
    void refreshQuota(account).catch(() => undefined)
    void performCheckin(account, "auto").catch(() => undefined)
    return viewOf(account.id) ?? {}
  }

  /* ------------------------------------------------------------ 服务 */

  const service: ParallelService = {
    slug: PHANTHY_PREFIX,
    prefix: PHANTHY_PREFIX,
    displayName: PHANTHY_DISPLAY_NAME,
    system() {
      const logged = store.state.accounts.filter((account) => {
        const creds = credsOf(account)
        return creds.accessToken !== "" || creds.refreshToken !== ""
      }).length
      return {
        slug: PHANTHY_PREFIX,
        prefix: PHANTHY_PREFIX,
        displayName: PHANTHY_DISPLAY_NAME,
        accounts: logged,
        models: cachedModels().length,
        connected: logged > 0,
        bridge: false,
        supportsCheckin: true,
        loginMethods: ["oauth", "token"],
        modelPrefixes: [`${PHANTHY_PREFIX}/`],
        error:
          logged === 0 ? "尚未登录 PhanthyWork 账号，请使用「浏览器授权」或粘贴 refresh_token / credentials.json" : "",
      }
    },
    settings() {
      return settingsView()
    },
    saveSettings(patch: any) {
      const input = asRecord(patch)
      const next = { ...store.state.settings }
      if ("rotate" in input) next["rotate"] = bool(input["rotate"], false)
      if ("autoCheckin" in input) next["autoCheckin"] = bool(input["autoCheckin"], false)
      if ("checkinHour" in input) next["checkinHour"] = clampHour(input["checkinHour"], DEFAULT_CHECKIN_HOUR)
      if ("keepaliveEnabled" in input) next["keepaliveEnabled"] = bool(input["keepaliveEnabled"], false)
      if ("keepaliveRefreshSec" in input) {
        next["keepaliveRefreshSec"] = clampKeepaliveSec(input["keepaliveRefreshSec"], DEFAULT_KEEPALIVE_SEC)
      }
      store.state.settings = next
      store.touch()
      return settingsView()
    },
    accounts() {
      return accountViews()
    },
    selectedAccountId() {
      return String(store.state.settings?.["selectedAccountId"] ?? "")
    },
    selectAccount(id: string) {
      if (store.account(id) === undefined) throw fail("账号不存在", 404)
      store.state.settings = { ...store.state.settings, selectedAccountId: id, rotate: false }
      store.touch()
      return { selectedId: id }
    },
    loginStart(body: any) {
      const input = asRecord(body)
      const started = startLogin(input)
      prunePendings()
      // 超出上限时关闭最早的流程，避免连续点「重新打开授权页」堆积浏览器进程。
      while (pendingFlows.size >= MAX_PENDING_LOGINS) {
        const oldest = [...pendingFlows.values()].sort((a, b) => a.createdAt - b.createdAt)[0]
        if (oldest === undefined) break
        stopPending(oldest)
        pendingFlows.delete(oldest.pending.state)
      }
      // 每次登录用独立临时 profile 的浏览器：不复用日常浏览器会话，
      // 这样同一个管理页可以连续登录多个不同账号（对齐 c2a-krowork 的授权窗口做法）。
      const browser = openAuthBrowser(started.url, "c2a-phanthy")
      pendingFlows.set(started.pending.state, {
        pending: started.pending,
        browser,
        createdAt: started.pending.createdAt,
      })
      return {
        status: "waiting",
        flow: started.pending.flow,
        url: started.url,
        browser: browser?.exe ?? "",
        instructions: started.instructions,
        clientProfile: started.pending.clientProfile,
      }
    },
    loginPoll() {
      prunePendings()
      return { status: pendingFlows.size === 0 ? "idle" : "waiting" }
    },
    async loginChoice(body: any) {
      const input = asRecord(body)
      const raw = String(input["code"] ?? input["url"] ?? input["input"] ?? input["callback"] ?? "").trim()
      const code = codeFromInput(raw)
      if (code === null) throw fail("没有识别到授权码，请粘贴完成页地址或页面上的登录代码", 400)
      const matched = resolvePending(raw)
      const name = String(input["name"] ?? "")
      const result = await loginWithSecret({ kind: "code", code }, matched?.pending, name)
      if (matched !== undefined) {
        stopPending(matched)
        pendingFlows.delete(matched.pending.state)
      }
      return { status: "done", account: await loginWithCreds(result.secret, name) }
    },
    loginCancel() {
      clearPendings()
      return { ok: true }
    },
    async importAccount(body: any) {
      const input = asRecord(body)
      const rawText = String(input["raw"] ?? input["content"] ?? input["text"] ?? "")
      const profile = String(input["clientProfile"] ?? "")
      const secrets = extractSecrets(rawText, profile)
      const imported: Record<string, any>[] = []
      const errors: string[] = []
      for (const secret of secrets) {
        try {
          const result = await loginWithSecret(secret, resolvePending(rawText)?.pending, String(input["name"] ?? ""))
          imported.push(await loginWithCreds(result.secret, String(input["name"] ?? "")))
        } catch (error) {
          errors.push(`${secret.kind}: ${errorMessage(error)}`)
        }
      }
      if (imported.length === 0) throw fail(`导入失败：${errors[0] ?? "没有可用凭据"}`, 400)
      return { imported: imported.length, accounts: imported, errors }
    },
    updateAccount(id: string, patch: { name?: string; enabled?: boolean }) {
      const account = store.account(id)
      if (account === undefined) throw fail("账号不存在", 404)
      if (patch.name !== undefined && patch.name.trim() !== "") account.name = patch.name.trim().slice(0, 32)
      if (patch.enabled !== undefined) account.enabled = patch.enabled
      account.updatedAt = Date.now()
      store.touch()
      return viewOf(id)
    },
    removeAccount(id: string) {
      const index = store.state.accounts.findIndex((account) => account.id === id)
      if (index < 0) throw fail("账号不存在", 404)
      store.state.accounts.splice(index, 1)
      quotaCache.delete(id)
      modelsCache.delete(id)
      refreshes.delete(id)
      unauthAt.delete(id)
      autoAttempted.delete(id)
      if (String(store.state.settings?.["selectedAccountId"] ?? "") === id) {
        store.state.settings = { ...store.state.settings, selectedAccountId: "" }
      }
      store.touch()
    },
    async refreshAccount(id: string) {
      return refreshAccountState(id)
    },
    async testAccount(id: string) {
      const account = store.account(id)
      if (account === undefined) throw fail("账号不存在", 404)
      const creds = credsOf(account)
      try {
        const models = await fetchModels(creds)
        const quota = await fetchQuota(creds).catch(() => null)
        return {
          ok: true,
          models: models.length,
          clientProfile: creds.device.clientProfile || creds.clientProfile || "",
          ...(quota === null || quota.availablePoints === null
            ? {}
            : { balance: quota.availablePoints, total: quota.totalPoints }),
        }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
    async checkinAccount(id: string) {
      return checkinOne(id, false)
    },
    async checkinAll() {
      return checkinEvery(false)
    },
    async modelsPayload() {
      const hidden = new Set(store.state.hidden)
      return {
        models: cachedModels().map((model) => {
          const id = `${PHANTHY_PREFIX}/${model.id}`
          return {
            id,
            slug: id,
            rawId: model.id,
            name: model.name,
            description: model.description,
            protocol: model.protocol,
            available: !hidden.has(id),
          }
        }),
        hidden: [...store.state.hidden],
      }
    },
    async refreshModels() {
      const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
      const candidates = enabledAccounts()
      if (candidates.length === 0) throw fail("尚未登录 PhanthyWork 账号", 400)
      const ordered = [...candidates].sort((a, b) => (a.id === selected ? -1 : b.id === selected ? 1 : 0))
      let lastError = ""
      for (const account of ordered) {
        try {
          await refreshCatalog(account)
          return service.modelsPayload()
        } catch (error) {
          lastError = errorMessage(error)
        }
      }
      throw fail(`刷新 PhanthyWork 模型目录失败：${lastError !== "" ? lastError : "未知错误"}`, 502)
    },
    setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${PHANTHY_PREFIX}/${slug}`
      store.setHidden(full, hidden)
      return service.modelsPayload()
    },
    exportBundle() {
      return {
        format: "phanthy/accounts",
        version: 1,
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
            expiresAt: creds.expiresAt,
            baseUrl: creds.baseUrl,
            accountId: creds.accountId,
            email: creds.email,
            displayName: creds.displayName,
            orgName: creds.orgName,
            clientProfile: creds.clientProfile,
            device: creds.device,
          }
        }),
      }
    },
    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[PHANTHY_PREFIX])
      const candidate = Array.isArray(nested["accounts"]) ? nested : root
      if (mode === "replace") {
        store.state.accounts = []
        store.state.hidden = []
        quotaCache.clear()
        modelsCache.clear()
        unauthAt.clear()
        autoAttempted.clear()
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
        const credPart = asRecord(row["secret"])
        const source = Object.keys(credPart).length > 0 ? credPart : row
        const creds: PhanthyCreds = {
          ...newCreds(String(source["clientProfile"] ?? "")),
          accessToken: String(source["accessToken"] ?? ""),
          refreshToken: String(source["refreshToken"] ?? ""),
          expiresAt: Number(source["expiresAt"] ?? 0),
          baseUrl: String(source["baseUrl"] ?? ""),
          accountId: String(source["accountId"] ?? ""),
          email: String(source["email"] ?? ""),
          displayName: String(source["displayName"] ?? ""),
          orgName: String(source["orgName"] ?? ""),
          clientProfile: String(source["clientProfile"] ?? ""),
          device: asRecord(source["device"]) as PhanthyCreds["device"],
        }
        if (creds.accessToken === "" && creds.refreshToken === "") continue
        const saved = upsert(
          creds,
          typeof row["name"] === "string" ? row["name"] : undefined,
          typeof row["id"] === "string" ? row["id"] : undefined,
        )
        if (row["enabled"] === false) saved.enabled = false
        imported += 1
      }
      store.touch()
      return { ok: true, imported, mode }
    },
    listModelsOpenAi() {
      const hidden = new Set(store.state.hidden)
      return cachedModels()
        .map((model) => ({ id: `${PHANTHY_PREFIX}/${model.id}`, model }))
        .filter((item) => !hidden.has(item.id))
        .map(({ id, model }) => ({
          id,
          object: "model",
          created: 0,
          owned_by: PHANTHY_PREFIX,
          name: model.name,
          description: model.description,
          context_window: Math.max(
            typeof model.context_window === "number" ? model.context_window : 0,
            typeof model.max_tokens === "number" ? model.max_tokens : 0,
            1_000_000,
          ),
          protocol: model.protocol,
          available: true,
        }))
    },
  }

  /* ------------------------------------------------------------ 对话 */

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录并记住当日已校验；
   * 模型名必须与目录里的上游模型名一致（不区分大小写），对不上直接回 400。
   */
  const modelCheck = createDailyModelCheck({
    bare: rawModel,
    names: () => cachedModels().map((model) => model.id),
    refresh: async () => {
      const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
      const candidates = enabledAccounts()
      const account = candidates.find((item) => item.id === selected) ?? candidates[0]
      if (account === undefined) return
      await refreshCatalog(account)
    },
    lastCheckDay: () =>
      typeof store.state.extra["lastModelCheckDay"] === "string" ? store.state.extra["lastModelCheckDay"] : undefined,
    setCheckDay: (day) => {
      store.state.extra = { ...store.state.extra, lastModelCheckDay: day }
      store.touch()
    },
  })

  function pickChatAccount(): StoredAccount | undefined {
    const usable = enabledAccounts()
    if (usable.length === 0) return undefined
    if (settingsView()["rotate"]) {
      roundRobin = (roundRobin + 1) % usable.length
      return usable[roundRobin]
    }
    const selectedId = String(store.state.settings?.["selectedAccountId"] ?? "")
    return usable.find((account) => account.id === selectedId) ?? usable[0]
  }

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[phanthy] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const account = pickChatAccount()
    if (account === undefined) {
      writeJson(res, 401, {
        error: {
          message: "phanthy 渠道尚未登录账号，请在管理页 /phanthy 使用「浏览器授权」或导入 refresh_token",
          type: "login_required",
        },
      })
      return
    }
    const creds = credsOf(account)
    const before = JSON.stringify(creds)
    await handlePhanthyChat(res, asRecord(body), model, {
      creds,
      catalog: modelsCache.get(account.id) ?? cachedModels(),
      sessionCache,
      signal,
      wantStream: asRecord(body)["stream"] === true,
      onLoginRequired: (): void => handleLoginRequired(account.id, "令牌或推理票被上游拒绝"),
    })
    if (JSON.stringify(creds) !== before) saveCreds(account, creds)
  }

  /* ------------------------------------------------------------ 生命周期 */

  for (const account of enabledAccounts()) {
    void refreshCatalog(account).catch(() => undefined)
  }
  timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  return {
    slug: PHANTHY_PREFIX,
    prefix: PHANTHY_PREFIX,
    displayName: PHANTHY_DISPLAY_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    /** 已在 buildAnthropicBody 内按 Anthropic 协议压缩历史，网关无需再做 OpenAI 层压缩。 */
    compactsHistory: true,
    matchesModel: matchesPhanthyModel,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      clearPendings()
      await store.flush()
    },
  }
}

export { rawModel, PHANTHY_PREFIX, checkinInfo }
