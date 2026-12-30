/**
 * Meoo 平行渠道装配：账号池、设置、登录/导入、签到、模型、备份与对话转发。
 *
 * 分层：
 * - protocol.ts  常量/类型/脱敏/业务错误
 * - account.ts   身份、个人 AK、积分、项目与云服务开通
 * - device.ts    设备码会话
 * - checkin.ts   每日登录奖励
 * - catalog.ts   模型目录与别名
 * - chat.ts      请求整形、SSE 透传、失败切换判定
 * - index.ts     本文件：ParallelService + ParallelChannel
 *
 * 凭据加密落盘：AES-256-GCM，AAD = `meoo:<账号 id>`；按 userId 去重。
 */
import type { ServerResponse } from "node:http"

import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import {
  channelErrorBody,
  errorMessage,
  fail,
  fetchWithTimeout,
  maskSecret,
  readBody,
  writeJson,
} from "../parallel-kit/http.ts"
import { beijingDay, randomId } from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import {
  fetchPoints,
  identifyWithCookie,
  identifyWithPersonalAK,
  onboardProject,
  type UpstreamOptions,
} from "./account.ts"
import { CatalogCache, effectiveAliases, fetchUpstreamModels, resolveAlias, type CatalogSnapshot } from "./catalog.ts"
import {
  BALANCE_PARK_MS,
  cooldownKind,
  forceStreamUsage,
  relayMeooResponse,
  shapeChatRequest,
  type AttemptResult,
} from "./chat.ts"
import { runCheckin } from "./checkin.ts"
import { CookieBrowser } from "./cookie-browser.ts"
import { DeviceSessionManager, type DeviceState } from "./device.ts"
import {
  DEFAULT_AI_BASE,
  DEFAULT_ALIASES,
  DEFAULT_API_BASE,
  DEFAULT_SETTINGS,
  MEOO_DISPLAY_NAME,
  MEOO_PERSONAL_AK_PREFIX,
  MEOO_PREFIX,
  MEOO_SLUG,
  MeooCredentialError,
  asRecord,
  clampTimeoutSeconds,
  emptyCreds,
  redactText,
  secretsOf,
  type MeooCreds,
  type MeooSettings,
} from "./protocol.ts"

export interface MeooOptions {
  dataDir: string
  apiBase?: string
  aiBase?: string
}

const MAX_ACCOUNTS = 200
const BUNDLE_FORMAT = "meoo/accounts"
const BUNDLE_VERSION = 1
const CHECKIN_RETRY_MS = 60_000
const POINTS_CACHE_TTL_MS = 60_000
const LOGIN_SESSION_TTL_MS = 15 * 60_000
/** 刷新目录时对所有模型做最小对话探针：并发数与超时上限。 */
const MODEL_PROBE_CONCURRENCY = 4
const MODEL_PROBE_TIMEOUT_MS = 30_000
const MODEL_PROBE_MAX_TOKENS = 16

interface ModelProbeFailure {
  message: string
  at: number
}

function envBase(name: string): string {
  const raw = process.env[name]
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim().replace(/\/+$/, "") : ""
}

function strOf(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

/** 解析导入输入：JSON 对象 / 数组 / 纯文本（Cookie 或 meoo_ak_ 个人 AK，可多行）。 */
function parseImportEntries(body: any): { entries: Record<string, any>[]; errors: string[] } {
  const input = asRecord(body)
  const rawText = [input["raw"], input["content"], input["text"], input["credentials"]].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  )
  if (rawText === undefined) {
    // 直接把 body 当凭据对象（可能来自 JSON 粘贴或文件解析）
    if (Object.keys(input).length === 0) return { entries: [], errors: ["缺少凭据内容"] }
    return { entries: [input], errors: [] }
  }
  const text = rawText.trim()
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      return { entries: list.map((item) => (typeof item === "string" ? { raw: item } : asRecord(item))), errors: [] }
    } catch {
      return { entries: [], errors: ["凭据 JSON 解析失败"] }
    }
  }
  // 纯文本：按行分割，每行一个 Cookie 或 个人 AK
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
  const entries = lines.map((line) => {
    if (line.startsWith(MEOO_PERSONAL_AK_PREFIX)) return { personalAK: line }
    return { cookie: line }
  })
  return { entries, errors: [] }
}

function credsFromEntry(entry: Record<string, any>): { creds: MeooCreds; name: string } {
  const user = asRecord(entry["user"])
  const cookie = strOf(entry["cookie"]) || strOf(entry["sessionCookie"]) || strOf(entry["cookies"])
  const personalAK =
    strOf(entry["personalAK"]) || strOf(entry["personal_ak"]) || strOf(entry["ak"]) || strOf(entry["apiKey"])
  const projectAK = strOf(entry["projectAK"]) || strOf(entry["project_ak"]) || strOf(entry["projectApiKey"])
  const projectId = strOf(entry["projectId"]) || strOf(entry["project_id"])
  const userId = strOf(entry["userId"]) || strOf(entry["user_id"]) || strOf(user["id"])
  const name = strOf(entry["displayName"]) || strOf(entry["name"]) || strOf(user["name"])
  const username = strOf(entry["username"]) || strOf(user["username"])
  if (cookie === "" && personalAK === "") {
    throw fail("凭据缺少 Cookie 或个人 AK（meoo_ak_ 开头）", 400)
  }
  if (personalAK !== "" && !personalAK.startsWith(MEOO_PERSONAL_AK_PREFIX)) {
    throw fail("个人 AK 必须以 meoo_ak_ 开头", 400)
  }
  return {
    creds: emptyCreds({ cookie, personalAK, projectAK, projectId, userId, username, displayName: name }),
    name: strOf(entry["name"]),
  }
}

export async function createMeoo(options: MeooOptions): Promise<ParallelChannel> {
  const apiBase = (options.apiBase ?? envBase("MEOO_API_BASE")) || DEFAULT_API_BASE
  const aiBase = (options.aiBase ?? envBase("MEOO_AI_BASE")) || DEFAULT_AI_BASE
  const store = new ChannelStore(options.dataDir, {
    settings: { ...DEFAULT_SETTINGS },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["MEOO_SECRET_KEY"], "MEOO_SECRET_KEY")
  const aad = (id: string) => `${MEOO_PREFIX}:${id}`

  const catalog = new CatalogCache()
  const devices = new DeviceSessionManager(apiBase, 30_000)
  const state = store.state

  interface Runtime {
    /** 冷却截止时间戳（毫秒）。 */
    cooldownUntil: number
    /** 最近一次错误信息（脱敏后）。 */
    error: string
    lastCheckedAt: number
    /** 账号身份最近一次探活成功时间。 */
    lastPingAt: number
    /** 项目 AK 失效（需要下次分配时重新换取）。 */
    projectInvalid: boolean
    checkin: Record<string, any> | null
    points: number | null
    pointsAt: number
  }
  const runtimes = new Map<string, Runtime>()
  const inflight = new Map<string, Promise<any>>()
  const accountRefreshes = new Map<string, Promise<any>>()
  const checkinAttempts = new Map<string, number>()
  let roundRobin = 0
  let stopped = false
  let maintaining = false
  let lastAutoCheckinDay = ""
  let lastKeepaliveAt = 0

  function runtimeOf(id: string): Runtime {
    let rt = runtimes.get(id)
    if (!rt) {
      rt = {
        cooldownUntil: 0,
        error: "",
        lastCheckedAt: 0,
        lastPingAt: 0,
        projectInvalid: false,
        checkin: null,
        points: null,
        pointsAt: 0,
      }
      runtimes.set(id, rt)
    }
    return rt
  }

  /* ---------------------------------------------------------- 设置 */

  function settingsView(): MeooSettings {
    const s = state.settings
    const n = (value: unknown, fallback: number): number => (Number.isFinite(Number(value)) ? Number(value) : fallback)
    const aliases: Record<string, string> = {}
    for (const [k, v] of Object.entries(asRecord(s["aliases"]))) {
      if (typeof k === "string" && k.trim() !== "" && typeof v === "string" && v.trim() !== "") {
        aliases[k.trim().toLowerCase()] = v.trim()
      }
    }
    return {
      rotate: s["rotate"] === true,
      autoCheckin: s["autoCheckin"] !== false,
      checkinHour: Math.min(23, Math.max(0, Math.floor(n(s["checkinHour"], DEFAULT_SETTINGS.checkinHour)))),
      keepaliveEnabled: s["keepaliveEnabled"] === true,
      keepaliveRefreshSec: Math.min(
        86_400,
        Math.max(60, Math.floor(n(s["keepaliveRefreshSec"], DEFAULT_SETTINGS.keepaliveRefreshSec))),
      ),
      selectedAccountId: typeof s["selectedAccountId"] === "string" ? s["selectedAccountId"] : "",
      requestTimeoutSeconds: clampTimeoutSeconds(s["requestTimeoutSeconds"]),
      defaultMaxTokens: Math.max(0, Math.floor(n(s["defaultMaxTokens"], DEFAULT_SETTINGS.defaultMaxTokens))),
      cooldownSec: Math.max(1, Math.floor(n(s["cooldownSec"], DEFAULT_SETTINGS.cooldownSec))),
      hardCooldownSec: Math.max(1, Math.floor(n(s["hardCooldownSec"], DEFAULT_SETTINGS.hardCooldownSec))),
      aliases,
    }
  }

  function saveSettings(patch: any): MeooSettings {
    const body = asRecord(patch)
    const next: MeooSettings = { ...settingsView() }
    if (typeof body["rotate"] === "boolean") next.rotate = body["rotate"]
    if (typeof body["autoCheckin"] === "boolean") next.autoCheckin = body["autoCheckin"]
    if (typeof body["keepaliveEnabled"] === "boolean") next.keepaliveEnabled = body["keepaliveEnabled"]
    if (body["checkinHour"] !== undefined) {
      const hour = Number(body["checkinHour"])
      if (Number.isFinite(hour)) next.checkinHour = Math.min(23, Math.max(0, Math.floor(hour)))
    }
    if (body["keepaliveRefreshSec"] !== undefined) {
      const sec = Number(body["keepaliveRefreshSec"])
      if (Number.isFinite(sec)) next.keepaliveRefreshSec = Math.min(86_400, Math.max(60, Math.floor(sec)))
    }
    if (body["requestTimeoutSeconds"] !== undefined) {
      next.requestTimeoutSeconds = clampTimeoutSeconds(body["requestTimeoutSeconds"], next.requestTimeoutSeconds)
    }
    if (body["defaultMaxTokens"] !== undefined) {
      const tokens = Number(body["defaultMaxTokens"])
      if (Number.isFinite(tokens)) next.defaultMaxTokens = Math.max(0, Math.floor(tokens))
    }
    if (body["cooldownSec"] !== undefined) {
      const sec = Number(body["cooldownSec"])
      if (Number.isFinite(sec)) next.cooldownSec = Math.min(86_400, Math.max(1, Math.floor(sec)))
    }
    if (body["hardCooldownSec"] !== undefined) {
      const sec = Number(body["hardCooldownSec"])
      if (Number.isFinite(sec)) next.hardCooldownSec = Math.min(86_400, Math.max(1, Math.floor(sec)))
    }
    if (typeof body["selectedAccountId"] === "string") next.selectedAccountId = body["selectedAccountId"]
    if (body["aliases"] !== undefined) {
      const aliases: Record<string, string> = {}
      for (const [k, v] of Object.entries(asRecord(body["aliases"]))) {
        if (typeof v !== "string") continue
        const key2 = k.trim().toLowerCase()
        const value = v.trim()
        if (key2 === "") continue
        // 与默认别名一致时无需持久化
        if (DEFAULT_ALIASES[key2] === value) continue
        aliases[key2] = value
      }
      next.aliases = aliases
    }
    state.settings = { ...state.settings, ...next }
    store.touch()
    return settingsView()
  }

  /* ---------------------------------------------------------- 凭据存取 */

  function credsOf(account: StoredAccount): MeooCreds {
    const raw = openJson<Partial<MeooCreds>>(account.credsEnc, aad(account.id), key)
    return emptyCreds({ ...(raw ?? {}) })
  }

  function saveCreds(account: StoredAccount, creds: MeooCreds): void {
    const clean = emptyCreds(creds)
    account.credsEnc = seal(JSON.stringify(clean), aad(account.id), key)
    account.meta = {
      ...account.meta,
      userId: clean.userId,
      username: clean.username,
      displayName: clean.displayName,
      projectId: clean.projectId,
      mask: maskSecret(clean.projectAK || clean.personalAK),
      projectMask: clean.projectAK !== "" ? maskSecret(clean.projectAK) : "",
      personalMask: clean.personalAK !== "" ? maskSecret(clean.personalAK) : "",
    }
    account.updatedAt = Date.now()
    store.touch()
  }

  function accountLabel(account: StoredAccount): string {
    const creds = credsOf(account)
    return account.name || creds.displayName || creds.username || creds.userId || "Meoo 账号"
  }

  function upstreamOptions(_account?: StoredAccount): UpstreamOptions {
    const settings = settingsView()
    return { apiBase, timeoutMs: settings.requestTimeoutSeconds * 1000 }
  }

  /* ---------------------------------------------------------- 冷却与记录 */

  function usable(account: StoredAccount, now = Date.now()): boolean {
    if (!account.enabled) return false
    const rt = runtimeOf(account.id)
    if (rt.cooldownUntil > now) return false
    return credsOf(account).projectAK !== "" || credsOf(account).personalAK !== "" || credsOf(account).cookie !== ""
  }

  function inCooldown(account: StoredAccount, now = Date.now()): boolean {
    return account.enabled && runtimeOf(account.id).cooldownUntil > now
  }

  function recordSuccess(account: StoredAccount, latencyMs = 0): void {
    const rt = runtimeOf(account.id)
    rt.error = ""
    rt.lastCheckedAt = Date.now()
    rt.lastPingAt = Date.now()
    if (latencyMs > 0) rt.lastPingAt = Date.now()
    store.touch()
  }

  function recordFailure(account: StoredAccount, message: string, kind: "none" | "soft" | "hard" | "balance"): void {
    const settings = settingsView()
    const rt = runtimeOf(account.id)
    const clean = redactText(message, secretsOf(credsOf(account)))
    rt.error = clean
    rt.lastCheckedAt = Date.now()
    const now = Date.now()
    if (kind === "balance") rt.cooldownUntil = Math.max(rt.cooldownUntil, now + BALANCE_PARK_MS)
    else if (kind === "hard") rt.cooldownUntil = Math.max(rt.cooldownUntil, now + settings.hardCooldownSec * 1000)
    else if (kind === "soft") rt.cooldownUntil = Math.max(rt.cooldownUntil, now + settings.cooldownSec * 1000)
    store.touch()
  }

  /* ---------------------------------------------------------- 账号视图 */

  function accountView(account: StoredAccount): Record<string, any> {
    const creds = credsOf(account)
    const rt = runtimeOf(account.id)
    const now = Date.now()
    const cooldown = rt.cooldownUntil > now
    const storedCheckin = asRecord(account.status["checkin"])
    const checkin = rt.checkin ?? (storedCheckin["day"] !== undefined ? storedCheckin : null)
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      account: accountLabel(account),
      accountId: creds.userId,
      userId: creds.userId,
      username: creds.username,
      displayName: creds.displayName,
      mask: maskSecret(creds.projectAK || creds.personalAK),
      personalMask: creds.personalAK !== "" ? maskSecret(creds.personalAK) : "",
      projectMask: creds.projectAK !== "" ? maskSecret(creds.projectAK) : "",
      projectId: creds.projectId,
      hasCookie: creds.cookie !== "",
      hasPersonalAK: creds.personalAK !== "",
      hasProjectAK: creds.projectAK !== "",
      checkinSupported: creds.cookie !== "",
      error: cooldown ? `冷却中：${rt.error}` : rt.error,
      cooldownUntil: cooldown ? rt.cooldownUntil : 0,
      lastCheckedAt: rt.lastCheckedAt || undefined,
      models: catalog.current().data.length,
      balance: rt.points !== null ? { remaining: rt.points, granted: rt.points } : null,
      points: rt.points ?? undefined,
      pointsAt: rt.pointsAt || undefined,
      checkin: checkin ?? undefined,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function findAccountByUserId(userId: string, exceptId?: string): StoredAccount | undefined {
    if (userId === "") return undefined
    return state.accounts.find((account) => account.id !== exceptId && credsOf(account).userId === userId)
  }

  function upsertAccount(
    creds: MeooCreds,
    options2: { name?: string; rowId?: string; enabled?: boolean; merge?: MeooCreds } = {},
  ): { account: StoredAccount; created: boolean } {
    const userId = creds.userId.trim()
    let existing = (options2.rowId ? store.account(options2.rowId) : undefined) ?? findAccountByUserId(userId)
    if (existing) {
      const previous = credsOf(existing)
      const merged = emptyCreds({
        ...previous,
        ...creds,
        // 生命周期独立的字段：新凭据未提供时沿用旧值
        cookie: creds.cookie || previous.cookie,
        personalAK: creds.personalAK || previous.personalAK,
        projectAK: creds.projectAK || previous.projectAK,
        projectId: creds.projectId || previous.projectId,
        userId: userId || previous.userId,
        username: creds.username || previous.username,
        displayName: creds.displayName || previous.displayName,
        ...(options2.merge ?? {}),
      })
      saveCreds(existing, merged)
      if (options2.name !== undefined && options2.name.trim() !== "") existing.name = options2.name.trim().slice(0, 48)
      if (options2.enabled !== undefined) existing.enabled = options2.enabled
      existing.status = { ...existing.status, error: "" }
      const rt = runtimeOf(existing.id)
      rt.error = ""
      rt.projectInvalid = false
      rt.cooldownUntil = 0
      rt.lastCheckedAt = Date.now()
      existing.updatedAt = Date.now()
      store.touch()
      return { account: existing, created: false }
    }
    if (state.accounts.length >= MAX_ACCOUNTS) throw fail(`最多保存 ${MAX_ACCOUNTS} 个 Meoo 账号`, 400)
    const id = randomId("meoo")
    const now = Date.now()
    const account: StoredAccount = {
      id,
      name:
        (options2.name !== undefined && options2.name.trim() !== "" ? options2.name.trim() : "") ||
        creds.displayName ||
        creds.username ||
        creds.userId ||
        `Meoo ${id.slice(-4)}`,
      enabled: options2.enabled !== false,
      credsEnc: seal(JSON.stringify(emptyCreds({ ...creds, userId })), aad(id), key),
      meta: {
        userId,
        username: creds.username,
        displayName: creds.displayName,
        projectId: creds.projectId,
        mask: maskSecret(creds.projectAK || creds.personalAK),
        personalMask: maskSecret(creds.personalAK),
        projectMask: maskSecret(creds.projectAK),
      },
      status: {},
      createdAt: now,
      updatedAt: now,
    }
    state.accounts.push(account)
    runtimeOf(id).lastCheckedAt = now
    if (settingsView().selectedAccountId === "") {
      state.settings = { ...state.settings, selectedAccountId: id }
    }
    store.touch()
    return { account, created: true }
  }

  /* ---------------------------------------------------------- 开通与刷新 */

  function singleflight<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const existing = inflight.get(id)
    if (existing) return existing as Promise<T>
    const task = (async () => {
      try {
        return await fn()
      } finally {
        inflight.delete(id)
      }
    })()
    inflight.set(id, task)
    return task
  }

  /** 确保账号有可用的项目 AK（首次开通/失效后重换）。 */
  function ensureProject(account: StoredAccount): Promise<MeooCreds> {
    return singleflight(`project:${account.id}`, async () => {
      const creds = credsOf(account)
      if (creds.projectId !== "" && creds.projectAK !== "" && !runtimeOf(account.id).projectInvalid) {
        return creds
      }
      const next = emptyCreds({
        ...creds,
        projectAK: runtimeOf(account.id).projectInvalid ? "" : creds.projectAK,
        projectId: creds.projectId,
      })
      const result = await onboardProject(upstreamOptions(account), next, {
        onProjectId: async (projectId) => {
          const current = credsOf(account)
          saveCreds(account, emptyCreds({ ...current, projectId }))
        },
      })
      saveCreds(account, result)
      runtimeOf(account.id).projectInvalid = false
      return result
    })
  }

  /** 单飞刷新账号：身份探活 + 项目 AK 复用/开通 + 积分。 */
  function refreshAccountInternal(account: StoredAccount): Promise<Record<string, any>> {
    const existing = accountRefreshes.get(account.id)
    if (existing) return existing
    const task = (async () => {
      try {
        const creds = credsOf(account)
        // 1. 身份校验（Cookie 优先，否则个人 AK）
        let identity
        if (creds.cookie !== "") {
          try {
            identity = await identifyWithCookie(upstreamOptions(account), creds.cookie)
          } catch (error) {
            if (error instanceof MeooCredentialError) {
              if (creds.personalAK === "") throw error
              identity = await identifyWithPersonalAK(upstreamOptions(account), creds.personalAK)
            } else throw error
          }
        } else {
          identity = await identifyWithPersonalAK(upstreamOptions(account), creds.personalAK)
        }
        const rt = runtimeOf(account.id)
        rt.lastPingAt = Date.now()
        rt.lastCheckedAt = Date.now()
        rt.error = ""
        if (creds.userId !== "" && identity.userId !== creds.userId) {
          throw new Error("凭证账号与已存身份不一致")
        }
        const updatedCreds = emptyCreds({
          ...creds,
          userId: identity.userId,
          username: identity.username || creds.username,
          displayName: identity.name || creds.displayName,
        })
        saveCreds(account, updatedCreds)
        if ((account.name === "" || account.name === "未命名") && identity.name !== "") {
          account.name = identity.name
        }

        // 2. 项目 AK
        let finalCreds = updatedCreds
        if (finalCreds.projectAK === "" || rt.projectInvalid || finalCreds.projectId === "") {
          try {
            finalCreds = await ensureProject(account)
          } catch (error) {
            // 项目开通失败不直接导致刷新失败，但记录错误
            rt.error = redactText(`项目开通失败：${errorMessage(error)}`, secretsOf(finalCreds))
          }
        }

        // 3. 积分
        if (finalCreds.personalAK !== "") {
          try {
            const points = await fetchPoints(upstreamOptions(account), finalCreds.personalAK)
            rt.points = points
            rt.pointsAt = Date.now()
          } catch (error) {
            rt.error = redactText(`积分查询失败：${errorMessage(error)}`, secretsOf(finalCreds))
          }
        }
        store.touch()
        return { ok: true, points: rt.points, account: accountView(account), accounts: state.accounts.map(accountView) }
      } catch (error) {
        const kind = error instanceof MeooCredentialError ? "hard" : "none"
        recordFailure(account, errorMessage(error), kind)
        throw error
      } finally {
        accountRefreshes.delete(account.id)
      }
    })()
    accountRefreshes.set(account.id, task)
    return task
  }

  /** 新账号就绪后的后台准备：开通项目、刷新积分、（按需）首日签到。 */
  function afterAccountReady(account: StoredAccount): void {
    void (async () => {
      try {
        await ensureProject(account)
        await refreshAccountInternal(account)
      } catch (error) {
        console.warn(
          `[meoo] 账号 ${accountLabel(account)} 初始化失败：${redactText(errorMessage(error), secretsOf(credsOf(account)))}`,
        )
      }
      await refreshCatalog(true).catch(() => undefined)
      if (settingsView().autoCheckin) {
        const day = beijingDay()
        if (account.status["lastAutoCheckinDay"] !== day) {
          try {
            await performCheckin(account, "auto")
          } catch (error) {
            console.warn(`[meoo] 账号 ${accountLabel(account)} 自动签到失败：${errorMessage(error)}`)
          }
        }
      }
    })().catch(() => undefined)
  }

  /* ---------------------------------------------------------- 登录流程 */

  async function loginStart(body: any): Promise<any> {
    const input = asRecord(body)
    // 直接提交 Cookie / 个人 AK 也走这里（设备码之外的快捷路径）
    const cookie = strOf(input["cookie"])
    const personalAK = strOf(input["personalAK"]) || strOf(input["apiKey"])
    if (cookie !== "" || personalAK !== "") {
      try {
        const account = await addFromCreds(emptyCreds({ cookie, personalAK, projectId: strOf(input["projectId"]) }), {
          name: strOf(input["name"]),
        })
        return { status: "done", account: accountView(account), accounts: state.accounts.map(accountView) }
      } catch (error) {
        return { status: "error", error: redactText(errorMessage(error), [cookie, personalAK]) }
      }
    }
    const session = await devices.start()
    currentDeviceSessionId = session.sessionId
    currentDeviceName = strOf(input["name"])
    completedLogin = null
    return {
      status: "waiting",
      sessionId: session.sessionId,
      url: session.url,
      expiresAt: session.expiresAt,
      interval: 1000,
      ...(currentDeviceName !== "" ? { name: currentDeviceName } : {}),
    }
  }

  /** 当前待完成设备码会话（单会话：前端 loginPoll 不带 sessionId）。 */
  let currentDeviceSessionId = ""
  let currentDeviceName = ""
  let completedLogin: Record<string, any> | null = null

  async function loginPoll(): Promise<any> {
    const sessionId = currentDeviceSessionId
    if (sessionId === "") return completedLogin ?? { status: "idle" }
    const consumed = devices.consumed(sessionId)
    if (consumed !== null) {
      completedLogin = { ...(consumed.result ?? {}), status: "done" }
      return completedLogin
    }
    let deviceState: DeviceState
    try {
      deviceState = await devices.poll(sessionId)
    } catch (error) {
      return { status: "waiting", warning: errorMessage(error) }
    }
    if (deviceState.status === "pending") {
      return { status: "waiting", expiresAt: Date.now() + LOGIN_SESSION_TTL_MS }
    }
    if (deviceState.status === "expired") {
      devices.cancel(sessionId)
      currentDeviceSessionId = ""
      return { status: "error", error: "授权已过期，请重新发起登录" }
    }
    if (deviceState.status === "denied") {
      devices.cancel(sessionId)
      currentDeviceSessionId = ""
      return { status: "error", error: "用户拒绝了授权，请重新发起登录" }
    }
    // approved：一次性消费 apiKey 建号
    try {
      // 设备码登录给出的是个人 AK（无 Cookie）
      const identity = await identifyWithPersonalAK(upstreamOptions(), deviceState.apiKey)
      if (deviceState.userId !== "" && deviceState.userId !== identity.userId) {
        throw new Error("设备授权凭证与身份不一致")
      }
      const account = await addFromCreds(
        emptyCreds({
          personalAK: deviceState.apiKey,
          userId: identity.userId,
          username: identity.username,
          displayName: identity.name,
        }),
        { name: currentDeviceName },
      )
      const result = {
        status: "done",
        account: accountView(account),
        accounts: state.accounts.map(accountView),
      }
      devices.consumeTerminal(sessionId, account.id, result)
      currentDeviceSessionId = ""
      completedLogin = result
      afterAccountReady(account)
      return result
    } catch (error) {
      const message = redactText(errorMessage(error), [deviceState.apiKey])
      currentDeviceSessionId = ""
      return { status: "error", error: message }
    }
  }

  function loginCancel(): any {
    if (currentDeviceSessionId !== "") {
      devices.cancel(currentDeviceSessionId)
      currentDeviceSessionId = ""
    }
    completedLogin = null
    devices.cancelAll()
    return { ok: true }
  }

  /* ---------------------------------------------------------- 补充 / 更新 Cookie */

  const NEW_ACCOUNT_TARGET = "new"

  function validCookie(cookie: string): boolean {
    return cookie !== "" && cookie.length <= 16384 && !/[\r\n\0]/.test(cookie)
  }

  /** 把网页登录态 Cookie 写入指定账号（只补充登录态，不新建账号、项目或 Key）。 */
  function applyCookiePatch(account: StoredAccount, raw: string): void {
    const cookie = raw.trim()
    if (cookie !== "" && !validCookie(cookie)) {
      throw fail("请粘贴完整 Cookie（单行，最多 16384 字符）", 400)
    }
    const creds = credsOf(account)
    const changed = creds.cookie !== cookie
    saveCreds(account, emptyCreds({ ...creds, cookie }))
    if (cookie !== "") {
      account.enabled = true
      runtimeOf(account.id).cooldownUntil = 0
    }
    if (changed) {
      // 新登录态：清掉旧的失败记录，下次签到/保活按新 Cookie 执行。
      runtimeOf(account.id).error = ""
    }
    account.updatedAt = Date.now()
    store.touch()
  }

  /**
   * 手动补充 / 更新 Cookie：先校验身份（归属当前账号），再落盘；
   * 空串表示清除登录态。只补登录态，不新建账号、项目或 Key。
   */
  async function updateCookie(id: string, raw: string): Promise<void> {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    const cookie = raw.trim()
    if (cookie === "") {
      applyCookiePatch(account, "")
      return
    }
    if (!validCookie(cookie)) throw fail("请粘贴完整 Cookie（单行，最多 16384 字符）", 400)
    let identity: { userId: string; username: string; name: string }
    try {
      identity = await identifyWithCookie(upstreamOptions(account), cookie)
    } catch (error) {
      if (error instanceof MeooCredentialError) throw fail("Cookie 无效或已失效", 400)
      throw fail(`验证 Cookie 失败：${redactText(errorMessage(error), [cookie])}`, 502)
    }
    const creds = credsOf(account)
    if (creds.userId !== "" && creds.userId !== identity.userId) {
      throw fail("Cookie 属于其他账号，未覆盖现有登录态", 400)
    }
    if (creds.userId === "") {
      saveCreds(
        account,
        emptyCreds({
          ...creds,
          userId: identity.userId,
          username: creds.username || identity.username,
          displayName: creds.displayName || identity.name,
        }),
      )
    }
    applyCookiePatch(account, cookie)
  }

  /** 用 Cookie 校验身份并按目标账号落盘；随后立即尝试领取每日登录积分（登录即到账，如 500 积分）。 */
  async function saveCapturedCookie(
    cookie: string,
    identity: { userId: string; username: string; name: string },
    targetId: string,
  ): Promise<{ accountId: string; message: string }> {
    if (!validCookie(cookie.trim())) throw fail("抓取到的 Cookie 无效", 400)
    const target = targetId === NEW_ACCOUNT_TARGET ? undefined : store.account(targetId)
    if (targetId !== NEW_ACCOUNT_TARGET && target === undefined) throw fail("账号不存在", 404)
    let account: StoredAccount
    if (target !== undefined) {
      const creds = credsOf(target)
      if (creds.userId !== "" && creds.userId !== identity.userId) {
        throw fail("该 Cookie 属于其他账号，未覆盖现有登录态", 400)
      }
      if (creds.userId === "") {
        saveCreds(
          target,
          emptyCreds({
            ...creds,
            userId: identity.userId,
            username: creds.username || identity.username,
            displayName: creds.displayName || identity.name,
          }),
        )
      }
      applyCookiePatch(target, cookie)
      account = target
    } else {
      // 新账号网页登录：按 userId 合并已有账号（补充 Cookie），否则创建新账号。
      account = await addFromCreds(
        emptyCreds({
          cookie,
          userId: identity.userId,
          username: identity.username,
          displayName: identity.name,
        }),
      )
    }
    let message = target !== undefined ? "已自动抓取并保存登录 Cookie" : "网页登录成功，已保存 Cookie"
    try {
      const record = await performCheckin(account, "auto")
      message = `${message}；${record.message}`
    } catch (error) {
      const detail = redactedError(error, account)
      message = `${message}；签到未完成：${detail}`
    }
    return { accountId: account.id, message }
  }

  let cookieBrowser: CookieBrowser | undefined

  function browserInstance(): CookieBrowser {
    cookieBrowser ??= new CookieBrowser({
      verify: (cookie) => identifyWithCookie(upstreamOptions(), cookie),
      save: (cookie, identity, targetId) => saveCapturedCookie(cookie, identity, targetId),
    })
    return cookieBrowser
  }

  async function cookieLoginStart(id: string, body: any): Promise<any> {
    const targetId = strOf(asRecord(body)["targetId"]) || id || NEW_ACCOUNT_TARGET
    if (targetId !== NEW_ACCOUNT_TARGET && store.account(targetId) === undefined) {
      throw fail("账号不存在", 404)
    }
    try {
      return await browserInstance().start(targetId)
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
    const state = cookieBrowser?.poll(id)
    if (state !== undefined && state.status !== "idle" && state.status !== "waiting") {
      return { ok: true }
    }
    return cookieBrowser?.cancel(id) ?? { ok: true }
  }

  /* ---------------------------------------------------------- 凭据导入与账号接入 */

  async function addFromCreds(
    creds: MeooCreds,
    opts: { name?: string; enabled?: boolean } = {},
  ): Promise<StoredAccount> {
    if (creds.cookie === "" && creds.personalAK === "") {
      throw fail("缺少 Cookie 或个人 AK（meoo_ak_ 开头）", 400)
    }
    // 身份识别：Cookie 优先，否则个人 AK
    let identity: { userId: string; username: string; name: string }
    if (creds.cookie !== "") {
      identity = await identifyWithCookie(upstreamOptions(), creds.cookie)
    } else {
      identity = await identifyWithPersonalAK(upstreamOptions(), creds.personalAK)
    }
    if (creds.userId !== "" && creds.userId !== identity.userId) {
      throw fail("凭据账号与已存身份不一致", 409)
    }
    const merged = emptyCreds({
      ...creds,
      userId: identity.userId,
      username: creds.username || identity.username,
      displayName: creds.displayName || identity.name,
    })
    const { account, created } = upsertAccount(merged, { name: opts.name, enabled: opts.enabled })
    if (!created) {
      // 重复登录：仅更新凭据，保留已开通的项目与积分等
      // upsertAccount 已合并旧字段（新提供的非空字段覆盖旧值）
    }
    // 用户显式给了项目 AK/项目 ID 则直接复用，否则开通
    if (merged.projectAK === "" || merged.projectId === "") {
      try {
        const certified = await ensureProject(account)
        void certified
      } catch (error) {
        console.warn(
          `[meoo] 账号 ${accountLabel(account)} 开通失败：${redactText(errorMessage(error), secretsOf(merged))}`,
        )
      }
    }
    try {
      await refreshAccountInternal(account)
    } catch {
      /* 首次账号可能仍在开通中，错误已记录到 runtime */
    }
    afterAccountReady(account)
    return account
  }

  async function importAccount(body: any): Promise<any> {
    const { entries, errors } = parseImportEntries(body)
    if (entries.length === 0) throw fail(errors[0] ?? "没有可导入的 Meoo 凭据", 400)
    let imported = 0
    const nameOverride = strOf(asRecord(body)["name"])
    for (const entry of entries) {
      try {
        const { creds, name } = credsFromEntry(entry)
        await addFromCreds(creds, { name: nameOverride || name })
        imported += 1
      } catch (error) {
        errors.push(errorMessage(error))
      }
    }
    if (imported === 0) throw fail(errors[0] ?? "没有可导入的 Meoo 凭据", 400)
    return { imported, errors }
  }

  /* ---------------------------------------------------------- 签到 */

  async function performCheckin(account: StoredAccount, mode: "manual" | "auto"): Promise<Record<string, any>> {
    const creds = credsOf(account)
    const day = beijingDay()
    const rt = runtimeOf(account.id)
    if (creds.cookie === "") {
      const record = { day, state: "unavailable", message: "该账号没有登录态 Cookie，无法签到", at: Date.now() }
      rt.checkin = { day, state: "unavailable", message: record.message }
      account.status = { ...account.status, checkin: rt.checkin }
      store.touch()
      throw fail(record.message, 400)
    }
    const startedAt = Date.now()
    const outcome = await runCheckin(
      apiBase,
      creds.cookie,
      Math.min(20_000, settingsView().requestTimeoutSeconds * 1000),
    )
    const finishedAt = Date.now()
    if (outcome.credentialInvalid) {
      recordFailure(account, outcome.error, "hard")
    }
    let state: "done" | "skipped" | "error" = "error"
    let message = outcome.error || "签到失败"
    let points: number | null = null
    if (outcome.ok) {
      if (outcome.alreadyGranted) {
        state = "skipped"
        message = "今日已到账（跳过）"
        points = outcome.amount > 0 ? outcome.amount : null
      } else if (outcome.granted) {
        state = "done"
        message = outcome.amount > 0 ? `签到成功 +${outcome.amount}` : "签到成功"
        points = outcome.amount
      } else {
        state = "done"
        message = "签到成功"
      }
      if (outcome.balanceAfter !== null) rt.points = outcome.balanceAfter
      rt.pointsAt = finishedAt
      rt.error = ""
    } else {
      rt.error = redactText(message, secretsOf(creds))
    }
    const record = { day, state, message, at: finishedAt, amount: outcome.amount || 0 }
    rt.checkin = { day, state, message }
    account.status = { ...account.status, checkin: rt.checkin, lastCheckinAt: finishedAt }
    if (outcome.ok) {
      // 每账号每天最多累计一次
      const lastDay = typeof account.status["lastGrantDay"] === "string" ? account.status["lastGrantDay"] : ""
      if (state === "done" && outcome.granted && lastDay !== day) {
        account.status = {
          ...account.status,
          totalGranted: Number(account.status["totalGranted"] ?? 0) + outcome.amount,
          grantCount: Number(account.status["grantCount"] ?? 0) + 1,
          lastGrantDay: day,
        }
      } else if (state === "skipped" && lastDay !== day) {
        account.status = { ...account.status, lastGrantDay: day }
      }
    }
    store.touch()
    appendParallelCheckin({
      channel: MEOO_PREFIX,
      channelName: MEOO_DISPLAY_NAME,
      accountId: account.id,
      accountName: accountLabel(account),
      mode,
      state,
      message,
      points,
    })
    if (outcome.ok) return record
    throw fail(`签到失败：${redactText(message, secretsOf(creds))}`, outcome.credentialInvalid ? 401 : 502)
  }

  async function checkinAccount(id: string): Promise<any> {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    if (!account.enabled) throw fail("账号已停用", 400)
    const record = await performCheckin(account, "manual")
    return { checkin: record, account: accountView(account), message: record.message }
  }

  async function checkinAll(auto = false): Promise<any[]> {
    const results: any[] = []
    const day = beijingDay()
    for (const account of state.accounts) {
      if (!account.enabled) continue
      const creds = credsOf(account)
      if (creds.cookie === "") continue
      if (auto) {
        // 自动签到：今天已到账的跳过
        const lastDay = typeof account.status["lastGrantDay"] === "string" ? account.status["lastGrantDay"] : ""
        if (lastDay === day) {
          results.push({ id: account.id, ok: true, state: "skipped", message: "今日已到账" })
          continue
        }
      }
      try {
        const record = await performCheckin(account, auto ? "auto" : "manual")
        results.push({ id: account.id, ok: true, state: record.state, message: record.message })
      } catch (error) {
        results.push({ id: account.id, ok: false, state: "error", error: redactedError(error, account) })
      }
    }
    return results
  }

  function redactedError(error: unknown, account?: StoredAccount): string {
    return redactText(errorMessage(error), account ? secretsOf(credsOf(account)) : [])
  }

  /* ---------------------------------------------------------- 模型目录 */

  function hiddenSet(): Set<string> {
    return new Set(state.hidden)
  }

  /** 每个真实上游模型的对话探针失败记录（key 为解析后的上游模型 id）。 */
  function probeFailures(): Record<string, ModelProbeFailure> {
    const out: Record<string, ModelProbeFailure> = {}
    for (const [key, value] of Object.entries(asRecord(state.extra["modelProbe"]))) {
      const item = asRecord(value)
      if (typeof item["message"] !== "string") continue
      out[key] = { message: item["message"], at: Number(item["at"] ?? 0) || 0 }
    }
    return out
  }

  function probeFailureOf(map: Record<string, ModelProbeFailure>, rawId: string): ModelProbeFailure | null {
    return Object.prototype.hasOwnProperty.call(map, rawId) ? map[rawId] : null
  }

  function modelList(): Record<string, any>[] {
    const snapshot: CatalogSnapshot = catalog.current()
    const aliases = effectiveAliases(settingsView().aliases)
    const hidden = hiddenSet()
    const probes = probeFailures()
    const entries = snapshot.data
    const available = new Set(entries.map((entry) => entry.id))
    const models: Record<string, any>[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      const id = `${MEOO_PREFIX}/${entry.id}`
      if (seen.has(id)) continue
      seen.add(id)
      const probe = probeFailureOf(probes, entry.id)
      models.push({
        id,
        slug: id,
        rawId: entry.id,
        name: entry.id,
        description: `${entry.contextWindow} ctx`,
        protocol: "openai",
        available: !hidden.has(id) && !hidden.has(entry.id) && probe === null,
        probeFailed: probe !== null,
        probeError: probe?.message,
        probeAt: probe?.at,
        context_window: entry.contextWindow,
        max_tokens: entry.maxTokens,
        contextWindow: entry.contextWindow,
        maxTokens: entry.maxTokens,
        vision: entry.vision,
        reasoning: entry.reasoning,
        toolCall: entry.toolCall,
      })
    }
    // 别名作为可请求入口同时暴露（目标可见且别名本身未被隐藏）
    for (const name of Object.keys(aliases).sort()) {
      const target = aliases[name]
      if (!available.has(target)) continue
      const id = `${MEOO_PREFIX}/${name}`
      if (seen.has(id)) continue
      const targetHidden = hidden.has(`${MEOO_PREFIX}/${target}`) || hidden.has(target)
      const aliasHidden = hidden.has(id) || hidden.has(name)
      if (targetHidden || aliasHidden) continue
      seen.add(id)
      const targetEntry = entries.find((entry) => entry.id === target)
      const probe = probeFailureOf(probes, target)
      models.push({
        id,
        slug: id,
        rawId: target,
        name,
        aliasOf: target,
        description: `别名 → ${target}`,
        protocol: "openai",
        available: probe === null,
        probeFailed: probe !== null,
        probeError: probe?.message,
        probeAt: probe?.at,
        context_window: targetEntry?.contextWindow ?? 128000,
        max_tokens: targetEntry?.maxTokens ?? 128000,
        vision: targetEntry?.vision ?? false,
        reasoning: targetEntry?.reasoning ?? false,
        toolCall: targetEntry?.toolCall ?? true,
      })
    }
    return models
  }

  function visibleEntries(): CatalogSnapshot["data"] {
    const hidden = hiddenSet()
    return catalog.current().data.filter((entry) => !hidden.has(`${MEOO_PREFIX}/${entry.id}`) && !hidden.has(entry.id))
  }

  function listModelsOpenAi(): Record<string, any>[] {
    const snapshot = catalog.current()
    const aliases = effectiveAliases(settingsView().aliases)
    const hidden = hiddenSet()
    const probes = probeFailures()
    const available = new Set(snapshot.data.map((entry) => entry.id))
    const out: Record<string, any>[] = []
    const seen = new Set<string>()
    for (const entry of snapshot.data) {
      const id = `${MEOO_PREFIX}/${entry.id}`
      if (hidden.has(id) || hidden.has(entry.id) || probeFailureOf(probes, entry.id) !== null || seen.has(id)) continue
      seen.add(id)
      out.push({
        id,
        object: "model",
        created: entry.created || 0,
        owned_by: MEOO_PREFIX,
        name: entry.id,
        description: `${entry.contextWindow} ctx`,
        context_window: entry.contextWindow,
        max_tokens: entry.maxTokens,
        input: entry.vision ? ["text", "image"] : ["text"],
        tool_call: entry.toolCall,
        reasoning: entry.reasoning,
      })
    }
    for (const name of Object.keys(aliases).sort()) {
      const target = aliases[name]
      if (!available.has(target)) continue
      const id = `${MEOO_PREFIX}/${name}`
      if (seen.has(id) || hidden.has(id) || hidden.has(name)) continue
      if (hidden.has(`${MEOO_PREFIX}/${target}`) || hidden.has(target)) continue
      if (probeFailureOf(probes, target) !== null) continue
      seen.add(id)
      const targetEntry = snapshot.data.find((entry) => entry.id === target)
      out.push({
        id,
        object: "model",
        created: 0,
        owned_by: MEOO_PREFIX,
        name,
        alias_of: target,
        description: `别名 → ${target}`,
        context_window: targetEntry?.contextWindow ?? 128000,
        max_tokens: targetEntry?.maxTokens ?? 128000,
        input: targetEntry?.vision === true ? ["text", "image"] : ["text"],
        tool_call: targetEntry?.toolCall ?? true,
        reasoning: targetEntry?.reasoning ?? false,
      })
    }
    return out
  }

  function projectKeysForCatalog(limit = 3): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    const now = Date.now()
    for (const account of state.accounts) {
      if (!usable(account, now)) continue
      const creds = credsOf(account)
      if (creds.projectAK === "" || seen.has(creds.projectAK)) continue
      seen.add(creds.projectAK)
      out.push(creds.projectAK)
      if (out.length >= limit) break
    }
    return out
  }

  async function refreshCatalog(force = false): Promise<CatalogSnapshot> {
    const keys = projectKeysForCatalog()
    if (keys.length === 0) {
      return catalog.current()
    }
    return catalog.refresh(keys, (projectAK) => fetchUpstreamModels(aiBase, projectAK), force)
  }

  /**
   * 最小对话探针：向 aiBase/chat/completions 发一条极短请求，判断模型是否真的可用。
   * 返回 null 表示通过；返回字符串表示失败原因。
   */
  async function probeModel(rawId: string, projectAK: string): Promise<string | null> {
    let response: Response
    try {
      response = await fetchWithTimeout(
        `${aiBase.replace(/\/+$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${projectAK}`,
            accept: "application/json",
          },
          body: JSON.stringify({
            model: rawId,
            messages: [{ role: "user", content: "hi" }],
            max_tokens: MODEL_PROBE_MAX_TOKENS,
            stream: false,
          }),
          redirect: "error",
        },
        Math.min(settingsView().requestTimeoutSeconds * 1000, MODEL_PROBE_TIMEOUT_MS),
      )
    } catch (error) {
      return redactText(errorMessage(error), [projectAK]) || "请求超时或网络错误"
    }
    const raw = await response.text().catch(() => "")
    let payload: any = null
    try {
      payload = raw === "" ? null : JSON.parse(raw)
    } catch {
      payload = null
    }
    if (!response.ok) {
      const detail =
        (typeof payload?.error?.message === "string" && payload.error.message) ||
        (typeof payload?.message === "string" && payload.message) ||
        (typeof payload?.error === "string" && payload.error) ||
        `HTTP ${response.status}`
      return redactText(detail, [projectAK]).slice(0, 200) || `HTTP ${response.status}`
    }
    if (payload === null || typeof payload !== "object") return "上游返回非 JSON 响应"
    if (payload.error !== undefined && payload.error !== null) {
      const detail =
        (typeof payload.error?.message === "string" && payload.error.message) ||
        (typeof payload.error === "string" && payload.error) ||
        "上游返回错误"
      return redactText(detail, [projectAK]).slice(0, 200)
    }
    const choices = Array.isArray(payload.choices) ? payload.choices : []
    if (choices.length === 0) return "上游未返回任何 choice"
    return null
  }

  /** 并发受限地探测所有模型（真实目录条目），返回 { rawId: 失败原因 }。 */
  async function probeAllModels(ids: string[], projectAK: string): Promise<Record<string, ModelProbeFailure>> {
    const failed: Record<string, ModelProbeFailure> = {}
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= ids.length) return
        const rawId = ids[index]
        const reason = await probeModel(rawId, projectAK)
        if (reason !== null) failed[rawId] = { message: reason, at: Date.now() }
      }
    }
    const workers: Promise<void>[] = []
    for (let i = 0; i < Math.min(MODEL_PROBE_CONCURRENCY, ids.length); i++) workers.push(worker())
    await Promise.all(workers)
    return failed
  }

  const modelCheck = createDailyModelCheck({
    bare: (requested) => {
      const bare = requested.startsWith(`${MEOO_PREFIX}/`) ? requested.slice(MEOO_PREFIX.length + 1) : requested
      return resolveAlias(bare, settingsView().aliases)
    },
    names: () => catalog.current().data.map((entry) => entry.id),
    refresh: () => refreshCatalog(true),
    fetchedAt: () => catalog.current().updatedAt,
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
      if (list.length > 0) {
        roundRobin = (roundRobin + 1) % list.length
        return [...list.slice(roundRobin), ...list.slice(0, roundRobin)]
      }
      return list
    }
    const selected = list.find((account) => account.id === settings.selectedAccountId)
    const ordered = selected ? [selected, ...list.filter((a) => a.id !== selected.id)] : list
    return ordered
  }

  function selectedAccountId(): string {
    const settings = settingsView()
    if (settings.rotate) return ""
    const enabled = state.accounts.filter((account) => account.enabled)
    const selected = enabled.find((account) => account.id === settings.selectedAccountId)
    return selected?.id ?? enabled[0]?.id ?? ""
  }

  /* ---------------------------------------------------------- 聊天 */

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    const rawModel = model.startsWith(`${MEOO_PREFIX}/`) ? model.slice(MEOO_PREFIX.length + 1) : model
    const resolved = resolveAlias(rawModel, settingsView().aliases)
    // 每日模型名校验：仅当目录可用时
    if (catalog.current().data.length > 0) {
      const rejected = await modelCheck.rejectMismatch(res, resolved).catch(() => false)
      if (rejected) return
    }
    const settings = settingsView()
    const payloadBase = shapeChatRequest({
      body: asRecord(body),
      resolvedModel: resolved,
      defaultMaxTokens: settings.defaultMaxTokens,
    })
    const stream = payloadBase["stream"] === true
    const maxAttempts = 4
    const tried = new Set<string>()
    let lastError: Error | null = null
    let lastStatus = 503

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const candidates = pickOrder(tried)
      if (candidates.length === 0) break
      const account = candidates[0]
      tried.add(account.id)
      const creds = credsOf(account)
      const secrets = secretsOf(creds)

      // 准备项目 AK（首次/失效后）
      let projectAK = creds.projectAK
      if (projectAK === "") {
        try {
          const next = await ensureProject(account)
          projectAK = next.projectAK
        } catch (error) {
          recordFailure(account, `项目开通失败：${errorMessage(error)}`, "none")
          lastError = new Error(redactText(`项目开通失败：${errorMessage(error)}`, secrets))
          lastStatus = 502
          continue
        }
      }

      const payload = { ...payloadBase }
      const clientWantedUsage = stream ? forceStreamUsage(payload) : false
      if (signal?.aborted === true) break

      let upstream: Response
      try {
        upstream = await fetchWithTimeout(
          `${aiBase.replace(/\/+$/, "")}/chat/completions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${projectAK}`,
              accept: stream ? "text/event-stream" : "application/json",
            },
            body: JSON.stringify(payload),
            signal,
            redirect: "error",
          },
          settings.requestTimeoutSeconds * 1000,
        )
      } catch (error) {
        // 超时/网络错误：不换号
        const message = redactText(errorMessage(error), secrets)
        recordFailure(account, message, "none")
        writeJson(res, 504, channelErrorBody(504, `Meoo 上游错误：${message}`, "upstream_timeout"))
        return
      }

      if (!upstream.ok) {
        const errorPayload = await readBody(upstream).catch(() => null)
        const errMessage = redactText(
          typeof (errorPayload as any)?.error?.message === "string"
            ? (errorPayload as any).error.message
            : `上游 HTTP ${upstream.status}`,
          secrets,
        )
        const code = String((errorPayload as any)?.error?.code ?? (errorPayload as any)?.error?.errCode ?? "")
        const err = Object.assign(new Error(errMessage), { code, status: upstream.status })
        const kind = cooldownKind(err, upstream.status)
        recordFailure(account, errMessage, kind)
        lastError = err
        lastStatus = upstream.status
        const retryable =
          upstream.status === 401 ||
          upstream.status === 403 ||
          upstream.status === 429 ||
          upstream.status === 502 ||
          upstream.status === 503 ||
          kind === "balance"
        if (retryable && upstream.status !== 401 && upstream.status !== 403) {
          // 401/403 可能意味着项目 AK 失效：标记后下次重新换取
          continue
        }
        if (upstream.status === 401 || upstream.status === 403) {
          // 项目 AK 可能失效：清空后下次重新换取项目 AK，然后换号
          const current = credsOf(account)
          if (current.personalAK !== "") {
            runtimeOf(account.id).projectInvalid = true
            saveCreds(account, emptyCreds({ ...current, projectAK: "" }))
          }
          continue
        }
        // 不可重试：直接回错误
        writeJson(res, upstream.status, channelErrorBody(upstream.status, errMessage, code || "upstream_error"))
        return
      }

      // 成功响应：按成功/失败统计后转发
      let result: AttemptResult
      try {
        result = await relayMeooResponse(res, upstream, rawModel, {
          stream,
          clientWantedUsage,
          secrets,
        })
      } catch (error) {
        const message = redactText(errorMessage(error), secrets)
        recordFailure(account, message, "soft")
        writeJson(res, 502, channelErrorBody(502, `Meoo 转发失败：${message}`, "upstream_error"))
        return
      }
      if (result.wrote) {
        recordSuccess(account)
        return
      }
      // 未写出：可换号
      const error = result.error ?? new Error(`上游返回 HTTP ${result.status}`)
      const kind = cooldownKind(error, result.status)
      recordFailure(account, error.message, kind)
      lastError = error
      lastStatus = result.status
      if (
        !(
          result.status === 401 ||
          result.status === 403 ||
          result.status === 429 ||
          result.status === 502 ||
          result.status === 503 ||
          kind === "balance"
        )
      ) {
        writeJson(res, result.status, channelErrorBody(result.status, error.message, "upstream_error"))
        return
      }
    }

    // 全部失败（或没有可用账号）
    const hasAccounts = state.accounts.some((account) => account.enabled)
    if (!hasAccounts) {
      writeJson(res, 401, {
        error: {
          message: "meoo 渠道尚未登录账号，请在管理页 /meoo 完成设备码登录或导入凭据",
          type: "login_required",
          code: "no_available_account",
        },
      })
      return
    }
    const message = lastError
      ? `当前没有可用 Meoo 账号（全部禁用、冷却或余额不足）：${lastError.message}`
      : "当前没有可用 Meoo 账号（全部禁用、冷却或余额不足）"
    writeJson(res, 503, channelErrorBody(503, message, "no_available_key"))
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
          try {
            const creds = credsOf(account)
            if (creds.cookie !== "" || creds.personalAK !== "") {
              await refreshAccountInternal(account)
            }
          } catch (error) {
            console.warn(`[meoo] 账号 ${accountLabel(account)} 保活失败：${errorMessage(error)}`)
          }
        }
      }
      const day = beijingDay()
      const hour = new Date(now + 8 * 3600_000).getUTCHours()
      if (settings.autoCheckin && hour >= settings.checkinHour && lastAutoCheckinDay !== day) {
        lastAutoCheckinDay = day
        for (const account of state.accounts) {
          if (!account.enabled) continue
          const creds = credsOf(account)
          if (creds.cookie === "") continue
          if (account.status["lastGrantDay"] === day) continue
          // 60s 内不重复尝试同一账号
          const lastAttempt = checkinAttempts.get(account.id) ?? 0
          if (now - lastAttempt < CHECKIN_RETRY_MS) continue
          checkinAttempts.set(account.id, now)
          try {
            await performCheckin(account, "auto")
          } catch (error) {
            console.warn(`[meoo] 账号 ${accountLabel(account)} 自动签到失败：${errorMessage(error)}`)
          }
        }
      }
      // 周期性刷新模型目录（5 分钟 TTL 由 CatalogCache 控制）
      if (state.accounts.length > 0) await refreshCatalog(false).catch(() => undefined)
    } finally {
      maintaining = false
    }
  }

  /* ---------------------------------------------------------- 服务接口 */

  const service: ParallelService = {
    slug: MEOO_SLUG,
    prefix: MEOO_PREFIX,
    displayName: MEOO_DISPLAY_NAME,

    system() {
      const snapshot = catalog.current()
      return {
        slug: MEOO_SLUG,
        prefix: MEOO_PREFIX,
        displayName: MEOO_DISPLAY_NAME,
        accounts: state.accounts.length,
        models: listModelsOpenAi().length,
        loginMethods: ["device", "browser", "cookie", "personalAK"],
        supportsCookieLogin: true,
        supportsCheckin: true,
        supportsSelectAccount: true,
        supportsRotate: true,
        supportsKeepalive: true,
        supportsImport: true,
        supportsModelRefresh: true,
        modelsSource: snapshot.source,
        modelsStale: snapshot.stale,
        modelsError: snapshot.error,
      }
    },

    settings: () => settingsView(),
    saveSettings,

    accounts: () => state.accounts.map(accountView),
    selectedAccountId,

    selectAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      account.enabled = true
      state.settings = { ...state.settings, selectedAccountId: id, rotate: false }
      store.touch()
      return { selectedId: id }
    },

    loginStart,
    loginPoll,
    loginCancel,

    cookieLoginStart,
    cookieLoginPoll,
    cookieLoginCancel,

    importAccount,

    async updateAccount(id: string, patch: { name?: string; enabled?: boolean; cookie?: string }) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      if (patch.name !== undefined && patch.name.trim() !== "") account.name = patch.name.trim().slice(0, 48)
      if (patch.enabled !== undefined) {
        account.enabled = patch.enabled
        if (patch.enabled) runtimeOf(id).cooldownUntil = 0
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
      checkinAttempts.delete(id)
      inflight.delete(`project:${id}`)
      if (settingsView().selectedAccountId === id) {
        state.settings = { ...state.settings, selectedAccountId: state.accounts[0]?.id ?? "" }
      }
      store.touch()
    },

    async refreshAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      try {
        return await refreshAccountInternal(account)
      } catch (error) {
        throw fail(`刷新 Meoo 账号失败：${redactedError(error, account)}`, 502)
      }
    },

    async testAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      const startedAt = Date.now()
      try {
        const creds = credsOf(account)
        let identity
        if (creds.cookie !== "") {
          try {
            identity = await identifyWithCookie(upstreamOptions(account), creds.cookie)
          } catch (error) {
            if (error instanceof MeooCredentialError && creds.personalAK !== "") {
              identity = await identifyWithPersonalAK(upstreamOptions(account), creds.personalAK)
            } else throw error
          }
        } else {
          identity = await identifyWithPersonalAK(upstreamOptions(account), creds.personalAK)
        }
        const latencyMs = Date.now() - startedAt
        const rt = runtimeOf(account.id)
        rt.lastPingAt = Date.now()
        rt.lastCheckedAt = Date.now()
        rt.error = ""
        rt.cooldownUntil = 0
        // 顺带更新身份与积分
        const current = credsOf(account)
        saveCreds(
          account,
          emptyCreds({ ...current, userId: identity.userId, username: identity.username, displayName: identity.name }),
        )
        if (current.personalAK !== "") {
          try {
            rt.points = await fetchPoints(upstreamOptions(account), current.personalAK)
            rt.pointsAt = Date.now()
          } catch {
            /* 积分失败不影响探活结论 */
          }
        }
        store.touch()
        return { ok: true, latencyMs, reply: `账号 ${identity.name}（${identity.userId}）` }
      } catch (error) {
        const message = redactedError(error, account)
        recordFailure(account, message, error instanceof MeooCredentialError ? "hard" : "none")
        return { ok: false, message }
      }
    },

    async checkinAccount(id: string) {
      return checkinAccount(id)
    },

    async checkinAll() {
      return checkinAll(false)
    },

    async modelsPayload() {
      return { models: modelList(), hidden: [...state.hidden] }
    },

    async refreshModels() {
      const snapshot = await refreshCatalog(true)
      if (snapshot.error !== "" && snapshot.source !== "upstream") {
        throw fail(`刷新 Meoo 模型目录失败：${snapshot.error}`, 502)
      }
      // 刷新目录时对所有模型做一次最小对话探针，不通/报错的标记为不可下发（加锁）。
      const keys = projectKeysForCatalog()
      const ids = snapshot.data.map((entry) => entry.id)
      const failed = keys.length > 0 && ids.length > 0 ? await probeAllModels(ids, keys[0]) : {}
      state.extra = { ...state.extra, modelProbe: failed }
      await store.flush()
      return { models: modelList(), hidden: [...state.hidden] }
    },

    async setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${MEOO_PREFIX}/${slug}`
      store.setHidden(full, hidden)
      if (!hidden) {
        // 手动恢复下发时清掉该模型的探针失败标记，否则开关点了没反应。
        const bare = full.startsWith(`${MEOO_PREFIX}/`) ? full.slice(MEOO_PREFIX.length + 1) : full
        const rawId = resolveAlias(bare, settingsView().aliases)
        const probes = probeFailures()
        if (Object.prototype.hasOwnProperty.call(probes, rawId)) {
          delete probes[rawId]
          state.extra = { ...state.extra, modelProbe: probes }
        }
      }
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
        accounts: state.accounts.map((account) => {
          const creds = credsOf(account)
          const rt = runtimeOf(account.id)
          return {
            id: account.id,
            name: account.name,
            enabled: account.enabled,
            cookie: creds.cookie,
            personalAK: creds.personalAK,
            projectAK: creds.projectAK,
            projectId: creds.projectId,
            userId: creds.userId,
            username: creds.username,
            displayName: creds.displayName,
            points: rt.points,
            checkin: rt.checkin ?? account.status["checkin"],
          }
        }),
      }
    },

    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[MEOO_SLUG])
      const candidate = Array.isArray(nested["accounts"]) ? nested : root
      const format = strOf(candidate["format"]) || strOf(root["format"])
      if (format !== "" && format !== BUNDLE_FORMAT) {
        throw fail(`不支持的 Meoo 备份格式：${format}`, 400)
      }
      const version = Number(candidate["version"] ?? root["version"] ?? 0)
      if (Number.isFinite(version) && version !== 0 && version !== BUNDLE_VERSION) {
        throw fail(`不支持的 Meoo 备份版本：${version}`, 400)
      }
      if (mode === "replace") {
        state.accounts = []
        state.hidden = []
        const { modelProbe: _modelProbe, ...restExtra } = state.extra
        state.extra = restExtra
        runtimes.clear()
        accountRefreshes.clear()
        checkinAttempts.clear()
        inflight.clear()
        catalog.reset()
      }
      const settingsPart = asRecord(candidate["settings"])
      if (Object.keys(settingsPart).length > 0) saveSettings(settingsPart)
      if (Array.isArray(candidate["hidden"])) {
        state.hidden = [...new Set([...state.hidden, ...candidate["hidden"].map(String)])]
      }
      const incoming = Array.isArray(candidate["accounts"]) ? candidate["accounts"] : []
      let imported = 0
      for (const item of incoming) {
        if (state.accounts.length >= MAX_ACCOUNTS) break
        const row = asRecord(item)
        try {
          const { creds, name } = credsFromEntry(row)
          const merged = emptyCreds({
            ...creds,
            userId: strOf(row["userId"]) || creds.userId,
            username: strOf(row["username"]) || creds.username,
            displayName: strOf(row["displayName"]) || creds.displayName,
          })
          const { account } = upsertAccount(merged, {
            name: strOf(row["name"]) || name,
            rowId: strOf(row["id"]) || undefined,
            enabled: row["enabled"] !== false,
          })
          if (row["points"] !== undefined && row["points"] !== null && Number.isFinite(Number(row["points"]))) {
            const rt = runtimeOf(account.id)
            rt.points = Number(row["points"])
            rt.pointsAt = Date.now()
          }
          if (asRecord(row["checkin"])["day"] !== undefined) {
            runtimeOf(account.id).checkin = asRecord(row["checkin"])
            account.status = { ...account.status, checkin: asRecord(row["checkin"]) }
          }
          imported += 1
        } catch (error) {
          console.warn(`[meoo] 跳过无效备份账号：${errorMessage(error)}`)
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
  const timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  return {
    slug: MEOO_SLUG,
    prefix: MEOO_PREFIX,
    displayName: MEOO_DISPLAY_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    matchesModel: (model: string) => model.startsWith(`${MEOO_PREFIX}/`),
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      loginCancel()
      cookieBrowser?.dispose()
      cookieBrowser = undefined
      await store.flush()
    },
  }
}

export { MEOO_PREFIX, MEOO_SLUG, MEOO_DISPLAY_NAME }
export { createMeoo as default }
