/**
 * TeleAgent 自包含平行渠道（前缀 `teleagent/`，兼容 `teleagnet/` 别名）。
 *
 * 不依赖 Agent2API 或本机 TeleAgent.exe：
 * - 账号密码登录（RSA + 滑块 → operationToken JWT），参考 teleagent-ctyun-main；
 * - 每日自动签到 / 手动签到、积分查询、实例保活与自愈，参考 teleagent-ctyun-main；
 * - 对话走云端 sapi `/api/v1/chat/completions`（两步 HMAC `superagent-auth-v1`），
 *   参考 teleagent-agent2api 插件与 shixiangkuangmo/teleagent。
 */
import type { ServerResponse } from "node:http"

import { appendParallelCheckin, beijingDayKey, type ParallelCheckinState } from "../parallel-kit/checkin-log.ts"
import { errorMessage, fail, writeJson } from "../parallel-kit/http.ts"
import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import { loadOrCreateSecretKey, openJson, seal, type SecretBox } from "../parallel-kit/crypto.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { CloudApi, INSTANCE_STATUS_TEXT, dailyLoginCompleted } from "./cloud.ts"
import { handleTeleagentChat } from "./chat.ts"
import { TeleagentLogin, type LoginLog } from "./login.ts"
import {
  BUILTIN_GATEWAY_KEY,
  CLIENT_VERSION,
  CONTEXT_WINDOW,
  DEFAULT_MODEL,
  MODELS,
  canonicalModel,
  cleanToken,
  deviceForSecret,
  isKnownModel,
  looksBanned,
  maskAccount,
  normalizeToken,
  tokenExpiresAt,
} from "./protocol.ts"

export const TELEAGENT_PREFIX = "teleagent"
export const TELEAGENT_ALIASES = ["teleagnet"] as const

const DEFAULT_AUTO_CHECKIN = true
const DEFAULT_CHECKIN_HOUR = 8
/**
 * 云实例保活默认关闭：它要调用 create/start/refresh/heartbeat/connectTicket 一整套
 * 桌面端实例接口，是本渠道最容易被上游风控的操作；只用 `/v1` 时无需开启，
 * 需要维持在线时长/积分的用户可在设置里手动打开。
 */
const DEFAULT_KEEPALIVE_ENABLED = false
const DEFAULT_KEEPALIVE_REFRESH_SEC = 1800
const DEFAULT_AUTO_RELOGIN = true
const DEFAULT_RELOGIN_DAYS = 7
/** 自动重登指数退避：首次 1 分钟，逐次翻倍，60 分钟封顶。 */
const RELOGIN_BASE_MS = 60_000
const RELOGIN_MAX_MS = 60 * 60_000
/** operationToken 剩余不足该时长时，在出网前主动调用 token-refresh 换新。 */
const TOKEN_REFRESH_AHEAD_MS = 10 * 60 * 1000
const MAX_ACCOUNTS = 20

interface TeleagentCreds {
  token: string
  account: string
  password?: string
  deviceId?: string
  installId?: string
  gatewayRelayKey?: string
  remember?: boolean
}

interface TeleagentState {
  settings: Record<string, any>
  hidden: string[]
  extra: Record<string, any>
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function num(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function bool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === "") return fallback
  return value === true || value === "true" || value === 1 || value === "1"
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 必填：仅允许当前工程文件夹落盘；state.json 与 secret.key 都放在 dataDir 下。 */
export async function createTeleagent(options: { dataDir: string }): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir)
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["TELEAGENT_SECRET_KEY"], "TELEAGENT_SECRET_KEY")
  const state = () => store.state as unknown as TeleagentState
  const log: LoginLog = {
    info: (tag, message) => console.log(`[teleagent:${tag}] ${message}`),
    warn: (tag, message) => console.warn(`[teleagent:${tag}] ${message}`),
    error: (tag, message) => console.error(`[teleagent:${tag}] ${message}`),
  }
  const loginClient = new TeleagentLogin(log)

  let keepaliveTimer: NodeJS.Timeout | undefined
  let checkinTimer: NodeJS.Timeout | undefined
  let loginGate: Promise<unknown> = Promise.resolve()
  let loginSeq = 0
  let activeLogin: {
    seq: number
    status: "idle" | "waiting" | "done" | "error"
    error?: string
    startedAt: number
  } | null = null
  /** 按账号记录自动重登失败次数与下次允许时间（指数退避，登录成功即清零）。 */
  const reloginBackoff = new Map<string, { count: number; nextAllowedAt: number }>()
  let relogging = new Set<string>()
  let roundRobin = 0
  let stopped = false
  const keepaliveInFlight = new Set<string>()
  const checkinInFlight = new Set<string>()
  const tokenRefreshInFlight = new Map<string, Promise<string>>()

  function aadOf(id: string): string {
    return `teleagent:${id}`
  }

  function credsOf(account: StoredAccount): TeleagentCreds {
    return openJson<TeleagentCreds>(account.credsEnc, aadOf(account.id), key) ?? { token: "", account: "" }
  }

  function saveCreds(account: StoredAccount, creds: TeleagentCreds): void {
    account.credsEnc = seal(JSON.stringify(creds), aadOf(account.id), key) as SecretBox
    store.touch()
  }

  function allAccounts(): StoredAccount[] {
    return store.state.accounts.filter((a) => a.enabled)
  }

  function settingsView(): Record<string, any> {
    const s = state().settings
    return {
      rotate: bool(s.rotate, false),
      autoCheckin: bool(s.autoCheckin, DEFAULT_AUTO_CHECKIN),
      checkinHour: clampInt(s.checkinHour, DEFAULT_CHECKIN_HOUR, 0, 23),
      keepaliveEnabled: bool(s.keepaliveEnabled, DEFAULT_KEEPALIVE_ENABLED),
      keepaliveRefreshSec: clampInt(s.keepaliveRefreshSec, DEFAULT_KEEPALIVE_REFRESH_SEC, 120, 7200),
      autoRelogin: bool(s.autoRelogin, DEFAULT_AUTO_RELOGIN),
      reloginDays: clampInt(s.reloginDays, DEFAULT_RELOGIN_DAYS, 1, 30),
      gatewayRelayKey: String(s.gatewayRelayKey ?? ""),
      reasoningDefault: String(s.reasoningDefault ?? ""),
      contextWindow: clampInt(s.contextWindow, CONTEXT_WINDOW, 100_000, 2_000_000),
    }
  }

  function accountViews(): any[] {
    return store.state.accounts.map((a) => {
      const creds = credsOf(a)
      const status = a.status ?? {}
      return {
        id: a.id,
        name: a.name,
        enabled: a.enabled,
        maskedAccount: maskAccount(creds.account || a.meta?.mask || ""),
        account: creds.account || "",
        expiresAt: tokenExpiresAt(creds.token),
        hasPassword: Boolean(creds.password && creds.remember),
        balance:
          status.balance !== undefined && status.balance !== null
            ? { remaining: status.balance, total: status.balance }
            : null,
        plan: status.plan ?? null,
        checkin: status.checkin ?? { day: "", state: "unknown", message: "" },
        keepalive: status.keepalive ?? null,
        error: status.error ?? "",
        lastCheckedAt: status.lastCheckedAt ?? 0,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      }
    })
  }

  function makeApi(account: StoredAccount, tokenOverride?: string): CloudApi {
    const creds = credsOf(account)
    const device = deviceForSecret({ ...creds, token: tokenOverride || creds.token }, creds.token)
    return new CloudApi({
      token: tokenOverride || creds.token,
      deviceId: device.deviceId,
      appVersion: String(account.meta?.appVersion || CLIENT_VERSION),
      onUnauthorized: (reason) => void handleUnauthorized(account.id, reason),
    })
  }

  /** 调用 token-refresh 换新 operationToken 并落盘；失败抛错由调用方回退。 */
  async function refreshAccountToken(account: StoredAccount): Promise<string> {
    const renewed = await makeApi(account).refreshAccessToken()
    const next = normalizeToken(renewed.accessToken)
    if (!next) throw new Error("续期响应缺少可用的 accessToken")
    saveCreds(account, { ...credsOf(account), token: next })
    account.status = { ...account.status, error: "" }
    log.info("Auth", `账号 ${account.name} operationToken 已提前续期`)
    return next
  }

  /**
   * 到期前主动续期：JWT 剩余不足 TOKEN_REFRESH_AHEAD_MS 时先换 token 再出网，
   * 避免 `/v1` 请求撞在过期点上只能靠事后重登兜底。同账号并发去重。
   * 解析不到 exp（无法判断有效期）时不刷新，保持原行为。
   */
  async function ensureFreshToken(account: StoredAccount): Promise<string> {
    const creds = credsOf(account)
    if (!creds.token) throw new Error("账号尚未登录")
    const expiresAt = tokenExpiresAt(creds.token)
    if (expiresAt === null || expiresAt - Date.now() > TOKEN_REFRESH_AHEAD_MS) return creds.token
    const inflight = tokenRefreshInFlight.get(account.id)
    if (inflight) return inflight
    const task = (async () => {
      try {
        return await refreshAccountToken(account)
      } finally {
        tokenRefreshInFlight.delete(account.id)
      }
    })()
    tokenRefreshInFlight.set(account.id, task)
    return task
  }

  /** 第 count 次失败后的等待时长：1/2/4/8/16/32 分钟，之后稳定 60 分钟。 */
  function reloginDelayMs(count: number): number {
    const step = Math.min(Math.max(count - 1, 0), 6)
    return Math.min(RELOGIN_MAX_MS, RELOGIN_BASE_MS * 2 ** step)
  }

  async function handleUnauthorized(id: string, reason: string): Promise<void> {
    // 上游封禁不是登录态问题：重登只会拿到同一账号的新 token，且会继续打登录接口加重风控。
    if (looksBanned(reason)) {
      const bannedAccount = store.account(id)
      if (bannedAccount) {
        bannedAccount.status = { ...bannedAccount.status, error: "账号已被上游封禁，已停止自动重登" }
        store.touch()
      }
      log.warn("Auth", `账号 ${bannedAccount?.name ?? id} 已被上游封禁，不再触发自动重登`)
      return
    }
    const now = Date.now()
    const backoff = reloginBackoff.get(id)
    if ((backoff && now < backoff.nextAllowedAt) || relogging.has(id)) return
    const settings = settingsView()
    if (!settings.autoRelogin) return
    const account = store.account(id)
    if (!account) return
    const creds = credsOf(account)
    if (!creds.password || !creds.account) {
      account.status = { ...account.status, error: `会话失效（${reason}），请重新登录` }
      store.touch()
      return
    }
    relogging.add(id)
    try {
      const result = await runLoginGate(() => loginClient.loginByPassword(creds.account, creds.password!))
      const next = credsOf(account)
      saveCreds(account, { ...next, token: normalizeToken(result.operationToken) })
      account.status = { ...account.status, error: "" }
      reloginBackoff.delete(id)
      log.info("Auth", `账号 ${account.name} 会话失效后自动重登成功`)
    } catch (error) {
      const count = (backoff?.count ?? 0) + 1
      const delay = reloginDelayMs(count)
      reloginBackoff.set(id, { count, nextAllowedAt: now + delay })
      account.status = {
        ...account.status,
        error: `自动重登失败：${errorMessage(error)}（下次重试约 ${Math.round(delay / 60_000)} 分钟后）`,
      }
      log.warn("Auth", `账号 ${account.name} 自动重登失败：${errorMessage(error)}，进入退避`)
    } finally {
      relogging.delete(id)
      store.touch()
    }
  }

  function runLoginGate<T>(fn: () => Promise<T>): Promise<T> {
    const run = loginGate.then(fn, fn)
    loginGate = run.catch(() => undefined)
    return run
  }

  function appendCheckin(
    account: StoredAccount,
    mode: "manual" | "auto",
    state: ParallelCheckinState,
    message: string,
    points: number | null = null,
  ): void {
    appendParallelCheckin({
      channel: TELEAGENT_PREFIX,
      channelName: "TeleAgent",
      accountId: account.id,
      accountName: account.name,
      mode,
      state,
      message,
      points,
    })
    account.status = {
      ...account.status,
      checkin: { day: beijingDayKey(), state, message, points },
    }
    store.touch()
  }

  /** 手动/自动签到：checkDayTask 查状态 → 未领则 checkTask?type=daily_login → 刷新余额。 */
  async function checkin(account: StoredAccount, mode: "manual" | "auto"): Promise<any> {
    const creds = credsOf(account)
    if (!creds.token) {
      const error = "账号尚未登录，请先登录"
      appendCheckin(account, mode, "error", error)
      return { ok: false, status: "error", message: error }
    }
    if (checkinInFlight.has(account.id)) return { ok: false, status: "busy", message: "签到进行中" }
    checkinInFlight.add(account.id)
    try {
      const api = makeApi(account)
      let completed = false
      try {
        const dt = await api.dayTaskRaw()
        completed = dailyLoginCompleted(dt)
      } catch (error) {
        log.warn("Checkin", `查询任务状态失败（${errorMessage(error)}），直接尝试领取`)
      }
      if (!completed) {
        try {
          const r = await api.claimDailyLogin()
          if (r && (r.code === 200 || r.code === 0 || r.success === true)) completed = true
        } catch (error) {
          log.warn("Checkin", `领取接口异常：${errorMessage(error)}`)
        }
      }
      if (!completed) {
        try {
          completed = dailyLoginCompleted(await api.dayTaskRaw())
        } catch {
          /* 复核失败保持未完成 */
        }
      }
      const status: ParallelCheckinState = completed ? "done" : "error"
      const message = completed ? "今日已签到" : "领取接口未确认成功"
      let balance = num(account.status?.balance, NaN)
      if (!Number.isFinite(balance)) balance = NaN
      try {
        const points = await api.fetchPoints()
        if (points.balance !== null) balance = points.balance
        account.status = {
          ...account.status,
          balance: points.balance ?? account.status?.balance,
          plan: points.plan ?? account.status?.plan,
          lastCheckedAt: Date.now(),
        }
      } catch {
        /* 余额刷新失败不影响签到结论 */
      }
      appendCheckin(account, mode, status, message, Number.isFinite(balance) ? balance : null)
      return { ok: completed, status, message, balance: Number.isFinite(balance) ? balance : null }
    } catch (error) {
      const message = errorMessage(error)
      appendCheckin(account, mode, "error", message)
      return { ok: false, status: "error", message }
    } finally {
      checkinInFlight.delete(account.id)
    }
  }

  /** 一轮实例保活：list → 自愈拉起 → refresh/heartbeat → connect 换票。 */
  async function keepaliveRound(account: StoredAccount): Promise<any> {
    const creds = credsOf(account)
    if (!creds.token) return { ok: false, error: "账号尚未登录" }
    if (keepaliveInFlight.has(account.id)) return { ok: false, error: "保活进行中" }
    keepaliveInFlight.add(account.id)
    try {
      try {
        await ensureFreshToken(account)
      } catch (error) {
        log.warn("Auth", `账号 ${account.name} token 提前续期失败：${errorMessage(error)}`)
      }
      const api = makeApi(account)
      let list = await api.listInstances()
      if (list.length === 0) {
        const created = await api.createInstance()
        const d = created?.data ?? {}
        if (d.id) list = [d]
        else {
          for (let i = 0; i < 6 && list.length === 0; i++) {
            await sleep(5000)
            list = await api.listInstances()
          }
        }
      }
      if (list.length === 0) throw new Error("账号名下没有实例，创建后仍未出现")
      let inst = list.find((x) => x.id === account.status?.keepalive?.instanceId) ?? list[0]
      if (inst.status !== 100 && inst.status !== 4) {
        for (let i = 0; i < 3; i++) {
          try {
            await api.startInstance(inst.id)
          } catch {
            /* 继续等待就绪 */
          }
          let ready = false
          for (let j = 0; j < 15 && !ready; j++) {
            await sleep(6000)
            const fresh = await api.listInstances()
            inst = fresh.find((x) => x.id === inst.id) ?? inst
            if (inst.status === 100 || inst.status === 4) ready = true
          }
          if (ready) break
        }
        if (inst.status !== 100 && inst.status !== 4) throw new Error(`实例拉起超时（状态 ${inst.status}）`)
      }
      try {
        await api.refreshInstance(inst.id)
      } catch {
        /* 心跳失败不阻断换票 */
      }
      try {
        await api.heartbeatInstance(inst.id)
      } catch {
        /* 心跳失败不阻断换票 */
      }
      let ticket = ""
      let lastErr = ""
      for (let i = 0; i < 3; i++) {
        try {
          ticket = await api.connectTicket(inst.id)
          break
        } catch (error) {
          lastErr = errorMessage(error)
          await sleep(4000)
        }
      }
      if (!ticket) throw new Error(`换票失败：${lastErr}`)
      const keepalive = {
        state: "online",
        instanceId: inst.id,
        instanceStatus: inst.status,
        instanceStatusText: INSTANCE_STATUS_TEXT[inst.status] ?? String(inst.status),
        lastTicketAt: Date.now(),
        cycles: num(account.status?.keepalive?.cycles, 0) + 1,
        lastError: "",
      }
      account.status = { ...account.status, keepalive, error: "" }
      store.touch()
      return { ok: true, keepalive }
    } catch (error) {
      const message = errorMessage(error)
      account.status = {
        ...account.status,
        keepalive: { ...(account.status?.keepalive ?? {}), state: "error", lastError: message },
        error: message,
      }
      store.touch()
      if (/401|失效|过期/.test(message) && !looksBanned(message)) {
        void handleUnauthorized(account.id, message.slice(0, 60))
      }
      log.warn("KeepAlive", `账号 ${account.name} 保活失败：${message}`)
      return { ok: false, error: message }
    } finally {
      keepaliveInFlight.delete(account.id)
    }
  }

  function restartTimers(): void {
    if (keepaliveTimer) clearInterval(keepaliveTimer)
    if (checkinTimer) clearInterval(checkinTimer)
    keepaliveTimer = undefined
    checkinTimer = undefined
    if (stopped) return
    const settings = settingsView()
    if (settings.keepaliveEnabled) {
      keepaliveTimer = setInterval(() => {
        for (const account of allAccounts()) {
          if (credsOf(account).token) void keepaliveRound(account)
        }
      }, settings.keepaliveRefreshSec * 1000)
      keepaliveTimer.unref?.()
    }
    checkinTimer = setInterval(
      () => {
        void runAutoCheckin()
      },
      10 * 60 * 1000,
    )
    checkinTimer.unref?.()
  }

  async function runAutoCheckin(): Promise<void> {
    const settings = settingsView()
    if (!settings.autoCheckin) return
    const now = new Date(Date.now() + 8 * 3600_000)
    if (now.getUTCHours() < settings.checkinHour) return
    const day = beijingDayKey()
    for (const account of allAccounts()) {
      if (account.status?.checkin?.day === day) continue
      if (!credsOf(account).token) continue
      await checkin(account, "auto")
      await sleep(1000)
    }
  }

  function pickChatAccount(): StoredAccount | undefined {
    const accounts = allAccounts().filter((a) => credsOf(a).token)
    if (accounts.length === 0) return undefined
    if (settingsView().rotate) {
      const picked = accounts[roundRobin % accounts.length]
      roundRobin = (roundRobin + 1) % accounts.length
      return picked
    }
    const selected = String(state().settings.selectedAccountId ?? "")
    return accounts.find((a) => a.id === selected) ?? accounts[0]
  }

  function createAccount(rawCreds: TeleagentCreds, name?: string): StoredAccount {
    if (store.state.accounts.length >= MAX_ACCOUNTS) throw fail(`最多支持 ${MAX_ACCOUNTS} 个账号`, 400)
    const id = `ta_${Math.random().toString(16).slice(2, 10)}`
    const createdAt = Date.now()
    const account: StoredAccount = {
      id,
      name: String(name || "").trim() || `账号 ${store.state.accounts.length + 1}`,
      enabled: true,
      credsEnc: seal(JSON.stringify(rawCreds), aadOf(id), key) as SecretBox,
      meta: { mask: maskAccount(rawCreds.account) },
      status: {},
      createdAt,
      updatedAt: createdAt,
    }
    store.state.accounts.push(account)
    store.touch()
    return account
  }

  const service: ParallelService = {
    slug: TELEAGENT_PREFIX,
    prefix: TELEAGENT_PREFIX,
    displayName: "TeleAgent",
    async system() {
      const accounts = store.state.accounts
      const logged = accounts.filter((a) => credsOf(a).token).length
      return {
        slug: TELEAGENT_PREFIX,
        prefix: TELEAGENT_PREFIX,
        displayName: "TeleAgent",
        accounts: logged,
        models: MODELS.length,
        connected: logged > 0,
        bridge: false,
        supportsCheckin: true,
        aliases: [...TELEAGENT_ALIASES],
        modelPrefixes: [TELEAGENT_PREFIX, ...TELEAGENT_ALIASES].map((p) => `${p}/`),
        error: logged === 0 ? "尚未登录 TeleAgent 账号，请在账号页填写账户与密码登录" : "",
      }
    },
    settings: settingsView,
    async saveSettings(patch: any) {
      const input = asRecord(patch)
      const next = { ...state().settings }
      for (const key of ["rotate", "autoCheckin", "keepaliveEnabled", "autoRelogin"]) {
        if (key in input) next[key] = bool(input[key], settingsView()[key])
      }
      if ("checkinHour" in input) next.checkinHour = clampInt(input.checkinHour, DEFAULT_CHECKIN_HOUR, 0, 23)
      if ("keepaliveRefreshSec" in input)
        next.keepaliveRefreshSec = clampInt(input.keepaliveRefreshSec, DEFAULT_KEEPALIVE_REFRESH_SEC, 120, 7200)
      if ("reloginDays" in input) next.reloginDays = clampInt(input.reloginDays, DEFAULT_RELOGIN_DAYS, 1, 30)
      if ("contextWindow" in input)
        next.contextWindow = clampInt(input.contextWindow, CONTEXT_WINDOW, 100_000, 2_000_000)
      for (const key of ["gatewayRelayKey", "reasoningDefault"]) {
        if (key in input)
          next[key] = String(input[key] ?? "")
            .trim()
            .slice(0, 4096)
      }
      state().settings = next
      store.touch()
      restartTimers()
      return settingsView()
    },
    accounts: accountViews,
    selectedAccountId() {
      return String(state().settings.selectedAccountId ?? "")
    },
    async selectAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      state().settings.selectedAccountId = id
      state().settings.rotate = false
      store.touch()
      return { selectedId: id }
    },
    async loginStart(body: any) {
      const input = asRecord(body)
      const account = String(input.account ?? "").trim()
      const password = String(input.password ?? "")
      const remember = input.remember !== false
      const seq = ++loginSeq
      activeLogin = { seq, status: "waiting", startedAt: Date.now() }
      try {
        const result = await runLoginGate(() => loginClient.loginByPassword(account, password))
        if (activeLogin?.seq !== seq) return { status: "cancelled" }
        const token = normalizeToken(result.operationToken)
        const existing = store.state.accounts.find((a) => credsOf(a).account === account.toLowerCase())
        const creds: TeleagentCreds = {
          token,
          account: account.toLowerCase(),
          password: remember ? password : undefined,
          remember,
        }
        const saved = existing ?? createAccount(creds, input.name ? String(input.name) : undefined)
        if (existing) {
          saveCreds(saved, { ...credsOf(saved), ...creds })
          saved.name = input.name ? String(input.name).trim().slice(0, 24) || saved.name : saved.name
          saved.updatedAt = Date.now()
          store.touch()
        }
        if (!state().settings.selectedAccountId) state().settings.selectedAccountId = saved.id
        saved.status = { ...saved.status, error: "" }
        store.touch()
        activeLogin = { seq, status: "done", startedAt: activeLogin.startedAt }
        void makeApi(saved)
          .fetchPoints()
          .then((points) => {
            saved.status = { ...saved.status, balance: points.balance, plan: points.plan, lastCheckedAt: Date.now() }
            store.touch()
          })
          .catch(() => undefined)
        if (settingsView().keepaliveEnabled) void keepaliveRound(saved)
        return { status: "done", account: accountViews().find((a) => a.id === saved.id) }
      } catch (error) {
        activeLogin = { seq, status: "error", error: errorMessage(error), startedAt: activeLogin.startedAt }
        return { status: "error", error: errorMessage(error) }
      }
    },
    loginPoll() {
      if (!activeLogin) return { status: "idle" }
      return { status: activeLogin.status, error: activeLogin.error }
    },
    loginCancel() {
      loginSeq++
      activeLogin = null
      return { ok: true }
    },
    async importAccount(body: any) {
      const input = asRecord(body)
      // 支持三种导入：账号+密码登录 / 粘贴 X-Token / 完整凭据 JSON
      const rawToken = String(input.token ?? input.xToken ?? input["x-token"] ?? input.operationToken ?? "").trim()
      if (rawToken !== "") {
        const extracted = loginClient.findTokenInText(rawToken) || normalizeToken(rawToken)
        if (!cleanToken(extracted)) throw fail("X-Token 无效：应为三段式 JWT（可带租户前缀）", 400)
        const accountName = String(input.account ?? "").trim() || maskAccount(extracted)
        const created = createAccount(
          { token: extracted, account: accountName },
          input.name ? String(input.name) : undefined,
        )
        if (settingsView().keepaliveEnabled) void keepaliveRound(created)
        return created
      }
      const account = String(input.account ?? "").trim()
      const password = String(input.password ?? "")
      if (account && password) {
        const result = await runLoginGate(() => loginClient.loginByPassword(account, password))
        return createAccount(
          { token: normalizeToken(result.operationToken), account: account.toLowerCase(), password, remember: true },
          input.name ? String(input.name) : undefined,
        )
      }
      throw fail("请提供账号与密码，或粘贴 operationToken（X-Token）", 400)
    },
    async updateAccount(id: string, patch: { name?: string; enabled?: boolean }) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      if (patch.name !== undefined) account.name = patch.name.trim().slice(0, 24) || account.name
      if (patch.enabled !== undefined) account.enabled = patch.enabled
      account.updatedAt = Date.now()
      store.touch()
      return accountViews().find((a) => a.id === id)
    },
    async removeAccount(id: string) {
      const idx = store.state.accounts.findIndex((a) => a.id === id)
      if (idx < 0) throw fail("账号不存在", 404)
      store.state.accounts.splice(idx, 1)
      if (state().settings.selectedAccountId === id) state().settings.selectedAccountId = ""
      store.touch()
    },
    async refreshAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      const api = makeApi(account)
      try {
        const points = await api.fetchPoints()
        account.status = {
          ...account.status,
          balance: points.balance,
          plan: points.plan,
          lastCheckedAt: Date.now(),
          error: "",
        }
        store.touch()
      } catch (error) {
        account.status = { ...account.status, error: errorMessage(error), lastCheckedAt: Date.now() }
        store.touch()
        throw error
      }
      return accountViews().find((a) => a.id === id)
    },
    async testAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      try {
        const points = await makeApi(account).fetchPoints()
        return { ok: true, balance: points.balance, plan: points.plan }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
    async checkinAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      return checkin(account, "manual")
    },
    async checkinAll() {
      const results: any[] = []
      for (const account of allAccounts()) {
        results.push({ id: account.id, name: account.name, ...(await checkin(account, "manual")) })
        await sleep(1000)
      }
      return results
    },
    async modelsPayload() {
      const hidden = new Set(state().hidden)
      return {
        models: MODELS.map((m) => ({
          id: `${TELEAGENT_PREFIX}/${m.id}`,
          slug: `${TELEAGENT_PREFIX}/${m.id}`,
          rawId: m.id,
          name: `${m.display} · ${m.rate}`,
          available: !hidden.has(`${TELEAGENT_PREFIX}/${m.id}`),
          contextWindow: CONTEXT_WINDOW,
          maxTokens: m.output,
          reasoning: true,
          images: m.vision,
          toolCall: true,
        })),
        hidden: [...state().hidden],
      }
    },
    async refreshModels() {
      return service.modelsPayload()
    },
    async setModelHidden(slug: string, hidden: boolean) {
      store.setHidden(slug, hidden)
      return service.modelsPayload()
    },
    exportBundle() {
      return {
        format: "teleagent/accounts",
        version: 2,
        exported_at: new Date().toISOString(),
        settings: settingsView(),
        hidden: [...state().hidden],
        accounts: store.state.accounts.map((a) => {
          const creds = credsOf(a)
          return {
            id: a.id,
            name: a.name,
            enabled: a.enabled,
            account: creds.account,
            token: creds.token,
            password: creds.password,
            deviceId: creds.deviceId,
            installId: creds.installId,
            gatewayRelayKey: creds.gatewayRelayKey,
          }
        }),
      }
    },
    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[TELEAGENT_PREFIX])
      const candidate = Array.isArray(nested.accounts) ? nested : root
      const settingsPart = asRecord(candidate.settings)
      if (mode === "replace") {
        store.state.accounts = []
        state().hidden = []
      }
      if (settingsPart && Object.keys(settingsPart).length > 0) {
        state().settings = { ...state().settings, ...settingsPart }
      }
      if (Array.isArray(candidate.hidden))
        state().hidden = [...new Set([...state().hidden, ...candidate.hidden.map(String)])]
      const incoming = Array.isArray(candidate.accounts) ? candidate.accounts : []
      let imported = 0
      for (const item of incoming) {
        const row = asRecord(item)
        const token = normalizeToken(String(row.token ?? ""))
        if (!cleanToken(token)) continue
        const creds: TeleagentCreds = {
          token,
          account: String(row.account ?? "").trim(),
          password: typeof row.password === "string" && row.password !== "" ? row.password : undefined,
          deviceId: typeof row.deviceId === "string" ? row.deviceId : undefined,
          installId: typeof row.installId === "string" ? row.installId : undefined,
          gatewayRelayKey: typeof row.gatewayRelayKey === "string" ? row.gatewayRelayKey : undefined,
          remember: Boolean(row.password),
        }
        const existing = store.state.accounts.find(
          (a) => a.id === row.id || (creds.account !== "" && credsOf(a).account === creds.account),
        )
        if (existing) {
          saveCreds(existing, { ...credsOf(existing), ...creds })
          if (typeof row.name === "string" && row.name.trim() !== "") existing.name = row.name.trim().slice(0, 24)
          existing.enabled = row.enabled !== false
        } else {
          const created = createAccount(creds, row.name ? String(row.name) : undefined)
          if (row.enabled === false) created.enabled = false
        }
        imported++
      }
      store.touch()
      restartTimers()
      return { ok: true, imported, mode }
    },
    listModelsOpenAi() {
      const hidden = new Set(state().hidden)
      return MODELS.filter((m) => !hidden.has(`${TELEAGENT_PREFIX}/${m.id}`)).map((m) => ({
        id: `${TELEAGENT_PREFIX}/${m.id}`,
        object: "model",
        created: 1766000000,
        owned_by: TELEAGENT_PREFIX,
        name: `${m.display} · ${m.rate}`,
        context_window: CONTEXT_WINDOW,
        max_tokens: m.output,
        input: m.vision ? ["text", "image"] : ["text"],
        supports_tools: true,
        supports_reasoning: true,
        available: true,
      }))
    },
  }

  function matchesModel(model: string): boolean {
    for (const prefix of [TELEAGENT_PREFIX, ...TELEAGENT_ALIASES]) {
      if (model.startsWith(`${prefix}/`)) return true
    }
    return false
  }

  function stripPrefix(model: string): string | null {
    for (const prefix of [TELEAGENT_PREFIX, ...TELEAGENT_ALIASES]) {
      if (model.startsWith(`${prefix}/`)) return model.slice(prefix.length + 1)
    }
    return null
  }

  /**
   * 每日模型名校验：静态目录无需刷新，但请求的模型名（含别名/中文名）必须对上目录，
   * 对不上直接回 400，而不是让上游以含义不明的错误拒收。
   */
  const modelCheck = createDailyModelCheck({
    bare: (requested) => {
      for (const prefix of [TELEAGENT_PREFIX, ...TELEAGENT_ALIASES]) {
        if (requested.startsWith(`${prefix}/`)) return requested.slice(prefix.length + 1)
      }
      return requested
    },
    names: () => MODELS.map((model) => model.id),
    matches: (bare) => isKnownModel(canonicalModel(bare)),
  })

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    const account = pickChatAccount()
    if (!account) {
      writeJson(res, 401, {
        error: {
          message: "teleagent 渠道尚未登录账号，请在管理页面添加 TeleAgent 账号（账户 + 密码）",
          type: "login_required",
        },
      })
      return
    }
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[teleagent] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const suffix = stripPrefix(model)
    const cleanModel = suffix ? canonicalModel(suffix) : canonicalModel(model)
    if (!isKnownModel(cleanModel)) {
      writeJson(res, 400, {
        error: {
          message: `未知的 TeleAgent 模型：${model}（可调用 /v1/models 查看可用模型）`,
          type: "invalid_request_error",
        },
      })
      return
    }
    const creds = credsOf(account)
    let token = creds.token
    try {
      token = await ensureFreshToken(account)
    } catch (error) {
      log.warn("Auth", `账号 ${account.name} token 提前续期失败：${errorMessage(error)}`)
    }
    const device = deviceForSecret({ ...creds, token }, token)
    const settings = settingsView()
    await handleTeleagentChat(
      res,
      { ...asRecord(body), model: cleanModel },
      model,
      {
        id: account.id,
        token,
        identity: account.meta?.identity ?? "",
        deviceId: device.deviceId,
        installId: device.installId,
        appVersion: String(account.meta?.appVersion || CLIENT_VERSION),
        gatewayRelayKey: creds.gatewayRelayKey || settings.gatewayRelayKey || BUILTIN_GATEWAY_KEY,
        reasoningDefault: settings.reasoningDefault,
      },
      { signal, onUnauthorized: (reason) => handleUnauthorized(account.id, reason) },
    )
  }

  restartTimers()
  void runAutoCheckin()

  return {
    slug: TELEAGENT_PREFIX,
    prefix: TELEAGENT_PREFIX,
    displayName: "TeleAgent",
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    matchesModel,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      stopped = true
      if (keepaliveTimer) clearInterval(keepaliveTimer)
      if (checkinTimer) clearInterval(checkinTimer)
      await store.flush()
    },
  }
}

export { DEFAULT_MODEL, MODELS }
