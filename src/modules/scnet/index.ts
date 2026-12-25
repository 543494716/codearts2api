/**
 * SCNet（超算互联网）自包含平行渠道（前缀 `scnet/`）。
 *
 * - 登录：账号密码（RSA 加密）/ 短信验证码 / 桌面令牌 / API Key；
 * - 账号池：加密落盘、轮换或指定当前、多账号；
 * - 模型目录：`/models` 拉取，统一暴露为 `scnet/<模型>`；
 * - 额度：按模型聚合套餐（剩余/总量/到期）；
 * - 签到：clientActivity 领券 + 设备券，支持每日自动；
 * - 对话：`/v1/chat/completions` 直连 SCNet，SSE 或非流式。
 */
import type { ServerResponse } from "node:http"

import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { errorMessage, fail, maskSecret, writeJson } from "../parallel-kit/http.ts"
import { beijingDay, randomId } from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { handleScnetChat, matchesScnetModel, rawModel } from "./chat.ts"
import {
  checkinMessage,
  checkedInToday,
  checkinUnsupported,
  fallbackModels,
  fetchModels,
  fetchQuota,
  markCheckedIn,
  runCheckin,
  type ScnetModel,
  type ScnetQuota,
} from "./features.ts"
import { SCNET_DISPLAY_NAME, SCNET_PREFIX, newCreds, tail, type ScnetCreds } from "./protocol.ts"
import {
  apiKeyLogin,
  desktopLogin,
  displayName,
  extractSecrets,
  hasSession,
  loginKindLabel,
  passwordLogin,
  refreshSession,
  sendSmsCode,
  smsLogin,
} from "./session.ts"

const MAX_ACCOUNTS = 20
const DEFAULT_CHECKIN_HOUR = 9
/** 短信待验证会话有效期。 */
const SMS_TTL_MS = 10 * 60 * 1000
/** 会话失效提示的节流窗口，避免每个请求都改写账号状态。 */
const UNAUTH_COOLDOWN_MS = 15 * 60 * 1000

interface PendingSms {
  id: string
  phone: string
  cookies: Record<string, string>
  expiresAt: number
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

export async function createScnet(options: { dataDir: string }): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir, {
    settings: { rotate: false, autoCheckin: false, checkinHour: DEFAULT_CHECKIN_HOUR, selectedAccountId: "" },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["SCNET_SECRET_KEY"], "SCNET_SECRET_KEY")

  const quotaCache = new Map<string, ScnetQuota>()
  const modelsCache = new Map<string, ScnetModel[]>()
  const refreshes = new Map<string, Promise<unknown>>()
  const unauthAt = new Map<string, number>()
  const autoAttempted = new Map<string, string>()
  /** 待验证短信会话（进程内，10 分钟过期）。 */
  const smsPending = new Map<string, PendingSms>()

  let roundRobin = 0
  let timer: NodeJS.Timeout | undefined
  let maintaining = false

  const aadOf = (id: string): string => `scnet:${id}`

  function credsOf(account: StoredAccount): ScnetCreds {
    const raw = openJson<ScnetCreds>(account.credsEnc, aadOf(account.id), key)
    if (raw === undefined) return newCreds("key")
    // 老数据缺字段时补齐，避免读出来 undefined 打穿下游。
    return { ...newCreds(raw.loginKind ?? "key"), ...raw, redeemed: { ...raw.redeemed } }
  }

  function saveCreds(account: StoredAccount, creds: ScnetCreds): void {
    account.credsEnc = seal(JSON.stringify(creds), aadOf(account.id), key)
    account.meta = {
      ...account.meta,
      mask: maskSecret(creds.apiKey || creds.userName || creds.username || ""),
      loginKind: creds.loginKind,
    }
    store.touch()
  }

  function settingsView(): Record<string, any> {
    const settings = store.state.settings
    return {
      rotate: bool(settings["rotate"], false),
      autoCheckin: bool(settings["autoCheckin"], false),
      checkinHour: clampHour(settings["checkinHour"], DEFAULT_CHECKIN_HOUR),
    }
  }

  function accountView(account: StoredAccount): Record<string, any> {
    const creds = credsOf(account)
    const status = account.status ?? {}
    const quota = quotaCache.get(account.id)
    const identity = creds.userName || creds.username || (creds.apiKey !== "" ? `sk-…${tail(creds.apiKey)}` : "")
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      maskedAccount: maskSecret(creds.apiKey || creds.userName || creds.username || ""),
      account: identity,
      userId: creds.userId,
      loginKind: creds.loginKind,
      loginKindLabel: loginKindLabel(creds.loginKind),
      checkinSupported: hasSession(creds),
      apiKeyMasked: creds.apiKey !== "" ? maskSecret(creds.apiKey) : "",
      deviceSerial: creds.deviceSerial || "(本机自动)",
      remembered: (creds.password ?? "") !== "",
      balance: quota === undefined || !quota.available ? null : { remaining: quota.totalLeft, total: quota.totalLimit },
      plans: quota?.plans ?? [],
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
    return store.state.accounts.filter((account) => account.enabled && credsOf(account).apiKey !== "")
  }

  function cachedModels(): ScnetModel[] {
    const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
    const preferred = modelsCache.get(selected) ?? [...modelsCache.values()][0]
    return preferred ?? fallbackModels()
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

  function identityOf(creds: ScnetCreds): string {
    return creds.userId || creds.userName || creds.username || creds.apiKey
  }

  function upsert(creds: ScnetCreds, name?: string, rowId?: string): StoredAccount {
    const identity = identityOf(creds)
    const existing =
      store.state.accounts.find((account) => rowId !== undefined && account.id === rowId) ??
      store.state.accounts.find((account) => {
        const current = identityOf(credsOf(account))
        return identity !== "" && current !== "" && identity === current
      })
    if (existing !== undefined) {
      const current = credsOf(existing)
      // 合并：新值优先，但保留旧的设备券已领记录与设备序列号。
      saveCreds(existing, {
        ...creds,
        deviceSerial: creds.deviceSerial !== "" ? creds.deviceSerial : current.deviceSerial,
        redeemed: { ...current.redeemed, ...creds.redeemed },
        lastCheckinDay: current.lastCheckinDay,
        password: creds.password ?? current.password,
        username: creds.username ?? current.username,
      })
      if (name !== undefined && name.trim() !== "") existing.name = name.trim().slice(0, 32)
      existing.enabled = true
      existing.updatedAt = Date.now()
      existing.status = { ...existing.status, error: "" }
      store.touch()
      return existing
    }
    if (store.state.accounts.length >= MAX_ACCOUNTS) throw fail(`最多支持 ${MAX_ACCOUNTS} 个 SCNet 账号`, 400)
    const id = randomId("sc")
    const createdAt = Date.now()
    const account: StoredAccount = {
      id,
      name: (name ?? "").trim() !== "" ? (name ?? "").trim().slice(0, 32) : displayName(creds),
      enabled: true,
      credsEnc: seal(JSON.stringify(creds), aadOf(id), key),
      meta: { mask: maskSecret(creds.apiKey || creds.userName || ""), loginKind: creds.loginKind },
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

  /** 会话失效时按序续期：刷新令牌 → 密码重登；成功后就地更新凭据。 */
  async function ensureSession(account: StoredAccount): Promise<ScnetCreds> {
    const creds = credsOf(account)
    if (!hasSession(creds)) return creds
    const ok = await refreshSession(creds)
    if (!ok) throw fail("SCNet 会话已失效，请重新登录", 401)
    saveCreds(account, creds)
    return creds
  }

  async function refreshQuota(account: StoredAccount): Promise<ScnetQuota> {
    const creds = await ensureSession(account)
    const quota = await fetchQuota(creds)
    quotaCache.set(account.id, quota)
    account.status = {
      ...account.status,
      lastCheckedAt: Date.now(),
      ...(quota.available ? { balance: quota.totalLeft, error: "" } : {}),
    }
    account.updatedAt = Date.now()
    store.touch()
    return quota
  }

  async function refreshCatalog(account: StoredAccount): Promise<ScnetModel[]> {
    const creds = credsOf(account)
    if (creds.apiKey === "") throw fail("账号尚未登录 SCNet", 401)
    const models = await fetchModels(creds)
    modelsCache.set(account.id, models)
    account.updatedAt = Date.now()
    store.touch()
    return models
  }

  /** 单账号刷新并发去重：同一账号同时只跑一次。 */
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
      const creds = credsOf(account)
      await refreshCatalog(account).catch(() => undefined)
      await refreshQuota(account).catch((error: unknown) => {
        if (errorMessage(error).includes("会话已失效")) handleLoginRequired(id, errorMessage(error))
      })
      if (hasSession(creds) && !checkedInToday(creds)) {
        void performCheckin(account, "auto").catch(() => undefined)
      }
      return viewOf(id) ?? {}
    })
  }

  /* ------------------------------------------------------------ 签到 */

  function logCheckin(
    account: StoredAccount,
    mode: "manual" | "auto",
    state: "done" | "skipped" | "unavailable" | "error",
    message: string,
  ): void {
    appendParallelCheckin({
      channel: SCNET_PREFIX,
      channelName: SCNET_DISPLAY_NAME,
      accountId: account.id,
      accountName: account.name,
      mode,
      state,
      message,
      points: null,
    })
  }

  async function performCheckin(account: StoredAccount, mode: "manual" | "auto"): Promise<Record<string, any>> {
    const day = beijingDay()
    const creds = credsOf(account)
    const unsupported = checkinUnsupported(creds)
    if (unsupported !== "") {
      const record = { day, state: "unavailable", message: unsupported, at: Date.now() }
      account.status = { ...account.status, checkin: record }
      store.touch()
      logCheckin(account, mode, "unavailable", unsupported)
      return record
    }
    try {
      const outcome = await runCheckin(creds)
      const summary = checkinMessage(outcome)
      markCheckedIn(creds)
      saveCreds(account, creds)
      const record = { day, state: summary.state, message: summary.message, at: Date.now(), detail: outcome }
      account.status = { ...account.status, checkin: record, error: "" }
      account.updatedAt = Date.now()
      store.touch()
      logCheckin(account, mode, summary.state, summary.message)
      return record
    } catch (error) {
      const message = errorMessage(error)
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
      if (creds.apiKey === "" && creds.accessToken === "") continue
      if (automatic) {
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

  async function maintain(): Promise<void> {
    if (maintaining) return
    maintaining = true
    try {
      if (!bool(store.state.settings?.["autoCheckin"], false)) return
      // 北京时间的小时数（UTC+8 无夏令时，直接偏移后取 UTC 小时）。
      const hour = new Date(Date.now() + 8 * 3600_000).getUTCHours()
      if (hour < settingsView().checkinHour) return
      await checkinEvery(true)
    } catch {
      /* 后台任务失败不影响主流程 */
    } finally {
      maintaining = false
    }
  }

  /* ------------------------------------------------------------ 登录 */

  function rememberPendingSms(pending: PendingSms): void {
    const now = Date.now()
    for (const [id, item] of smsPending) {
      if (item.expiresAt <= now) smsPending.delete(id)
    }
    smsPending.set(pending.id, pending)
  }

  async function loginWithCreds(creds: ScnetCreds, name?: string): Promise<Record<string, any>> {
    const account = upsert(creds, name)
    await refreshCatalog(account).catch(() => undefined)
    void refreshQuota(account).catch(() => undefined)
    void performCheckin(account, "auto").catch(() => undefined)
    return viewOf(account.id) ?? {}
  }

  /* ------------------------------------------------------------ 服务 */

  const service: ParallelService = {
    slug: SCNET_PREFIX,
    prefix: SCNET_PREFIX,
    displayName: SCNET_DISPLAY_NAME,
    system() {
      const logged = store.state.accounts.filter((account) => credsOf(account).apiKey !== "").length
      return {
        slug: SCNET_PREFIX,
        prefix: SCNET_PREFIX,
        displayName: SCNET_DISPLAY_NAME,
        accounts: logged,
        models: cachedModels().length,
        connected: logged > 0,
        bridge: false,
        supportsCheckin: true,
        supportsSmsLogin: true,
        loginMethods: ["password", "sms", "key"],
        modelPrefixes: [`${SCNET_PREFIX}/`],
        error: logged === 0 ? "尚未登录 SCNet 账号，请使用「账号密码 / 短信验证码 / API Key」登录" : "",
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
    async loginStart(body: any) {
      const input = asRecord(body)
      const kind = String(input["kind"] ?? input["method"] ?? "password")
      const serial = typeof input["deviceSerial"] === "string" ? input["deviceSerial"] : ""
      const nickname = typeof input["name"] === "string" ? input["name"] : undefined
      if (kind === "key" || kind === "apikey") {
        const creds = await apiKeyLogin(String(input["apiKey"] ?? input["key"] ?? ""), serial)
        return { status: "done", account: await loginWithCreds(creds, nickname) }
      }
      if (kind === "desktop" || kind === "token") {
        const creds = await desktopLogin(String(input["token"] ?? input["accessToken"] ?? ""), serial)
        return { status: "done", account: await loginWithCreds(creds, nickname) }
      }
      if (kind === "sms") throw fail("短信登录请先发送验证码，再提交验证码", 400)
      const creds = await passwordLogin({
        username: String(input["username"] ?? input["account"] ?? ""),
        password: String(input["password"] ?? ""),
        remember: bool(input["remember"], false),
        deviceSerial: serial,
      })
      return { status: "done", account: await loginWithCreds(creds, nickname) }
    },
    loginPoll() {
      return { status: "idle" }
    },
    async loginSmsSend(body: any) {
      const input = asRecord(body)
      const sent = await sendSmsCode(String(input["phone"] ?? input["phoneNum"] ?? ""))
      const pending: PendingSms = {
        id: randomId("sms"),
        phone: sent.phone,
        cookies: sent.cookies,
        expiresAt: Date.now() + SMS_TTL_MS,
      }
      rememberPendingSms(pending)
      return { ok: true, smsId: pending.id, phone: pending.phone, expiresAt: pending.expiresAt }
    },
    async loginSmsVerify(body: any) {
      const input = asRecord(body)
      const code = String(input["code"] ?? input["messageCode"] ?? "").trim()
      const smsId = String(input["smsId"] ?? "").trim()
      const phone = String(input["phone"] ?? "").trim()
      const now = Date.now()
      const pending =
        smsId !== ""
          ? smsPending.get(smsId)
          : [...smsPending.values()].find((item) => item.phone === phone && item.expiresAt > now)
      if (pending === undefined) throw fail("验证码会话不存在，请重新发送验证码", 400)
      if (pending.expiresAt <= now) {
        smsPending.delete(pending.id)
        throw fail("验证码已过期，请重新发送", 400)
      }
      const creds = await smsLogin({
        phone: pending.phone,
        code,
        cookies: pending.cookies,
        deviceSerial: typeof input["deviceSerial"] === "string" ? input["deviceSerial"] : "",
      })
      smsPending.delete(pending.id)
      return {
        status: "done",
        account: await loginWithCreds(creds, typeof input["name"] === "string" ? input["name"] : undefined),
      }
    },
    loginCancel() {
      smsPending.clear()
      return { ok: true }
    },
    async importAccount(body: any) {
      const input = asRecord(body)
      const rawText = String(input["raw"] ?? input["content"] ?? input["text"] ?? "")
      const fileName = String(input["fileName"] ?? input["name"] ?? "手动导入")
      const secrets = extractSecrets(fileName, rawText)
      const imported: Record<string, any>[] = []
      const errors: string[] = []
      for (const secret of secrets) {
        try {
          if (secret.kind === "key" && secret.apiKey !== undefined) {
            imported.push(await loginWithCreds(await apiKeyLogin(secret.apiKey)))
          } else if (secret.kind === "desktop" && secret.token !== undefined) {
            imported.push(await loginWithCreds(await desktopLogin(secret.token)))
          } else if (secret.kind === "password" && secret.username !== undefined && secret.password !== undefined) {
            imported.push(
              await loginWithCreds(
                await passwordLogin({
                  username: secret.username,
                  password: secret.password,
                  remember: bool(input["remember"], false),
                }),
              ),
            )
          } else {
            errors.push("未识别的凭据类型")
          }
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
          loginKind: loginKindLabel(creds.loginKind),
          ...(quota === null || !quota.available ? {} : { balance: quota.totalLeft, total: quota.totalLimit }),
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
          const id = `${SCNET_PREFIX}/${model.id}`
          return {
            id,
            slug: id,
            rawId: model.id,
            name: model.name,
            contextWindow: model.contextLength,
            maxTokens: 0,
            reasoning: model.supportsReasoning,
            images: model.supportsImages,
            toolCall: model.supportsToolCall,
            available: !hidden.has(id),
          }
        }),
        hidden: [...store.state.hidden],
      }
    },
    async refreshModels() {
      const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
      const candidates = enabledAccounts()
      if (candidates.length === 0) throw fail("尚未登录 SCNet 账号", 400)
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
      throw fail(`刷新 SCNet 模型目录失败：${lastError !== "" ? lastError : "未知错误"}`, 502)
    },
    setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${SCNET_PREFIX}/${slug}`
      store.setHidden(full, hidden)
      return service.modelsPayload()
    },
    exportBundle() {
      return {
        format: "scnet/accounts",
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
            loginKind: creds.loginKind,
            accessToken: creds.accessToken,
            cookies: creds.cookies,
            apiKey: creds.apiKey,
            accountId: creds.accountId,
            groupId: creds.groupId,
            userId: creds.userId,
            userName: creds.userName,
            deviceSerial: creds.deviceSerial,
            redeemed: creds.redeemed,
            lastCheckinDay: creds.lastCheckinDay,
            ...(creds.username === undefined ? {} : { username: creds.username }),
            ...(creds.password === undefined ? {} : { password: creds.password }),
          }
        }),
      }
    },
    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[SCNET_PREFIX])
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
        const merged = new Set([...store.state.hidden, ...candidate["hidden"].map(String)])
        store.state.hidden = [...merged]
      }
      const incoming = Array.isArray(candidate["accounts"]) ? candidate["accounts"] : []
      let imported = 0
      for (const item of incoming) {
        if (store.state.accounts.length >= MAX_ACCOUNTS) break
        const row = asRecord(item)
        const kind = String(row["loginKind"] ?? "")
        const loginKind: ScnetCreds["loginKind"] =
          kind === "password" || kind === "sms" || kind === "desktop" || kind === "key"
            ? kind
            : String(row["apiKey"] ?? "") !== "" && String(row["accessToken"] ?? "") === ""
              ? "key"
              : "desktop"
        const creds: ScnetCreds = {
          ...newCreds(loginKind),
          accessToken: String(row["accessToken"] ?? ""),
          cookies: asRecord(row["cookies"]) as Record<string, string>,
          apiKey: String(row["apiKey"] ?? ""),
          accountId: String(row["accountId"] ?? ""),
          groupId: String(row["groupId"] ?? ""),
          userId: String(row["userId"] ?? ""),
          userName: String(row["userName"] ?? ""),
          deviceSerial: String(row["deviceSerial"] ?? ""),
          redeemed: asRecord(row["redeemed"]) as Record<string, boolean>,
          lastCheckinDay: String(row["lastCheckinDay"] ?? ""),
        }
        if (typeof row["username"] === "string") creds.username = row["username"]
        if (typeof row["password"] === "string") creds.password = row["password"]
        if (creds.apiKey === "" && creds.accessToken === "") continue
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
        .map((model) => ({ id: `${SCNET_PREFIX}/${model.id}`, model }))
        .filter((item) => !hidden.has(item.id))
        .map(({ id, model }) => ({
          id,
          object: "model",
          created: 0,
          owned_by: SCNET_PREFIX,
          name: model.name,
          ...(model.contextLength > 0 ? { context_window: model.contextLength } : {}),
          input: model.supportsImages ? ["text", "image"] : ["text"],
          supports_tools: model.supportsToolCall,
          supports_reasoning: model.supportsReasoning,
          available: true,
        }))
    },
  }

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录并记住当日已校验；
   * 模型名必须与目录里的上游模型名一致（不区分大小写），对不上直接回 400。
   * 只用真实拉取到的缓存（不含兜底静态列表），避免用兜底目录误判新模型。
   */
  function fetchedCatalog(): ScnetModel[] {
    const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
    return modelsCache.get(selected) ?? [...modelsCache.values()][0] ?? []
  }

  const modelCheck = createDailyModelCheck({
    bare: rawModel,
    names: () => fetchedCatalog().map((model) => model.id),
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

  /* ------------------------------------------------------------ 对话 */

  /** 轮换或指定当前：优先指定账号，其次轮换，最后退到第一个可用账号。 */
  function pickChatAccount(): StoredAccount | undefined {
    const usable = enabledAccounts()
    if (usable.length === 0) return undefined
    const settings = settingsView()
    if (settings["rotate"]) {
      roundRobin = (roundRobin + 1) % usable.length
      return usable[roundRobin]
    }
    const selectedId = String(store.state.settings?.["selectedAccountId"] ?? "")
    return usable.find((account) => account.id === selectedId) ?? usable[0]
  }

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[scnet] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const account = pickChatAccount()
    if (account === undefined) {
      writeJson(res, 401, {
        error: {
          message: "scnet 渠道尚未登录账号，请在管理页 /scnet 使用「账号密码 / 短信验证码 / API Key」登录",
          type: "login_required",
        },
      })
      return
    }
    await handleScnetChat(res, asRecord(body), model, {
      creds: credsOf(account),
      signal,
      wantStream: asRecord(body)["stream"] === true,
      onLoginRequired: (): void => handleLoginRequired(account.id, "API Key 被上游拒绝"),
    })
  }

  /* ------------------------------------------------------------ 生命周期 */

  // 启动时后台拉一次模型目录，失败静默（等用户主动刷新）。
  for (const account of enabledAccounts()) {
    void refreshCatalog(account).catch(() => undefined)
  }
  timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  return {
    slug: SCNET_PREFIX,
    prefix: SCNET_PREFIX,
    displayName: SCNET_DISPLAY_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    matchesModel: matchesScnetModel,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      smsPending.clear()
      await store.flush()
    },
  }
}

export { rawModel, SCNET_PREFIX }
