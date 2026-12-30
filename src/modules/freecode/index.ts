/**
 * Freecode 平行渠道装配：账号池、设置、登录/导入、模型目录、备份与对话转发。
 *
 * 分层：
 * - protocol.ts      常量/类型/Cookie 导入解析/脱敏/错误分类
 * - upstream.ts      REST 客户端（会话、模型目录、额度、云项目/子对话、prompt 提交）
 * - ws.ts            RFC6455 事件流客户端与对话 reducer
 * - conversation.ts  暖项目/子对话复用、长文本分片/截断、项目清理
 * - prompt-bridge.ts RELAY 工具桥接与流式解析
 * - chat.ts          /v1/chat/completions 流水线（选号排队、分片、SSE/非流式、换号）
 * - cookie-browser.ts CDP 网页登录抓 Cookie
 * - index.ts         本文件：ParallelService + ParallelChannel
 *
 * 凭据加密落盘：AES-256-GCM，AAD = `freecode:<账号 id>`；按 userId 去重。
 */
import type { ServerResponse } from "node:http"

import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { errorMessage, fail, maskSecret } from "../parallel-kit/http.ts"
import { randomId } from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import {
  browserProxyServer,
  describeProxy,
  normalizeProxyConfig,
  parseProxyConfig,
  testProxyConnection,
  type ProxyConfig,
} from "../parallel-kit/proxy.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import type { ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"
import { AccountQueue, createChatHandler, stripFreecodePrefix, type FreecodeChatHandler } from "./chat.ts"
import { createResponsesHandler } from "./responses.ts"
import { FreecodeConversationManager, FreecodePromptTooLongError } from "./conversation.ts"
import { FreecodeCookieBrowser } from "./cookie-browser.ts"
import {
  DEFAULT_SETTINGS,
  FREECODE_ACCOUNT_LIMIT,
  FREECODE_CONTEXT_WINDOW,
  FREECODE_COOKIE_NAME,
  FREECODE_DISPLAY_NAME,
  FREECODE_FALLBACK_MODELS,
  FREECODE_MAX_TOKENS,
  FREECODE_PREFIX,
  FREECODE_SLUG,
  FREECODE_HARD_PROMPT_LIMIT,
  FreecodeApiError,
  classifyFreecodeError,
  extractSessionToken,
  maskCookie,
  normalizeFreecodeCookie,
  parseCookieCredential,
  parseCookieInputs,
  readFreecodeSettings,
  redactFreecodeText,
  resolveFreecodeUpstream,
  resolveRequestedModel,
  type FreecodeErrorInfo,
  type FreecodeModelInfo,
  type FreecodeSettings,
  type FreecodeUpstreamConfig,
  type LongPromptMode,
  type PluginsMode,
} from "./protocol.ts"
import {
  FreecodeClient,
  type FreecodeCloudTime,
  type FreecodeSessionInfo,
  type FreecodeUsageToday,
} from "./upstream.ts"

export interface FreecodeOptions {
  dataDir: string
  /** 上游地址覆盖（优先于 env；测试注入用）。 */
  upstreamConfig?: Partial<FreecodeUpstreamConfig>
}

const BUNDLE_FORMAT = "freecode/accounts"
const BUNDLE_VERSION = 1
const CATALOG_TTL_MS = 600_000
const NEW_ACCOUNT_TARGET = "new"
const MAINTAIN_INTERVAL_MS = 60_000

interface FreecodeCreds {
  cookie: string
  userId: string
  email: string
}

function emptyCreds(partial: Partial<FreecodeCreds> = {}): FreecodeCreds {
  return {
    cookie: typeof partial.cookie === "string" ? partial.cookie.trim() : "",
    userId: typeof partial.userId === "string" ? partial.userId.trim() : "",
    email: typeof partial.email === "string" ? partial.email.trim() : "",
  }
}

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function strOf(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

function envValue(name: string): string {
  const raw = process.env[name]
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : ""
}

interface CatalogState {
  models: FreecodeModelInfo[]
  defaultModel: string
  updatedAt: number
  error: string
  source: "upstream" | "fallback"
}

export async function createFreecode(options: FreecodeOptions): Promise<ParallelChannel> {
  const upstreamConfig = resolveFreecodeUpstream({
    authBase: options.upstreamConfig?.authBase ?? (envValue("FREECODE_AUTH_BASE") || undefined),
    origin: options.upstreamConfig?.origin ?? (envValue("FREECODE_ORIGIN") || undefined),
    wsBase: options.upstreamConfig?.wsBase ?? (envValue("FREECODE_WS_BASE") || undefined),
    cookieName: options.upstreamConfig?.cookieName,
  })

  const store = new ChannelStore(options.dataDir, {
    settings: { ...DEFAULT_SETTINGS, proxy: { ...DEFAULT_SETTINGS.proxy }, modelAliases: {} },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["FREECODE_SECRET_KEY"], "FREECODE_SECRET_KEY")
  const aad = (id: string) => `${FREECODE_SLUG}:${id}`
  const state = store.state

  interface Runtime {
    cooldownUntil: number
    error: string
    lastCheckedAt: number
    lastPingAt: number
    sessionInvalid: boolean
    sessionExpiresAt: number
    usageToday: FreecodeUsageToday | null
    usageAt: number
    cloudTime: FreecodeCloudTime | null
    storageFill: number | null
    storageAt: number
  }

  const runtimes = new Map<string, Runtime>()
  const accountRefreshes = new Map<string, Promise<any>>()
  const conversationManagers = new Map<string, FreecodeConversationManager>()
  let cookieBrowser: FreecodeCookieBrowser | undefined
  let roundRobin = 0
  let stopped = false
  let maintaining = false
  let lastKeepaliveAt = 0

  let catalog: CatalogState = {
    models: [...FREECODE_FALLBACK_MODELS],
    defaultModel: "",
    updatedAt: 0,
    error: "",
    source: "fallback",
  }

  /* ---------------------------------------------------------- 设置 */

  function settingsView(): FreecodeSettings {
    return readFreecodeSettings(state.settings)
  }

  function parseAliases(value: unknown): Record<string, string> {
    const out: Record<string, string> = {}
    if (typeof value === "string") {
      for (const line of value.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed === "" || trimmed.startsWith("#")) continue
        const eq = trimmed.indexOf("=")
        if (eq <= 0) continue
        const alias = trimmed.slice(0, eq).trim().toLowerCase()
        const target = trimmed.slice(eq + 1).trim()
        if (alias !== "" && target !== "") out[alias] = target
      }
      return out
    }
    for (const [alias, target] of Object.entries(asRecord(value))) {
      const name = alias.trim().toLowerCase()
      const value2 = typeof target === "string" ? target.trim() : ""
      if (name !== "" && value2 !== "") out[name] = value2
    }
    return out
  }

  function saveSettings(patch: any): FreecodeSettings {
    const body = asRecord(patch)
    const current = settingsView()
    const next: FreecodeSettings = {
      ...current,
      proxy: { ...current.proxy },
      modelAliases: { ...current.modelAliases },
    }
    const assignBool = (key: keyof FreecodeSettings): void => {
      if (typeof body[key] === "boolean") (next as Record<string, any>)[key] = body[key]
    }
    assignBool("rotate")
    assignBool("keepaliveEnabled")
    assignBool("useScratchProject")
    assignBool("resetChatPerRequest")
    assignBool("serializePerAccount")
    if (body["selectedAccountId"] !== undefined) next.selectedAccountId = String(body["selectedAccountId"] ?? "").trim()
    const numeric = (
      key:
        | "requestTimeoutSeconds"
        | "generationTimeoutSeconds"
        | "maxPromptChars"
        | "maxPromptChunks"
        | "autoCleanStoragePercent"
        | "keepaliveRefreshSec"
        | "queueWaitSeconds"
        | "maxAccountRetries",
      min: number,
      max: number,
    ): void => {
      if (body[key] === undefined) return
      const parsed = Number(body[key])
      if (!Number.isFinite(parsed)) return
      next[key] = Math.min(max, Math.max(min, Math.round(parsed)))
    }
    numeric("requestTimeoutSeconds", 15, 600)
    numeric("generationTimeoutSeconds", 60, 1200)
    numeric("maxPromptChars", 1000, FREECODE_HARD_PROMPT_LIMIT)
    numeric("maxPromptChunks", 1, 48)
    numeric("autoCleanStoragePercent", 0, 99)
    numeric("keepaliveRefreshSec", 120, 86400)
    numeric("queueWaitSeconds", 10, 600)
    numeric("maxAccountRetries", 0, 5)
    if (body["longPromptMode"] !== undefined) {
      const mode = String(body["longPromptMode"])
      if (mode !== "chunk" && mode !== "truncate" && mode !== "reject") {
        throw fail("长文本模式仅支持 chunk / truncate / reject", 400)
      }
      next.longPromptMode = mode as LongPromptMode
    }
    if (body["pluginsMode"] !== undefined) {
      const mode = String(body["pluginsMode"])
      if (mode !== "default" && mode !== "empty") throw fail("plugins 模式仅支持 default / empty", 400)
      next.pluginsMode = mode as PluginsMode
    }
    if (body["modelAliases"] !== undefined) {
      next.modelAliases = parseAliases(body["modelAliases"])
    }
    if (body["proxy"] !== undefined) {
      try {
        next.proxy = normalizeProxyConfig(body["proxy"], next.proxy)
      } catch (error) {
        throw fail(errorMessage(error), 400)
      }
    }
    state.settings = { ...state.settings, ...next }
    store.touch()
    return settingsView()
  }

  /* ---------------------------------------------------------- 代理（渠道级） */

  function activeProxy(): ParsedProxyUrl | undefined {
    const config = settingsView().proxy
    if (!config.enabled) return undefined
    try {
      return parseProxyConfig(config)
    } catch (error) {
      throw fail(`Freecode 代理配置无效：${errorMessage(error)}`, 400)
    }
  }

  function activeProxyOrUndefined(): ParsedProxyUrl | undefined {
    try {
      return activeProxy()
    } catch {
      return undefined
    }
  }

  function browserProxyArg(): string {
    const config = settingsView().proxy
    if (!config.enabled || config.host === "") return ""
    try {
      return browserProxyServer(config)
    } catch {
      return ""
    }
  }

  /* ---------------------------------------------------------- 凭据存取 */

  function credsOf(account: StoredAccount): FreecodeCreds {
    const raw = openJson<Partial<FreecodeCreds>>(account.credsEnc, aad(account.id), key)
    return emptyCreds(Object.assign({}, raw))
  }

  function saveCreds(account: StoredAccount, creds: FreecodeCreds): void {
    const clean = emptyCreds(creds)
    account.credsEnc = seal(JSON.stringify(clean), aad(account.id), key)
    account.meta = {
      ...account.meta,
      userId: clean.userId,
      email: clean.email,
      mask: clean.cookie === "" ? "" : maskCookie(clean.cookie),
    }
    account.updatedAt = Date.now()
    store.touch()
  }

  function applySessionCookie(account: StoredAccount, cookie: string): void {
    const clean = cookie.trim()
    if (clean === "" || extractSessionToken(clean) === "") return
    const creds = credsOf(account)
    if (creds.cookie === clean) return
    saveCreds(account, { ...creds, cookie: clean })
  }

  function clientForCookie(cookie: string, onCookie?: (cookie: string) => void): FreecodeClient {
    const settings = settingsView()
    return new FreecodeClient({
      config: upstreamConfig,
      cookie,
      onCookie,
      proxy: activeProxyOrUndefined(),
      timeoutMs: settings.requestTimeoutSeconds * 1000,
      logger: { warn: (message) => console.warn(message), info: (message) => console.info(message) },
    })
  }

  function accountClient(account: StoredAccount): FreecodeClient {
    const creds = credsOf(account)
    if (creds.cookie === "") throw fail("Freecode 账号缺少 Cookie，请重新登录或导入凭据", 400)
    const client = clientForCookie(creds.cookie, (cookie) => applySessionCookie(account, cookie))
    return client
  }

  function accountLabel(account: StoredAccount): string {
    const creds = credsOf(account)
    return account.name || creds.email || creds.userId || "Freecode 账号"
  }

  /* ---------------------------------------------------------- 运行时状态 */

  function runtimeOf(id: string): Runtime {
    let rt = runtimes.get(id)
    if (rt !== undefined) return rt
    const stored = asRecord(store.account(id)?.status)
    rt = {
      cooldownUntil: Number(stored["cooldownUntil"] ?? 0) || 0,
      error: typeof stored["error"] === "string" ? stored["error"] : "",
      lastCheckedAt: Number(stored["lastCheckedAt"] ?? 0) || 0,
      lastPingAt: Number(stored["lastPingAt"] ?? 0) || 0,
      sessionInvalid: stored["sessionInvalid"] === true,
      sessionExpiresAt: Number(stored["sessionExpiresAt"] ?? 0) || 0,
      usageToday:
        stored["usageToday"] !== null && typeof stored["usageToday"] === "object"
          ? (stored["usageToday"] as FreecodeUsageToday)
          : null,
      usageAt: Number(stored["usageAt"] ?? 0) || 0,
      cloudTime:
        stored["cloudTime"] !== null && typeof stored["cloudTime"] === "object"
          ? (stored["cloudTime"] as FreecodeCloudTime)
          : null,
      storageFill: typeof stored["storageFill"] === "number" ? stored["storageFill"] : null,
      storageAt: Number(stored["storageAt"] ?? 0) || 0,
    }
    runtimes.set(id, rt)
    return rt
  }

  function persistRuntime(account: StoredAccount, rt: Runtime): void {
    account.status = {
      ...account.status,
      cooldownUntil: rt.cooldownUntil,
      error: rt.error,
      sessionInvalid: rt.sessionInvalid,
      sessionExpiresAt: rt.sessionExpiresAt,
      lastCheckedAt: rt.lastCheckedAt,
      lastPingAt: rt.lastPingAt,
      usageToday: rt.usageToday,
      usageAt: rt.usageAt,
      cloudTime: rt.cloudTime,
      storageFill: rt.storageFill,
      storageAt: rt.storageAt,
    }
    store.touch()
  }

  function sessionExpired(rt: Runtime, now = Date.now()): boolean {
    if (rt.sessionInvalid) return true
    return rt.sessionExpiresAt > 0 && rt.sessionExpiresAt <= now
  }

  function usable(account: StoredAccount, now = Date.now()): boolean {
    if (!account.enabled) return false
    const creds = credsOf(account)
    if (creds.cookie === "" || extractSessionToken(creds.cookie) === "") return false
    const rt = runtimeOf(account.id)
    if (sessionExpired(rt, now)) return false
    if (rt.cooldownUntil > now) return false
    return true
  }

  function findAccountByUserId(userId: string, exceptId?: string): StoredAccount | undefined {
    if (userId === "") return undefined
    return state.accounts.find((account) => account.id !== exceptId && credsOf(account).userId === userId)
  }

  /* ---------------------------------------------------------- 账号视图 */

  function accountView(account: StoredAccount): Record<string, any> {
    const creds = credsOf(account)
    const rt = runtimeOf(account.id)
    const now = Date.now()
    const cooldown = rt.cooldownUntil > now
    const expired = sessionExpired(rt, now)
    const usage = rt.usageToday
    const usageView =
      usage === null
        ? undefined
        : {
            used_ratio: usage.usedRatio,
            resets_at: usage.resetsAt,
            messages: usage.messages,
            tokens: usage.tokens,
            // 面板 usage 汇总字段：剩余日额度百分比
            remaining: Math.max(0, Math.round((1 - usage.usedRatio) * 100)),
            total: 100,
            ...(rt.cloudTime !== null
              ? {
                  cloud_used_ms: rt.cloudTime.usedMs,
                  cloud_limit_ms: rt.cloudTime.limitMs,
                  cloud_resets_at: rt.cloudTime.resetsAt,
                  cloud_can_start: rt.cloudTime.canStart,
                }
              : {}),
            ...(rt.storageFill !== null ? { storage_fill: rt.storageFill } : {}),
          }
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      account: accountLabel(account),
      accountId: creds.userId,
      userId: creds.userId,
      email: creds.email,
      username: creds.email,
      mask: creds.cookie === "" ? "" : maskSecret(extractSessionToken(creds.cookie)),
      hasCookie: creds.cookie !== "",
      sessionValid: !expired,
      sessionExpiresAt: rt.sessionExpiresAt || undefined,
      error: expired ? `登录态已失效：${rt.error || "请重新登录"}` : cooldown ? rt.error || "冷却中" : rt.error,
      cooldownUntil: cooldown ? rt.cooldownUntil : 0,
      lastCheckedAt: rt.lastCheckedAt || undefined,
      lastPingAt: rt.lastPingAt || undefined,
      models: catalog.models.length,
      usage: usageView,
      cloudTime: rt.cloudTime ?? undefined,
      storageFill: rt.storageFill ?? undefined,
      checkinSupported: false,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function redactedError(error: unknown, account?: StoredAccount): string {
    const secrets = account ? [credsOf(account).cookie] : []
    let text = errorMessage(error)
    for (const secret of secrets) {
      if (secret !== "") text = text.split(secret).join("<cookie>")
    }
    return redactFreecodeText(text)
  }

  /* ---------------------------------------------------------- 账号落盘与导入 */

  function defaultAccountName(creds: FreecodeCreds, id: string): string {
    return (creds.email || `Freecode ${id.slice(-4)}`).slice(0, 48)
  }

  interface UpsertOptions {
    name?: string
    rowId?: string
    enabled?: boolean
  }

  function upsertLocalAccount(
    creds: FreecodeCreds,
    opts: UpsertOptions = {},
  ): { account: StoredAccount; created: boolean } {
    const clean = emptyCreds(creds)
    if (clean.cookie === "" || extractSessionToken(clean.cookie) === "") {
      throw fail("Freecode 凭据缺少会话 Cookie", 400)
    }
    const rowAccount = opts.rowId !== undefined ? store.account(opts.rowId) : undefined
    const existing =
      rowAccount ??
      findAccountByUserId(clean.userId) ??
      state.accounts.find((account) => credsOf(account).cookie === clean.cookie)
    if (existing !== undefined) {
      const previous = credsOf(existing)
      const merged = emptyCreds({
        cookie: clean.cookie || previous.cookie,
        userId: clean.userId || previous.userId,
        email: clean.email || previous.email,
      })
      saveCreds(existing, merged)
      if (opts.name !== undefined && opts.name.trim() !== "") existing.name = opts.name.trim().slice(0, 48)
      if (opts.enabled !== undefined) existing.enabled = opts.enabled
      const rt = runtimeOf(existing.id)
      rt.sessionInvalid = false
      rt.cooldownUntil = 0
      rt.error = ""
      persistRuntime(existing, rt)
      return { account: existing, created: false }
    }
    if (state.accounts.length >= FREECODE_ACCOUNT_LIMIT) {
      throw fail(`最多保存 ${FREECODE_ACCOUNT_LIMIT} 个 Freecode 账号`, 400)
    }
    const requestedId = typeof opts.rowId === "string" ? opts.rowId.trim() : ""
    const id = requestedId !== "" && store.account(requestedId) === undefined ? requestedId : randomId("freecode")
    const now = Date.now()
    const account: StoredAccount = {
      id,
      name: (opts.name !== undefined && opts.name.trim() !== ""
        ? opts.name.trim()
        : defaultAccountName(clean, id)
      ).slice(0, 48),
      enabled: opts.enabled !== false,
      credsEnc: seal(JSON.stringify(clean), aad(id), key),
      meta: { userId: clean.userId, email: clean.email, mask: maskCookie(clean.cookie) },
      status: {},
      createdAt: now,
      updatedAt: now,
    }
    state.accounts.push(account)
    const rt = runtimeOf(id)
    rt.lastCheckedAt = now
    persistRuntime(account, rt)
    if (settingsView().selectedAccountId === "") {
      state.settings = { ...state.settings, selectedAccountId: id }
      store.touch()
    }
    return { account, created: true }
  }

  /** 导入（在线验活 + 按 userId 去重）。 */
  async function addFromCredential(
    cookieInput: string,
    opts: { name?: string; enabled?: boolean } = {},
  ): Promise<StoredAccount> {
    const cookie = normalizeFreecodeCookie(cookieInput)
    if (extractSessionToken(cookie) === "") throw fail("Freecode 凭据缺少有效的会话 Cookie / 令牌", 400)
    if (cookie.length > 16384 || /[\r\n\0]/.test(cookie)) throw fail("Cookie 格式无效（请粘贴单行 Cookie）", 400)
    const client = clientForCookie(cookie)
    let session: FreecodeSessionInfo
    try {
      session = await client.getSession()
    } catch (error) {
      if (error instanceof FreecodeApiError) {
        if (error.info.kind === "auth_fatal") throw fail("Cookie 无效或已过期，请重新登录 Freecode", 400)
        throw fail(`验证 Freecode 登录态失败：${error.info.message}`, 502)
      }
      throw fail(`验证 Freecode 登录态失败：${errorMessage(error)}`, 502)
    }
    // 可能已吸收续期 Set-Cookie
    const { account } = upsertLocalAccount(
      { cookie: client.cookie, userId: session.userId, email: session.email },
      opts,
    )
    const rt = runtimeOf(account.id)
    rt.sessionInvalid = false
    rt.sessionExpiresAt = session.expiresAt
    rt.cooldownUntil = 0
    rt.error = ""
    if (account.name === "" || account.name === "未命名") {
      account.name = defaultAccountName(credsOf(account), account.id)
    }
    persistRuntime(account, rt)
    return account
  }

  /** 用 Chrome 窗口抓到的 Cookie 落盘（新建或更新指定账号）。 */
  async function saveCapturedCookie(
    identity: { cookie: string; userId: string; email: string },
    targetId: string,
  ): Promise<{ accountId: string; message: string }> {
    const cookie = normalizeFreecodeCookie(identity.cookie)
    if (extractSessionToken(cookie) === "") throw fail("抓取到的 Cookie 缺少会话令牌", 400)
    if (targetId === NEW_ACCOUNT_TARGET) {
      const existing = findAccountByUserId(identity.userId)
      if (existing !== undefined) {
        const previous = credsOf(existing)
        saveCreds(
          existing,
          emptyCreds({ ...previous, cookie, userId: identity.userId, email: identity.email || previous.email }),
        )
        const rt = runtimeOf(existing.id)
        rt.sessionInvalid = false
        rt.cooldownUntil = 0
        rt.error = ""
        persistRuntime(existing, rt)
        void refreshAccountInternal(existing).catch(() => undefined)
        return { accountId: existing.id, message: "网页登录成功，已更新已有账号的 Cookie" }
      }
      const { account } = upsertLocalAccount({ cookie, userId: identity.userId, email: identity.email })
      void refreshAccountInternal(account).catch(() => undefined)
      return { accountId: account.id, message: "网页登录成功，已保存 Cookie" }
    }
    const target = store.account(targetId)
    if (target === undefined) throw fail("账号不存在", 404)
    const previous = credsOf(target)
    if (previous.userId !== "" && previous.userId !== identity.userId) {
      throw fail("该 Cookie 属于其他账号，未覆盖现有登录态", 400)
    }
    saveCreds(
      target,
      emptyCreds({ ...previous, cookie, userId: identity.userId, email: identity.email || previous.email }),
    )
    target.enabled = true
    const rt = runtimeOf(target.id)
    rt.sessionInvalid = false
    rt.cooldownUntil = 0
    rt.error = ""
    persistRuntime(target, rt)
    void refreshAccountInternal(target).catch(() => undefined)
    return { accountId: target.id, message: "已自动抓取并保存登录 Cookie" }
  }

  function parseImportCredentials(body: any): ReturnType<typeof parseCookieInputs> {
    const input = asRecord(body)
    const rawText = [input["raw"], input["content"], input["text"], input["credentials"]].find(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    )
    if (rawText !== undefined) return parseCookieInputs(rawText)
    if (Object.keys(input).length === 0) return []
    const single = parseCookieCredential(JSON.stringify(input))
    return single === undefined ? [] : [single]
  }

  async function importAccount(body: any): Promise<any> {
    const credentials = parseImportCredentials(body)
    if (credentials.length === 0) {
      throw fail("没有可导入的 Freecode 凭据：请粘贴 Cookie / cURL / 裸令牌，或 Cookie-Editor 导出的 JSON", 400)
    }
    const nameOverride = strOf(asRecord(body)["name"])
    let imported = 0
    const errors: string[] = []
    for (const cred of credentials) {
      try {
        const cookie = cred.cookie !== "" ? cred.cookie : `${FREECODE_COOKIE_NAME}=${cred.token}`
        await addFromCredential(cookie, { name: nameOverride || cred.name || cred.email })
        imported += 1
      } catch (error) {
        errors.push(redactFreecodeText(errorMessage(error)))
      }
    }
    if (imported === 0) throw fail(`导入失败：${errors[0] ?? "凭据无效"}`, 400)
    void refreshCatalog(true).catch(() => undefined)
    return { imported, errors }
  }

  /** 手动补充 / 更新 Cookie（校验身份后落盘；空串清除 Cookie）。 */
  async function updateCookie(id: string, raw: string): Promise<void> {
    const account = store.account(id)
    if (account === undefined) throw fail("账号不存在", 404)
    const cookie = normalizeFreecodeCookie(raw)
    if (raw.trim() === "" || extractSessionToken(cookie) === "") {
      const creds = credsOf(account)
      saveCreds(account, emptyCreds({ ...creds, cookie: "" }))
      const rt = runtimeOf(id)
      rt.error = ""
      rt.sessionInvalid = true
      persistRuntime(account, rt)
      return
    }
    if (cookie.length > 16384 || /[\r\n\0]/.test(cookie)) throw fail("请粘贴单行 Cookie（最多 16384 字符）", 400)
    const client = clientForCookie(cookie)
    let session: FreecodeSessionInfo
    try {
      session = await client.getSession()
    } catch (error) {
      if (error instanceof FreecodeApiError && error.info.kind === "auth_fatal") {
        throw fail("Cookie 无效或已失效", 400)
      }
      throw fail(`验证 Cookie 失败：${redactFreecodeText(errorMessage(error))}`, 502)
    }
    const creds = credsOf(account)
    if (creds.userId !== "" && creds.userId !== session.userId) {
      throw fail("该 Cookie 属于其他账号，未覆盖现有登录态", 400)
    }
    saveCreds(
      account,
      emptyCreds({ cookie: client.cookie, userId: session.userId, email: session.email || creds.email }),
    )
    account.enabled = true
    const rt = runtimeOf(id)
    rt.sessionInvalid = false
    rt.cooldownUntil = 0
    rt.error = ""
    rt.sessionExpiresAt = session.expiresAt
    persistRuntime(account, rt)
  }

  /* ---------------------------------------------------------- 浏览器网页登录 */

  function browserInstance(): FreecodeCookieBrowser {
    cookieBrowser ??= new FreecodeCookieBrowser({
      verify: async (capture) => {
        const client = clientForCookie(capture.cookie)
        const session = await client.getSession()
        return { cookie: client.cookie, userId: session.userId, email: session.email }
      },
      save: (identity, targetId) => saveCapturedCookie(identity, targetId),
    })
    return cookieBrowser
  }

  async function cookieLoginStart(id: string, body: any): Promise<any> {
    const targetId = strOf(asRecord(body)["targetId"]) || id || NEW_ACCOUNT_TARGET
    if (targetId !== NEW_ACCOUNT_TARGET && store.account(targetId) === undefined) {
      throw fail("账号不存在", 404)
    }
    try {
      return await browserInstance().start(targetId, {
        proxyServer: browserProxyArg(),
        origin: upstreamConfig.origin,
      })
    } catch (error) {
      throw fail(errorMessage(error), 500)
    }
  }

  function cookieLoginPoll(id: string): any {
    if (cookieBrowser === undefined) {
      return { status: "idle", error: "", browser: "", hint: "没有进行中的浏览器登录" }
    }
    return cookieBrowser.poll(id)
  }

  function cookieLoginCancel(id: string): any {
    const stateView = cookieBrowser?.poll(id)
    if (stateView !== undefined && stateView.status !== "idle" && stateView.status !== "waiting") {
      return { ok: true }
    }
    return cookieBrowser?.cancel(id) ?? { ok: true }
  }

  /* ---------------------------------------------------------- 刷新与探活 */

  function refreshAccountInternal(account: StoredAccount): Promise<Record<string, any>> {
    const existing = accountRefreshes.get(account.id)
    if (existing !== undefined) return existing
    const task = (async () => {
      try {
        const creds = credsOf(account)
        if (creds.cookie === "") throw fail("账号缺少 Cookie，请重新登录", 400)
        const rt = runtimeOf(account.id)
        const client = clientForCookie(creds.cookie, (cookie) => applySessionCookie(account, cookie))
        let session: FreecodeSessionInfo
        try {
          session = await client.getSession()
        } catch (error) {
          if (error instanceof FreecodeApiError && error.info.disableAccount) {
            rt.sessionInvalid = true
          }
          rt.error = redactedError(error, account).slice(0, 300)
          rt.lastCheckedAt = Date.now()
          if (error instanceof FreecodeApiError && error.info.cooldownMs > 0) {
            rt.cooldownUntil = Math.max(rt.cooldownUntil, Date.now() + error.info.cooldownMs)
          }
          persistRuntime(account, rt)
          throw error
        }
        rt.sessionInvalid = false
        rt.sessionExpiresAt = session.expiresAt
        rt.lastPingAt = Date.now()
        rt.lastCheckedAt = Date.now()
        rt.error = ""
        if (creds.userId !== "" && creds.userId !== session.userId) {
          throw fail("凭据账号与已存身份不一致", 409)
        }
        const nextCreds = emptyCreds({
          cookie: client.cookie,
          userId: session.userId,
          email: session.email || creds.email,
        })
        saveCreds(account, nextCreds)
        if (account.name === "" || account.name === "未命名") {
          account.name = defaultAccountName(nextCreds, account.id)
        }

        const [usageResult, cloudResult, storageResult, modelsResult] = await Promise.allSettled([
          client.getUsageToday(),
          client.getCloudTime(),
          client.getStorage(),
          client.getFundedModels(),
        ])
        if (usageResult.status === "fulfilled") {
          rt.usageToday = usageResult.value
          rt.usageAt = Date.now()
        } else {
          rt.error = redactedError(usageResult.reason, account).slice(0, 200) || "额度查询失败"
        }
        if (cloudResult.status === "fulfilled") {
          rt.cloudTime = cloudResult.value
          if (!cloudResult.value.canStart && cloudResult.value.resetsAt > Date.now()) {
            rt.cooldownUntil = Math.max(rt.cooldownUntil, cloudResult.value.resetsAt)
          }
        }
        if (storageResult.status === "fulfilled") {
          rt.storageFill = storageResult.value.fill
          rt.storageAt = Date.now()
        }
        if (modelsResult.status === "fulfilled" && modelsResult.value.models.length > 0) {
          applyCatalog(modelsResult.value.models, modelsResult.value.defaultModel, "upstream")
        }
        persistRuntime(account, rt)
        // 存储占用过高：自动清理该账号的 API 自有项目（不阻塞刷新结果）；阈值 0 表示关闭。
        const cleanThreshold = settingsView().autoCleanStoragePercent
        if (cleanThreshold > 0 && rt.storageFill !== null && rt.storageFill * 100 >= cleanThreshold) {
          void conversationManagerFor(account.id)
            .cleanupProjects()
            .catch(() => undefined)
        }
        return { ok: true, account: accountView(account), accounts: state.accounts.map(accountView) }
      } finally {
        accountRefreshes.delete(account.id)
      }
    })()
    accountRefreshes.set(account.id, task)
    return task
  }

  /* ---------------------------------------------------------- 模型目录 */

  function applyCatalog(models: FreecodeModelInfo[], defaultModel: string, source: CatalogState["source"]): void {
    const list = models.length > 0 ? models : [...FREECODE_FALLBACK_MODELS]
    catalog = {
      models: list,
      defaultModel: defaultModel || catalog.defaultModel,
      updatedAt: Date.now(),
      error: "",
      source,
    }
    state.extra = {
      ...state.extra,
      models: { models: catalog.models, defaultModel: catalog.defaultModel, updatedAt: catalog.updatedAt },
    }
    store.touch()
  }

  function hydrateCatalog(): void {
    const stored = asRecord(state.extra["models"])
    const rawList = Array.isArray(stored["models"]) ? stored["models"] : []
    const models: FreecodeModelInfo[] = []
    const seen = new Set<string>()
    for (const item of rawList) {
      const raw = asRecord(item)
      const id = strOf(raw["id"])
      if (id === "" || seen.has(id)) continue
      seen.add(id)
      models.push({ id, label: strOf(raw["label"]) || id })
    }
    if (models.length > 0) {
      catalog = {
        models,
        defaultModel: strOf(stored["defaultModel"]),
        updatedAt: Number(stored["updatedAt"] ?? 0) || 0,
        error: "",
        source: "upstream",
      }
    }
  }

  hydrateCatalog()

  function catalogAccount(): StoredAccount | undefined {
    const now = Date.now()
    const usableAccount = state.accounts.find((account) => usable(account, now))
    if (usableAccount !== undefined) return usableAccount
    // 目录刷新不消耗额度：冷却中的账号也允许用来拉模型列表
    return state.accounts.find((account) => account.enabled && credsOf(account).cookie !== "")
  }

  async function refreshCatalog(force = false): Promise<CatalogState> {
    const now = Date.now()
    if (!force && catalog.updatedAt > 0 && now - catalog.updatedAt < CATALOG_TTL_MS) return catalog
    const account = catalogAccount()
    if (account === undefined) {
      catalog = { ...catalog, error: "还没有可用账号" }
      return catalog
    }
    try {
      const client = accountClient(account)
      const result = await client.getFundedModels()
      if (result.models.length > 0) {
        applyCatalog(result.models, result.defaultModel, "upstream")
      } else {
        catalog = { ...catalog, updatedAt: Date.now(), error: "上游模型目录为空，已使用兜底目录" }
      }
    } catch (error) {
      catalog = { ...catalog, error: redactedError(error, account).slice(0, 200) }
    }
    return catalog
  }

  function hiddenSet(): Set<string> {
    return new Set(state.hidden)
  }

  function modelList(): Record<string, any>[] {
    const settings = settingsView()
    const hidden = hiddenSet()
    const entries = catalog.models
    const available = new Set(entries.map((entry) => entry.id))
    const models: Record<string, any>[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      const id = `${FREECODE_PREFIX}/${entry.id}`
      if (seen.has(id)) continue
      seen.add(id)
      const isHidden = hidden.has(id) || hidden.has(entry.id)
      models.push({
        id,
        slug: id,
        rawId: entry.id,
        name: entry.id,
        label: entry.label,
        description: entry.label !== entry.id ? entry.label : `${Math.round(FREECODE_CONTEXT_WINDOW / 1000)}k ctx`,
        protocol: "openai",
        available: !isHidden,
        context_window: FREECODE_CONTEXT_WINDOW,
        max_tokens: FREECODE_MAX_TOKENS,
        contextWindow: FREECODE_CONTEXT_WINDOW,
        maxTokens: FREECODE_MAX_TOKENS,
        vision: true,
        reasoning: true,
        toolCall: true,
      })
    }
    for (const alias of Object.keys(settings.modelAliases).sort()) {
      if (alias === "*") continue
      const target = settings.modelAliases[alias]!
      if (!available.has(target)) continue
      const id = `${FREECODE_PREFIX}/${alias}`
      if (seen.has(id)) continue
      const targetHidden = hidden.has(`${FREECODE_PREFIX}/${target}`) || hidden.has(target)
      if (targetHidden || hidden.has(id) || hidden.has(alias)) continue
      seen.add(id)
      models.push({
        id,
        slug: id,
        rawId: target,
        name: alias,
        aliasOf: target,
        description: `别名 → ${target}`,
        protocol: "openai",
        available: true,
        context_window: FREECODE_CONTEXT_WINDOW,
        max_tokens: FREECODE_MAX_TOKENS,
        vision: true,
        reasoning: true,
        toolCall: true,
      })
    }
    return models
  }

  function listModelsOpenAi(): Record<string, any>[] {
    const settings = settingsView()
    const hidden = hiddenSet()
    const entries = catalog.models
    const available = new Set(entries.map((entry) => entry.id))
    const out: Record<string, any>[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      const id = `${FREECODE_PREFIX}/${entry.id}`
      if (hidden.has(id) || hidden.has(entry.id) || seen.has(id)) continue
      seen.add(id)
      out.push({
        id,
        object: "model",
        created: 0,
        owned_by: FREECODE_PREFIX,
        name: entry.id,
        description: entry.label !== entry.id ? entry.label : `${Math.round(FREECODE_CONTEXT_WINDOW / 1000)}k ctx`,
        context_window: FREECODE_CONTEXT_WINDOW,
        max_tokens: FREECODE_MAX_TOKENS,
        input: ["text", "image"],
        tool_call: true,
        reasoning: true,
      })
    }
    for (const alias of Object.keys(settings.modelAliases).sort()) {
      if (alias === "*") continue
      const target = settings.modelAliases[alias]!
      if (!available.has(target)) continue
      const id = `${FREECODE_PREFIX}/${alias}`
      if (seen.has(id) || hidden.has(id) || hidden.has(alias)) continue
      if (hidden.has(`${FREECODE_PREFIX}/${target}`) || hidden.has(target)) continue
      seen.add(id)
      out.push({
        id,
        object: "model",
        created: 0,
        owned_by: FREECODE_PREFIX,
        name: alias,
        alias_of: target,
        description: `别名 → ${target}`,
        context_window: FREECODE_CONTEXT_WINDOW,
        max_tokens: FREECODE_MAX_TOKENS,
        input: ["text", "image"],
        tool_call: true,
        reasoning: true,
      })
    }
    return out
  }

  const modelCheck = createDailyModelCheck({
    bare: (requested) =>
      resolveRequestedModel(
        stripFreecodePrefix(requested, FREECODE_PREFIX),
        settingsView().modelAliases,
        catalog.models,
        catalog.defaultModel,
      ),
    names: () => catalog.models.map((entry) => entry.id),
    refresh: () => refreshCatalog(true),
    fetchedAt: () => catalog.updatedAt,
    lastCheckDay: () =>
      typeof state.extra["lastModelCheckDay"] === "string" ? state.extra["lastModelCheckDay"] : undefined,
    setCheckDay: (day) => {
      state.extra = { ...state.extra, lastModelCheckDay: day }
      store.touch()
    },
  })

  /* ---------------------------------------------------------- 账号选择 */

  function pickOrder(exclude: Set<string>): StoredAccount[] {
    const settings = settingsView()
    const now = Date.now()
    const list = state.accounts.filter((account) => usable(account, now) && !exclude.has(account.id))
    if (list.length === 0) return []
    if (settings.rotate) {
      roundRobin = (roundRobin + 1) % list.length
      return [...list.slice(roundRobin), ...list.slice(0, roundRobin)]
    }
    const selected = list.find((account) => account.id === settings.selectedAccountId)
    return selected !== undefined ? [selected, ...list.filter((account) => account.id !== selected.id)] : list
  }

  function selectedAccountId(): string {
    const settings = settingsView()
    if (settings.rotate) return ""
    const enabled = state.accounts.filter((account) => account.enabled)
    const selected = enabled.find((account) => account.id === settings.selectedAccountId)
    return selected?.id ?? enabled[0]?.id ?? ""
  }

  function pickAccount(exclude: Set<string>): { id: string; cookie: string } | undefined {
    const account = pickOrder(exclude)[0]
    if (account === undefined) return undefined
    const creds = credsOf(account)
    if (creds.cookie === "") return undefined
    return { id: account.id, cookie: creds.cookie }
  }

  /* ---------------------------------------------------------- 对话失败/成功回写 */

  function conversationManagerFor(accountId: string): FreecodeConversationManager {
    let manager = conversationManagers.get(accountId)
    if (manager === undefined) {
      manager = new FreecodeConversationManager({
        client: () => {
          const account = store.account(accountId)
          if (account === undefined) throw fail("Freecode 账号不存在", 404)
          const creds = credsOf(account)
          if (creds.cookie === "") throw fail("Freecode 账号缺少 Cookie", 400)
          return clientForCookie(creds.cookie, (cookie) => applySessionCookie(account, cookie))
        },
        settings: () => settingsView(),
        logger: { warn: (message) => console.warn(message), info: (message) => console.info(message) },
      })
      conversationManagers.set(accountId, manager)
    }
    return manager
  }

  function reportError(accountId: string, info: FreecodeErrorInfo): void {
    const account = store.account(accountId)
    if (account === undefined) return
    const rt = runtimeOf(accountId)
    const now = Date.now()
    rt.error = redactFreecodeText(info.message).slice(0, 300)
    rt.lastCheckedAt = now
    const resetsRemaining = info.resetsAt > now ? info.resetsAt - now : 0
    const cooldown = Math.max(info.cooldownMs, resetsRemaining)
    if (cooldown > 0) rt.cooldownUntil = Math.max(rt.cooldownUntil, now + cooldown)
    if (info.disableAccount) rt.sessionInvalid = true
    persistRuntime(account, rt)
    if (info.kind === "project_limit") {
      // 项目数量达上限：异步清理 API 自有项目（保留暖项目），不阻塞错误返回。
      void conversationManagerFor(accountId)
        .cleanupProjects()
        .catch(() => undefined)
    }
  }

  function reportSuccess(accountId: string): void {
    const account = store.account(accountId)
    if (account === undefined) return
    const rt = runtimeOf(accountId)
    rt.error = ""
    rt.cooldownUntil = 0
    rt.lastCheckedAt = Date.now()
    rt.lastPingAt = Date.now()
    rt.sessionInvalid = false
    persistRuntime(account, rt)
  }

  /* ---------------------------------------------------------- 定时维护 */

  async function maintain(): Promise<void> {
    if (stopped || maintaining) return
    maintaining = true
    try {
      const settings = settingsView()
      const now = Date.now()
      if (settings.keepaliveEnabled && now - lastKeepaliveAt >= settings.keepaliveRefreshSec * 1000) {
        lastKeepaliveAt = now
        for (const account of state.accounts) {
          if (!account.enabled) continue
          const creds = credsOf(account)
          if (creds.cookie === "") continue
          try {
            await refreshAccountInternal(account)
            const rt = runtimeOf(account.id)
            if (
              settings.autoCleanStoragePercent > 0 &&
              rt.storageFill !== null &&
              rt.storageFill * 100 >= settings.autoCleanStoragePercent
            ) {
              await conversationManagerFor(account.id)
                .cleanupProjects()
                .catch(() => undefined)
            }
          } catch (error) {
            console.warn(`[freecode] 账号 ${accountLabel(account)} 保活失败：${redactedError(error, account)}`)
          }
        }
      }
      if (state.accounts.length > 0 && Date.now() - catalog.updatedAt >= CATALOG_TTL_MS) {
        await refreshCatalog(false).catch(() => undefined)
      }
    } finally {
      maintaining = false
    }
  }

  /* ---------------------------------------------------------- 服务接口 */

  const accountQueue = new AccountQueue()
  const chatDeps = {
    settings: () => settingsView(),
    upstreamConfig,
    proxy: () => activeProxyOrUndefined(),
    pickAccount,
    clientFor: (account: { id: string; cookie: string }) => {
      const stored = store.account(account.id)
      return new FreecodeClient({
        config: upstreamConfig,
        cookie: account.cookie,
        onCookie: (cookie) => {
          if (stored !== undefined) applySessionCookie(stored, cookie)
        },
        proxy: activeProxyOrUndefined(),
        timeoutMs: settingsView().requestTimeoutSeconds * 1000,
        logger: { warn: (message) => console.warn(message), info: (message) => console.info(message) },
      })
    },
    reportError,
    reportSuccess,
    conversationFor: (accountId: string) => conversationManagerFor(accountId),
    models: () => catalog.models,
    defaultModel: () => catalog.defaultModel || "muse-ember",
    checkModel: (res: any, requested: string) => modelCheck.rejectMismatch(res, requested),
    logger: { warn: (message: string) => console.warn(message), info: (message: string) => console.info(message) },
  }
  const handleChat: FreecodeChatHandler = createChatHandler(chatDeps, accountQueue)
  const handleResponses = createResponsesHandler(chatDeps, accountQueue)

  const service: ParallelService = {
    slug: FREECODE_SLUG,
    prefix: FREECODE_PREFIX,
    displayName: FREECODE_DISPLAY_NAME,

    system() {
      const settings = settingsView()
      return {
        slug: FREECODE_SLUG,
        prefix: FREECODE_PREFIX,
        displayName: FREECODE_DISPLAY_NAME,
        accounts: state.accounts.length,
        models: listModelsOpenAi().length,
        loginMethods: ["cookie_browser", "cookie_paste"],
        supportsCookieLogin: true,
        supportsCheckin: false,
        supportsProxy: true,
        proxyEnabled: settings.proxy.enabled,
        proxy: describeProxy(settings.proxy),
        supportsSelectAccount: true,
        supportsRotate: true,
        supportsKeepalive: true,
        supportsImport: true,
        supportsModelRefresh: true,
        modelsSource: catalog.source,
        modelsStale: catalog.updatedAt > 0 && Date.now() - catalog.updatedAt > CATALOG_TTL_MS,
        modelsError: catalog.error,
        longPromptMode: settings.longPromptMode,
      }
    },

    settings: () => settingsView(),
    saveSettings,

    async testProxy(body) {
      const current = settingsView().proxy
      let config: ProxyConfig
      try {
        // 测试时强制视为启用，暂未保存也能校验主机/端口与连通性。
        config = normalizeProxyConfig({ ...current, ...asRecord(body), enabled: true }, current)
      } catch (error) {
        throw fail(errorMessage(error), 400)
      }
      return testProxyConnection(config, `${upstreamConfig.authBase}/`, 12_000)
    },

    accounts: () => state.accounts.map(accountView),
    selectedAccountId,

    selectAccount(id: string) {
      const account = store.account(id)
      if (account === undefined) throw fail("账号不存在", 404)
      account.enabled = true
      state.settings = { ...state.settings, selectedAccountId: id, rotate: false }
      store.touch()
      return { selectedId: id }
    },

    cookieLoginStart,
    cookieLoginPoll,
    cookieLoginCancel,

    importAccount,

    async updateAccount(
      id: string,
      patch: { name?: string; enabled?: boolean; clearRestriction?: boolean; cookie?: string },
    ) {
      const account = store.account(id)
      if (account === undefined) throw fail("账号不存在", 404)
      if (patch.name !== undefined && patch.name.trim() !== "") account.name = patch.name.trim().slice(0, 48)
      if (patch.enabled !== undefined) {
        account.enabled = patch.enabled
        if (patch.enabled) runtimeOf(id).cooldownUntil = 0
      }
      if (patch.clearRestriction === true) {
        const rt = runtimeOf(id)
        rt.cooldownUntil = 0
        rt.error = ""
        rt.sessionInvalid = false
        persistRuntime(account, rt)
      }
      if (patch.cookie !== undefined) {
        await updateCookie(id, patch.cookie)
      }
      account.updatedAt = Date.now()
      store.touch()
      return accountView(account)
    },

    removeAccount(id: string) {
      const index = state.accounts.findIndex((account) => account.id === id)
      if (index < 0) throw fail("账号不存在", 404)
      state.accounts.splice(index, 1)
      runtimes.delete(id)
      accountRefreshes.delete(id)
      conversationManagers.delete(id)
      if (settingsView().selectedAccountId === id) {
        state.settings = { ...state.settings, selectedAccountId: state.accounts[0]?.id ?? "" }
      }
      store.touch()
    },

    async refreshAccount(id: string) {
      const account = store.account(id)
      if (account === undefined) throw fail("账号不存在", 404)
      try {
        return await refreshAccountInternal(account)
      } catch (error) {
        if (error instanceof FreecodeApiError)
          throw fail(`刷新 Freecode 账号失败：${redactedError(error, account)}`, 502)
        if (error instanceof Error && (error as { status?: number }).status !== undefined) throw error
        throw fail(`刷新 Freecode 账号失败：${redactedError(error, account)}`, 502)
      }
    },

    async testAccount(id: string) {
      const account = store.account(id)
      if (account === undefined) throw fail("账号不存在", 404)
      const startedAt = Date.now()
      try {
        const creds = credsOf(account)
        if (creds.cookie === "") throw fail("账号缺少 Cookie，请重新登录", 400)
        const client = clientForCookie(creds.cookie, (cookie) => applySessionCookie(account, cookie))
        const session = await client.getSession()
        const latencyMs = Date.now() - startedAt
        const rt = runtimeOf(account.id)
        rt.lastPingAt = Date.now()
        rt.lastCheckedAt = Date.now()
        rt.error = ""
        rt.cooldownUntil = 0
        rt.sessionInvalid = false
        rt.sessionExpiresAt = session.expiresAt
        saveCreds(
          account,
          emptyCreds({ cookie: client.cookie, userId: session.userId, email: session.email || creds.email }),
        )
        persistRuntime(account, rt)
        try {
          rt.usageToday = await client.getUsageToday()
          rt.usageAt = Date.now()
          persistRuntime(account, rt)
        } catch {
          /* 额度查询失败不影响探活结论 */
        }
        return { ok: true, latencyMs, reply: `账号 ${session.email || session.userId}` }
      } catch (error) {
        const info =
          error instanceof FreecodeApiError
            ? error.info
            : classifyFreecodeError({
                code: "network_unavailable",
                message: redactedError(error, account),
                status: 0,
              })
        const rt = runtimeOf(account.id)
        rt.error = redactFreecodeText(info.message).slice(0, 300)
        rt.lastCheckedAt = Date.now()
        if (info.disableAccount) rt.sessionInvalid = true
        if (info.cooldownMs > 0) rt.cooldownUntil = Math.max(rt.cooldownUntil, Date.now() + info.cooldownMs)
        persistRuntime(account, rt)
        return { ok: false, message: rt.error }
      }
    },

    async modelsPayload() {
      return { models: modelList(), hidden: [...state.hidden] }
    },

    async refreshModels() {
      const snapshot = await refreshCatalog(true)
      if (snapshot.error !== "" && snapshot.source !== "upstream") {
        throw fail(`刷新 Freecode 模型目录失败：${snapshot.error}`, 502)
      }
      return { models: modelList(), hidden: [...state.hidden] }
    },

    async setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${FREECODE_PREFIX}/${slug}`
      store.setHidden(full, hidden)
      store.touch()
      return { models: modelList(), hidden: [...state.hidden] }
    },

    exportBundle() {
      return {
        format: BUNDLE_FORMAT,
        version: BUNDLE_VERSION,
        exported_at: new Date().toISOString(),
        settings: settingsView(),
        hidden: [...state.hidden],
        models: { models: catalog.models, defaultModel: catalog.defaultModel, updatedAt: catalog.updatedAt },
        accounts: state.accounts.map((account) => {
          const creds = credsOf(account)
          const rt = runtimeOf(account.id)
          return {
            id: account.id,
            name: account.name,
            enabled: account.enabled,
            cookie: creds.cookie,
            userId: creds.userId,
            email: creds.email,
            usage: rt.usageToday ?? undefined,
          }
        }),
      }
    },

    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[FREECODE_SLUG])
      const candidate = Array.isArray(nested["accounts"]) ? nested : root
      const format = strOf(candidate["format"]) || strOf(root["format"])
      if (format !== "" && format !== BUNDLE_FORMAT) {
        throw fail(`不支持的 Freecode 备份格式：${format}`, 400)
      }
      const version = Number(candidate["version"] ?? root["version"] ?? 0)
      if (Number.isFinite(version) && version !== 0 && version !== BUNDLE_VERSION) {
        throw fail(`不支持的 Freecode 备份版本：${version}`, 400)
      }
      if (mode === "replace") {
        state.accounts = []
        state.hidden = []
        runtimes.clear()
        accountRefreshes.clear()
        conversationManagers.clear()
      }
      const settingsPart = asRecord(candidate["settings"])
      if (Object.keys(settingsPart).length > 0) saveSettings(settingsPart)
      if (Array.isArray(candidate["hidden"])) {
        state.hidden = [...new Set([...state.hidden, ...candidate["hidden"].map(String)])]
      }
      const storedModels = asRecord(candidate["models"])
      if (Array.isArray(storedModels["models"]) && storedModels["models"].length > 0 && catalog.source !== "upstream") {
        state.extra = { ...state.extra, models: storedModels }
        hydrateCatalog()
      }
      const incoming = Array.isArray(candidate["accounts"]) ? candidate["accounts"] : []
      let imported = 0
      for (const item of incoming) {
        if (state.accounts.length >= FREECODE_ACCOUNT_LIMIT) break
        const row = asRecord(item)
        try {
          const rawCookie =
            strOf(row["cookie"]) ||
            strOf(row["cookies"]) ||
            (strOf(row["sessionToken"]) !== "" ? `${FREECODE_COOKIE_NAME}=${strOf(row["sessionToken"])}` : "") ||
            (strOf(row["token"]) !== "" ? `${FREECODE_COOKIE_NAME}=${strOf(row["token"])}` : "")
          if (rawCookie === "") continue
          const cookie = normalizeFreecodeCookie(rawCookie)
          if (extractSessionToken(cookie) === "") continue
          upsertLocalAccount(
            {
              cookie,
              userId: strOf(row["userId"]),
              email: strOf(row["email"]) || strOf(row["name"]),
            },
            {
              name: strOf(row["name"]),
              rowId: strOf(row["id"]) || undefined,
              enabled: row["enabled"] !== false,
            },
          )
          imported += 1
        } catch (error) {
          console.warn(`[freecode] 跳过无效备份账号：${redactFreecodeText(errorMessage(error))}`)
        }
      }
      store.touch()
      return { ok: true, imported, mode }
    },

    listModelsOpenAi,
  }

  /* ---------------------------------------------------------- 生命周期 */

  if (state.accounts.length > 0) {
    void refreshCatalog(false).catch(() => undefined)
  }
  const timer = setInterval(() => void maintain(), MAINTAIN_INTERVAL_MS)
  timer.unref?.()

  return {
    slug: FREECODE_SLUG,
    prefix: FREECODE_PREFIX,
    displayName: FREECODE_DISPLAY_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat: (res: ServerResponse, body: any, model: string, signal?: AbortSignal, headers?: Record<string, any>) =>
      handleChat(res, body, model, signal, headers),
    handleResponses: (
      res: ServerResponse,
      body: any,
      model: string,
      signal?: AbortSignal,
      headers?: Record<string, any>,
    ) => handleResponses(res, body, model, signal, headers),
    matchesModel: (model: string) => model.startsWith(`${FREECODE_PREFIX}/`),
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      cookieBrowser?.dispose()
      cookieBrowser = undefined
      await store.flush()
    },
  }
}

export { FREECODE_PREFIX, FREECODE_SLUG, FREECODE_DISPLAY_NAME }
export { FreecodePromptTooLongError }
