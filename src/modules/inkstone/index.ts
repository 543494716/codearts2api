/**
 * 书生·端砚（InternInkStone）自包含平行渠道（前缀 `inkstone/`）。
 *
 * - 登录：手机号验证码（OpenXLab SSO，可选阿里云人机验证）、官方登录页 code 换票、
 * API Key、粘贴 uaa-token / Cookie / 账号 JSON；
 * - 账号池：加密落盘、轮换或指定当前、多账号；
 * - 模型目录：客户端通道 `/api/orbit/v1/local-agent/models` 或 API Key 通道 `/v1/models`，
 * 统一暴露为 `inkstone/<模型>`，并额外暴露 SystemOne 决策模型 `intern-decision-4b`；
 * - 额度：5 小时 / 7 天限速窗口 + 月度免费包；
 * - 签到：每月免费墨点（官方幂等接口）；
 * - 对话：客户端协议通道（uaa-token + ssoUid）或 API Key 通道（OpenAI 兼容），
 * `auto` 模式优先客户端通道、登录态缺失/过期时降级到 API Key 通道。
 */
import type { ChildProcess } from "node:child_process"
import type { ServerResponse } from "node:http"

import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { errorMessage, fail, maskSecret, writeJson } from "../parallel-kit/http.ts"
import {
  beijingDay,
  cdpPageSnapshot,
  createTempProfile,
  findChromium,
  freePort,
  killTree,
  launchBrowser,
  randomId,
  removeProfile,
  sleep,
} from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { handleInkstoneChat, matchesInkstoneModel, rawModel } from "./chat.ts"
import {
  apiFallbackModels,
  claimFreeGrant,
  clientFallbackModels,
  fetchApiModels,
  fetchClientModels,
  fetchQuota,
  type InkstoneModel,
  type InkstoneQuota,
} from "./features.ts"
import {
  INKSTONE_CAPTCHA_PREFIX,
  INKSTONE_CAPTCHA_SCENE,
  INKSTONE_DISPLAY_NAME,
  INKSTONE_LOGIN_URL,
  INKSTONE_PATH,
  INKSTONE_PREFIX,
  INKSTONE_SSO_CLIENT_ID,
  beijingMonth,
  inkstoneFail,
  newCreds,
  pickText,
  secretsOf,
  ssoRequest,
  tail,
  uaaReady,
  validUaa,
  type InkstoneChannel,
  type InkstoneCreds,
  type InkstoneLoginKind,
} from "./protocol.ts"
import {
  buildCreds,
  chooseName,
  createApiKey,
  displayNameOf,
  codeFromInput,
  exchangeCode,
  identityOf,
  parseCredential,
  probeApiKey,
  validateUaa,
  type CredentialInput,
} from "./session.ts"

const MAX_ACCOUNTS = 20
const DEFAULT_CHECKIN_HOUR = 9
/** 会话失效提示的节流窗口，避免每个请求都改写账号状态。 */
const UNAUTH_COOLDOWN_MS = 15 * 60 * 1000
const OAUTH_INSTRUCTIONS =
  "已用独立临时浏览器窗口打开官方登录页：在该窗口完成登录后会自动保存账号（无需复制地址）；也可以把停在 JSON 页的带 ?code= 地址粘贴到下方手动完成。"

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

function parseChannelSetting(value: unknown): InkstoneChannel {
  const text = String(value ?? "").trim()
  if (text === "api_key") return "api_key"
  if (text === "auto") return "auto"
  return "client"
}

function loginKindOf(value: unknown): InkstoneLoginKind {
  const text = String(value ?? "")
  if (text === "sms" || text === "oauth" || text === "key" || text === "manual") return text
  return "manual"
}

export async function createInkstone(options: { dataDir: string }): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir, {
    settings: {
      rotate: false,
      autoCheckin: false,
      checkinHour: DEFAULT_CHECKIN_HOUR,
      channel: "auto",
      selectedAccountId: "",
    },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["INKSTONE_SECRET_KEY"], "INKSTONE_SECRET_KEY")

  const quotaCache = new Map<string, InkstoneQuota>()
  const modelsCache = new Map<string, InkstoneModel[]>()
  const refreshes = new Map<string, Promise<unknown>>()
  const unauthAt = new Map<string, number>()
  const autoAttempted = new Map<string, string>()
  const keyLocks = new Map<string, Promise<unknown>>()

  let roundRobin = 0

  /* ---------- 官方登录页：服务端拉起浏览器，CDP 自动捕获 ?code= 回调 ---------- */
  type LoginStatus = "idle" | "waiting" | "done" | "error" | "cancelled"
  interface LoginState {
    status: LoginStatus
    error: string
    browser: string
    accountId: string
    url: string
    expiresAt: number
  }
  let login: LoginState = {
    status: "idle",
    error: "",
    browser: "",
    accountId: "",
    url: INKSTONE_LOGIN_URL,
    expiresAt: 0,
  }
  let loginChild: ChildProcess | undefined
  let loginProfile = ""
  let loginGeneration = 0
  /**
   * 等待登录完成并拿到 uaa-token。
   * 主路径与参考项目一致：登录成功后 SSO 会把 uaa-token 写入 `.openxlab.org.cn` Cookie，
   * 直接经 CDP 读取（含 HttpOnly）；读不到 Cookie 时再退回「回调地址 code 换票」兜底。
   */
  async function waitForLoginToken(port: number, timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs
    let exchangedFor = ""
    while (Date.now() < deadline) {
      const snapshot = await cdpPageSnapshot(port, /discovery\.intern-ai\.org\.cn|sso\.openxlab\.org\.cn/)
      const fromCookie = snapshot ? uaaFromCdpCookies(snapshot.cookies) : ""
      if (fromCookie !== "") return fromCookie
      // 兜底：用户可能已跳到带 ?code= 的回调页，尝试用 code 换票（同一 code 只换一次）。
      const href = snapshot?.url ?? ""
      if (href.includes("discovery.intern-ai.org.cn") && href.includes("code=")) {
        const code = codeFromInput(href)
        if (code !== "" && code !== exchangedFor) {
          exchangedFor = code
          try {
            return await exchangeCode(code)
          } catch {
            /* 换票失败继续等 Cookie */
          }
        }
      }
      await sleep(1500)
    }
    return ""
  }
  /** 在登录窗口里读 uaa-token Cookie：登录成功后 SSO 会种在 .openxlab.org.cn 域。 */
  function uaaFromCdpCookies(cookies: readonly { name: string; value: string; domain?: string }[]): string {
    for (const cookie of cookies) {
      if (cookie.name.toLowerCase() !== "uaa-token") continue
      const value = String(cookie.value ?? "").trim()
      if (validUaa(value)) return value
    }
    return ""
  }
  function stopLoginBrowser(): void {
    killTree(loginChild)
    loginChild = undefined
    if (loginProfile !== "") {
      removeProfile(loginProfile)
      loginProfile = ""
    }
  }
  function resetLogin(): void {
    loginGeneration += 1
    stopLoginBrowser()
    login = { status: "idle", error: "", browser: "", accountId: "", url: INKSTONE_LOGIN_URL, expiresAt: 0 }
  }

  async function startOAuthLogin(): Promise<Record<string, any>> {
    if (login.status === "waiting" && login.expiresAt > Date.now()) {
      return {
        status: "waiting",
        url: INKSTONE_LOGIN_URL,
        browser: login.browser,
        expiresAt: login.expiresAt,
        instructions: OAUTH_INSTRUCTIONS,
      }
    }
    resetLogin()
    const exe = findChromium()
    if (!exe) {
      throw fail("没有找到 Chrome 或 Edge：请安装浏览器，或改用「API Key」「粘贴凭据」登录", 400)
    }
    const port = await freePort(9920, 9959)
    const profile = createTempProfile("c2a-inkstone")
    let child: ChildProcess
    try {
      child = await launchBrowser({
        exe,
        args: [
          `--remote-debugging-port=${port}`,
          `--user-data-dir=${profile}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-blink-features=AutomationControlled",
          "--exclude-switches=enable-automation",
          "--remote-allow-origins=*",
          "--window-size=1080,860",
          // 系统代理（如 127.0.0.1:7897）访问 sso.openxlab.org.cn 会 TLS 握手失败（ERR_CONNECTION_CLOSED），
          // 该域名直连正常；登录窗口只访问端砚域名，直接绕过代理。
          "--no-proxy-server",
          INKSTONE_LOGIN_URL,
        ],
        cdpPort: port,
        visible: true,
      })
    } catch (error) {
      removeProfile(profile)
      throw fail(`拉起登录浏览器失败：${errorMessage(error)}`, 500)
    }
    const generation = loginGeneration
    loginChild = child
    loginProfile = profile
    login = {
      status: "waiting",
      error: "",
      browser: exe,
      accountId: "",
      url: INKSTONE_LOGIN_URL,
      expiresAt: Date.now() + 5 * 60_000,
    }
    void (async () => {
      try {
        // 参考实现（agent2api-wasm-intern-inkstone）：登录态以浏览器 Cookie `.openxlab.org.cn` 下的
        // `uaa-token` 为准，登录成功后直接抓 Cookie 保存；抓不到再退回「回调地址 code 换票」。
        const token = await waitForLoginToken(port, 5 * 60_000)
        if (loginGeneration !== generation || login.status !== "waiting") return
        if (token === "") {
          throw fail("等待书生·端砚官方登录超时（请在打开的浏览器窗口完成登录）", 401)
        }
        const who = await validateUaa(token)
        const name = chooseName("", "", who, token)
        const creds = buildCreds(
          {
            uaaToken: token,
            phone: typeof who?.phone === "string" ? who.phone : "",
            wechatName: typeof who?.wechatName === "string" ? who.wechatName : "",
            nickname: typeof who?.nickname === "string" ? who.nickname : "",
            ssoUid: pickText(who, ["ssoUid", "uid"]),
            name,
          },
          "oauth",
        )
        const account = await loginWithCreds(creds, name)
        if (loginGeneration !== generation) return
        login = {
          status: "done",
          error: "",
          browser: "",
          accountId: String(account["id"] ?? ""),
          url: INKSTONE_LOGIN_URL,
          expiresAt: 0,
        }
        stopLoginBrowser()
      } catch (error) {
        if (loginGeneration === generation) {
          login = {
            status: "error",
            error: errorMessage(error),
            browser: "",
            accountId: "",
            url: INKSTONE_LOGIN_URL,
            expiresAt: 0,
          }
        }
        stopLoginBrowser()
      }
    })()
    return {
      status: "waiting",
      url: INKSTONE_LOGIN_URL,
      browser: exe,
      expiresAt: login.expiresAt,
      instructions: OAUTH_INSTRUCTIONS,
    }
  }

  let timer: NodeJS.Timeout | undefined
  let maintaining = false

  const aadOf = (id: string): string => `inkstone:${id}`

  function credsOf(account: StoredAccount): InkstoneCreds {
    const raw = openJson<InkstoneCreds>(account.credsEnc, aadOf(account.id), key)
    if (raw === undefined) return newCreds("manual")
    return { ...newCreds(raw.loginKind ?? "manual"), ...raw }
  }

  function saveCreds(account: StoredAccount, creds: InkstoneCreds): void {
    account.credsEnc = seal(JSON.stringify(creds), aadOf(account.id), key)
    account.meta = {
      ...account.meta,
      mask: maskSecret(creds.uaaToken || creds.apiKey || ""),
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
      channel: parseChannelSetting(settings["channel"]),
    }
  }

  function channelSetting(): InkstoneChannel {
    return parseChannelSetting(store.state.settings?.["channel"])
  }

  function accountView(account: StoredAccount): Record<string, any> {
    const creds = credsOf(account)
    const status = account.status ?? {}
    const quota = quotaCache.get(account.id)
    const identity =
      creds.ssoUid || (creds.uaaToken !== "" ? `eyJ…${tail(creds.uaaToken)}` : `sk-…${tail(creds.apiKey)}`)
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      maskedAccount: maskSecret(creds.uaaToken || creds.apiKey || ""),
      account: identity,
      uid: creds.ssoUid,
      loginKind: creds.loginKind,
      loginKindLabel: loginKindLabel(creds.loginKind),
      checkinSupported: creds.uaaToken !== "",
      uaaReady: uaaReady(creds),
      hasApiKey: creds.apiKey !== "",
      apiKeyMasked: creds.apiKey !== "" ? maskSecret(creds.apiKey) : "",
      expiresAt: status["expiresAt"] ?? 0,
      balance:
        quota === undefined || !quota.available
          ? null
          : {
              remaining: quota.availableCredits,
              total: null,
              plan: quota.plan,
              windows: quota.windows,
            },
      credits: {
        total: quota?.availableCredits ?? null,
        windows: quota?.windows ?? [],
        plan: quota?.plan ?? "",
      },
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
    return store.state.accounts.filter((account) => {
      if (!account.enabled) return false
      const creds = credsOf(account)
      return creds.uaaToken !== "" || creds.apiKey !== ""
    })
  }

  function cachedModels(): InkstoneModel[] {
    const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
    const preferred = modelsCache.get(selected) ?? [...modelsCache.values()][0]
    if (preferred !== undefined) return preferred
    return channelSetting() === "api_key" ? apiFallbackModels() : clientFallbackModels()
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

  function loginKindLabel(kind: InkstoneLoginKind): string {
    switch (kind) {
      case "sms":
        return "手机验证码"
      case "oauth":
        return "官方登录页"
      case "key":
        return "API Key"
      default:
        return "粘贴凭据"
    }
  }

  /* ---------------------------------------------------------------- 账号写入 */

  function upsert(creds: InkstoneCreds, name?: string, rowId?: string): StoredAccount {
    let identity = ""
    try {
      identity = identityOf(creds)
    } catch {
      identity = ""
    }
    const existing =
      store.state.accounts.find((account) => rowId !== undefined && account.id === rowId) ??
      store.state.accounts.find((account) => {
        if (identity === "") return false
        try {
          return identityOf(credsOf(account)) === identity
        } catch {
          return false
        }
      })
    if (existing !== undefined) {
      const current = credsOf(existing)
      saveCreds(existing, {
        ...creds,
        ssoUid: creds.ssoUid !== "" ? creds.ssoUid : current.ssoUid,
        apiKey: creds.apiKey !== "" ? creds.apiKey : current.apiKey,
        cookie: creds.cookie !== "" ? creds.cookie : current.cookie,
        phone: creds.phone !== "" ? creds.phone : current.phone,
        wechatName: creds.wechatName !== "" ? creds.wechatName : current.wechatName,
        nickname: creds.nickname !== "" ? creds.nickname : current.nickname,
        keyId: creds.keyId !== "" ? creds.keyId : current.keyId,
        keyName: creds.keyName !== "" ? creds.keyName : current.keyName,
        lastCheckinDay: current.lastCheckinDay,
        lastCheckinMonth: current.lastCheckinMonth,
      })
      if (name !== undefined && name.trim() !== "") existing.name = name.trim().slice(0, 32)
      existing.enabled = true
      existing.updatedAt = Date.now()
      existing.status = { ...existing.status, error: "" }
      store.touch()
      return existing
    }
    if (store.state.accounts.length >= MAX_ACCOUNTS) {
      throw fail(`最多支持 ${MAX_ACCOUNTS} 个书生·端砚账号`, 400)
    }
    const id = randomId("ink")
    const createdAt = Date.now()
    const account: StoredAccount = {
      id,
      name: (name ?? "").trim() !== "" ? (name ?? "").trim().slice(0, 32) : displayNameOf(creds),
      enabled: true,
      credsEnc: seal(JSON.stringify(creds), aadOf(id), key),
      meta: { mask: maskSecret(creds.uaaToken || creds.apiKey || ""), loginKind: creds.loginKind },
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

  /* ---------------------------------------------------------------- 按需补建 API Key */

  /** 按需为账号创建并保存一把 API Key（串行化，避免并发重复创建）。 */
  async function ensureApiKey(account: StoredAccount): Promise<InkstoneCreds> {
    const existing = credsOf(account)
    if (existing.apiKey !== "") return existing
    const running = keyLocks.get(account.id)
    if (running !== undefined) {
      await running.catch(() => undefined)
      const fresh = credsOf(account)
      if (fresh.apiKey !== "") return fresh
    }
    const task = (async () => {
      const creds = credsOf(account)
      if (creds.apiKey !== "") return
      if (creds.uaaToken === "") {
        throw inkstoneFail(
          "当前账号没有 API Key，也没有 uaa-token；请重新登录以获取 uaa-token，或粘贴已有 API Key",
          401,
          "login_required",
        )
      }
      const uid = creds.ssoUid !== "" ? creds.ssoUid : pickText(await validateUaa(creds.uaaToken), ["ssoUid", "uid"])
      if (uid !== "") creds.ssoUid = uid
      const secrets = secretsOf(creds)
      const created = await createApiKey(creds.uaaToken, uid, creds.name !== "" ? creds.name : creds.nickname, secrets)
      await probeApiKey(created.apiKey)
      creds.apiKey = created.apiKey
      creds.keyId = created.id
      creds.keyName = created.name
      saveCreds(account, creds)
      account.updatedAt = Date.now()
      store.touch()
    })()
    keyLocks.set(account.id, task)
    try {
      await task
    } finally {
      keyLocks.delete(account.id)
    }
    const next = credsOf(account)
    if (next.apiKey === "") throw inkstoneFail("端砚创建 API Key 失败", 502, "upstream_error")
    return next
  }

  /* ---------------------------------------------------------------- 刷新 */

  async function refreshQuota(account: StoredAccount): Promise<InkstoneQuota> {
    const creds = credsOf(account)
    const quota = await fetchQuota(creds)
    quotaCache.set(account.id, quota)
    account.status = {
      ...account.status,
      lastCheckedAt: Date.now(),
      ...(quota.available ? { error: "" } : {}),
    }
    account.updatedAt = Date.now()
    store.touch()
    return quota
  }

  async function refreshCatalog(account: StoredAccount): Promise<InkstoneModel[]> {
    const creds = credsOf(account)
    const channel = channelSetting()
    let models: InkstoneModel[] = []
    if (channel === "api_key" || (channel === "auto" && !uaaReady(creds))) {
      const withKey = await ensureApiKey(account)
      models = await fetchApiModels(withKey.apiKey)
    } else if (creds.uaaToken !== "") {
      let uid = creds.ssoUid
      if (uid === "") {
        const who = await validateUaa(creds.uaaToken)
        uid = pickText(who, ["ssoUid", "uid"])
        if (uid !== "") {
          creds.ssoUid = uid
          saveCreds(account, creds)
        }
      }
      if (uid === "") throw inkstoneFail("端砚账号缺少 ssoUid，无法拉取客户端模型目录", 502, "upstream_error")
      models = await fetchClientModels(creds.uaaToken, uid, secretsOf(creds))
    } else {
      const withKey = await ensureApiKey(account)
      models = await fetchApiModels(withKey.apiKey)
    }
    if (models.length === 0) models = channel === "api_key" ? apiFallbackModels() : clientFallbackModels()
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
      const creds = credsOf(account)
      await refreshCatalog(account).catch(() => undefined)
      if (creds.uaaToken !== "") {
        await refreshQuota(account).catch((error: unknown) => {
          if (errorMessage(error).includes("登录态")) handleLoginRequired(id, errorMessage(error))
        })
        if (bool(store.state.settings?.["autoCheckin"], false) && creds.lastCheckinMonth !== beijingMonth()) {
          void performCheckin(account, "auto").catch(() => undefined)
        }
      }
      return viewOf(id) ?? {}
    })
  }

  /* ---------------------------------------------------------------- 签到（每月免费墨点） */

  function logCheckin(
    account: StoredAccount,
    mode: "manual" | "auto",
    state: "done" | "skipped" | "unavailable" | "error",
    message: string,
    points: number | null,
  ): void {
    appendParallelCheckin({
      channel: INKSTONE_PREFIX,
      channelName: INKSTONE_DISPLAY_NAME,
      accountId: account.id,
      accountName: account.name,
      mode,
      state,
      message,
      points,
    })
  }

  async function performCheckin(account: StoredAccount, mode: "manual" | "auto"): Promise<Record<string, any>> {
    const day = beijingDay()
    const month = beijingMonth()
    const creds = credsOf(account)
    if (creds.uaaToken === "") {
      const message = "仅 API Key 账号没有管理面会话，无法签到；请用 uaa-token 登录"
      const record = { day, state: "unavailable", message, at: Date.now() }
      account.status = { ...account.status, checkin: record }
      store.touch()
      logCheckin(account, mode, "unavailable", message, null)
      return record
    }
    if (creds.lastCheckinMonth === month) {
      const message = "本月免费墨点已领取（本地记录），未重复提交"
      const record = { day, state: "done", message, at: Date.now() }
      account.status = { ...account.status, checkin: record }
      store.touch()
      logCheckin(account, mode, "done", message, null)
      return record
    }
    try {
      const outcome = await claimFreeGrant(creds)
      if (outcome.outcome === "failed") {
        const record = { day, state: "error", message: outcome.message, at: Date.now() }
        account.status = { ...account.status, checkin: record }
        store.touch()
        logCheckin(account, mode, "error", outcome.message, null)
        return record
      }
      if (outcome.outcome === "inactive") {
        const record = { day, state: "unavailable", message: outcome.message, at: Date.now() }
        account.status = { ...account.status, checkin: record }
        store.touch()
        logCheckin(account, mode, "unavailable", outcome.message, null)
        return record
      }
      creds.lastCheckinDay = day
      creds.lastCheckinMonth = month
      saveCreds(account, creds)
      const record = { day, state: "done", message: outcome.message, at: Date.now() }
      account.status = { ...account.status, checkin: record, error: "" }
      account.updatedAt = Date.now()
      store.touch()
      logCheckin(account, mode, "done", outcome.message, outcome.credit)
      return record
    } catch (error) {
      const message = errorMessage(error)
      const record = { day, state: "error", message, at: Date.now() }
      account.status = { ...account.status, checkin: record }
      store.touch()
      logCheckin(account, mode, "error", message, null)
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
      if (creds.uaaToken === "") continue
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
        results.push({
          id: account.id,
          name: account.name,
          state: "error",
          message: errorMessage(error),
        })
      }
    }
    return results
  }

  async function maintain(): Promise<void> {
    if (maintaining) return
    maintaining = true
    try {
      if (!bool(store.state.settings?.["autoCheckin"], false)) return
      const hour = new Date(Date.now() + 8 * 3600_000).getUTCHours()
      if (hour < settingsView().checkinHour) return
      await checkinEvery(true)
    } catch {
      /* 后台任务失败不影响主流程 */
    } finally {
      maintaining = false
    }
  }

  /* ---------------------------------------------------------------- 登录 */

  function validatePhone(phone: string): string {
    const value = phone.trim()
    if (!/^1\d{10}$/.test(value)) throw fail("请输入 11 位中国大陆手机号", 400)
    return value
  }

  /** 查询手机号是否已在 OpenXLab SSO 注册。 */
  async function phoneRegistered(phone: string): Promise<boolean> {
    const { status, payload } = await ssoRequest(
      INKSTONE_PATH.ssoCheck,
      { type: "phone", item: phone },
      {
        headers: { referer: "https://sso.openxlab.org.cn/register" },
        timeoutMs: 15_000,
      },
    )
    if (status < 200 || status >= 300) return false
    return payload?.msgCode === "10000" && payload?.data?.exist === true
  }

  async function loginWithCreds(creds: InkstoneCreds, name?: string): Promise<Record<string, any>> {
    const account = upsert(creds, name)
    if (creds.uaaToken !== "") {
      await refreshQuota(account).catch(() => undefined)
      void refreshCatalog(account).catch(() => undefined)
      void performCheckin(account, "auto").catch(() => undefined)
    } else {
      void refreshCatalog(account).catch(() => undefined)
    }
    return viewOf(account.id) ?? {}
  }

  /** 由解析后的凭据（uaa-token / API Key）构造并保存账号。 */
  async function importParsed(
    parsed: { uaa: string; apiKey: string; cookie: string; name: string },
    explicitName: string,
    loginKind: InkstoneLoginKind,
    remember: boolean,
  ): Promise<Record<string, any>> {
    let uaa = parsed.uaa.trim()
    let apiKey = parsed.apiKey.trim()
    let cookie = parsed.cookie.trim()
    let who: Record<string, any> | null = null
    if (uaa !== "") {
      try {
        who = await validateUaa(uaa)
      } catch (error) {
        if (apiKey === "") throw error
        uaa = ""
        cookie = ""
      }
    }
    if (uaa === "" && apiKey !== "") {
      await probeApiKey(apiKey)
      const fromCookie = uaaFromCookieValue(cookie)
      if (fromCookie !== "") {
        try {
          who = await validateUaa(fromCookie)
          uaa = fromCookie
        } catch {
          cookie = ""
        }
      }
    }
    const secretText = uaa !== "" ? uaa : apiKey
    const name = chooseName(explicitName, parsed.name, who, secretText)
    const creds = buildCreds(
      {
        uaaToken: uaa,
        apiKey,
        cookie,
        phone: typeof who?.phone === "string" ? who.phone : "",
        wechatName: typeof who?.wechatName === "string" ? who.wechatName : "",
        nickname: typeof who?.nickname === "string" ? who.nickname : "",
        ssoUid: pickText(who, ["ssoUid", "uid"]),
        name,
      },
      uaa !== "" ? (loginKind === "key" ? "manual" : loginKind) : "key",
    )
    void remember
    return loginWithCreds(creds, name)
  }

  function uaaFromCookieValue(cookie: string): string {
    const index = cookie.toLowerCase().indexOf("uaa-token=")
    if (index < 0) return ""
    const rest = cookie.slice(index + "uaa-token=".length)
    const end = rest.search(/[;,\s]/)
    return (end < 0 ? rest : rest.slice(0, end)).trim()
  }

  /* ---------------------------------------------------------------- 服务 */

  const service: ParallelService = {
    slug: INKSTONE_PREFIX,
    prefix: INKSTONE_PREFIX,
    displayName: INKSTONE_DISPLAY_NAME,
    system() {
      const logged = store.state.accounts.filter((account) => {
        const creds = credsOf(account)
        return creds.uaaToken !== "" || creds.apiKey !== ""
      }).length
      return {
        slug: INKSTONE_PREFIX,
        prefix: INKSTONE_PREFIX,
        displayName: INKSTONE_DISPLAY_NAME,
        accounts: logged,
        models: cachedModels().length,
        connected: logged > 0,
        bridge: false,
        supportsCheckin: true,
        supportsSmsLogin: true,
        channel: channelSetting(),
        loginMethods: ["key", "oauth", "sms", "manual"],
        modelPrefixes: [`${INKSTONE_PREFIX}/`],
        error: logged === 0 ? "尚未登录书生·端砚账号，请使用「API Key / 官方登录页 / 手机验证码 / 粘贴凭据」登录" : "",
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
      if ("channel" in input) next["channel"] = parseChannelSetting(input["channel"])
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
      const kind = String(input["kind"] ?? input["method"] ?? "key")
      if (kind !== "oauth") resetLogin()
      const nickname = typeof input["name"] === "string" ? input["name"] : undefined
      if (kind === "key" || kind === "apikey") {
        const apiKey = String(input["apiKey"] ?? input["key"] ?? "").trim()
        if (apiKey === "") throw fail("请填写 sk- 开头的 API Key", 400)
        if (!apiKey.startsWith("sk-")) throw fail("API Key 必须以 sk- 开头", 400)
        await probeApiKey(apiKey)
        const creds = buildCreds({ apiKey, name: nickname ?? "" }, "key")
        return { status: "done", account: await loginWithCreds(creds, nickname) }
      }
      if (kind === "oauth") {
        return startOAuthLogin()
      }
      if (kind === "token" || kind === "paste" || kind === "manual") {
        const raw = String(input["token"] ?? input["raw"] ?? input["credentialText"] ?? input["content"] ?? "")
        const parsed = parseCredential(raw)
        const account = await importParsed(parsed, nickname ?? "", "manual", true)
        return { status: "done", account }
      }
      if (kind === "sms") {
        throw fail("短信登录请先发送验证码，再提交验证码", 400)
      }
      const raw = String(input["raw"] ?? input["token"] ?? input["credentialText"] ?? "")
      if (raw === "") throw fail("未识别的登录方式", 400)
      const parsed = parseCredential(raw)
      return {
        status: "done",
        account: await importParsed(parsed, nickname ?? "", "manual", true),
      }
    },
    loginPoll() {
      const account = login.accountId !== "" ? viewOf(login.accountId) : undefined
      return {
        status: login.status,
        error: login.error,
        browser: login.browser,
        url: login.url,
        expiresAt: login.expiresAt,
        ...(account === undefined ? {} : { account }),
      }
    },
    async loginChoice(body: any) {
      const input = asRecord(body)
      const code = String(input["code"] ?? "").trim()
      if (code === "") throw fail("请粘贴登录完成页地址或登录码", 400)
      // 与参考项目 callback 一致：先按整条地址/纯 code 取 code 换票；也接受直接粘贴 uaa-token 或 Cookie。
      if (validUaa(code)) {
        const who = await validateUaa(code)
        const name = chooseName(typeof input["name"] === "string" ? input["name"] : "", "", who, code)
        const creds = buildCreds(
          {
            uaaToken: code,
            phone: typeof who?.phone === "string" ? who.phone : "",
            wechatName: typeof who?.wechatName === "string" ? who.wechatName : "",
            nickname: typeof who?.nickname === "string" ? who.nickname : "",
            ssoUid: pickText(who, ["ssoUid", "uid"]),
            name,
          },
          "manual",
        )
        return { status: "done", account: await loginWithCreds(creds, name) }
      }
      const value = codeFromInput(code)
      if (value === "") {
        // 也接受直接粘贴 Cookie（uaa-token=eyJ...）。
        const parsed = parseCredential(code)
        if (parsed.uaa !== "") {
          const who = await validateUaa(parsed.uaa)
          const name = chooseName(typeof input["name"] === "string" ? input["name"] : "", "", who, parsed.uaa)
          const creds = buildCreds(
            {
              uaaToken: parsed.uaa,
              cookie: parsed.cookie,
              phone: typeof who?.phone === "string" ? who.phone : "",
              wechatName: typeof who?.wechatName === "string" ? who.wechatName : "",
              nickname: typeof who?.nickname === "string" ? who.nickname : "",
              ssoUid: pickText(who, ["ssoUid", "uid"]),
              name,
            },
            "manual",
          )
          return { status: "done", account: await loginWithCreds(creds, name) }
        }
        throw fail("没有识别到 code 参数", 400)
      }
      const token = await exchangeCode(value)
      const who = await validateUaa(token)
      const name = chooseName(typeof input["name"] === "string" ? input["name"] : "", "", who, token)
      const creds = buildCreds(
        {
          uaaToken: token,
          phone: typeof who?.phone === "string" ? who.phone : "",
          wechatName: typeof who?.wechatName === "string" ? who.wechatName : "",
          nickname: typeof who?.nickname === "string" ? who.nickname : "",
          ssoUid: pickText(who, ["ssoUid", "uid"]),
          name,
        },
        "oauth",
      )
      const account = await loginWithCreds(creds, name)
      resetLogin()
      login = {
        status: "done",
        error: "",
        browser: "",
        accountId: String(account["id"] ?? ""),
        url: INKSTONE_LOGIN_URL,
        expiresAt: 0,
      }
      return { status: "done", account }
    },
    async loginSmsSend(body: any) {
      const input = asRecord(body)
      const phone = validatePhone(String(input["phone"] ?? ""))
      const registered = await phoneRegistered(phone).catch(() => true)
      if (!registered) {
        throw fail(
          `手机号 ${phone} 尚未注册书生·端砚账号。请先到 https://discovery.intern-ai.org.cn 用该手机号完成注册（注册后直接返回这里用短信验证码登录）`,
          400,
        )
      }
      const captcha = String(input["captchaVerifyParam"] ?? input["captcha"] ?? "").trim()
      if (captcha === "") {
        throw fail(
          "OpenXLab SSO 发送短信需要阿里云人机验证（captchaVerifyParam）。请改用「官方登录页」或「粘贴凭据」登录，或在请求中带上 captchaVerifyParam。",
          400,
        )
      }
      const { status, payload } = await ssoRequest(
        INKSTONE_PATH.ssoSendSms,
        { phone },
        {
          headers: {
            captchaVerifyParam: captcha,
            sceneId: INKSTONE_CAPTCHA_SCENE,
            prefix: INKSTONE_CAPTCHA_PREFIX,
          },
          timeoutMs: 20_000,
        },
      )
      const ok = status >= 200 && status < 300 && (payload?.msgCode === "10000" || payload?.success === true)
      if (!ok) {
        const message = pickText(payload, ["msg", "message"]) || `HTTP ${status}`
        throw fail(`发送短信验证码失败：${message}`, 400)
      }
      return {
        ok: true,
        smsId: phone,
        phone,
        expiresAt: Date.now() + 300_000,
        retryAfterSeconds: 60,
        expiresAfterSeconds: 300,
      }
    },
    async loginSmsVerify(body: any) {
      const input = asRecord(body)
      const phone = validatePhone(String(input["phone"] ?? ""))
      const code = String(input["code"] ?? "").trim()
      if (!/^\d{6}$/.test(code)) throw fail("请输入本次收到的 6 位数字验证码", 400)
      const { status, payload, response } = await ssoRequest(INKSTONE_PATH.ssoLoginByPhone, {
        phone,
        code,
        autoLogin: true,
        clientId: INKSTONE_SSO_CLIENT_ID,
        source: "",
      })
      const ok = status >= 200 && status < 300 && (payload?.msgCode === "10000" || payload?.success === true)
      if (!ok) {
        const message = pickText(payload, ["msg", "message"]) || `HTTP ${status}`
        throw fail(`验证码登录失败：${message}`, 400)
      }
      let token = ""
      const rawCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : []
      for (const line of rawCookies) {
        for (const part of line.split(";")) {
          const trimmed = part.trim()
          if (trimmed.startsWith("uaa-token=")) {
            const candidate = trimmed.slice("uaa-token=".length).trim()
            if (candidate.startsWith("eyJ")) token = candidate
          }
        }
      }
      if (token === "") {
        for (const container of [payload, payload?.data]) {
          for (const key of ["uaaToken", "uaa_token", "token"]) {
            const candidate = typeof container?.[key] === "string" ? container[key].trim() : ""
            if (candidate.startsWith("eyJ")) token = candidate
          }
        }
      }
      if (token === "") {
        throw fail("端砚登录成功但未返回 uaa-token，请改用「粘贴凭据」导入", 502)
      }
      const who = await validateUaa(token)
      const name = chooseName(typeof input["name"] === "string" ? input["name"] : "", "", who, token)
      const creds = buildCreds(
        {
          uaaToken: token,
          phone,
          wechatName: typeof who?.wechatName === "string" ? who.wechatName : "",
          nickname: typeof who?.nickname === "string" ? who.nickname : "",
          ssoUid: pickText(who, ["ssoUid", "uid"]),
          name,
        },
        "sms",
      )
      return { status: "done", account: await loginWithCreds(creds, name) }
    },
    loginCancel() {
      resetLogin()
      login = { status: "cancelled", error: "", browser: "", accountId: "", url: INKSTONE_LOGIN_URL, expiresAt: 0 }
      return { ok: true }
    },
    async importAccount(body: any) {
      const input = asRecord(body)
      const explicitName = typeof input["name"] === "string" ? input["name"] : ""
      const remember = bool(input["remember"], true)
      // 结构化字段（前端/备份直接传对象）优先，其次解析纯文本。
      const directInput: CredentialInput = {
        uaaToken: typeof input["uaaToken"] === "string" ? input["uaaToken"] : undefined,
        apiKey: typeof input["apiKey"] === "string" ? input["apiKey"] : undefined,
        cookie: typeof input["cookie"] === "string" ? input["cookie"] : undefined,
        name: explicitName,
      }
      let parsed: { uaa: string; apiKey: string; cookie: string; name: string } | null = null
      if (directInput.uaaToken || directInput.apiKey || directInput.cookie) {
        parsed = {
          uaa: directInput.uaaToken ?? "",
          apiKey: directInput.apiKey ?? "",
          cookie: directInput.cookie ?? "",
          name: explicitName,
        }
      } else {
        const raw =
          typeof input["raw"] === "string"
            ? input["raw"]
            : typeof input["content"] === "string"
              ? input["content"]
              : typeof input["text"] === "string"
                ? input["text"]
                : JSON.stringify(input)
        parsed = parseCredential(raw)
      }
      const account = await importParsed(parsed, explicitName, "manual", remember)
      return { imported: 1, accounts: [account], errors: [] }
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
        if (creds.uaaToken !== "") {
          const who = await validateUaa(creds.uaaToken)
          const quota = await fetchQuota(creds).catch(() => null)
          return {
            ok: true,
            loginKind: loginKindLabel(creds.loginKind),
            uid: pickText(who, ["ssoUid", "uid"]),
            ...(quota === null || !quota.available ? {} : { balance: quota.availableCredits }),
          }
        }
        if (creds.apiKey !== "") {
          await probeApiKey(creds.apiKey, [0])
          return { ok: true, loginKind: loginKindLabel(creds.loginKind) }
        }
        return { ok: false, message: "账号缺少 uaa-token 或 API Key" }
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
          const id = `${INKSTONE_PREFIX}/${model.id}`
          return {
            id,
            slug: id,
            rawId: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxOutputTokens,
            reasoning: model.reasoning,
            images: model.images,
            toolCall: model.toolCall,
            available: !hidden.has(id),
          }
        }),
        hidden: [...store.state.hidden],
      }
    },
    async refreshModels() {
      const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
      const candidates = enabledAccounts()
      if (candidates.length === 0) throw fail("尚未登录书生·端砚账号", 400)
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
      throw fail(`刷新书生·端砚模型目录失败：${lastError !== "" ? lastError : "未知错误"}`, 502)
    },
    setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${INKSTONE_PREFIX}/${slug}`
      store.setHidden(full, hidden)
      return service.modelsPayload()
    },
    exportBundle() {
      return {
        format: "inkstone/accounts",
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
            uaaToken: creds.uaaToken,
            ssoUid: creds.ssoUid,
            apiKey: creds.apiKey,
            cookie: creds.cookie,
            phone: creds.phone,
            wechatName: creds.wechatName,
            nickname: creds.nickname,
            keyId: creds.keyId,
            keyName: creds.keyName,
            lastCheckinDay: creds.lastCheckinDay,
            lastCheckinMonth: creds.lastCheckinMonth,
          }
        }),
      }
    },
    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[INKSTONE_PREFIX])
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
        const uaaToken = String(row["uaaToken"] ?? "")
        const apiKey = String(row["apiKey"] ?? "")
        if (uaaToken === "" && apiKey === "") continue
        let creds: InkstoneCreds
        try {
          creds = buildCreds(
            {
              uaaToken,
              apiKey,
              cookie: String(row["cookie"] ?? ""),
              phone: String(row["phone"] ?? ""),
              wechatName: String(row["wechatName"] ?? ""),
              nickname: String(row["nickname"] ?? ""),
              name: String(row["name"] ?? ""),
              ssoUid: String(row["ssoUid"] ?? ""),
              keyId: String(row["keyId"] ?? ""),
              keyName: String(row["keyName"] ?? ""),
              lastCheckinDay: String(row["lastCheckinDay"] ?? ""),
              lastCheckinMonth: String(row["lastCheckinMonth"] ?? ""),
            },
            loginKindOf(row["loginKind"]),
          )
        } catch {
          continue
        }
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
        .map((model) => ({ id: `${INKSTONE_PREFIX}/${model.id}`, model }))
        .filter((item) => !hidden.has(item.id))
        .map(({ id, model }) => ({
          id,
          object: "model",
          created: 0,
          owned_by: INKSTONE_PREFIX,
          name: model.name,
          ...(model.contextWindow > 0 ? { context_window: model.contextWindow } : {}),
          input: model.images ? ["text", "image"] : ["text"],
          supports_tools: model.toolCall,
          supports_reasoning: model.reasoning,
          available: true,
        }))
    },
  }

  /* ---------------------------------------------------------------- 对话 */

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录并记住当日已校验；
   * 模型名必须与目录里的上游模型名一致（不区分大小写），对不上直接回 400。
   * 只用真实拉取到的缓存（不含兜底静态列表），避免用兜底目录误判新模型。
   */
  function fetchedCatalog(): InkstoneModel[] {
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

  function resolveChannel(creds: InkstoneCreds): "client" | "api_key" {
    const setting = channelSetting()
    if (setting === "api_key") return "api_key"
    if (setting === "auto") return uaaReady(creds) ? "client" : "api_key"
    return "client"
  }

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[inkstone] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const account = pickChatAccount()
    if (account === undefined) {
      writeJson(res, 401, {
        error: {
          message: "inkstone 渠道尚未登录账号，请在管理页 /inkstone 使用「API Key / 官方登录页 / 粘贴凭据」登录",
          type: "login_required",
        },
      })
      return
    }
    const raw = rawModel(model).trim()
    let creds = credsOf(account)
    let channel: "client" | "api_key" = resolveChannel(creds)
    // SystemOne 决策模型固定走 API Key 通道。
    if (raw === "intern-decision-4b") channel = "api_key"
    try {
      if (channel === "api_key" && creds.apiKey === "") {
        creds = await ensureApiKey(account)
      }
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === "number" ? (error as any).status : 502
      writeJson(res, status, {
        error: { message: errorMessage(error), type: "login_required", code: "login_required" },
      })
      return
    }
    await handleInkstoneChat(res, asRecord(body), model, {
      creds,
      channel,
      apiKey: creds.apiKey,
      ssoUid: creds.ssoUid,
      chatId: 0,
      signal,
      wantStream: asRecord(body)["stream"] === true,
      onLoginRequired: (): void => handleLoginRequired(account.id, "登录态被上游拒绝"),
    })
  }

  /* ---------------------------------------------------------------- 生命周期 */

  for (const account of enabledAccounts()) {
    void refreshCatalog(account).catch(() => undefined)
  }
  timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  return {
    slug: INKSTONE_PREFIX,
    prefix: INKSTONE_PREFIX,
    displayName: INKSTONE_DISPLAY_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    matchesModel: matchesInkstoneModel,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      resetLogin()
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      await store.flush()
    },
  }
}

export { rawModel, INKSTONE_PREFIX }
