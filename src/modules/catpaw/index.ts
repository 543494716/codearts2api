/**
 * CatPaw（妙手）自包含平行渠道（前缀 `catpaw/`）。
 *
 * - 网页登录：passport 两通道，login-config 取登录入口 → poll-token 轮询 accessToken → current-user；
 * - 手动导入：粘贴 `{"token":"..."}` 或完整 auth.json；
 * - 会话注册表 + SSE 转发，支持新会话/会话续接/工具结果续接；
 * - 积分查询走 credit/balance；模型目录来自 maas/model-types（叠加内置静态模型表）。
 * 协议来源：magpie-catpaw-auth 与 AgentUH/AgentHub 的 catpaw 协议实现。
 */
import type { ServerResponse } from "node:http"

import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { loadOrCreateSecretKey, openJson, seal, type SecretBox } from "../parallel-kit/crypto.ts"
import { errorMessage, fail, maskSecret, writeJson } from "../parallel-kit/http.ts"
import { beijingDay } from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { handleCatpawChat } from "./chat.ts"
import {
  CATPAW_NAME,
  CATPAW_PREFIX,
  catalogModels,
  fetchBalance,
  fetchCurrentUser,
  mergedKnownModels,
  ORIGIN,
  parseRawToken,
  parsedCredential,
  pollWebToken,
  readCatalog,
  startWebLogin,
  gatewayClient,
  isExpiredError,
  type BalanceInfo,
  type ParsedCredential,
} from "./protocol.ts"
import { createRegistry } from "./registry.ts"

export const CATPAW_SLUG = CATPAW_PREFIX

const MAX_ACCOUNTS = 20
const LOGIN_TTL_MS = 3 * 60 * 1000
const LOGIN_POLL_MS = 2 * 1000
const UNAUTH_COOLDOWN_MS = 15 * 60 * 1000
/** 参考 AgentHub：CatPaw（美团）没有每日签到活动，签到时如实回报「不适用」。 */
const CHECKIN_UNAVAILABLE_MESSAGE = "CatPaw（美团）无签到活动，无需操作"
const DEFAULT_CHECKIN_HOUR = 9

function clampHour(value: unknown, fallback = DEFAULT_CHECKIN_HOUR): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(23, Math.max(0, Math.floor(num)))
}

export interface CatpawCreds {
  token: string
  uid: string
  /** 妙手账号显示名（loginName / userName）。 */
  userName?: string
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function bool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === "") return fallback
  return value === true || value === "true" || value === 1 || value === "1"
}

export async function createCatpaw(options: { dataDir: string }): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir, {
    settings: { rotate: false, autoCheckin: false, checkinHour: DEFAULT_CHECKIN_HOUR },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["CATPAW_SECRET_KEY"], "CATPAW_SECRET_KEY")
  const registry = createRegistry()

  let roundRobin = 0
  let loginSeq = 0
  let activeLogin: {
    seq: number
    status: "waiting" | "done" | "error"
    url: string
    sid: string
    error?: string
    startedAt: number
    deadline: number
    account?: any
    timer?: NodeJS.Timeout
    polling: boolean
  } | null = null
  const unauthAt = new Map<string, number>()
  const autoAttempted = new Map<string, string>()
  let timer: NodeJS.Timeout | undefined
  let maintaining = false

  const aadOf = (id: string) => `catpaw:${id}`

  function credsOf(account: StoredAccount): CatpawCreds {
    return openJson<CatpawCreds>(account.credsEnc, aadOf(account.id), key) ?? { token: "", uid: "" }
  }

  function saveCreds(account: StoredAccount, creds: CatpawCreds): void {
    account.credsEnc = seal(JSON.stringify(creds), aadOf(account.id), key) as SecretBox
    account.meta = {
      ...(account.meta ?? {}),
      mask: maskSecret(creds.uid || creds.userName || account.meta?.mask || ""),
    }
    store.touch()
  }

  function settingsView(): Record<string, any> {
    const s = store.state.settings ?? {}
    return {
      rotate: bool(s["rotate"], false),
      autoCheckin: bool(s["autoCheckin"], false),
      checkinHour: clampHour(s["checkinHour"], DEFAULT_CHECKIN_HOUR),
    }
  }

  function accountViews(): any[] {
    return store.state.accounts.map((account) => {
      const creds = credsOf(account)
      const status = account.status ?? {}
      return {
        id: account.id,
        name: account.name,
        enabled: account.enabled,
        maskedAccount: maskSecret(creds.uid || creds.userName || ""),
        account: creds.userName || creds.uid || "",
        uid: creds.uid || "",
        userId: creds.uid || "",
        balance: typeof status.balance === "number" ? { remaining: status.balance, total: status.balance } : null,
        plan: typeof status.plan === "string" && status.plan !== "" ? status.plan : null,
        planExpiresAt: status.planExpiresAt ?? null,
        autoRenew: typeof status.autoRenew === "boolean" ? status.autoRenew : null,
        checkin: status.checkin ?? null,
        error: typeof status.error === "string" ? status.error : "",
        lastCheckedAt: Number(status.lastCheckedAt ?? 0),
        models: Object.keys(mergedKnownModels()).length,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
      }
    })
  }

  function allAccounts(): StoredAccount[] {
    return store.state.accounts.filter((account) => account.enabled)
  }

  function viewOf(id: string): any | undefined {
    return accountViews().find((account) => account.id === id)
  }

  function handleUnauthorized(id: string, reason: string): void {
    const now = Date.now()
    if (now - (unauthAt.get(id) ?? 0) < UNAUTH_COOLDOWN_MS) return
    unauthAt.set(id, now)
    const account = store.account(id)
    if (!account) return
    account.status = { ...account.status, error: `会话失效（${reason}），请重新登录妙手账号` }
    registry.clearAccount(id)
    store.touch()
  }

  function upsertAccount(cred: ParsedCredential, displayName?: string, rowId?: string): StoredAccount {
    const token = cred.token.trim()
    const existing =
      store.state.accounts.find((account) => rowId !== undefined && account.id === rowId) ??
      store.state.accounts.find((account) => {
        const current = credsOf(account)
        if (cred.uid && current.uid) return cred.uid === current.uid
        return current.token === token
      })
    if (existing) {
      const current = credsOf(existing)
      const next: CatpawCreds = {
        token,
        uid: cred.uid || current.uid,
        ...(cred.name || current.userName ? { userName: cred.name || current.userName } : {}),
      }
      saveCreds(existing, next)
      if (displayName && displayName.trim() !== "") existing.name = displayName.trim().slice(0, 24)
      existing.enabled = true
      existing.updatedAt = Date.now()
      existing.status = { ...existing.status, error: "" }
      if (current.uid && next.uid && current.uid !== next.uid) registry.clearAccount(existing.id)
      store.touch()
      return existing
    }
    if (store.state.accounts.length >= MAX_ACCOUNTS) throw fail(`最多支持 ${MAX_ACCOUNTS} 个账号`, 400)
    const id = `cp_${Math.random().toString(16).slice(2, 10)}`
    const createdAt = Date.now()
    const creds: CatpawCreds = {
      token,
      uid: cred.uid,
      ...(cred.name ? { userName: cred.name } : {}),
    }
    const account: StoredAccount = {
      id,
      name: String(displayName || "").trim() || cred.name || `账号 ${store.state.accounts.length + 1}`,
      enabled: true,
      credsEnc: seal(JSON.stringify(creds), aadOf(id), key) as SecretBox,
      meta: { mask: maskSecret(creds.uid || creds.userName || "") },
      status: {},
      createdAt,
      updatedAt: createdAt,
    }
    store.state.accounts.push(account)
    if (!store.state.settings?.["selectedAccountId"]) {
      store.state.settings = { ...store.state.settings, selectedAccountId: id }
    }
    store.touch()
    return account
  }

  async function hydrate(account: StoredAccount): Promise<void> {
    const creds = credsOf(account)
    if (!creds.token) return
    if (creds.uid && creds.userName) return
    const user = await fetchCurrentUser(creds.token)
    if (!user.uid && !user.name) return
    const fresh = credsOf(account)
    if (fresh.token !== creds.token) return
    saveCreds(account, {
      token: fresh.token,
      uid: fresh.uid || user.uid,
      ...(fresh.userName || user.name ? { userName: fresh.userName || user.name } : {}),
    })
    if (!account.name || /^账号 \d+$/.test(account.name)) {
      const label = fresh.userName || user.name
      if (label) {
        account.name = label.slice(0, 24)
        account.updatedAt = Date.now()
        store.touch()
      }
    }
  }

  async function refreshCatalog(account: StoredAccount): Promise<void> {
    const creds = credsOf(account)
    if (!creds.token) throw fail("账号尚未登录", 401)
    const client = gatewayClient(creds.token, creds.uid, account.id, {
      onUnauthorized: (reason) => handleUnauthorized(account.id, reason),
    })
    const models = await readCatalog(client.request)
    catalogModels.set(account.id, { at: Date.now(), models })
  }

  async function refreshBalanceFor(account: StoredAccount): Promise<any> {
    const creds = credsOf(account)
    let info: BalanceInfo
    try {
      info = await fetchBalance(creds.token, creds.userName ?? "")
    } catch (error) {
      const message = errorMessage(error)
      account.status = { ...account.status, error: message, lastCheckedAt: Date.now() }
      store.touch()
      if (isExpiredError(error)) handleUnauthorized(account.id, message)
      throw error
    }
    account.status = {
      ...account.status,
      balance: info.credit,
      plan: info.plan,
      planExpiresAt: info.expiresAt,
      autoRenew: info.autoRenew,
      lastCheckedAt: Date.now(),
      error: "",
    }
    account.updatedAt = Date.now()
    store.touch()
    return accountViews().find((item) => item.id === account.id)
  }

  async function checkinAccount(id: string, automatic = false): Promise<any> {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    const day = beijingDay()
    const mode = automatic ? "auto" : "manual"
    const logCheckin = (state: "unavailable" | "blocked", message: string) =>
      appendParallelCheckin({
        channel: CATPAW_PREFIX,
        channelName: CATPAW_NAME,
        accountId: id,
        accountName: account.name,
        mode,
        state,
        message,
        points: null,
      })
    const previous = account.status?.checkin
    if (previous?.day === day && previous?.state === "unavailable") {
      logCheckin("unavailable", String(previous.message ?? CHECKIN_UNAVAILABLE_MESSAGE))
      return previous
    }
    if (!credsOf(account).token) {
      const message = "请先登录 CatPaw 妙手账号再签到"
      logCheckin("blocked", message)
      throw fail(message, 400)
    }
    const record = {
      day,
      state: "unavailable",
      message: CHECKIN_UNAVAILABLE_MESSAGE,
      at: Date.now(),
    }
    account.status = { ...account.status, checkin: record }
    store.touch()
    logCheckin("unavailable", CHECKIN_UNAVAILABLE_MESSAGE)
    return record
  }

  async function checkinAll(automatic = false): Promise<any[]> {
    const results: any[] = []
    const day = beijingDay()
    for (const account of store.state.accounts) {
      if (!account.enabled) continue
      if (!credsOf(account).token) continue
      if (automatic) {
        if (autoAttempted.get(account.id) === day) continue
        autoAttempted.set(account.id, day)
      }
      try {
        results.push({ id: account.id, name: account.name, ...(await checkinAccount(account.id, automatic)) })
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
      if (store.state.settings?.["autoCheckin"] === true) {
        const hour = new Date(Date.now() + 8 * 3600_000).getUTCHours()
        if (hour >= settingsView().checkinHour) await checkinAll(true)
      }
    } finally {
      maintaining = false
    }
  }

  function clearLoginTimer(): void {
    if (activeLogin?.timer) {
      clearInterval(activeLogin.timer)
      activeLogin.timer = undefined
    }
  }

  async function pollLoginToken(): Promise<void> {
    const login = activeLogin
    if (!login || login.status !== "waiting" || login.polling) return
    login.polling = true
    try {
      const token = await pollWebToken(login.sid)
      if (activeLogin !== login || login.status !== "waiting") return
      if (!token) {
        if (Date.now() >= login.deadline) {
          clearLoginTimer()
          login.status = "error"
          login.error = "登录超时，请重新开始网页登录"
        }
        return
      }
      const user = await fetchCurrentUser(token)
      if (activeLogin !== login || login.status !== "waiting") return
      const saved = upsertAccount({ token, uid: user.uid, name: user.name })
      clearLoginTimer()
      login.status = "done"
      login.account = viewOf(saved.id)
      void refreshBalanceFor(saved).catch(() => undefined)
      void refreshCatalog(saved).catch(() => undefined)
    } catch (error) {
      if (activeLogin === login && login.status === "waiting") {
        login.status = "error"
        login.error = errorMessage(error)
        clearLoginTimer()
      }
    } finally {
      login.polling = false
    }
  }

  function pickChatAccount(): StoredAccount | undefined {
    const accounts = allAccounts().filter((account) => credsOf(account).token)
    if (accounts.length === 0) return undefined
    if (settingsView().rotate) {
      const picked = accounts[roundRobin % accounts.length]
      roundRobin = (roundRobin + 1) % accounts.length
      return picked
    }
    const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
    return accounts.find((account) => account.id === selected) ?? accounts[0]
  }

  function modelViews() {
    const hidden = new Set(store.state.hidden)
    return Object.values(mergedKnownModels()).map((model) => {
      const id = `${CATPAW_PREFIX}/${model.id}`
      return {
        id,
        slug: id,
        rawId: model.id,
        name: model.name,
        contextWindow: model.context ?? 0,
        maxTokens: 0,
        reasoning: model.reasoning,
        images: model.image,
        toolCall: true,
        available: !hidden.has(id),
      }
    })
  }

  function applySettingsPatch(patch: Record<string, any>): void {
    const next = { ...(store.state.settings ?? {}) }
    if ("rotate" in patch) next["rotate"] = bool(patch["rotate"], false)
    if ("autoCheckin" in patch) next["autoCheckin"] = bool(patch["autoCheckin"], false)
    if ("checkinHour" in patch) next["checkinHour"] = clampHour(patch["checkinHour"], DEFAULT_CHECKIN_HOUR)
    store.state.settings = next
    store.touch()
  }

  const service: ParallelService = {
    slug: CATPAW_PREFIX,
    prefix: CATPAW_PREFIX,
    displayName: CATPAW_NAME,
    async system() {
      const logged = store.state.accounts.filter((account) => credsOf(account).token).length
      return {
        slug: CATPAW_PREFIX,
        prefix: CATPAW_PREFIX,
        displayName: CATPAW_NAME,
        accounts: logged,
        models: Object.keys(mergedKnownModels()).length,
        connected: logged > 0,
        bridge: false,
        supportsCheckin: true,
        modelPrefixes: [`${CATPAW_PREFIX}/`],
        error: logged === 0 ? "尚未登录 CatPaw 妙手账号，请在账号页点击「网页登录」或手动导入 accessToken" : "",
      }
    },
    settings: settingsView,
    saveSettings(patch: any) {
      applySettingsPatch(asRecord(patch))
      return settingsView()
    },
    accounts: accountViews,
    selectedAccountId() {
      return String(store.state.settings?.["selectedAccountId"] ?? "")
    },
    selectAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      store.state.settings = { ...(store.state.settings ?? {}), selectedAccountId: id, rotate: false }
      store.touch()
      return { selectedId: id }
    },
    async loginStart(body: any) {
      loginSeq++
      void asRecord(body)
      clearLoginTimer()
      if (activeLogin) activeLogin = null
      let session: { url: string; sid: string }
      try {
        session = await startWebLogin()
      } catch (error) {
        throw fail(errorMessage(error), 502)
      }
      const seq = loginSeq
      const login: NonNullable<typeof activeLogin> = {
        seq,
        status: "waiting",
        url: session.url,
        sid: session.sid,
        startedAt: Date.now(),
        deadline: Date.now() + LOGIN_TTL_MS,
        polling: false,
      }
      activeLogin = login
      // 立刻轮询一次，然后每 2 秒轮询；到 deadline 后由 pollLoginToken 超时
      login.timer = setInterval(() => void pollLoginToken(), LOGIN_POLL_MS)
      login.timer.unref?.()
      void pollLoginToken()
      return { status: "waiting", url: session.url }
    },
    loginPoll() {
      if (!activeLogin) return { status: "idle" }
      return {
        status: activeLogin.status,
        url: activeLogin.url,
        error: activeLogin.error,
        ...(activeLogin.account ? { account: activeLogin.account } : {}),
      }
    },
    loginCancel() {
      loginSeq++
      clearLoginTimer()
      activeLogin = null
      return { ok: true }
    },
    async importAccount(body: any) {
      const input = asRecord(body)
      const rawText =
        typeof input["raw"] === "string" ? input["raw"] : typeof input["content"] === "string" ? input["content"] : ""
      let source: unknown = input
      if (rawText.trim() !== "") {
        try {
          source = JSON.parse(rawText)
        } catch {
          throw fail("凭据不是有效的 JSON", 400)
        }
      } else if (
        typeof input["token"] === "string" &&
        Object.keys(input).every((key) => ["token", "uid", "name"].includes(key))
      ) {
        const token = parseRawToken(input["token"])
        const cred: ParsedCredential = {
          token,
          uid: String(input["uid"] ?? "").trim(),
          name: String(input["name"] ?? "").trim(),
        }
        const saved = upsertAccount(cred, undefined)
        void hydrate(saved).catch(() => undefined)
        return viewOf(saved.id)
      }
      const cred = parsedCredential(source)
      if (!cred.uid && typeof input["uid"] === "string") cred.uid = input["uid"].trim()
      if (!cred.name && typeof input["accountName"] === "string") cred.name = input["accountName"].trim()
      const saved = upsertAccount(cred, typeof input["name"] === "string" ? input["name"] : undefined)
      void hydrate(saved).catch(() => undefined)
      return viewOf(saved.id)
    },
    async updateAccount(id: string, patch: { name?: string; enabled?: boolean }) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      if (patch.name !== undefined) account.name = patch.name.trim().slice(0, 24) || account.name
      if (patch.enabled !== undefined) account.enabled = patch.enabled
      account.updatedAt = Date.now()
      store.touch()
      return viewOf(id)
    },
    async removeAccount(id: string) {
      const index = store.state.accounts.findIndex((account) => account.id === id)
      if (index < 0) throw fail("账号不存在", 404)
      store.state.accounts.splice(index, 1)
      catalogModels.delete(id)
      registry.clearAccount(id)
      unauthAt.delete(id)
      autoAttempted.delete(id)
      if (store.state.settings?.["selectedAccountId"] === id)
        store.state.settings = { ...(store.state.settings ?? {}), selectedAccountId: "" }
      store.touch()
    },
    async refreshAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      await hydrate(account).catch(() => undefined)
      return refreshBalanceFor(account)
    },
    checkinAccount: (id: string) => checkinAccount(id, false),
    checkinAll: () => checkinAll(false),
    async testAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      const creds = credsOf(account)
      try {
        const info = await fetchBalance(creds.token, creds.userName ?? "")
        return { ok: true, balance: info.credit, plan: info.plan }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
    async modelsPayload() {
      return { models: modelViews(), hidden: [...store.state.hidden] }
    },
    async refreshModels() {
      const candidates = allAccounts().filter((account) => credsOf(account).token)
      if (candidates.length === 0) throw fail("尚未登录 CatPaw 妙手账号", 400)
      const selected = String(store.state.settings?.["selectedAccountId"] ?? "")
      const ordered = [...candidates].sort((a, b) => (a.id === selected ? -1 : b.id === selected ? 1 : 0))
      let lastError = ""
      let succeeded = false
      for (const account of ordered) {
        try {
          await refreshCatalog(account)
          succeeded = true
          break
        } catch (error) {
          lastError = errorMessage(error)
        }
      }
      if (!succeeded) throw fail(`刷新妙手模型目录失败：${lastError || "未知错误"}`, 502)
      return { models: modelViews(), hidden: [...store.state.hidden] }
    },
    async setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${CATPAW_PREFIX}/${slug}`
      store.setHidden(full, hidden)
      return { models: modelViews(), hidden: [...store.state.hidden] }
    },
    exportBundle() {
      return {
        format: "catpaw/accounts",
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
            token: creds.token,
            uid: creds.uid,
            accountName: creds.userName ?? "",
          }
        }),
      }
    },
    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[CATPAW_PREFIX])
      const candidate = Array.isArray(nested["accounts"]) ? nested : root
      const settingsPart = asRecord(candidate["settings"])
      if (mode === "replace") {
        for (const account of store.state.accounts) registry.clearAccount(account.id)
        store.state.accounts = []
        store.state.hidden = []
        catalogModels.clear()
      }
      if (Object.keys(settingsPart).length > 0) applySettingsPatch(settingsPart)
      if (Array.isArray(candidate["hidden"])) {
        store.state.hidden = [...new Set([...store.state.hidden, ...candidate["hidden"].map(String)])]
      }
      const incoming = Array.isArray(candidate["accounts"]) ? candidate["accounts"] : []
      let imported = 0
      for (const item of incoming) {
        const row = asRecord(item)
        const token = typeof row["token"] === "string" ? row["token"].trim() : ""
        if (!token || token.length > 8192 || /[\r\n;]/.test(token)) continue
        if (store.state.accounts.length >= MAX_ACCOUNTS) break
        const cred: ParsedCredential = {
          token,
          uid: typeof row["uid"] === "string" ? row["uid"].trim() : "",
          name:
            typeof row["accountName"] === "string"
              ? row["accountName"].trim()
              : typeof row["account"] === "string"
                ? row["account"].trim()
                : "",
        }
        const existing = store.state.accounts.find((account) => {
          if (typeof row["id"] === "string" && row["id"] !== "" && account.id === row["id"]) return true
          const current = credsOf(account)
          if (cred.uid && current.uid) return cred.uid === current.uid
          return current.token === token
        })
        if (existing) {
          const current = credsOf(existing)
          saveCreds(existing, {
            token,
            uid: cred.uid || current.uid,
            ...(cred.name || current.userName ? { userName: cred.name || current.userName } : {}),
          })
          if (typeof row["name"] === "string" && row["name"].trim() !== "")
            existing.name = row["name"].trim().slice(0, 24)
          existing.enabled = row["enabled"] !== false
          existing.updatedAt = Date.now()
        } else {
          const created = upsertAccount(
            cred,
            typeof row["name"] === "string" ? row["name"] : undefined,
            typeof row["id"] === "string" ? row["id"] : undefined,
          )
          if (row["enabled"] === false) created.enabled = false
        }
        imported++
      }
      store.touch()
      return { ok: true, imported, mode }
    },
    listModelsOpenAi() {
      return modelViews()
        .filter((model) => model.available)
        .map((model) => ({
          id: model.id,
          object: "model",
          created: 0,
          owned_by: CATPAW_PREFIX,
          name: model.name,
          ...(model.contextWindow > 0 ? { context_window: model.contextWindow } : {}),
          input: model.images ? ["text", "image"] : ["text"],
          supports_tools: true,
          supports_reasoning: model.reasoning,
          available: true,
        }))
    },
  }

  function matchesModel(model: string): boolean {
    return model.startsWith(`${CATPAW_PREFIX}/`)
  }

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录；模型名对不上目录直接回 400。
   * 目录叠加了内置静态模型表，因此始终非空；数字型模型 type 视为合法（上游按 type 路由）。
   */
  const modelCheck = createDailyModelCheck({
    bare: (requested) =>
      requested.startsWith(`${CATPAW_PREFIX}/`) ? requested.slice(CATPAW_PREFIX.length + 1) : requested,
    names: () => Object.keys(mergedKnownModels()),
    refresh: async () => {
      const account = pickChatAccount()
      if (!account) return
      await refreshCatalog(account)
    },
    matches: (bare, list) => list.some((name) => name.toLowerCase() === bare.toLowerCase()) || /^\d+$/.test(bare),
    lastCheckDay: () =>
      typeof store.state.extra["lastModelCheckDay"] === "string" ? store.state.extra["lastModelCheckDay"] : undefined,
    setCheckDay: (day) => {
      store.state.extra["lastModelCheckDay"] = day
      store.touch()
    },
  })

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    const account = pickChatAccount()
    if (!account) {
      writeJson(res, 401, {
        error: {
          message: "catpaw 渠道尚未登录账号，请在管理页面点击「网页登录」或手动导入妙手 accessToken",
          type: "login_required",
        },
      })
      return
    }
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[catpaw] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const creds = credsOf(account)
    await handleCatpawChat(
      res,
      asRecord(body),
      model,
      { id: account.id, token: creds.token, uid: creds.uid },
      {
        registry,
        signal,
        onUnauthorized: (reason) => handleUnauthorized(account.id, reason),
      },
    )
  }

  // 后台按需拉一次模型目录，失败不影响启动
  for (const account of allAccounts()) {
    if (credsOf(account).token) void refreshCatalog(account).catch(() => undefined)
  }
  timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  return {
    slug: CATPAW_PREFIX,
    prefix: CATPAW_PREFIX,
    displayName: CATPAW_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    matchesModel,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      if (timer) clearInterval(timer)
      timer = undefined
      clearLoginTimer()
      activeLogin = null
      await store.flush()
    },
  }
}

export { ORIGIN }
