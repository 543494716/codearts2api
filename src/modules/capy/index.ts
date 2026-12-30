/**
 * Capy 平行渠道装配：账号池、设置、登录/导入、设备绑定与隧道、模型目录、对话转发、备份与定时维护。
 *
 * 分层：
 * - protocol.ts  常量 / 类型 / 脱敏 / ID 辅助
 * - clerk.ts     Clerk frontend API 登录与 session JWT 换取缓存
 * - upstream.ts  Capy `/app` 业务 API（models / orgs / devices / jams / events / 设备绑定码）
 * - publicapi.ts 公开 `/api/v1`（原生 SSE 读流 + 用量/余额）
 * - tunnel.ts    设备隧道 WebSocket 客户端（让本服务成为在线 Capy 设备）
 * - chat.ts      OpenAI messages → 提示词、tools JSON envelope 桥接、响应输出
 * - index.ts     本文件：ParallelService + ParallelChannel
 *
 * 凭据加密落盘：AES-256-GCM，AAD = `capy:<账号 id>`；按 Clerk userId 去重。
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { join } from "node:path"

import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { channelErrorBody, completionId, errorMessage, fail, maskSecret, writeJson } from "../parallel-kit/http.ts"
import { randomId } from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import {
  browserProxyServer,
  describeProxy,
  normalizeProxyConfig,
  parseProxyConfig,
  readProxyConfig,
  testProxyConnection,
  type ProxyConfig,
} from "../parallel-kit/proxy.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { fetchViaProxy, type ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"
import {
  NativeToolResolver,
  OpenAiChatStream,
  ToolGate,
  latestInput,
  mapReasoningMode,
  messageText,
  messagesDigest,
  nativeCallsEnvelope,
  parseToolEnvelope,
  parseToolPolicy,
  parseToolSpecs,
  reasoningEffortOf,
  sendCapyChat,
  threadTitle,
  toOpenAiUsage,
  toolBridgeDirective,
  toolCorrectionPrompt,
  toolTurnConstraint,
  buildTranscriptForLimit,
  type CapyMessageResult,
  type ChatStreamSink,
  type OpenAiToolCall,
  type ToolPolicy,
  type ToolSpec,
  type TranscriptParts,
} from "./chat.ts"
import {
  AnthropicChatStream,
  anthropicToOpenAi,
  estimateAnthropicInputTokens,
  sendAnthropicMessage,
} from "./anthropic.ts"
import { EarlyStream } from "./early-stream.ts"
import {
  attachmentAliasNote,
  resolveMediaBatch,
  turnAttachments,
  uploadTurnMedia,
  type ResolvedMedia,
  type UploadedTurnFile,
} from "./media.ts"
import {
  ResponsesChatStream,
  newResponseId,
  responsesMessageResponse,
  responsesToChat,
  sendResponsesMessage,
} from "./responses.ts"
import {
  SessionJwtManager,
  resolveClientSession,
  signInWithPassword,
  startEmailCode,
  verifyEmailCode,
} from "./clerk.ts"
import {
  DEFAULT_API_BASE,
  DEFAULT_CLERK_API,
  DEFAULT_REALTIME_URL,
  DEFAULT_SETTINGS,
  DEFAULT_TUNNEL_URL,
  CAPY_DISPLAY_NAME,
  CAPY_PREFIX,
  CAPY_SLUG,
  CapyError,
  asRecord,
  clampBashTimeoutSeconds,
  clampIntSetting,
  clampMaxPromptChars,
  clampTimeoutSeconds,
  clampTurnTimeoutSeconds,
  emptyCreds,
  normalizePrefixList,
  normalizeSendVia,
  normalizeSystemChangeAction,
  normalizeToolsMode,
  decodeJwtPayload,
  randomHex,
  redactText,
  secretsOf,
  str,
  type CapyCreds,
  type CapySendVia,
  type CapySettings,
  type CapySystemChangeAction,
  type CapyToolsMode,
} from "./protocol.ts"
import { CapyPublicClient, PublicAccumulator, type CapySseFrame } from "./publicapi.ts"
import { CapyCookieBrowser, type CapyCookieIdentity, type CapyWebCapture } from "./cookie-browser.ts"
import { RealtimeHub, FinalTextTracker, type RealtimeSubscription } from "./realtime.ts"
import { DeviceTunnel, devicePlatform, randomDeviceName, sanitizeDeviceName } from "./tunnel.ts"
import {
  CapyUpstreamClient,
  assistantUsageOf,
  extractMessageUserText,
  extractProseBlocks,
  extractThinking,
  extractToolUseBlocks,
  isFinalMessage,
  type CapyFreeModel,
  type CapyOrganization,
  type CapyUsageTokens,
} from "./upstream.ts"

export interface CapyOptions {
  dataDir: string
  clerkBase?: string
  apiBase?: string
  tunnelUrl?: string
  /** Capy realtime WebSocket 地址（默认 wss://realtime-production.cloud.capy.ai/realtime）。 */
  realtimeUrl?: string
}

const MAX_ACCOUNTS = 100
const BUNDLE_FORMAT = "capy/accounts"
const BUNDLE_VERSION = 1
const SOFT_COOLDOWN_SEC = 60
const HARD_COOLDOWN_SEC = 900
const CATALOG_TTL_MS = 5 * 60_000
const SESSION_TTL_MS = 30 * 60_000
const MAX_SESSIONS = 2000
const DEVICE_POLL_TIMEOUT_MS = 60_000
const TUNNEL_WAIT_MS = 8_000
const MODEL_ATTEMPTS = 4
const POLL_INTERVAL_MS = 1_200
const POLL_NO_PROGRESS_LIMIT = 40
const LOGIN_CODE_TTL_MS = 10 * 60_000

interface Runtime {
  cooldownUntil: number
  error: string
  lastCheckedAt: number
  lastPingAt: number
  balanceRemaining: number | null
  balanceCurrency: string
  balanceUnlimited: boolean
  balanceAt: number
  usageTokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number } | null
  usageAt: number
  deviceError: string
  /** 调度统计：成功/失败次数、最近一次成功耗时、当前进行中的回合数（对齐参考 pool 评分）。 */
  successes?: number
  failures?: number
  latencyMs?: number
  activeTurns?: number
}

interface ChatSession {
  accountId: string
  jamId: string
  model: string
  systemSig: string
  digestAfter: string
  lastEventId: string
  lastAt: number
  /** realtime 提前收尾时公开 SSE 游标可能未对齐：下一轮发送前重新读取事件游标。 */
  resync?: boolean
  /** 该会话最近一次观察到的上下文 token 数（用于 compact warn/rotate）。 */
  observedTokens?: number
}

interface CatalogState {
  data: CapyFreeModel[]
  updatedAt: number
  error: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms)
    timer.unref?.()
  })
}

function envValue(name: string): string {
  const raw = process.env[name]
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : ""
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function sanitizeIdPart(value: string): string {
  const out = value.replace(/[^a-zA-Z0-9_-]/g, "_")
  return out === "" ? "account" : out
}

export async function createCapy(options: CapyOptions): Promise<ParallelChannel> {
  const clerkBase = (options.clerkBase ?? envValue("CAPY_CLERK_API")) || DEFAULT_CLERK_API
  const apiBase = (options.apiBase ?? envValue("CAPY_API_BASE")) || DEFAULT_API_BASE
  const tunnelUrl = (options.tunnelUrl ?? envValue("CAPY_TUNNEL_URL")) || DEFAULT_TUNNEL_URL
  const realtimeExplicit = options.realtimeUrl !== undefined || envValue("CAPY_REALTIME_URL") !== ""
  const realtimeUrl = (options.realtimeUrl ?? envValue("CAPY_REALTIME_URL")) || DEFAULT_REALTIME_URL
  // 单元测试默认不连真实 realtime 服务（除非显式传入 realtimeUrl / CAPY_REALTIME_URL）。
  const realtimeEnabledByEnv =
    process.env["CAPY_REALTIME_DISABLED"] !== "1" && (process.env["NODE_ENV"] !== "test" || realtimeExplicit)

  const store = new ChannelStore(options.dataDir, { settings: { ...DEFAULT_SETTINGS } })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["CAPY_SECRET_KEY"], "CAPY_SECRET_KEY")
  const aad = (id: string) => `${CAPY_SLUG}:${id}`

  const state = store.state
  const clerk = new SessionJwtManager(clerkBase, () => settingsView().requestTimeoutSeconds * 1000, fetchWithProxy)
  const upstream = new CapyUpstreamClient(apiBase, () => settingsView().requestTimeoutSeconds * 1000, fetchWithProxy)
  const publicClients = new Map<string, CapyPublicClient>()
  const runtimes = new Map<string, Runtime>()
  const tunnels = new Map<string, DeviceTunnel>()
  const realtimeHubs = new Map<string, RealtimeHub>()
  const inflight = new Map<string, Promise<any>>()
  const accountRefreshes = new Map<string, Promise<any>>()
  const sessions = new Map<string, ChatSession>()
  const responseContinuations = new Map<string, { key: string; expiresAt: number }>()
  const sessionsFile = join(options.dataDir, "sessions.json")
  let sessionsDirty = false
  let sessionsFlushTimer: NodeJS.Timeout | null = null
  let roundRobin = 0
  let stopped = false
  let maintaining = false
  let lastKeepaliveAt = 0
  let catalog: CatalogState = { data: [], updatedAt: 0, error: "" }
  let pendingCode: { id: string; attemptId: string; clientJwt: string; email: string; at: number } | null = null

  function runtimeOf(id: string): Runtime {
    let rt = runtimes.get(id)
    if (rt === undefined) {
      rt = {
        cooldownUntil: 0,
        error: "",
        lastCheckedAt: 0,
        lastPingAt: 0,
        balanceRemaining: null,
        balanceCurrency: "USD",
        balanceUnlimited: false,
        balanceAt: 0,
        usageTokens: null,
        usageAt: 0,
        deviceError: "",
        successes: 0,
        failures: 0,
        latencyMs: 0,
        activeTurns: 0,
      }
      runtimes.set(id, rt)
    }
    return rt
  }

  function publicClient(apiKey: string): CapyPublicClient {
    let client = publicClients.get(apiKey)
    if (client === undefined) {
      if (publicClients.size > 64) publicClients.clear()
      client = new CapyPublicClient(apiBase, apiKey, () => settingsView().requestTimeoutSeconds * 1000, fetchWithProxy)
      publicClients.set(apiKey, client)
    }
    return client
  }

  /* ---------------------------------------------------------- 代理（渠道级，参考 KroWork 国际版） */

  function proxyConfig(): ProxyConfig {
    return readProxyConfig(asRecord(state.settings)["proxy"])
  }

  function activeProxy(): ParsedProxyUrl | undefined {
    const config = proxyConfig()
    if (!config.enabled) return undefined
    try {
      return parseProxyConfig(config)
    } catch (error) {
      throw fail(`Capy 代理配置无效：${errorMessage(error)}`, 400)
    }
  }

  function activeProxyOrUndefined(): ParsedProxyUrl | undefined {
    try {
      return activeProxy()
    } catch {
      return undefined
    }
  }

  /** 统一出网请求：启用渠道代理时经代理转发（HTTP/HTTPS CONNECT 或 SOCKS5/5H），否则直连。 */
  function fetchWithProxy(input: any, init?: any): Promise<Response> {
    const proxy = activeProxy()
    if (proxy === undefined) return fetch(input, init)
    return fetchViaProxy(input, init, proxy, {
      connectTimeoutMs: settingsView().requestTimeoutSeconds * 1000,
    }).catch((error: unknown) => {
      if ((error as { name?: string } | null)?.name === "AbortError") throw error
      throw new CapyError(
        `Capy 代理请求失败（${describeProxy(proxyConfig())}）：${errorMessage(error)}`,
        502,
        "proxy_failed",
      )
    })
  }

  /* ---------------------------------------------------------- 设置 */

  function settingsView(): CapySettings {
    const s = asRecord(state.settings)
    const n = (value: unknown, fallback: number): number => (Number.isFinite(Number(value)) ? Number(value) : fallback)
    return {
      rotate: s["rotate"] === true,
      selectedAccountId: typeof s["selectedAccountId"] === "string" ? s["selectedAccountId"] : "",
      requestTimeoutSeconds: clampTimeoutSeconds(s["requestTimeoutSeconds"]),
      turnTimeoutSeconds: clampTurnTimeoutSeconds(s["turnTimeoutSeconds"]),
      maxPromptChars: clampMaxPromptChars(s["maxPromptChars"]),
      keepaliveEnabled: s["keepaliveEnabled"] !== false,
      keepaliveRefreshSec: Math.min(
        86_400,
        Math.max(60, Math.floor(n(s["keepaliveRefreshSec"], DEFAULT_SETTINGS.keepaliveRefreshSec))),
      ),
      toolsMode: normalizeToolsMode(s["toolsMode"]),
      realtimeEnabled: s["realtimeEnabled"] !== false,
      allowBash: s["allowBash"] === true,
      bashTimeoutSeconds: clampBashTimeoutSeconds(s["bashTimeoutSeconds"]),
      firstTokenTimeoutSeconds: clampIntSetting(
        s["firstTokenTimeoutSeconds"],
        DEFAULT_SETTINGS.firstTokenTimeoutSeconds,
        5,
        600,
      ),
      pollStallLimit: clampIntSetting(s["pollStallLimit"], DEFAULT_SETTINGS.pollStallLimit, 3, 500),
      sendVia: normalizeSendVia(s["sendVia"]),
      systemChangeAction: normalizeSystemChangeAction(s["systemChangeAction"]),
      compactWarnTokens: clampIntSetting(s["compactWarnTokens"], DEFAULT_SETTINGS.compactWarnTokens, 0, 10_000_000),
      compactRotateTokens: clampIntSetting(
        s["compactRotateTokens"],
        DEFAULT_SETTINGS.compactRotateTokens,
        0,
        10_000_000,
      ),
      prewarmJams: clampIntSetting(s["prewarmJams"], DEFAULT_SETTINGS.prewarmJams, 0, 32),
      prewarmModel: typeof s["prewarmModel"] === "string" ? s["prewarmModel"] : "",
      terminalOnlyModels: normalizePrefixList(s["terminalOnlyModels"], DEFAULT_SETTINGS.terminalOnlyModels),
      sessionPersistEnabled: s["sessionPersistEnabled"] !== false,
      maxRotate: clampIntSetting(s["maxRotate"], DEFAULT_SETTINGS.maxRotate, 1, 20),
      proxy: readProxyConfig(s["proxy"]),
    }
  }

  function saveSettings(patch: any): CapySettings {
    const body = asRecord(patch)
    const next: CapySettings = { ...settingsView() }
    if (typeof body["rotate"] === "boolean") next.rotate = body["rotate"]
    if (typeof body["selectedAccountId"] === "string") next.selectedAccountId = body["selectedAccountId"]
    if (body["requestTimeoutSeconds"] !== undefined) {
      next.requestTimeoutSeconds = clampTimeoutSeconds(body["requestTimeoutSeconds"], next.requestTimeoutSeconds)
    }
    if (body["turnTimeoutSeconds"] !== undefined) {
      next.turnTimeoutSeconds = clampTurnTimeoutSeconds(body["turnTimeoutSeconds"], next.turnTimeoutSeconds)
    }
    if (body["maxPromptChars"] !== undefined) {
      next.maxPromptChars = clampMaxPromptChars(body["maxPromptChars"], next.maxPromptChars)
    }
    if (typeof body["keepaliveEnabled"] === "boolean") next.keepaliveEnabled = body["keepaliveEnabled"]
    if (body["keepaliveRefreshSec"] !== undefined) {
      const sec = Number(body["keepaliveRefreshSec"])
      if (Number.isFinite(sec)) next.keepaliveRefreshSec = Math.min(86_400, Math.max(60, Math.floor(sec)))
    }
    if (body["toolsMode"] !== undefined) next.toolsMode = normalizeToolsMode(body["toolsMode"])
    if (typeof body["realtimeEnabled"] === "boolean") next.realtimeEnabled = body["realtimeEnabled"]
    if (typeof body["allowBash"] === "boolean") next.allowBash = body["allowBash"]
    if (body["bashTimeoutSeconds"] !== undefined) {
      next.bashTimeoutSeconds = clampBashTimeoutSeconds(body["bashTimeoutSeconds"], next.bashTimeoutSeconds)
    }
    if (body["firstTokenTimeoutSeconds"] !== undefined) {
      next.firstTokenTimeoutSeconds = clampIntSetting(
        body["firstTokenTimeoutSeconds"],
        next.firstTokenTimeoutSeconds,
        5,
        600,
      )
    }
    if (body["pollStallLimit"] !== undefined) {
      next.pollStallLimit = clampIntSetting(body["pollStallLimit"], next.pollStallLimit, 3, 500)
    }
    if (body["sendVia"] !== undefined) next.sendVia = normalizeSendVia(body["sendVia"])
    if (body["systemChangeAction"] !== undefined) {
      next.systemChangeAction = normalizeSystemChangeAction(body["systemChangeAction"])
    }
    if (body["compactWarnTokens"] !== undefined) {
      next.compactWarnTokens = clampIntSetting(body["compactWarnTokens"], next.compactWarnTokens, 0, 10_000_000)
    }
    if (body["compactRotateTokens"] !== undefined) {
      next.compactRotateTokens = clampIntSetting(body["compactRotateTokens"], next.compactRotateTokens, 0, 10_000_000)
    }
    if (body["prewarmJams"] !== undefined) {
      next.prewarmJams = clampIntSetting(body["prewarmJams"], next.prewarmJams, 0, 32)
    }
    if (typeof body["prewarmModel"] === "string") next.prewarmModel = body["prewarmModel"]
    if (body["terminalOnlyModels"] !== undefined) {
      next.terminalOnlyModels = normalizePrefixList(body["terminalOnlyModels"], next.terminalOnlyModels)
    }
    if (typeof body["sessionPersistEnabled"] === "boolean") next.sessionPersistEnabled = body["sessionPersistEnabled"]
    if (body["maxRotate"] !== undefined) {
      next.maxRotate = clampIntSetting(body["maxRotate"], next.maxRotate, 1, 20)
    }
    const bashChanged =
      next.allowBash !== settingsView().allowBash || next.bashTimeoutSeconds !== settingsView().bashTimeoutSeconds
    let proxyChanged = false
    if (body["proxy"] !== undefined) {
      try {
        next.proxy = normalizeProxyConfig(body["proxy"], next.proxy)
      } catch (error) {
        throw fail(errorMessage(error), 400)
      }
      proxyChanged = true
    }
    state.settings = { ...state.settings, ...next }
    store.touch()
    // 代理等设置保存后立即落盘，避免刚保存就退出时丢配置。
    void store.flush()
    // 代理 / 本地 bash 开关变更后重建设备隧道，让新配置立刻生效。
    if (proxyChanged || bashChanged) {
      restartTunnels()
      if (proxyChanged) restartRealtimeHubs()
    }
    return settingsView()
  }

  function restartTunnels(): void {
    for (const id of Array.from(tunnels.keys())) stopTunnel(id)
    for (const account of state.accounts) {
      if (!account.enabled) continue
      try {
        ensureTunnel(account)
      } catch {
        /* 单账号隧道启动失败不影响设置保存 */
      }
    }
  }

  /* ---------------------------------------------------------- 模型目录 */

  function loadCatalog(): void {
    const saved = asRecord(state.extra["catalog"])
    const list = Array.isArray(saved["data"]) ? saved["data"] : []
    const data: CapyFreeModel[] = []
    for (const item of list) {
      const entry = asRecord(item)
      const id = str(entry["id"])
      if (id === "") continue
      data.push({
        id,
        name: str(entry["name"]) || id,
        ads: entry["ads"] === true,
        provider: str(entry["provider"]),
      })
    }
    catalog = { data, updatedAt: Number(saved["updatedAt"]) || 0, error: "" }
  }

  function persistCatalog(): void {
    state.extra = { ...state.extra, catalog: { data: catalog.data, updatedAt: catalog.updatedAt } }
    store.touch()
  }

  let catalogRefreshing: Promise<void> | null = null

  async function refreshCatalog(force = false): Promise<void> {
    if (!force && catalog.data.length > 0 && Date.now() - catalog.updatedAt < CATALOG_TTL_MS) return
    if (catalogRefreshing !== null) return catalogRefreshing
    const task = (async () => {
      let lastError: Error | null = null
      const candidates = state.accounts.filter((account) => usableForModels(account)).slice(0, 3)
      if (candidates.length === 0) {
        const enabled = state.accounts.filter((account) => account.enabled).length
        lastError = new CapyError(
          enabled === 0
            ? "还没有可用账号，请先登录 Capy 账号"
            : "账号缺少 Clerk 会话凭据（clientJwt / sessionId），请重新登录",
          503,
          "no_usable_account",
        )
      }
      for (const account of candidates) {
        let creds = credsOf(account)
        // 账号还没拿到组织 / 设备 / API Key（例如登录时组织列表请求瞬时失败）：先走一次账号刷新自愈。
        if (creds.orgId === "" || creds.deviceId === "" || creds.apiKey === "") {
          try {
            await refreshAccountInternal(account)
          } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error))
          }
          creds = credsOf(account)
        }
        if (creds.orgId === "") {
          lastError = new CapyError(
            `账号 ${accountLabel(account)} 没有组织 id（/app/organizations 无返回或请求失败），无法获取免费模型目录`,
            502,
            "no_org",
          )
          continue
        }
        try {
          const models = await callWithSession(creds, (jwt) => upstream.listFreeModels(jwt, creds.orgId))
          if (models.length === 0) {
            lastError = new CapyError("上游返回了空的免费模型列表", 502, "free_models_empty")
            continue
          }
          catalog = { data: models, updatedAt: Date.now(), error: "" }
          persistCatalog()
          return
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))
        }
      }
      catalog = { ...catalog, error: lastError === null ? "免费模型发现失败" : redactText(errorMessage(lastError), []) }
    })()
    catalogRefreshing = task
    try {
      await task
    } finally {
      catalogRefreshing = null
    }
    if (force && catalog.error !== "" && catalog.data.length === 0) {
      // 刷新失败且没有旧目录：必须把错误抛给前端，不能静默返回空列表。
      throw fail(`刷新 Capy 模型目录失败：${catalog.error}`, 502)
    }
  }

  function hiddenSet(): Set<string> {
    return new Set(state.hidden)
  }

  function modelList(): Record<string, any>[] {
    const hidden = hiddenSet()
    const models: Record<string, any>[] = []
    for (const entry of catalog.data) {
      const id = `${CAPY_PREFIX}/${entry.id}`
      models.push({
        id,
        slug: id,
        rawId: entry.id,
        name: entry.name || entry.id,
        description: entry.ads ? "Free, supported by ads" : "Free on Capy",
        protocol: "openai",
        ads: entry.ads,
        provider: entry.provider,
        available: !hidden.has(id) && !hidden.has(entry.id),
        context_window: 128000,
        max_tokens: 8192,
        contextWindow: 128000,
        maxTokens: 8192,
        input: ["text"],
        vision: false,
        reasoning: true,
        toolCall: true,
      })
    }
    return models
  }

  /** 解析请求模型时用：裸模型名（不带 `capy/` 前缀）→ 目录条目。 */
  function findCatalogEntry(rawModel: string): CapyFreeModel | undefined {
    const lower = rawModel.toLowerCase()
    return catalog.data.find((entry) => entry.id.toLowerCase() === lower)
  }

  function listModelsOpenAi(): Record<string, any>[] {
    const hidden = hiddenSet()
    const out: Record<string, any>[] = []
    for (const entry of catalog.data) {
      const id = `${CAPY_PREFIX}/${entry.id}`
      if (hidden.has(id) || hidden.has(entry.id)) continue
      out.push({
        id,
        object: "model",
        created: 0,
        owned_by: CAPY_PREFIX,
        name: entry.name || entry.id,
        description: entry.ads ? "Free, supported by ads" : "Free on Capy",
        context_window: 128000,
        max_tokens: 8192,
        input: ["text"],
        tool_call: true,
        reasoning: true,
      })
    }
    return out
  }

  const modelCheck = createDailyModelCheck({
    bare: (requested) =>
      requested.startsWith(`${CAPY_PREFIX}/`) ? requested.slice(CAPY_PREFIX.length + 1) : requested,
    names: () => catalog.data.map((entry) => entry.id),
    refresh: () => refreshCatalog(true),
    fetchedAt: () => catalog.updatedAt,
    lastCheckDay: () =>
      typeof state.extra["lastModelCheckDay"] === "string" ? state.extra["lastModelCheckDay"] : undefined,
    setCheckDay: (day) => {
      state.extra = { ...state.extra, lastModelCheckDay: day }
      store.touch()
    },
  })

  /* ---------------------------------------------------------- 凭据存取 */

  function credsOf(account: StoredAccount): CapyCreds {
    const raw = openJson<Partial<CapyCreds>>(account.credsEnc, aad(account.id), key)
    return emptyCreds(raw ?? {})
  }

  function saveCreds(account: StoredAccount, creds: CapyCreds): void {
    const clean = emptyCreds(creds)
    account.credsEnc = seal(JSON.stringify(clean), aad(account.id), key)
    account.meta = {
      ...account.meta,
      userId: clean.userId,
      email: clean.email,
      orgId: clean.orgId,
      deviceId: clean.deviceId,
      deviceName: clean.deviceName,
      hasApiKey: clean.apiKey !== "",
      hasDeviceToken: clean.deviceToken !== "",
      mask: maskSecret(clean.apiKey || clean.clientJwt),
    }
    account.updatedAt = Date.now()
    store.touch()
  }

  function accountLabel(account: StoredAccount): string {
    const creds = credsOf(account)
    return account.name || creds.name || creds.email || creds.userId || "Capy 账号"
  }

  /* ---------------------------------------------------------- 冷却与记录 */

  function usable(account: StoredAccount, now = Date.now()): boolean {
    if (!account.enabled) return false
    if (runtimeOf(account.id).cooldownUntil > now) return false
    const creds = credsOf(account)
    return (
      creds.clientJwt !== "" &&
      creds.sessionId !== "" &&
      creds.orgId !== "" &&
      creds.deviceId !== "" &&
      creds.deviceToken !== ""
    )
  }

  function usableForModels(account: StoredAccount): boolean {
    if (!account.enabled) return false
    const creds = credsOf(account)
    // 不要求 orgId / 设备已就绪：缺失时由 refreshCatalog 先触发账号刷新自愈。
    return creds.clientJwt !== "" && creds.sessionId !== ""
  }

  function recordSuccess(account: StoredAccount, latencyMs = 0): void {
    const rt = runtimeOf(account.id)
    rt.error = ""
    rt.cooldownUntil = 0
    rt.lastCheckedAt = Date.now()
    rt.lastPingAt = Date.now()
    rt.successes = (rt.successes ?? 0) + 1
    if (latencyMs > 0) {
      rt.latencyMs =
        rt.latencyMs === undefined || rt.latencyMs === 0 ? latencyMs : Math.round(rt.latencyMs * 0.7 + latencyMs * 0.3)
    }
    store.touch()
  }

  function recordFailure(account: StoredAccount, message: string, kind: "none" | "soft" | "hard"): void {
    const rt = runtimeOf(account.id)
    rt.error = redactText(message, secretsOf(credsOf(account)))
    rt.lastCheckedAt = Date.now()
    rt.failures = (rt.failures ?? 0) + 1
    const now = Date.now()
    if (kind === "hard") rt.cooldownUntil = Math.max(rt.cooldownUntil, now + HARD_COOLDOWN_SEC * 1000)
    else if (kind === "soft") rt.cooldownUntil = Math.max(rt.cooldownUntil, now + SOFT_COOLDOWN_SEC * 1000)
    store.touch()
  }

  /** 账号调度评分（越低越优先）：离线设备、高并发、高失败率、高延迟都降权。 */
  function accountScore(account: StoredAccount, now = Date.now()): number {
    const rt = runtimeOf(account.id)
    const tunnel = tunnels.get(account.id)
    const offlinePenalty = tunnel !== undefined && !tunnel.isOnline() ? 1000 : 0
    const active = rt.activeTurns ?? 0
    const concurrencyPenalty = active * 25
    const total = (rt.successes ?? 0) + (rt.failures ?? 0)
    const failRate = total > 0 ? (rt.failures ?? 0) / total : 0
    const failurePenalty = failRate * 200
    const latencyPenalty = Math.min(100, (rt.latencyMs ?? 0) / 100)
    const cooldownPenalty = rt.cooldownUntil > now ? 500 : 0
    return offlinePenalty + concurrencyPenalty + failurePenalty + latencyPenalty + cooldownPenalty
  }

  function accountView(account: StoredAccount): Record<string, any> {
    const creds = credsOf(account)
    const rt = runtimeOf(account.id)
    const tunnel = tunnels.get(account.id)
    const online = tunnel?.isOnline() === true
    const deviceError = tunnel?.lastError() || rt.deviceError
    const errText = rt.error || (online || deviceError === "" ? "" : deviceError)
    const cooldown = rt.cooldownUntil > Date.now()
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      account: accountLabel(account),
      accountId: creds.email || creds.userId,
      userId: creds.userId,
      email: creds.email,
      name2: creds.name,
      orgId: creds.orgId,
      deviceId: creds.deviceId,
      deviceName: creds.deviceName,
      deviceOnline: online,
      deviceError,
      hasApiKey: creds.apiKey !== "",
      hasDeviceToken: creds.deviceToken !== "",
      mask: maskSecret(creds.apiKey || creds.clientJwt),
      error: cooldown ? `冷却中：${errText}` : errText,
      cooldownUntil: cooldown ? rt.cooldownUntil : 0,
      lastCheckedAt: rt.lastCheckedAt || undefined,
      models: catalog.data.length,
      balance:
        rt.balanceRemaining !== null || rt.balanceUnlimited
          ? {
              remaining: rt.balanceRemaining === null ? (rt.balanceUnlimited ? 0 : null) : rt.balanceRemaining,
              unlimited: rt.balanceUnlimited,
              currency: rt.balanceCurrency,
            }
          : null,
      usage: rt.usageTokens ?? undefined,
      usageAt: rt.usageAt || undefined,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  /* ---------------------------------------------------------- 设备隧道 */

  function ensureTunnel(account: StoredAccount): DeviceTunnel | null {
    const creds = credsOf(account)
    if (creds.deviceId === "" || creds.deviceToken === "") return null
    const existing = tunnels.get(account.id)
    if (existing !== undefined && existing.deviceId === creds.deviceId) {
      existing.start()
      return existing
    }
    if (existing !== undefined) existing.stop()
    const platform = devicePlatform()
    const tunnel = new DeviceTunnel({
      url: tunnelUrl,
      deviceId: creds.deviceId,
      token: creds.deviceToken,
      hostname: creds.deviceName || randomDeviceName(),
      os: platform.os,
      arch: platform.arch,
      worktreeBase: join(options.dataDir, "worktrees", sanitizeIdPart(account.id)),
      clientVersion: "codearts2api-capy",
      allowBash: settingsView().allowBash,
      bashTimeoutSeconds: settingsView().bashTimeoutSeconds,
      // 渠道级代理启用时，设备隧道也经代理连出（与 API 请求同一出口）。
      proxy: activeProxyOrUndefined(),
      onState: (online, error) => {
        const rt = runtimeOf(account.id)
        rt.deviceError = error
        rt.lastCheckedAt = Date.now()
        if (online) rt.lastPingAt = Date.now()
        store.touch()
      },
      log: (line) => console.log(line),
    })
    tunnels.set(account.id, tunnel)
    tunnel.start()
    return tunnel
  }

  function stopTunnel(accountId: string): void {
    const tunnel = tunnels.get(accountId)
    if (tunnel === undefined) return
    tunnel.stop()
    tunnels.delete(accountId)
  }

  /* ---------------------------------------------------------- realtime Hub */

  /** 取（或懒创建）某账号复用的 realtime Hub；token 回调每次拨号都取新 JWT。 */
  function realtimeHubFor(account: StoredAccount): RealtimeHub {
    let hub = realtimeHubs.get(account.id)
    if (hub === undefined) {
      hub = new RealtimeHub({
        url: realtimeUrl,
        token: async () => {
          const creds = credsOf(account)
          if (creds.clientJwt === "" || creds.sessionId === "") {
            throw new CapyError("账号缺少 Clerk 会话凭据，无法连接 realtime 网关", 401, "no_session")
          }
          return sessionJwt(creds)
        },
        proxy: activeProxyOrUndefined(),
        subscribeWaitMs: 800,
        log: (line) => console.log(line),
      })
      realtimeHubs.set(account.id, hub)
    }
    return hub
  }

  function stopRealtimeHub(accountId: string): void {
    const hub = realtimeHubs.get(accountId)
    if (hub === undefined) return
    hub.close()
    realtimeHubs.delete(accountId)
  }

  function restartRealtimeHubs(): void {
    for (const id of Array.from(realtimeHubs.keys())) stopRealtimeHub(id)
  }

  /* ---------------------------------------------------------- 会话 JWT / 上游调用 */

  async function sessionJwt(creds: CapyCreds): Promise<string> {
    const userKey = creds.userId || creds.sessionId
    return clerk.get(userKey, creds.sessionId, creds.clientJwt)
  }

  /** 业务 API 调用：401/403 时失效缓存并重取一次 session JWT。 */
  async function callWithSession<T>(creds: CapyCreds, fn: (jwt: string) => Promise<T>): Promise<T> {
    const cacheKey = creds.userId || creds.sessionId
    let jwt = await sessionJwt(creds)
    try {
      return await fn(jwt)
    } catch (error) {
      if (error instanceof CapyError && (error.status === 401 || error.status === 403)) {
        clerk.invalidate(cacheKey)
        jwt = await sessionJwt(creds)
        return await fn(jwt)
      }
      throw error
    }
  }

  /* ---------------------------------------------------------- 账号接入 / 扩充 */

  interface EnrichOptions {
    name?: string
    existing?: CapyCreds
  }

  async function enrollDevice(creds: CapyCreds, jwt: string, requestedName = ""): Promise<CapyCreds> {
    if (creds.orgId === "") throw new CapyError("账号没有组织 id，无法绑定设备", 400, "no_org")
    const platform = devicePlatform()
    const host = sanitizeDeviceName(requestedName || randomDeviceName())
    const code = await upstream.startDeviceCode(jwt, host, platform.os, platform.arch)
    await upstream.approveDeviceCode(jwt, creds.orgId, code.userCode, host)
    const interval = Math.max(1000, Number(code.pollIntervalSeconds || 5) * 1000)
    const deadline = Date.now() + DEVICE_POLL_TIMEOUT_MS
    for (;;) {
      const result = await upstream.pollDeviceCode(jwt, code.deviceCode)
      if (result.status === "approved" && result.enrolled !== undefined) {
        return emptyCreds({
          ...creds,
          deviceId: result.enrolled.deviceId,
          deviceName: result.enrolled.deviceName || host,
          deviceToken: result.enrolled.token,
        })
      }
      if (result.status === "denied" || result.status === "expired") {
        throw new CapyError(
          `设备绑定码被拒绝或已过期（status=${result.status}），请重试`,
          502,
          `device_code_${result.status}`,
        )
      }
      if (Date.now() >= deadline) throw new CapyError("等待设备批准超时", 504, "device_poll_timeout")
      await sleep(interval)
    }
  }

  /** 读取组织列表（瞬断重试一次）；两次都失败时抛出首次错误由调用方回退/提示。 */
  async function listOrganizationsWithRetry(jwt: string): Promise<CapyOrganization[]> {
    try {
      return await upstream.listOrganizations(jwt)
    } catch (first) {
      await sleep(700)
      try {
        return await upstream.listOrganizations(jwt)
      } catch {
        throw first
      }
    }
  }

  function normalizeNameOf(first: string, last: string, email: string): string {
    const full = `${first} ${last}`.trim()
    return full !== "" ? full : email
  }

  /** 用 Clerk 会话换取真实身份 / 组织 / 设备 / API Key；凭据无效时抛错。 */
  async function enrich(creds: CapyCreds, opts: EnrichOptions = {}): Promise<CapyCreds> {
    if (creds.clientJwt === "" || creds.sessionId === "") {
      throw new CapyError(
        "凭据缺少 clientJwt 与 sessionId（仅 capy_ API Key 无法创建线程）",
        400,
        "missing_credentials",
      )
    }
    const jwt = await sessionJwt(creds)
    const me = await upstream.getMe(jwt)
    if (me.id === "") throw new CapyError("上游未返回用户 id", 502, "no_user_id")
    if (creds.userId !== "" && creds.userId !== me.id) {
      // session 的真实主人优先
      clerk.invalidate(creds.userId)
    }
    let orgIds = creds.orgIds
    let orgId = creds.orgId
    try {
      const orgs = await listOrganizationsWithRetry(jwt)
      if (orgs.length > 0) {
        orgIds = orgs.map((org) => org.id).filter((id) => id !== "")
        if (orgId === "" || !orgIds.includes(orgId)) orgId = orgIds[0] ?? ""
      } else if (orgId === "") {
        console.warn("[capy] /app/organizations 返回空列表，账号暂时没有组织 id（稍后可点刷新账号重试）")
      }
    } catch (error) {
      console.warn(
        `[capy] 读取组织列表失败（稍后可点刷新账号重试）：${redactText(errorMessage(error), secretsOf(creds))}`,
      )
    }
    let apiKey = creds.apiKey || opts.existing?.apiKey || ""
    if (apiKey === "" && orgId !== "") {
      try {
        apiKey = await upstream.mintApiKey(jwt, orgId)
      } catch (error) {
        console.warn(`[capy] 签发 API Key 失败（不影响轮询路径）：${redactText(errorMessage(error), secretsOf(creds))}`)
      }
    }
    let next = emptyCreds({
      ...creds,
      userId: me.id,
      email: me.email || creds.email,
      name: creds.name || opts.name || normalizeNameOf(me.firstName, me.lastName, me.email || creds.email),
      orgIds,
      orgId,
      apiKey,
    })
    if (next.deviceId === "" || next.deviceToken === "") {
      try {
        next = await enrollDevice(next, jwt, "")
      } catch (error) {
        console.warn(`[capy] 自动绑定设备失败：${redactText(errorMessage(error), secretsOf(next))}`)
      }
    }
    return next
  }

  function findAccountByUserId(userId: string, exceptId?: string): StoredAccount | undefined {
    if (userId === "") return undefined
    return state.accounts.find((account) => account.id !== exceptId && credsOf(account).userId === userId)
  }

  function upsertAccount(
    creds: CapyCreds,
    opts: { name?: string; rowId?: string; enabled?: boolean },
  ): { account: StoredAccount; created: boolean } {
    const userId = creds.userId.trim()
    const existing = (opts.rowId ? store.account(opts.rowId) : undefined) ?? findAccountByUserId(userId)
    if (existing !== undefined) {
      const previous = credsOf(existing)
      const merged = emptyCreds({
        ...previous,
        ...creds,
        // 空值不覆盖旧值（设备/API Key 生命周期独立）
        clientJwt: creds.clientJwt || previous.clientJwt,
        sessionId: creds.sessionId || previous.sessionId,
        userId: userId || previous.userId,
        orgId: creds.orgId || previous.orgId,
        orgIds: creds.orgIds.length > 0 ? creds.orgIds : previous.orgIds,
        deviceId: creds.deviceId || previous.deviceId,
        deviceName: creds.deviceName || previous.deviceName,
        deviceToken: creds.deviceToken || previous.deviceToken,
        apiKey: creds.apiKey || previous.apiKey,
        email: creds.email || previous.email,
        name: creds.name || previous.name,
      })
      saveCreds(existing, merged)
      if (opts.name !== undefined && opts.name.trim() !== "") existing.name = opts.name.trim().slice(0, 48)
      if (opts.enabled !== undefined) existing.enabled = opts.enabled
      existing.status = { ...existing.status, error: "" }
      const rt = runtimeOf(existing.id)
      rt.error = ""
      rt.cooldownUntil = 0
      rt.lastCheckedAt = Date.now()
      existing.updatedAt = Date.now()
      store.touch()
      return { account: existing, created: false }
    }
    if (state.accounts.length >= MAX_ACCOUNTS) throw fail(`最多保存 ${MAX_ACCOUNTS} 个 Capy 账号`, 400)
    const id = randomId("capy")
    const now = Date.now()
    const clean = emptyCreds(creds)
    const account: StoredAccount = {
      id,
      name:
        (opts.name !== undefined && opts.name.trim() !== "" ? opts.name.trim() : "") ||
        clean.name ||
        clean.email ||
        clean.userId ||
        `Capy ${id.slice(-4)}`,
      enabled: opts.enabled !== false,
      credsEnc: seal(JSON.stringify(clean), aad(id), key),
      meta: {
        userId: clean.userId,
        email: clean.email,
        orgId: clean.orgId,
        deviceId: clean.deviceId,
        deviceName: clean.deviceName,
        hasApiKey: clean.apiKey !== "",
        hasDeviceToken: clean.deviceToken !== "",
        mask: maskSecret(clean.apiKey || clean.clientJwt),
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

  async function addFromCreds(
    creds: CapyCreds,
    opts: { name?: string; enabled?: boolean } = {},
  ): Promise<StoredAccount> {
    if (creds.clientJwt === "" || creds.sessionId === "") {
      throw fail("凭据缺少 clientJwt 与 sessionId（仅 capy_ API Key 无法创建线程）", 400)
    }
    const enriched = await enrich(creds, { name: opts.name })
    const { account } = upsertAccount(enriched, { name: opts.name, enabled: opts.enabled })
    ensureTunnel(account)
    try {
      await refreshAccountInternal(account)
    } catch {
      /* 失败已记入 runtime */
    }
    return account
  }

  /* ---------------------------------------------------------- 凭据导入 */

  function credsFromEntry(entry: Record<string, any>): { creds: CapyCreds; name: string } {
    const clientJwt = str(entry["clientJwt"]) || str(entry["client_jwt"]) || str(entry["clientJWT"])
    const sessionId = str(entry["sessionId"]) || str(entry["session_id"])
    if (clientJwt === "" || sessionId === "") {
      throw fail(
        "凭据缺少 clientJwt 与 sessionId（capy2api 的 -dump JSON 为 uid / session_id / client_jwt / org_ids / device_id）",
        400,
      )
    }
    const rawOrgIds = entry["orgIds"] ?? entry["org_ids"]
    const orgIds = Array.isArray(rawOrgIds) ? rawOrgIds.map((item: any) => str(item)).filter((item) => item !== "") : []
    const orgId = str(entry["orgId"]) || str(entry["org_id"]) || orgIds[0] || ""
    const creds = emptyCreds({
      clientJwt,
      sessionId,
      userId: str(entry["userId"]) || str(entry["user_id"]) || str(entry["uid"]),
      orgId,
      orgIds: orgIds.length > 0 ? orgIds : orgId !== "" ? [orgId] : [],
      deviceId: str(entry["deviceId"]) || str(entry["device_id"]),
      deviceName: str(entry["deviceName"]) || str(entry["device_name"]),
      deviceToken: str(entry["deviceToken"]) || str(entry["device_token"]),
      apiKey: str(entry["apiKey"]) || str(entry["api_key"]),
      email: str(entry["email"]),
      name: str(entry["name"]) || str(entry["displayName"]),
    })
    return { creds, name: str(entry["name"]) }
  }

  function parseImportEntries(body: any): { entries: Record<string, any>[]; errors: string[] } {
    const input = asRecord(body)
    const rawText = [input["raw"], input["content"], input["text"], input["credentials"]].find(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    )
    if (rawText === undefined) {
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
    return {
      entries: [],
      errors: ["请粘贴 JSON 凭据（clientJwt / sessionId，或 capy2api -dump 的 client_jwt / session_id）"],
    }
  }

  async function importAccount(body: any): Promise<any> {
    const { entries, errors } = parseImportEntries(body)
    if (entries.length === 0) throw fail(errors[0] ?? "没有可导入的 Capy 凭据", 400)
    let imported = 0
    const nameOverride = str(asRecord(body)["name"])
    for (const entry of entries) {
      try {
        const { creds, name } = credsFromEntry(entry)
        await addFromCreds(creds, { name: nameOverride || name })
        imported += 1
      } catch (error) {
        errors.push(errorMessage(error))
      }
    }
    if (imported === 0) throw fail(errors[0] ?? "没有可导入的 Capy 凭据", 400)
    return { imported, errors }
  }

  /* ---------------------------------------------------------- 刷新 / 探活 */

  function refreshAccountInternal(account: StoredAccount): Promise<Record<string, any>> {
    const existing = accountRefreshes.get(account.id)
    if (existing !== undefined) return existing
    const task = (async () => {
      try {
        const creds = credsOf(account)
        const cacheKey = creds.userId || creds.sessionId
        const jwt = await sessionJwt(creds)
        const me = await upstream.getMe(jwt)
        if (me.id === "") throw new CapyError("上游未返回用户 id", 502, "no_user_id")
        if (creds.userId !== "" && me.id !== creds.userId)
          throw new CapyError("会话凭据与已存账号身份不一致", 409, "identity_mismatch")
        let next = emptyCreds({
          ...creds,
          userId: me.id,
          email: me.email || creds.email,
          name: creds.name || normalizeNameOf(me.firstName, me.lastName, me.email || creds.email),
        })
        const rt = runtimeOf(account.id)
        rt.lastPingAt = Date.now()
        rt.lastCheckedAt = Date.now()
        rt.error = ""
        if (next.orgId === "") {
          try {
            const orgs = await listOrganizationsWithRetry(jwt)
            const orgIds = orgs.map((org) => org.id).filter((id) => id !== "")
            if (orgIds.length > 0) next = emptyCreds({ ...next, orgIds, orgId: orgIds[0] })
            else rt.error = "未获取到组织 id（/app/organizations 返回空列表），请稍后点刷新账号重试"
          } catch (error) {
            rt.error = redactText(`读取组织列表失败：${errorMessage(error)}`, secretsOf(next))
          }
        }
        // 尚未绑定设备则尝试绑定（登录时失败的补救）
        if ((next.deviceId === "" || next.deviceToken === "") && next.orgId !== "") {
          try {
            next = await enrollDevice(next, jwt, "")
          } catch (error) {
            rt.error = redactText(`绑定设备失败：${errorMessage(error)}`, secretsOf(next))
          }
        }
        // 没有 API Key 则签发
        if (next.apiKey === "" && next.orgId !== "") {
          try {
            const minted = await upstream.mintApiKey(jwt, next.orgId)
            next = emptyCreds({ ...next, apiKey: minted })
          } catch {
            /* 不影响轮询路径 */
          }
        }
        saveCreds(account, next)
        ensureTunnel(account)
        // 用量 / 余额（公开 API）
        if (next.apiKey !== "") {
          const pub = publicClient(next.apiKey)
          try {
            const balance = await pub.getBalance()
            rt.balanceRemaining = typeof balance.remainingDollars === "number" ? balance.remainingDollars : null
            rt.balanceUnlimited = balance.unlimited === true
            rt.balanceCurrency = balance.currency || "USD"
            rt.balanceAt = Date.now()
          } catch (error) {
            if (error instanceof CapyError && (error.status === 401 || error.status === 403)) {
              // API Key 可能失效：清掉后重新签发一次
              try {
                const minted = await upstream.mintApiKey(jwt, next.orgId)
                next = emptyCreds({ ...next, apiKey: minted })
                saveCreds(account, next)
                const balance = await publicClient(minted).getBalance()
                rt.balanceRemaining = typeof balance.remainingDollars === "number" ? balance.remainingDollars : null
                rt.balanceUnlimited = balance.unlimited === true
                rt.balanceCurrency = balance.currency || "USD"
                rt.balanceAt = Date.now()
              } catch (mintError) {
                rt.error = redactText(`API Key 失效且重签失败：${errorMessage(mintError)}`, secretsOf(next))
              }
            } else {
              rt.error = redactText(`余额查询失败：${errorMessage(error)}`, secretsOf(next))
            }
          }
          try {
            const usage = await pub.getUsage()
            const tokens = asRecord(usage.tokens)
            rt.usageTokens = {
              inputTokens: Number(tokens["inputTokens"] ?? 0) || 0,
              outputTokens: Number(tokens["outputTokens"] ?? 0) || 0,
              cacheReadTokens: Number(tokens["cacheReadTokens"] ?? 0) || 0,
            }
            rt.usageAt = Date.now()
          } catch {
            /* 用量失败不覆盖已有值 */
          }
        }
        clerk.invalidate(cacheKey)
        store.touch()
        return { ok: true, account: accountView(account), accounts: state.accounts.map(accountView) }
      } catch (error) {
        const status = error instanceof CapyError ? error.status : 0
        recordFailure(
          account,
          errorMessage(error),
          status === 401 || status === 403 || status === 409 ? "hard" : "none",
        )
        throw error
      } finally {
        accountRefreshes.delete(account.id)
      }
    })()
    accountRefreshes.set(account.id, task)
    return task
  }

  /* ---------------------------------------------------------- 登录流程 */

  async function loginStart(body: any): Promise<any> {
    const input = asRecord(body)
    const email = str(input["email"]) || str(input["account"]) || str(input["username"])
    const passwordRaw = typeof input["password"] === "string" ? input["password"] : ""
    const mode = str(input["mode"]) || str(input["strategy"]) || str(input["kind"])
    const name = str(input["name"])
    if (str(input["clientJwt"]) !== "" || str(input["client_jwt"]) !== "" || str(input["token"]) !== "") {
      try {
        const result = await importAccount(input)
        return { status: "done", accounts: state.accounts.map(accountView), imported: result.imported }
      } catch (error) {
        return { status: "error", error: redactText(errorMessage(error), [passwordRaw]) }
      }
    }
    try {
      if (mode === "email_code" || mode === "code") {
        const started = await startEmailCode(clerkBase, email, 45_000, fetchWithProxy)
        const id = randomHex(8)
        pendingCode = { id, attemptId: started.attemptId, clientJwt: started.clientJwt, email, at: Date.now() }
        return {
          status: "waiting",
          email,
          hint: "验证码已发送到邮箱（10 分钟内有效），请调用 /login/sms/verify（或验证码校验）并提交 code 完成登录",
        }
      }
      if (email === "" || passwordRaw === "") throw fail("请填写 Capy 账号邮箱与密码", 400)
      const result = await signInWithPassword(clerkBase, email, passwordRaw, 45_000, fetchWithProxy)
      const account = await addFromCreds(
        emptyCreds({
          clientJwt: result.clientJwt,
          sessionId: result.sessionId,
          userId: result.userId,
          email: result.email || email,
        }),
        { name },
      )
      return { status: "done", account: accountView(account), accounts: state.accounts.map(accountView) }
    } catch (error) {
      return { status: "error", error: redactText(errorMessage(error), [passwordRaw]) }
    }
  }

  async function loginSmsSend(body: any): Promise<any> {
    const input = asRecord(body)
    const email = str(input["email"]) || str(input["phone"]) || str(input["account"]) || str(input["username"])
    const started = await startEmailCode(clerkBase, email, 45_000, fetchWithProxy)
    const id = randomHex(8)
    pendingCode = { id, attemptId: started.attemptId, clientJwt: started.clientJwt, email, at: Date.now() }
    return { ok: true, smsId: id, phone: email, expiresAt: pendingCode.at + LOGIN_CODE_TTL_MS }
  }

  async function loginSmsVerify(body: any): Promise<any> {
    const input = asRecord(body)
    const code = str(input["code"])
    const pending = pendingCode
    if (pending === null || Date.now() - pending.at > LOGIN_CODE_TTL_MS) {
      pendingCode = null
      return { status: "error", error: "登录会话不存在或已过期，请重新发送验证码" }
    }
    try {
      const result = await verifyEmailCode(
        clerkBase,
        pending.attemptId,
        pending.clientJwt,
        code,
        45_000,
        fetchWithProxy,
      )
      const account = await addFromCreds(
        emptyCreds({
          clientJwt: result.clientJwt,
          sessionId: result.sessionId,
          userId: result.userId,
          email: result.email || pending.email,
        }),
        { name: str(input["name"]) },
      )
      pendingCode = null
      return { status: "done", account: accountView(account), accounts: state.accounts.map(accountView) }
    } catch (error) {
      return { status: "error", error: redactText(errorMessage(error), [pending.clientJwt, pending.attemptId]) }
    }
  }

  function loginPoll(): any {
    return { status: "idle" }
  }

  function loginCancel(): any {
    pendingCode = null
    return { ok: true }
  }

  /* ---------------------------------------------------------- 网页登录（浏览器抓 Clerk Cookie） */

  const NEW_ACCOUNT_TARGET = "new"
  let cookieBrowser: CapyCookieBrowser | undefined

  function browserProxyArg(): string {
    const config = proxyConfig()
    if (!config.enabled || config.host === "") return ""
    try {
      return browserProxyServer(config)
    } catch {
      return ""
    }
  }

  /** 用抓到的 Clerk Cookie 解析并验证登录态（换取 session JWT + /me）；未就绪时抛错由轮询重试。 */
  async function verifyCapyCookies(capture: CapyWebCapture): Promise<CapyCookieIdentity> {
    const clientJwt = capture.clientJwt.trim()
    if (clientJwt === "") throw new CapyError("尚未检测到 Clerk __client Cookie", 400, "no_client_cookie")
    let sessionId = ""
    let userId = ""
    if (capture.session !== "") {
      const claims = decodeJwtPayload(capture.session)
      sessionId = str(claims["sid"])
      userId = str(claims["sub"])
    }
    if (sessionId === "") {
      const claims = decodeJwtPayload(clientJwt)
      sessionId = str(claims["sid"])
      if (userId === "") userId = str(claims["sub"])
    }
    if (sessionId === "") {
      const resolved = await resolveClientSession(
        clerkBase,
        clientJwt,
        settingsView().requestTimeoutSeconds * 1000,
        fetchWithProxy,
      )
      if (resolved !== null) {
        sessionId = resolved.sessionId
        if (userId === "") userId = resolved.userId
      }
    }
    if (sessionId === "") throw new CapyError("Clerk 会话尚未就绪（没有活跃 session）", 400, "session_not_ready")
    const jwt = await clerk.get(userId || sessionId, sessionId, clientJwt)
    const me = await upstream.getMe(jwt)
    if (me.id === "") throw new CapyError("Clerk /me 未返回用户 id", 502, "no_user_id")
    return {
      clientJwt,
      sessionId,
      userId: me.id,
      email: me.email || "",
      name: normalizeNameOf(me.firstName, me.lastName, me.email || ""),
    }
  }

  /** 浏览器登录抓到的凭据落盘：按 userId 合并/新建账号，绑定设备并刷新。 */
  async function saveCapturedCapyLogin(
    identity: CapyCookieIdentity,
    targetId: string,
  ): Promise<{ accountId: string; message: string }> {
    const isNew = targetId === NEW_ACCOUNT_TARGET || targetId === ""
    const target = isNew ? undefined : store.account(targetId)
    if (!isNew && target === undefined) throw fail("账号不存在", 404)
    const creds = emptyCreds({
      clientJwt: identity.clientJwt,
      sessionId: identity.sessionId,
      userId: identity.userId,
      email: identity.email,
      name: identity.name,
    })
    const enriched = await enrich(creds, { existing: target ? credsOf(target) : undefined })
    if (target !== undefined) {
      const previous = credsOf(target)
      if (previous.userId !== "" && previous.userId !== enriched.userId) {
        throw fail("该浏览器登录的 Cookie 属于其他账号，未覆盖现有登录态", 400)
      }
      const { account } = upsertAccount(enriched, { rowId: target.id })
      ensureTunnel(account)
      try {
        await refreshAccountInternal(account)
      } catch {
        /* 失败已记入 runtime */
      }
      return { accountId: account.id, message: "已自动抓取并保存浏览器登录凭据，设备隧道已更新" }
    }
    const { account } = upsertAccount(enriched, {})
    ensureTunnel(account)
    try {
      await refreshAccountInternal(account)
    } catch {
      /* 失败已记入 runtime */
    }
    return { accountId: account.id, message: "网页登录成功，已抓取 Clerk Cookie 并保存在线设备" }
  }

  function browserInstance(): CapyCookieBrowser {
    cookieBrowser ??= new CapyCookieBrowser({
      verify: (capture) => verifyCapyCookies(capture),
      save: (identity, targetId) => saveCapturedCapyLogin(identity, targetId),
    })
    return cookieBrowser
  }

  async function cookieLoginStart(id: string, body: any): Promise<any> {
    const targetId = str(asRecord(body)["targetId"]) || id || NEW_ACCOUNT_TARGET
    if (targetId !== NEW_ACCOUNT_TARGET && store.account(targetId) === undefined) {
      throw fail("账号不存在", 404)
    }
    try {
      return await browserInstance().start(targetId, browserProxyArg())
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

  /* ---------------------------------------------------------- 账号选择 */

  function pickOrder(exclude: Set<string>): StoredAccount[] {
    const settings = settingsView()
    const now = Date.now()
    const list = state.accounts.filter((account) => usable(account, now) && !exclude.has(account.id))
    if (list.length === 0) return []
    // 高并发保护：优先并发未达上限的账号（全部达到时退化为按评分排序）。
    const ranked = [...list].sort((a, b) => accountScore(a, now) - accountScore(b, now))
    const notBusy = ranked.filter((account) => (runtimeOf(account.id).activeTurns ?? 0) < 4)
    const ordered = notBusy.length > 0 ? notBusy : ranked
    if (settings.rotate) {
      roundRobin = (roundRobin + 1) % ordered.length
      return [...ordered.slice(roundRobin), ...ordered.slice(0, roundRobin)]
    }
    const selected = ordered.find((account) => account.id === settings.selectedAccountId)
    return selected ? [selected, ...ordered.filter((item) => item.id !== selected.id)] : ordered
  }

  function selectedAccountId(): string {
    const settings = settingsView()
    if (settings.rotate) return ""
    const enabled = state.accounts.filter((account) => account.enabled)
    const selected = enabled.find((account) => account.id === settings.selectedAccountId)
    return selected?.id ?? enabled[0]?.id ?? ""
  }

  /* ---------------------------------------------------------- 对话 */

  function sessionKeyFor(body: Record<string, any>, headers?: Record<string, any>): string {
    const h = headers ?? {}
    const pickHeader = (name: string): string => {
      const value = h[name] ?? h[name.toLowerCase()]
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : ""
      return typeof value === "string" ? value : ""
    }
    const explicit =
      pickHeader("x-capy-session") ||
      pickHeader("x-session-id") ||
      pickHeader("conversation_id") ||
      pickHeader("prompt_cache_key") ||
      str(body["conversation_id"]) ||
      str(body["prompt_cache_key"]) ||
      str(body["session_id"])
    const ns = sha256(`${pickHeader("originator")}|${pickHeader("user-agent")}|${pickHeader("x-caller-id")}`).slice(
      0,
      16,
    )
    if (explicit.trim() !== "") return `h:${ns}:${explicit.trim().slice(0, 128)}`
    const list = Array.isArray(body["messages"]) ? (body["messages"] as Record<string, any>[]) : []
    let firstUser = ""
    for (const message of list) {
      if (str(message?.["role"]).toLowerCase() !== "user") continue
      const content = message?.["content"]
      firstUser = typeof content === "string" ? content : JSON.stringify(content ?? "")
      break
    }
    return `a:${ns}:${sha256(firstUser).slice(0, 24)}`
  }

  /** 尽力清理上游 jam（先 interrupt 再批量 delete），失败只记日志不影响主流程。 */
  function deleteUpstreamJams(accountId: string, jamIds: string[]): void {
    const clean = [...new Set(jamIds.filter((id) => id !== ""))]
    if (clean.length === 0) return
    const account = store.account(accountId)
    if (account === undefined) return
    const creds = credsOf(account)
    if (creds.orgId === "" || creds.sessionId === "") return
    void callWithSession(creds, async (jwt) => {
      const org = creds.orgId
      for (let i = 0; i < clean.length; i += 4) {
        const batch = clean.slice(i, i + 4)
        await Promise.allSettled(batch.map((jamId) => upstream.interrupt(jwt, org, jamId)))
        await upstream.deleteJams(jwt, org, batch).catch((error) => {
          console.warn(
            `[capy] jam 清理失败（${batch.length} 个）：${redactText(errorMessage(error), secretsOf(creds))}`,
          )
        })
      }
    }).catch(() => undefined)
  }

  function dropSession(key: string): void {
    const sess = sessions.get(key)
    if (sess === undefined) return
    sessions.delete(key)
    sessionsDirty = true
    scheduleSessionPersist()
    deleteUpstreamJams(sess.accountId, [sess.jamId])
  }

  function cleanupSessions(): void {
    const cutoff = Date.now() - SESSION_TTL_MS
    const expired: ChatSession[] = []
    for (const [key, sess] of sessions) {
      if (sess.lastAt < cutoff) {
        sessions.delete(key)
        expired.push(sess)
      }
    }
    if (expired.length > 0) {
      sessionsDirty = true
      const byAccount = new Map<string, string[]>()
      for (const sess of expired) {
        const list = byAccount.get(sess.accountId) ?? []
        list.push(sess.jamId)
        byAccount.set(sess.accountId, list)
      }
      for (const [accountId, jamIds] of byAccount) deleteUpstreamJams(accountId, jamIds)
    }
    if (sessions.size > MAX_SESSIONS) {
      const ordered = [...sessions.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt)
      const removed: ChatSession[] = []
      for (let i = 0; i < ordered.length - MAX_SESSIONS; i++) {
        sessions.delete(ordered[i]![0])
        removed.push(ordered[i]![1])
      }
      if (removed.length > 0) {
        sessionsDirty = true
        for (const sess of removed) deleteUpstreamJams(sess.accountId, [sess.jamId])
      }
    }
  }

  function loadPersistedSessions(): void {
    if (!existsSync(sessionsFile)) return
    try {
      const raw = JSON.parse(readFileSync(sessionsFile, "utf8")) as Record<string, any>
      const list = Array.isArray(raw?.["sessions"]) ? raw.sessions : []
      const cutoff = Date.now() - SESSION_TTL_MS
      for (const item of list) {
        const rec = asRecord(item)
        const key = str(rec["key"])
        const accountId = str(rec["accountId"])
        const jamId = str(rec["jamId"])
        const lastAt = Number(rec["lastAt"])
        if (key === "" || accountId === "" || jamId === "" || !Number.isFinite(lastAt) || lastAt < cutoff) continue
        if (store.account(accountId) === undefined) continue
        sessions.set(key, {
          accountId,
          jamId,
          model: str(rec["model"]),
          systemSig: str(rec["systemSig"]),
          digestAfter: str(rec["digestAfter"]),
          lastEventId: str(rec["lastEventId"]),
          lastAt,
          resync: rec["resync"] === true,
        })
        if (sessions.size >= MAX_SESSIONS) break
      }
    } catch {
      /* 损坏的 sessions.json 忽略 */
    }
  }

  function flushSessions(): void {
    if (sessionsFlushTimer !== null) {
      clearTimeout(sessionsFlushTimer)
      sessionsFlushTimer = null
    }
    if (!sessionsDirty) return
    sessionsDirty = false
    if (!settingsView().sessionPersistEnabled) return
    try {
      if (!existsSync(options.dataDir)) mkdirSync(options.dataDir, { recursive: true })
      const list = [...sessions.entries()].map(([key, sess]) => ({ key, ...sess }))
      const tmp = `${sessionsFile}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, sessions: list }), "utf8")
      renameSync(tmp, sessionsFile)
    } catch (error) {
      console.warn(`[capy] 写入 sessions.json 失败：${errorMessage(error)}`)
    }
  }

  function scheduleSessionPersist(): void {
    if (sessionsFlushTimer !== null) return
    sessionsFlushTimer = setTimeout(() => {
      sessionsFlushTimer = null
      flushSessions()
    }, 2000)
    sessionsFlushTimer.unref?.()
  }

  function bumpSession(key: string, sess: ChatSession): void {
    sessions.delete(key)
    sessions.set(key, sess)
    sessionsDirty = true
    cleanupSessions()
    scheduleSessionPersist()
  }

  function rememberResponse(responseId: string, sessionKey: string): void {
    if (responseId === "") return
    responseContinuations.set(responseId, { key: sessionKey, expiresAt: Date.now() + 24 * 3600 * 1000 })
    if (responseContinuations.size > 5000) {
      const ordered = [...responseContinuations.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)
      for (let i = 0; i < ordered.length - 4000; i++) responseContinuations.delete(ordered[i]![0])
    }
  }

  function recallResponse(responseId: string): string {
    if (responseId === "") return ""
    const entry = responseContinuations.get(responseId)
    if (entry === undefined) return ""
    if (entry.expiresAt < Date.now()) {
      responseContinuations.delete(responseId)
      return ""
    }
    return entry.key
  }

  /* ---------------------------------------------------------- 预热空白 jam（prewarm） */

  interface PrewarmEntry {
    jamId: string
    cursor: string
    createdAt: number
    sub?: RealtimeSubscription
  }

  const PREWARM_TTL_MS = 15 * 60_000
  const prewarmPool = new Map<string, PrewarmEntry[]>()
  const prewarmCreating = new Set<string>()

  function prewarmKey(account: StoredAccount, orgId: string, model: string): string {
    return `${credsOf(account).userId}|${orgId}|${model}`
  }

  function takePrewarm(account: StoredAccount, orgId: string, model: string): PrewarmEntry | null {
    const key = prewarmKey(account, orgId, model)
    const list = prewarmPool.get(key)
    if (list === undefined) return null
    const cutoff = Date.now() - PREWARM_TTL_MS
    while (list.length > 0) {
      const entry = list.shift()!
      if (entry.createdAt < cutoff) {
        try {
          entry.sub?.cancel()
        } catch {
          /* 忽略 */
        }
        deleteUpstreamJams(account.id, [entry.jamId])
        continue
      }
      try {
        entry.sub?.cancel()
      } catch {
        /* 占位订阅取消失败不影响复用 */
      }
      return entry
    }
    return null
  }

  /** 预热一个空白 jam 并等到 greeting 完成；失败静默忽略。 */
  async function createPrewarm(
    account: StoredAccount,
    jwt: string,
    orgId: string,
    model: string,
    key: string,
  ): Promise<void> {
    const creds = credsOf(account)
    try {
      const jam = await upstream.createJam(jwt, orgId, {
        message: "",
        modelId: model,
        deviceId: creds.deviceId,
        title: "capy2api prewarm",
      })
      const started = Date.now()
      let cursor = ""
      let ready = false
      await sleep(1500)
      for (let attempt = 0; attempt < 75; attempt++) {
        if (stopped || Date.now() - started > 38_000) break
        const status = await upstream.getJam(jwt, orgId, jam.id).catch(() => null)
        if (status !== null) {
          if (status.error) break
          if (status.runStatus !== "running") {
            const events = await upstream.listEvents(jwt, orgId, jam.id, 20).catch(() => [])
            let sawFinal = false
            let latest = ""
            for (const ev of events) {
              if (ev.id !== "" && ev.id > latest) latest = ev.id
              if (ev.kind !== "assistant") continue
              if (isFinalMessage(ev.payload ?? {})) sawFinal = true
            }
            if (sawFinal && latest !== "") {
              cursor = latest
              ready = true
              break
            }
          }
        }
        await sleep(500)
      }
      if (!ready || stopped) {
        deleteUpstreamJams(account.id, [jam.id])
        return
      }
      const settings = settingsView()
      let sub: RealtimeSubscription | undefined
      if (settings.realtimeEnabled && realtimeEnabledByEnv) {
        try {
          const hub = realtimeHubFor(account)
          sub = await Promise.race([
            hub.subscribe(jam.id),
            new Promise<undefined>((resolve) => {
              const timer = setTimeout(() => resolve(undefined), 1500)
              timer.unref?.()
            }),
          ])
          if (sub === undefined) {
            /* 占位订阅超时：预热 jam 仍可用，真实回合会重新订阅 */
          }
        } catch {
          sub = undefined
        }
      }
      const list = prewarmPool.get(key) ?? []
      const cutoff = Date.now() - PREWARM_TTL_MS
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]!.createdAt < cutoff) {
          try {
            list[i]!.sub?.cancel()
          } catch {
            /* 忽略 */
          }
          list.splice(i, 1)
        }
      }
      if (list.length >= settingsView().prewarmJams) {
        try {
          sub?.cancel()
        } catch {
          /* 忽略 */
        }
        deleteUpstreamJams(account.id, [jam.id])
        return
      }
      list.push({ jamId: jam.id, cursor, createdAt: Date.now(), sub })
      prewarmPool.set(key, list)
    } catch {
      /* 预热失败不影响主流程 */
    } finally {
      prewarmCreating.delete(key)
    }
  }

  function ensurePrewarm(account: StoredAccount, jwt: string, orgId: string, model: string): void {
    const settings = settingsView()
    if (stopped || settings.prewarmJams <= 0) return
    const targetModel = settings.prewarmModel.trim() !== "" ? settings.prewarmModel.trim() : model
    if (settings.prewarmModel.trim() !== "" && targetModel !== model) return
    const key = prewarmKey(account, orgId, targetModel)
    if (prewarmCreating.has(key)) return
    const list = prewarmPool.get(key) ?? []
    if (list.length >= settings.prewarmJams) return
    prewarmCreating.add(key)
    void createPrewarm(account, jwt, orgId, targetModel, key)
  }

  interface TurnContext {
    account: StoredAccount
    creds: CapyCreds
    rawModel: string
    reasoningMode: string
    transcript: TranscriptParts
    fullPrompt: string
    messages: any[]
    turnConstraint: string
    tools: ToolSpec[]
    policy: ToolPolicy
    toolsMode: CapyToolsMode
    streaming: boolean
    writer?: ChatStreamSink
    sessionKey: string
    msgDigest: string
    systemSig: string
    /** 原始 system 文本（system_change_action=append 时追加到续轮消息）。 */
    systemText: string
    /** 本轮已解析的附件（按账号 API Key 上传）。 */
    turnMedia: ResolvedMedia[]
    /** previous_response_id 续接时允许跳过消息摘要一致性检查（仅续接同一暖会话）。 */
    allowDigestMismatch?: boolean
    signal?: AbortSignal
  }

  interface TurnOutcome {
    result: CapyMessageResult
    jamId: string
    digestAfter: string
  }

  /**
   * 公开 SSE 静默等待期间并行探测 jam 失败（error 事件 / status=failed），
   * 避免失败回合（如地区限制的 -ads 模型）一直等到 turnTimeout 超时。
   * 失败时 reject 带 req 级状态码的 CapyError；被 abort 时 resolve(null)。
   */
  function watchJamFailure(
    jwt: string,
    orgId: string,
    jamId: string,
    cursor: string,
    signal: AbortSignal,
  ): Promise<null> {
    return new Promise<null>((resolvePromise, rejectPromise) => {
      let stopped = false
      const stop = () => {
        stopped = true
        resolvePromise(null)
      }
      if (signal.aborted) {
        stop()
        return
      }
      signal.addEventListener("abort", stop, { once: true })
      const fail = (error: CapyError) => {
        stopped = true
        signal.removeEventListener("abort", stop)
        rejectPromise(error)
      }
      void (async () => {
        try {
          while (!stopped && !signal.aborted) {
            await sleep(2000)
            if (stopped || signal.aborted) return
            try {
              const events = await upstream.listEvents(jwt, orgId, jamId, 20)
              for (const ev of events) {
                if (ev.kind !== "error") continue
                if (cursor !== "" && ev.id !== "" && ev.id <= cursor) continue
                const payload = asRecord(ev.payload)
                const code = str(payload["code"]) || "turn_error"
                const message = str(payload["message"]) || code
                const retryable = payload["retryable"] === true
                fail(new CapyError(`Capy 执行失败（${code}）：${message}`, retryable ? 502 : 400, code))
                return
              }
              const st = await upstream.getJam(jwt, orgId, jamId).catch(() => null)
              if (st?.status === "failed") {
                fail(new CapyError("Capy 运行失败（status=failed）", 502, "turn_failed"))
                return
              }
            } catch (error) {
              if (error instanceof CapyError) {
                fail(error)
                return
              }
              /* 网络抖动：继续下一轮 */
            }
          }
        } finally {
          signal.removeEventListener("abort", stop)
        }
      })()
    })
  }

  /** 公开 SSE 收集答案；返回 null 表示流未产出文本（交由轮询兜底）。 */
  async function collectViaPublic(
    apiKey: string,
    jamId: string,
    cursor: string,
    timeoutMs: number,
    signal?: AbortSignal,
    onDelta?: (delta: string) => void,
  ): Promise<{ text: string; reasoning: string; lastEventId: string; usage: CapyUsageTokens | null } | null> {
    const pub = publicClient(apiKey)
    const acc = new PublicAccumulator()
    let lastID = cursor
    let sawWorking = false
    let reasoning = ""
    let stoppedAtTranscript = false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      await pub.streamThread(
        jamId,
        { after: cursor || undefined, untilRun: false },
        (frame: CapySseFrame) => {
          if (frame.id !== "" && (lastID === "" || frame.id > lastID)) lastID = frame.id
          if (frame.event === "status") {
            let status = ""
            try {
              status = String((JSON.parse(frame.data) as any)?.status ?? "")
            } catch {
              status = ""
            }
            if (status === "working") sawWorking = true
            else if (status === "idle" && sawWorking && acc.text() === "")
              throw new CapyError("__stop__", 200, "stop_stream")
            return
          }
          if (frame.event === "transcript") {
            let source = ""
            try {
              source = String((JSON.parse(frame.data) as any)?.source ?? "")
            } catch {
              source = ""
            }
            acc.frame(frame)
            if (source === "assistant" && frame.id !== "" && acc.text() !== "") {
              stoppedAtTranscript = true
              throw new CapyError("__stop__", 200, "stop_stream")
            }
            return
          }
          const delta = acc.frame(frame)
          if (delta !== "" && onDelta !== undefined) onDelta(delta)
          if (acc.error() !== null) throw acc.error()!
          if (acc.isDone()) throw new CapyError("__stop__", 200, "stop_stream")
        },
        combined,
      )
    } catch (error) {
      if (error instanceof CapyError && error.code === "stop_stream") {
        // 正常结束标记
      } else if (error instanceof CapyError && error.status === 499) {
        throw new CapyError("Capy 公开 SSE 已取消", 499, "aborted")
      } else {
        // 流失败：已有文本则按结果返回，否则交给轮询兜底
        if (acc.text() === "") return null
      }
    } finally {
      clearTimeout(timer)
    }
    if (acc.error() !== null && acc.text() === "") throw acc.error()
    if (acc.text() === "") return null
    void stoppedAtTranscript
    void reasoning
    return { text: acc.text(), reasoning, lastEventId: lastID, usage: null }
  }

  interface PollOutcome {
    text: string
    reasoning: string
    usages: CapyUsageTokens[]
    lastEventId: string
  }

  async function collectViaPolling(
    jwt: string,
    orgId: string,
    jamId: string,
    cursor: string,
    deadline: number,
    signal?: AbortSignal,
    onNativeTool?: (key: string, name: string, input: unknown) => void,
    onActivity?: () => void,
    pollStallLimit: number = POLL_NO_PROGRESS_LIMIT,
  ): Promise<PollOutcome> {
    const seen = new Set<string>()
    let sawAssistant = false
    let usedMessageUser = false
    let messageUserText = ""
    let proseBuf = ""
    let reasoning = ""
    const usages: CapyUsageTokens[] = []
    let lastCursor = cursor
    let noProgressPolls = 0
    let lastStatus = ""
    let finished = false

    const drainOnce = async (): Promise<void> => {
      const events = await upstream.listEvents(jwt, orgId, jamId, 50)
      let newCount = 0
      for (const ev of events) {
        if (ev.id === "" || seen.has(ev.id)) continue
        if (lastCursor !== "" && ev.id <= lastCursor) continue
        seen.add(ev.id)
        if (lastCursor === "" || ev.id > lastCursor) lastCursor = ev.id
        newCount += 1
        if (ev.kind === "assistant") {
          const payload = ev.payload ?? {}
          const actorType = str(asRecord(payload).actor?.type)
          if (actorType !== "" && actorType !== "agent") continue
          sawAssistant = true
          const usage = assistantUsageOf(payload)
          if (usage !== null) usages.push(usage)
          const thinking = extractThinking(payload)
          if (thinking !== "") reasoning = thinking
          const messageText = extractMessageUserText(payload)
          if (messageText !== "") {
            usedMessageUser = true
            proseBuf = ""
            messageUserText += messageText
          } else {
            const prose = extractProseBlocks(payload)
            if (prose !== "" && !usedMessageUser) proseBuf += prose
          }
          if (onNativeTool !== undefined) {
            for (const block of extractToolUseBlocks(payload)) {
              onNativeTool(`${ev.id}|${block.id}|${block.name}`, block.name, block.args)
            }
          }
          if (isFinalMessage(payload)) {
            finished = true
          }
        } else if (ev.kind === "error") {
          const payload = asRecord(ev.payload)
          const code = str(payload["code"]) || "turn_error"
          const message = str(payload["message"]) || code || "Capy 回合出错"
          const retryable = payload["retryable"] === true
          throw new CapyError(`Capy 执行失败（${code}）：${message}`, retryable ? 502 : 400, code)
        } else if (ev.kind === "control") {
          const payload = asRecord(ev.payload)
          if (str(asRecord(payload["command"])["type"]) === "stop") {
            throw new CapyError("Capy 回合在完成前被中断（control.stop）", 502, "turn_stopped")
          }
        }
        if (finished) break
      }
      if (newCount > 0) {
        noProgressPolls = 0
        onActivity?.()
      } else noProgressPolls += 1
    }

    for (;;) {
      if (signal?.aborted) throw new CapyError("请求已取消", 499, "aborted")
      await drainOnce()
      if (finished) break
      const st = await upstream.getJam(jwt, orgId, jamId).catch(() => null)
      const status = st?.status ?? ""
      if (status === "failed") throw new CapyError("Capy 运行失败（status=failed）", 502, "turn_failed")
      if (status !== "" && status !== lastStatus) {
        noProgressPolls = 0
        lastStatus = status
      }
      if (status === "idle" && (st?.runStatus ?? "") !== "running" && sawAssistant) {
        // 再排空一次，防止终态事件刚写入列表
        await drainOnce()
        break
      }
      if (noProgressPolls >= pollStallLimit && !sawAssistant) {
        throw new CapyError(`Capy 长时间没有新的回合事件（${pollStallLimit} 次轮询）`, 504, "no_progress")
      }
      if (Date.now() >= deadline) throw new CapyError("Capy 回合超时", 504, "turn_timeout")
      await sleep(POLL_INTERVAL_MS)
    }

    const text = usedMessageUser ? messageUserText : proseBuf
    return { text, reasoning, usages, lastEventId: lastCursor }
  }

  function usageFrom(usages: CapyUsageTokens[]): {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    reasoningTokens: number
  } {
    let input = 0
    let output = 0
    let cacheRead = 0
    let reasoningTokens = 0
    for (const usage of usages) {
      input += usage.inputTokens || 0
      output += usage.outputTokens || 0
      cacheRead += usage.cacheReadTokens || 0
      reasoningTokens += usage.reasoningTokens || 0
    }
    return { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, reasoningTokens }
  }

  async function runTurn(ctx: TurnContext): Promise<TurnOutcome> {
    const { account, creds, rawModel, reasoningMode, writer } = ctx
    const orgId = creds.orgId
    const tunnel = ensureTunnel(account)
    if (tunnel === null)
      throw new CapyError("账号尚未绑定设备，请在 /capy 页面刷新账号或重新登录", 503, "device_missing")
    const online = await tunnel.waitOnline(TUNNEL_WAIT_MS)
    if (!online) {
      throw new CapyError(
        `设备隧道未上线（${tunnel.lastError() || "超时"}）；Capy 线程必须绑定在线设备才能运行`,
        503,
        "device_offline",
      )
    }
    return callWithSession(creds, async (jwt) => {
      const settings = settingsView()
      const now = Date.now()
      const stored = sessions.get(ctx.sessionKey)
      const terminalOnly = settings.terminalOnlyModels.some((prefix) => rawModel.startsWith(prefix))
      const rotateNeeded =
        stored !== undefined &&
        settings.compactRotateTokens > 0 &&
        (stored.observedTokens ?? 0) >= settings.compactRotateTokens
      const sysChanged =
        stored !== undefined &&
        stored.accountId === account.id &&
        stored.systemSig !== "" &&
        stored.systemSig !== ctx.systemSig
      const sysAction = settings.systemChangeAction
      let sticky =
        stored !== undefined &&
        stored.accountId === account.id &&
        stored.model === rawModel &&
        (ctx.allowDigestMismatch === true || stored.digestAfter === ctx.msgDigest) &&
        now - stored.lastAt < SESSION_TTL_MS &&
        !rotateNeeded &&
        (!sysChanged || sysAction === "append" || sysAction === "ignore")

      // 工具桥接：原生 tool_use（realtime / 轮询）→ 客户端 tools 目录。
      const resolver = ctx.tools.length > 0 ? new NativeToolResolver(ctx.tools) : null
      let gate: ToolGate | null = null
      const makeGate = (): ToolGate =>
        new ToolGate(
          ctx.tools,
          ctx.policy,
          (text) => writer?.emitContent(text),
          (calls) => writer?.emitToolCalls(calls),
        )
      if (writer !== undefined && ctx.tools.length > 0) gate = makeGate()

      let reasoningStreamed = false
      const early = new EarlyStream({
        terminalOnly,
        resolver,
        emitText: (chunk) => {
          if (chunk === "") return
          if (gate !== null) gate.write(chunk)
          else writer?.emitContent(chunk)
        },
        emitReasoning: (text) => {
          if (text === "" || writer === undefined) return
          writer.emitReasoning(text)
          reasoningStreamed = true
        },
      })

      // 失速保护：首个输出或相邻输出间隔超过 firstTokenTimeoutSeconds 时中止并换号重试。
      const stallAbort = new AbortController()
      let stallFired: CapyError | null = null
      const stallStartedAt = Date.now()
      let stallTouchedAt = stallStartedAt
      const touchStall = (): void => {
        stallTouchedAt = Date.now()
      }
      const stallInterval = setInterval(() => {
        if (stallFired !== null || ctx.signal?.aborted === true) return
        const timeoutMs = settings.firstTokenTimeoutSeconds * 1000
        const hasOutput =
          early.hasContent() ||
          early.finalMsgSeen() ||
          early.nativeCalls().length > 0 ||
          early.terminalEvent().id !== "" ||
          early.runEnded()
        const stalled = hasOutput ? Date.now() - stallTouchedAt > timeoutMs : Date.now() - stallStartedAt > timeoutMs
        if (stalled) {
          stallFired = new CapyError(
            hasOutput ? "Capy 回合长时间没有新输出" : "Capy 首个输出超时",
            504,
            hasOutput ? "no_progress" : "first_token_timeout",
          )
          stallAbort.abort()
        }
      }, 1000)
      stallInterval.unref?.()
      const clearStall = (): void => clearInterval(stallInterval)

      const earlyAbort = new AbortController()
      const clientSignal = ctx.signal ? AbortSignal.any([ctx.signal, stallAbort.signal]) : stallAbort.signal
      const contentSignal = AbortSignal.any([clientSignal, earlyAbort.signal])
      let earlyFinished = false
      let earlyTimer: NodeJS.Timeout | null = null
      let rtStopped = false
      let rtSub: RealtimeSubscription | null = null
      let earlyResolve: (() => void) | null = null
      const earlyPromise = new Promise<null>((resolvePromise) => {
        earlyResolve = () => resolvePromise(null)
      })
      const maybeEarlyFinish = (): void => {
        if (!early.runEnded() || earlyFinished || writer === undefined || earlyTimer !== null) return
        if (!early.hasContent() && !early.finalMsgSeen() && early.nativeCalls().length === 0) return
        earlyTimer = setTimeout(() => {
          earlyTimer = null
          if (earlyFinished || ctx.signal?.aborted === true) return
          earlyFinished = true
          earlyAbort.abort()
          earlyResolve?.()
        }, 250)
        earlyTimer.unref?.()
      }
      const stopRealtime = (): void => {
        rtStopped = true
        try {
          rtSub?.cancel()
        } catch {
          /* 已断开 */
        }
        rtSub = null
      }
      const startRealtime = async (jam: string): Promise<void> => {
        if (writer === undefined || !settings.realtimeEnabled || !realtimeEnabledByEnv) return
        try {
          const hub = realtimeHubFor(account)
          const sub = await hub.subscribe(jam)
          if (rtStopped || ctx.signal?.aborted === true) {
            sub.cancel()
            return
          }
          rtSub = sub
          void (async () => {
            try {
              for await (const delta of sub.deltas()) {
                if (rtStopped) break
                touchStall()
                const applied = early.applyRealtimeDelta(delta)
                if (applied.runEnded) {
                  maybeEarlyFinish()
                  continue
                }
                if (early.runEnded() && (applied.chunk !== "" || applied.finalMsgSeen || applied.reasoning !== "")) {
                  maybeEarlyFinish()
                }
              }
            } catch {
              /* realtime 断开：交给权威路径 */
            }
          })()
        } catch (error) {
          console.warn(
            `[capy] realtime 订阅失败（回退公开 SSE/轮询）：${redactText(errorMessage(error), secretsOf(creds))}`,
          )
        }
      }

      // 附件上传：需要账号 org API Key（公开 API /files）。
      const files: UploadedTurnFile[] =
        ctx.turnMedia.length > 0
          ? await (async () => {
              if (creds.apiKey === "") {
                throw new CapyError(
                  "当前账号缺少 org API Key，无法上传图片/文件附件；请刷新账号或改用纯文本输入",
                  400,
                  "no_api_key",
                )
              }
              return uploadTurnMedia(publicClient(creds.apiKey), ctx.turnMedia)
            })()
          : []

      // 暖会话续轮发送消息（send_via=public/auto 时优先公开 API，明确拒绝才回退 app）。
      const sendTurnMessage = async (jam: string, text: string, cursor0: string): Promise<string> => {
        const mode = settings.sendVia
        if (creds.apiKey !== "" && (mode === "public" || mode === "auto")) {
          try {
            await publicClient(creds.apiKey).sendMessage(jam, {
              text,
              files: files.map((file) => ({ fileId: file.fileId, name: file.name })),
              modelId: rawModel,
              reasoningMode: reasoningMode || undefined,
              delivery: "queue",
            })
            return cursor0
          } catch (error) {
            const status = error instanceof CapyError ? error.status : 0
            const fallback = status === 401 || status === 403 || status === 404 || status === 405 || status === 429
            if (mode === "public" || !fallback) throw error
            console.warn(`[capy] 公开 API 发送消息被拒（HTTP ${status}），回退 app 发送`)
          }
        }
        return upstream.sendMessage(jwt, orgId, jam, {
          text,
          modelId: rawModel,
          reasoningMode: reasoningMode || undefined,
          delivery: "queue",
          files: files.length > 0 ? files : undefined,
        })
      }

      let jamId = ""
      let cursor = ""
      if (sticky && stored !== undefined) {
        if (stored.resync === true) {
          // 上一轮 realtime 提前收尾，公开 SSE 游标可能没走完：发送前按事件列表重算游标。
          try {
            const events = await upstream.listEvents(jwt, orgId, stored.jamId, 20)
            let maxId = stored.lastEventId
            for (const ev of events) {
              if (ev.id !== "" && ev.id > maxId) maxId = ev.id
            }
            stored.lastEventId = maxId
            stored.resync = false
          } catch {
            // 无法重锚：放弃旧会话，新开 jam（并清理旧 jam）。
            dropSession(ctx.sessionKey)
            sticky = false
          }
        }
      }
      const prewarmed = !sticky ? takePrewarm(account, orgId, rawModel) : null
      if (sticky && stored !== undefined) {
        jamId = stored.jamId
      } else if (prewarmed !== null) {
        jamId = prewarmed.jamId
        cursor = prewarmed.cursor
      }
      if (jamId !== "") {
        let msg = latestInput(ctx.messages)
        if (sticky && sysChanged && sysAction === "append" && ctx.systemText !== "") {
          msg =
            msg === ""
              ? `[Updated system instructions]\n${ctx.systemText}`
              : `${msg}\n\n[Updated system instructions]\n${ctx.systemText}`
        }
        if (ctx.turnConstraint !== "") msg = msg === "" ? ctx.turnConstraint : `${msg}\n\n${ctx.turnConstraint}`
        const note = attachmentAliasNote(ctx.turnMedia)
        if (note !== "") msg = msg === "" ? note : `${msg}\n\n${note}`
        if (msg.length > settings.maxPromptChars) {
          throw new CapyError(
            `mandatory instructions and latest input exceed upstream.max_prompt_chars (${settings.maxPromptChars} bytes); shorten input or tools`,
            400,
            "prompt_overflow",
          )
        }
        await startRealtime(jamId)
        const sentId = await sendTurnMessage(jamId, msg, "")
        const baseCursor = sticky && stored !== undefined ? stored.lastEventId : cursor
        cursor = sentId !== "" && sentId > baseCursor ? sentId : baseCursor
      } else {
        if (
          stored !== undefined &&
          stored.accountId === account.id &&
          (rotateNeeded || (sysChanged && sysAction === "rebuild"))
        ) {
          dropSession(ctx.sessionKey)
        }
        const jam = await upstream.createJam(jwt, orgId, {
          message: ctx.fullPrompt,
          modelId: rawModel,
          reasoningMode: reasoningMode || undefined,
          deviceId: creds.deviceId,
          title: threadTitle(ctx.messages),
          files: files.length > 0 ? files : undefined,
        })
        jamId = jam.id
        cursor = ""
        await startRealtime(jamId)
      }

      const deadline = Date.now() + settings.turnTimeoutSeconds * 1000
      const timeoutMs = settings.turnTimeoutSeconds * 1000

      /** 权威收集（公开 SSE + 失败探测器 → 轮询兜底）；可被 earlyAbort 打断。 */
      const collectAuthoritative = async (
        cursor0: string,
        signal: AbortSignal,
        feedEarly: boolean,
      ): Promise<{
        text: string
        reasoning: string
        usages: CapyUsageTokens[]
        lastEventId: string
      }> => {
        const activeSignal = feedEarly ? contentSignal : signal
        if (creds.apiKey !== "") {
          try {
            // 公开 SSE 可能对失败的 jam 保持静默（无帧），用并行探测器监听 error 事件 / status=failed。
            const watchAbort = new AbortController()
            const failWatch = watchJamFailure(jwt, orgId, jamId, cursor0, watchAbort.signal)
            void failWatch.catch(() => undefined)
            const pubSignal = AbortSignal.any([activeSignal, watchAbort.signal])
            const publicTask = collectViaPublic(
              creds.apiKey,
              jamId,
              cursor0,
              timeoutMs,
              pubSignal,
              feedEarly
                ? (delta) => {
                    early.applyPublicDelta(delta)
                    touchStall()
                  }
                : undefined,
            )
            void publicTask.catch(() => undefined)
            let viaPublic: Awaited<typeof publicTask> = null
            try {
              viaPublic = await Promise.race([publicTask, failWatch])
            } finally {
              watchAbort.abort()
            }
            if (viaPublic !== null && viaPublic.text !== "") {
              return {
                text: viaPublic.text,
                reasoning: viaPublic.reasoning,
                usages: [],
                lastEventId: viaPublic.lastEventId,
              }
            }
          } catch (error) {
            // 明确的请求级错误（如地区限制 region_unsupported）直接上报，不换号、不轮询。
            if (error instanceof CapyError && (error.status === 400 || error.code === "aborted")) throw error
            // 其它公开 SSE 失败不致命：走轮询兜底
          }
        }
        const polled = await collectViaPolling(
          jwt,
          orgId,
          jamId,
          cursor0,
          deadline,
          activeSignal,
          (key, name, input) => {
            if (feedEarly) {
              early.noteNativeToolCall(key, name, input)
              touchStall()
            }
          },
          () => {
            if (feedEarly) touchStall()
          },
          settings.pollStallLimit,
        )
        return {
          text: polled.text,
          reasoning: polled.reasoning,
          usages: polled.usages,
          lastEventId: polled.lastEventId,
        }
      }

      const authSignal = clientSignal
      const authTask = collectAuthoritative(cursor, authSignal, true)
      void authTask.catch(() => undefined)

      let round: Awaited<ReturnType<typeof collectAuthoritative>> | null = null
      try {
        round = await Promise.race([authTask, earlyPromise])
      } catch (error) {
        stopRealtime()
        clearStall()
        if (stallFired !== null) throw stallFired
        throw error
      }
      stopRealtime()
      clearStall()
      if (stallFired !== null) throw stallFired

      const earlyStop = round === null
      const terminal = early.terminalEvent()
      let text = ""
      let reasoning = ""
      let usages: CapyUsageTokens[] = []
      let lastEventId = cursor
      if (round !== null) {
        text = round.text
        reasoning = round.reasoning
        usages = round.usages
        lastEventId = round.lastEventId
        if (text === "" && early.hasContent()) text = early.text()
        if (reasoning === "" && early.reasoning() !== "") reasoning = early.reasoning()
        // 早期流已经下发了前缀：以权威结果为准，把未下发的后缀补进流式输出；若早期流与权威分歧且闸门尚未放行，覆盖缓冲。
        if (writer !== undefined && early.hasContent()) {
          if (text.startsWith(early.text())) {
            const rest = text.slice(early.text().length)
            if (rest !== "") {
              if (gate !== null) gate.write(rest)
              else writer.emitContent(rest)
            }
          } else if (gate !== null && gate.pending()) {
            gate.reset()
            gate.write(text)
          }
        } else if (writer !== undefined && !early.hasContent() && text !== "") {
          // 早期流没有产出（公开 SSE 未增量/轮询兜底/无 realtime）：把权威结果补发到 sink。
          if (gate !== null) gate.write(text)
          else writer.emitContent(text)
        }
      } else {
        text = early.text()
        reasoning = early.reasoning()
        lastEventId = terminal.id !== "" && terminal.id > cursor ? terminal.id : cursor
      }

      // usage 回填：优先实时/权威结果，其次按事件 id 轮询公开/业务事件列表（最多 4s）。
      if (usages.length === 0 && creds.apiKey !== "") {
        const usageDeadline = Date.now() + 4000
        for (;;) {
          let found = false
          try {
            const events = await upstream.listEvents(jwt, orgId, jamId, 20)
            for (let i = events.length - 1; i >= 0; i--) {
              const ev = events[i]!
              if (ev.kind !== "assistant") continue
              if (terminal.id !== "" && ev.id !== "" && ev.id !== terminal.id) continue
              if (terminal.id === "" && cursor !== "" && ev.id !== "" && ev.id <= cursor) continue
              const usage = assistantUsageOf(ev.payload ?? {})
              if (usage !== null && (usage.inputTokens || 0) > 0) {
                usages = [usage]
                found = true
                break
              }
            }
          } catch {
            break
          }
          if (found || Date.now() >= usageDeadline) break
          await sleep(200)
        }
      }

      if (writer !== undefined && !reasoningStreamed && reasoning !== "") writer.emitReasoning(reasoning)

      const usageObj = usages.length > 0 ? usageFrom(usages) : null
      const usageOpenAi = usageObj !== null ? toOpenAiUsage(usageObj) : undefined
      let result: CapyMessageResult = {
        text,
        reasoning,
        toolCalls: [],
        finishReason: "stop",
        usage: usageOpenAi,
      }
      const nativeCalls = early.nativeCalls()
      const hadRealtimeText = writer !== undefined && early.hasContent()

      // 工具桥接：native 工具调用合成 envelope；流式走 ToolGate（防泄漏普通文本），非流式直接解析。
      if (ctx.tools.length > 0) {
        let envelopeText = nativeCalls.length > 0 ? early.nativeEnvelope() : text
        if (writer !== undefined && gate !== null) {
          // 纠正重试（同 jam 再发一轮）：结果通过新的 gate 重新结算。
          const runCorrection = async (
            reason: string,
            cursor0: string,
          ): Promise<{
            text: string
            matched: boolean
            error: string
            calls: OpenAiToolCall[]
          }> => {
            const correction = toolCorrectionPrompt(ctx.tools, ctx.policy, reason, ctx.toolsMode)
            const ack = await upstream.sendMessage(jwt, orgId, jamId, {
              text: correction,
              modelId: rawModel,
              reasoningMode: reasoningMode || undefined,
              delivery: "queue",
            })
            const retryCursor = ack !== "" && ack > cursor0 ? ack : cursor0
            const retry = await collectAuthoritative(retryCursor, authSignal, false)
            lastEventId = retry.lastEventId
            if (retry.usages.length > 0) {
              const usageRetry = usageFrom(retry.usages)
              result = { ...result, usage: toOpenAiUsage(usageRetry) }
            }
            const retryNative = early.nativeCalls()
            const textAfter =
              retry.text.trim() !== "" ? retry.text : retryNative.length > 0 ? early.nativeEnvelope() : ""
            envelopeText = textAfter
            gate = makeGate()
            gate.write(textAfter)
            const verdict = gate.finish()
            return { text: textAfter, matched: verdict.matched, error: verdict.error, calls: verdict.calls }
          }

          if (nativeCalls.length > 0) {
            // 原生工具调用：丢弃缓冲前缀（已明确不是用户可见正文），走统一策略校验后直接产出 tool_calls。
            gate.reset()
            const parsedNative = parseToolEnvelope(early.nativeEnvelope(), ctx.tools, ctx.policy)
            let nativeVerdict = {
              error: parsedNative.matched ? parsedNative.error : "",
              calls: parsedNative.calls,
              matched: parsedNative.matched,
            }
            let emittedByCorrection = false
            if (nativeVerdict.error !== "") {
              const retryVerdict = await runCorrection(nativeVerdict.error, lastEventId)
              emittedByCorrection = true
              envelopeText = retryVerdict.text
              nativeVerdict = {
                error: retryVerdict.error,
                calls: retryVerdict.calls,
                matched: retryVerdict.matched,
              }
            }
            if (nativeVerdict.error !== "") {
              throw new CapyError(`invalid tool call: ${nativeVerdict.error}`, 422, "invalid_tool_call")
            }
            if (nativeVerdict.calls.length > 0) {
              if (!emittedByCorrection) writer.emitToolCalls(nativeVerdict.calls)
              result = {
                text: "",
                reasoning,
                toolCalls: nativeVerdict.calls,
                finishReason: "tool_calls",
                usage: result.usage,
              }
            } else {
              result = {
                text: envelopeText,
                reasoning,
                toolCalls: [],
                finishReason: "stop",
                usage: result.usage,
              }
            }
          } else {
            const firstGate = gate
            if (!hadRealtimeText) firstGate.write(envelopeText)
            let verdict = firstGate.finish()
            if (verdict.error !== "" && verdict.matched) {
              const retryVerdict = await runCorrection(verdict.error, lastEventId)
              if (retryVerdict.error === "") envelopeText = retryVerdict.text
              verdict = { error: retryVerdict.error, calls: retryVerdict.calls, matched: retryVerdict.matched }
            }
            if (verdict.error !== "") {
              throw new CapyError(`invalid tool call: ${verdict.error}`, 422, "invalid_tool_call")
            }
            if (verdict.calls.length > 0) {
              result = {
                text: "",
                reasoning,
                toolCalls: verdict.calls,
                finishReason: "tool_calls",
                usage: result.usage,
              }
            } else {
              result = { text: envelopeText, reasoning, toolCalls: [], finishReason: "stop", usage: result.usage }
            }
          }
        } else {
          const first = parseToolEnvelope(envelopeText, ctx.tools, ctx.policy)
          if (first.matched && first.error === "") {
            result = {
              text: "",
              reasoning,
              toolCalls: first.calls,
              finishReason: "tool_calls",
              usage: result.usage,
            }
          } else if (first.matched && first.error !== "") {
            const correction = toolCorrectionPrompt(ctx.tools, ctx.policy, first.error, ctx.toolsMode)
            const ack = await upstream.sendMessage(jwt, orgId, jamId, {
              text: correction,
              modelId: rawModel,
              reasoningMode: reasoningMode || undefined,
              delivery: "queue",
            })
            const retryCursor = ack !== "" && ack > lastEventId ? ack : lastEventId
            const retry = await collectAuthoritative(retryCursor, authSignal, false)
            lastEventId = retry.lastEventId
            const retryNative = early.nativeCalls()
            const retryText = retryNative.length > 0 ? early.nativeEnvelope() : retry.text
            const second = parseToolEnvelope(retryText, ctx.tools, ctx.policy)
            if (second.matched && second.error === "") {
              result = {
                text: "",
                reasoning: retry.reasoning || reasoning,
                toolCalls: second.calls,
                finishReason: "tool_calls",
                usage: result.usage,
              }
            } else {
              const reason = second.error || "reply did not contain a valid tool call envelope"
              throw new CapyError(`invalid tool call: ${reason}`, 422, "invalid_tool_call")
            }
          } else if (ctx.policy.mode === "required" || ctx.policy.mode === "named") {
            // 强制工具但模型回了普通文本：同样视为无效工具调用
            throw new CapyError(
              ctx.policy.mode === "named"
                ? `invalid tool call: tool_choice requires tool "${ctx.policy.name}"`
                : "invalid tool call: tool_choice=required but the reply contained no tool call",
              422,
              "invalid_tool_call",
            )
          }
        }
      } else if (writer !== undefined && !hadRealtimeText && text !== "") {
        // 无 tools 的流式兜底：早期流没给出任何文本时，把权威结果补发出去。
        writer.emitContent(text)
      }

      // 记录暖会话状态
      const assistantReply: Record<string, any> =
        result.toolCalls.length > 0
          ? { role: "assistant", content: null, tool_calls: result.toolCalls }
          : { role: "assistant", content: result.text }
      const digestAfter = messagesDigest([...ctx.messages, assistantReply])
      const observedTokens = Math.max(
        stored?.observedTokens ?? 0,
        usageObj?.inputTokens ?? 0,
        result.usage?.prompt_tokens ?? 0,
      )
      if (settings.compactWarnTokens > 0 && observedTokens >= settings.compactWarnTokens) {
        console.warn(
          `[capy] session context is ${observedTokens} tokens (>= compact_warn_tokens=${settings.compactWarnTokens}) session=${ctx.sessionKey}`,
        )
      }
      bumpSession(ctx.sessionKey, {
        accountId: account.id,
        jamId,
        model: rawModel,
        systemSig: ctx.systemSig,
        digestAfter,
        lastEventId,
        lastAt: Date.now(),
        resync: earlyStop || (terminal.id !== "" && terminal.id !== lastEventId),
        observedTokens,
      })
      ensurePrewarm(account, jwt, orgId, rawModel)
      return { result, jamId, digestAfter }
    })
  }

  async function handleChatCore(
    res: ServerResponse,
    body: any,
    model: string,
    signal: AbortSignal | undefined,
    headers: Record<string, any> | undefined,
    dialect: "openai" | "anthropic" | "responses",
    options?: { sessionKeyOverride?: string; allowDigestMismatch?: boolean; parallelToolCalls?: boolean },
  ): Promise<void> {
    const input = asRecord(body)
    const sendRequestError = (status: number, message: string, code: string, type: string): void => {
      if (res.writableEnded) return
      if (dialect === "anthropic") {
        writeJson(res, status, {
          type: "error",
          error: { type: type === "permission_error" ? "permission_error" : "invalid_request_error", message },
        })
        return
      }
      writeJson(res, status, channelErrorBody(status, message, code))
    }
    let rawModel = model.startsWith(`${CAPY_PREFIX}/`) ? model.slice(CAPY_PREFIX.length + 1) : model

    // 目录为空（首次/重启）：先尝试刷新；每日首次对话刷新并校验模型名。
    if (catalog.data.length === 0) await refreshCatalog(false).catch(() => undefined)
    await modelCheck.ensure().catch(() => undefined)
    if (catalog.data.length === 0) {
      sendRequestError(
        503,
        "Capy 渠道尚未获取到免费模型目录（没有可用账号或模型发现失败）。请先打开 /capy 页面刷新模型，或检查账号/网络。",
        "models_unavailable",
        "invalid_request_error",
      )
      return
    }
    const entry = findCatalogEntry(rawModel)
    if (entry === undefined) {
      const available = catalog.data
        .slice(0, 8)
        .map((item) => `capy/${item.id}`)
        .join("、")
      const message = `模型「${rawModel}」不在当前 Capy 免费模型目录中；只转发免费模型。当前可用：${available}（完整列表见 /v1/models）。`
      if (dialect === "anthropic") {
        sendRequestError(403, message, "model_not_allowed", "permission_error")
      } else {
        writeJson(res, 403, {
          error: {
            message,
            type: "permission_error",
            code: "model_not_allowed",
          },
        })
      }
      return
    }
    const hidden = hiddenSet()
    if (hidden.has(`${CAPY_PREFIX}/${entry.id}`) || hidden.has(entry.id)) {
      const message = `模型「${rawModel}」已在 /capy 的模型页签中关闭（model_disabled）。`
      if (dialect === "anthropic") {
        sendRequestError(403, message, "model_disabled", "permission_error")
      } else {
        writeJson(res, 403, {
          error: {
            message,
            type: "permission_error",
            code: "model_disabled",
          },
        })
      }
      return
    }
    // 后续请求统一用目录里的规范大小写 modelId。
    rawModel = entry.id

    const stream = input["stream"] === true
    const includeUsage = stream && asRecord(input["stream_options"]).include_usage === true
    const tools = parseToolSpecs(input["tools"])
    const policy = parseToolPolicy(input["tool_choice"], input["parallel_tool_calls"])
    const settings = settingsView()
    // tools_mode / client_tools 可逐请求覆盖渠道设置（默认 envelope）。
    const requestedToolsMode = str(input["tools_mode"]) || str(input["client_tools"])
    const toolsMode: CapyToolsMode =
      requestedToolsMode !== "" ? normalizeToolsMode(requestedToolsMode) : settings.toolsMode
    const directive = tools.length > 0 ? toolBridgeDirective(tools, policy, toolsMode) : ""
    const messages = Array.isArray(input["messages"]) ? (input["messages"] as any[]) : []
    const maxChars = settings.maxPromptChars
    let transcript: TranscriptParts
    try {
      transcript = buildTranscriptForLimit(messages, directive, maxChars)
    } catch (error) {
      const status = error instanceof CapyError ? error.status : 400
      const code = error instanceof CapyError ? error.code : "invalid_request"
      sendRequestError(status, errorMessage(error), code || "invalid_request", "invalid_request_error")
      return
    }
    let turnMedia: ResolvedMedia[] = []
    try {
      const attachments = turnAttachments(messages)
      if (attachments.length > 0) turnMedia = await resolveMediaBatch(attachments, { strict: true })
    } catch (error) {
      const status = error instanceof CapyError ? error.status : 400
      const code = error instanceof CapyError ? error.code : "invalid_media"
      sendRequestError(status, errorMessage(error), code || "invalid_media", "invalid_request_error")
      return
    }
    const turnConstraint = tools.length > 0 ? toolTurnConstraint(policy, toolsMode) : ""
    const fullPrompt = transcript.combined
    const systemSig = sha256(transcript.system)
    const msgDigest = messagesDigest(messages)
    const sessionKey = options?.sessionKeyOverride ?? sessionKeyFor(input, headers)
    const reasoningMode = mapReasoningMode(rawModel, reasoningEffortOf(input))
    let responseId =
      dialect === "anthropic" ? `msg_${randomHex(12)}` : dialect === "responses" ? newResponseId() : completionId()
    // 流式写出器：在收到第一条 realtime delta 前不写响应头，失败时还能换号重试或回退 JSON 错误。
    const writer: ChatStreamSink | undefined = stream
      ? dialect === "anthropic"
        ? new AnthropicChatStream(res, { id: responseId, model })
        : dialect === "responses"
          ? (() => {
              const streamWriter = new ResponsesChatStream(res, {
                model,
                parallelToolCalls: options?.parallelToolCalls,
              })
              responseId = streamWriter.id
              return streamWriter
            })()
          : new OpenAiChatStream(res, { id: responseId, model, includeUsage })
      : undefined

    const systemText = messages
      .filter((message) => ["system", "developer"].includes(str(message?.["role"]).toLowerCase()))
      .map((message) => messageText(message?.["content"]).trim())
      .filter((text) => text !== "")
      .join("\n\n")
    const tried = new Set<string>()
    let lastError: Error | null = null

    for (let attempt = 0; attempt < Math.max(1, settings.maxRotate); attempt++) {
      const candidates = pickOrder(tried)
      if (candidates.length === 0) break
      const account = candidates[0]!
      tried.add(account.id)
      const creds = credsOf(account)
      const secrets = secretsOf(creds)
      if (signal?.aborted === true) break

      const rt = runtimeOf(account.id)
      const attemptStartedAt = Date.now()
      rt.activeTurns = (rt.activeTurns ?? 0) + 1
      try {
        let outcome: TurnOutcome
        try {
          outcome = await runTurn({
            account,
            creds,
            rawModel,
            reasoningMode,
            transcript,
            fullPrompt,
            messages,
            turnConstraint,
            tools,
            policy,
            toolsMode,
            streaming: stream,
            writer,
            sessionKey,
            msgDigest,
            systemSig,
            systemText,
            turnMedia,
            allowDigestMismatch: options?.allowDigestMismatch,
            signal,
          })
        } finally {
          rt.activeTurns = Math.max(0, (rt.activeTurns ?? 1) - 1)
        }
        recordSuccess(account, Date.now() - attemptStartedAt)
        if (dialect === "responses") rememberResponse(responseId, sessionKey)
        if (writer !== undefined) {
          writer.finish(outcome.result.finishReason, outcome.result.usage)
        } else if (dialect === "anthropic") {
          sendAnthropicMessage(res, outcome.result, model, responseId)
        } else if (dialect === "responses") {
          sendResponsesMessage(res, outcome.result, model, responseId, options?.parallelToolCalls)
        } else {
          sendCapyChat(res, {
            id: responseId,
            model,
            stream,
            includeUsage,
            result: outcome.result,
          })
        }
        return
      } catch (error) {
        const message = redactText(errorMessage(error), secrets)
        const status = error instanceof CapyError ? error.status : 0
        const code = error instanceof CapyError ? error.code : ""
        let retryable = false
        let cooldown: "none" | "soft" | "hard" = "none"
        let replyStatus = status >= 400 && status < 600 ? status : 502
        if (status === 401 || status === 403) {
          retryable = true
          cooldown = "hard"
        } else if (status === 429 || (status >= 500 && status !== 504)) {
          retryable = true
          cooldown = "soft"
        } else if (status === 504 || status === 408 || status === 499 || status === 0) {
          retryable = status !== 499
          cooldown = "none"
          replyStatus = status === 499 ? 499 : 504
        } else if (status === 400 && /device is offline|no device|not bound/i.test(message)) {
          retryable = true
          cooldown = "soft"
          replyStatus = 503
        } else if (status === 400 || status === 404 || status === 409 || status === 422) {
          retryable = false
          cooldown = "none"
          replyStatus = status
        }
        if (cooldown !== "none" || status === 422 || (status === 400 && retryable)) {
          recordFailure(account, message, cooldown)
        }
        lastError = Object.assign(new Error(message), { code, status: replyStatus })
        if (writer !== undefined && writer.started) {
          // 已经向客户端写出 SSE 帧，无法换号重试：在流内返回错误并结束。
          writer.fail(message, code || "upstream_error")
          return
        }
        if (retryable) continue
        if (res.headersSent) {
          // 不应发生：目前只在完整结果后才写出响应
          writeJson(res, replyStatus, channelErrorBody(replyStatus, message, code || "upstream_error"))
          return
        }
        if (dialect === "anthropic") {
          writeJson(res, replyStatus, {
            type: "error",
            error: { type: "api_error", message: `Capy 上游错误：${message}` },
          })
          return
        }
        writeJson(
          res,
          replyStatus,
          channelErrorBody(replyStatus, `Capy 上游错误：${message}`, code || "upstream_error"),
        )
        return
      }
    }

    const hasAccounts = state.accounts.some((account) => account.enabled)
    if (!hasAccounts) {
      if (dialect === "anthropic") {
        sendRequestError(
          401,
          "capy 渠道尚未登录账号，请在管理页 /capy 用邮箱密码登录或导入 Clerk 凭据",
          "no_available_account",
          "authentication_error",
        )
      } else {
        writeJson(res, 401, {
          error: {
            message: "capy 渠道尚未登录账号，请在管理页 /capy 用邮箱密码登录或导入 Clerk 凭据",
            type: "login_required",
            code: "no_available_account",
          },
        })
      }
      return
    }
    const detail = lastError ? `：${lastError.message}` : ""
    sendRequestError(
      503,
      `当前没有可用的 Capy 账号（全部禁用、冷却、设备离线或隧道未就绪）${detail}`,
      "no_available_key",
      "api_error",
    )
  }

  /** OpenAI /v1/chat/completions 入口（对外契约保持不变）。 */
  async function handleChat(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    headers?: Record<string, any>,
  ): Promise<void> {
    return handleChatCore(res, body, model, signal, headers, "openai")
  }

  /** Anthropic /v1/messages 入口：转换请求后复用同一套对话管线，按 Anthropic 协议输出。 */
  async function handleMessages(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    headers?: Record<string, any>,
  ): Promise<void> {
    const openAiBody = anthropicToOpenAi(body)
    return handleChatCore(res, openAiBody, model, signal, headers, "anthropic")
  }

  /** Anthropic /v1/messages/count_tokens：本地粗略估算（不消耗上游配额）。 */
  function handleTokenCount(body: any): { input_tokens: number } {
    return { input_tokens: estimateAnthropicInputTokens(body) }
  }

  /** OpenAI /v1/responses 入口：转换 Responses 请求后复用对话管线，按 Responses 协议输出。 */
  async function handleResponses(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    headers?: Record<string, any>,
  ): Promise<void> {
    let conversion: ReturnType<typeof responsesToChat>
    try {
      conversion = responsesToChat(body)
    } catch (error) {
      writeJson(res, 400, channelErrorBody(400, errorMessage(error), "invalid_request"))
      return
    }
    const previous = conversion.previousResponseId
    let overrideKey: string | undefined
    if (previous !== "") {
      const key = recallResponse(previous)
      if (key === "") {
        writeJson(
          res,
          400,
          channelErrorBody(
            400,
            `previous_response_id "${previous}" not found or expired; resend the conversation history`,
            "previous_response_not_found",
          ),
        )
        return
      }
      overrideKey = key
    }
    return handleChatCore(res, conversion.chat, model, signal, headers, "responses", {
      sessionKeyOverride: overrideKey,
      allowDigestMismatch: overrideKey !== undefined,
      parallelToolCalls: conversion.parallelToolCalls,
    })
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
          ensureTunnel(account)
          try {
            const creds = credsOf(account)
            if (creds.clientJwt !== "" && creds.sessionId !== "") {
              await sessionJwt(creds)
            }
            if (creds.apiKey !== "") {
              const pub = publicClient(creds.apiKey)
              const balance = await pub.getBalance().catch(() => null)
              const rt = runtimeOf(account.id)
              if (balance !== null) {
                rt.balanceRemaining = typeof balance.remainingDollars === "number" ? balance.remainingDollars : null
                rt.balanceUnlimited = balance.unlimited === true
                rt.balanceCurrency = balance.currency || "USD"
                rt.balanceAt = Date.now()
                rt.lastCheckedAt = Date.now()
              }
            }
          } catch (error) {
            console.warn(
              `[capy] 账号 ${accountLabel(account)} 保活失败：${redactText(errorMessage(error), secretsOf(credsOf(account)))}`,
            )
          }
        }
        store.touch()
      }
      if (state.accounts.length > 0) {
        await refreshCatalog(false).catch(() => undefined)
      }
      cleanupSessions()
      flushSessions()
    } finally {
      maintaining = false
    }
  }

  /** 后台 token 预热：定期刷新 Clerk session JWT，避免回合中途过期（对齐参考 token_warmer）。 */
  async function warmSessionTokens(): Promise<void> {
    if (stopped) return
    for (const account of state.accounts) {
      if (!account.enabled || stopped) continue
      const creds = credsOf(account)
      if (creds.clientJwt === "" || creds.sessionId === "") continue
      try {
        await sessionJwt(creds)
      } catch {
        /* 预热失败不影响主流程，下一轮再试 */
      }
    }
  }

  /* ---------------------------------------------------------- 服务接口 */

  const service: ParallelService = {
    slug: CAPY_SLUG,
    prefix: CAPY_PREFIX,
    displayName: CAPY_DISPLAY_NAME,

    system() {
      const online = [...tunnels.values()].filter((tunnel) => tunnel.isOnline()).length
      return {
        slug: CAPY_SLUG,
        prefix: CAPY_PREFIX,
        displayName: CAPY_DISPLAY_NAME,
        accounts: state.accounts.length,
        models: listModelsOpenAi().length,
        loginMethods: ["cookie_browser", "password", "email_code", "credentials_json"],
        supportsCookieLogin: true,
        supportsProxy: true,
        proxyEnabled: proxyConfig().enabled,
        proxy: describeProxy(proxyConfig()),
        supportsSelectAccount: true,
        supportsRotate: true,
        supportsKeepalive: true,
        supportsImport: true,
        supportsModelRefresh: true,
        supportsCheckin: false,
        tunnelsOnline: online,
        modelsSource: catalog.data.length > 0 ? "upstream" : "none",
        modelsStale: catalog.error !== "",
        modelsError: catalog.error,
        catalogUpdatedAt: catalog.updatedAt,
      }
    },

    settings: () => settingsView(),
    saveSettings,

    async testProxy(body) {
      let config: ProxyConfig
      try {
        // 与 KroWork 国际版一致：测试时强制视为启用，暂未保存也能校验主机/端口。
        config = normalizeProxyConfig({ ...proxyConfig(), ...asRecord(body), enabled: true }, proxyConfig())
      } catch (error) {
        throw fail(errorMessage(error), 400)
      }
      const target = `${apiBase.replace(/\/+$/, "")}/`
      return testProxyConnection(config, target, 12_000)
    },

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
    loginSmsSend,
    loginSmsVerify,
    cookieLoginStart,
    cookieLoginPoll,
    cookieLoginCancel,

    importAccount,

    updateAccount(id: string, patch: { name?: string; enabled?: boolean; clearRestriction?: boolean }) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      if (patch.name !== undefined && patch.name.trim() !== "") account.name = patch.name.trim().slice(0, 48)
      if (patch.enabled !== undefined) {
        account.enabled = patch.enabled
        if (patch.enabled) {
          const rt = runtimeOf(id)
          rt.cooldownUntil = 0
          rt.error = ""
          ensureTunnel(account)
        }
      }
      if (patch.clearRestriction === true) {
        const rt = runtimeOf(id)
        rt.cooldownUntil = 0
        rt.error = ""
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
      inflight.delete(id)
      stopTunnel(id)
      stopRealtimeHub(id)
      for (const [key, sess] of [...sessions.entries()]) {
        if (sess.accountId === id) dropSession(key)
      }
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
        throw fail(`刷新 Capy 账号失败：${redactText(errorMessage(error), secretsOf(credsOf(account)))}`, 502)
      }
    },

    async testAccount(id: string) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      const startedAt = Date.now()
      try {
        const creds = credsOf(account)
        const jwt = await sessionJwt(creds)
        const me = await upstream.getMe(jwt)
        const latencyMs = Date.now() - startedAt
        const rt = runtimeOf(account.id)
        rt.lastPingAt = Date.now()
        rt.lastCheckedAt = Date.now()
        rt.error = ""
        rt.cooldownUntil = 0
        let modelsCount = 0
        if (creds.orgId !== "") {
          try {
            const models = await upstream.listFreeModels(jwt, creds.orgId)
            modelsCount = models.length
            if (models.length > 0) {
              catalog = { data: models, updatedAt: Date.now(), error: "" }
              persistCatalog()
            }
          } catch {
            /* 模型发现失败不影响探活 */
          }
        }
        const tunnel = ensureTunnel(account)
        const online = tunnel === null ? false : await tunnel.waitOnline(5_000)
        store.touch()
        const who = me.email || creds.email || me.id
        return {
          ok: true,
          latencyMs,
          reply: `账号 ${who}；免费模型 ${modelsCount} 个；设备隧道 ${online ? "在线" : "未上线"}`,
        }
      } catch (error) {
        const message = redactText(errorMessage(error), secretsOf(credsOf(account)))
        const status = error instanceof CapyError ? error.status : 0
        recordFailure(account, message, status === 401 || status === 403 ? "hard" : "none")
        return { ok: false, message }
      }
    },

    async modelsPayload() {
      return { models: modelList(), hidden: [...state.hidden] }
    },

    async refreshModels() {
      await refreshCatalog(true)
      return { models: modelList(), hidden: [...state.hidden] }
    },

    async setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${CAPY_PREFIX}/${slug}`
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
        accounts: state.accounts.map((account) => {
          const creds = credsOf(account)
          return {
            id: account.id,
            name: account.name,
            enabled: account.enabled,
            clientJwt: creds.clientJwt,
            sessionId: creds.sessionId,
            userId: creds.userId,
            orgId: creds.orgId,
            orgIds: creds.orgIds,
            deviceId: creds.deviceId,
            deviceName: creds.deviceName,
            deviceToken: creds.deviceToken,
            apiKey: creds.apiKey,
            email: creds.email,
            capyName: creds.name,
          }
        }),
      }
    },

    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[CAPY_SLUG])
      const candidate = Array.isArray(nested["accounts"]) ? nested : root
      const format = str(candidate["format"]) || str(root["format"])
      if (format !== "" && format !== BUNDLE_FORMAT) {
        throw fail(`不支持的 Capy 备份格式：${format}`, 400)
      }
      const version = Number(candidate["version"] ?? root["version"] ?? 0)
      if (Number.isFinite(version) && version !== 0 && version !== BUNDLE_VERSION) {
        throw fail(`不支持的 Capy 备份版本：${version}`, 400)
      }
      if (mode === "replace") {
        for (const [key, sess] of [...sessions.entries()]) {
          sessions.delete(key)
          deleteUpstreamJams(sess.accountId, [sess.jamId])
        }
        state.accounts = []
        state.hidden = []
        state.extra = {}
        runtimes.clear()
        accountRefreshes.clear()
        inflight.clear()
        for (const id of Array.from(tunnels.keys())) stopTunnel(id)
        restartRealtimeHubs()
        responseContinuations.clear()
        sessionsDirty = true
        scheduleSessionPersist()
        catalog = { data: [], updatedAt: 0, error: "" }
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
          const { account } = upsertAccount(emptyCreds({ ...creds, name: str(row["capyName"]) || creds.name }), {
            name: str(row["name"]) || name,
            rowId: str(row["id"]) || undefined,
            enabled: row["enabled"] !== false,
          })
          void account
          imported += 1
        } catch (error) {
          console.warn(`[capy] 跳过无效备份账号：${errorMessage(error)}`)
        }
      }
      store.touch()
      // 导入后后台启动隧道刷新目录（不阻塞接口）
      void (async () => {
        for (const account of state.accounts) {
          if (!account.enabled) continue
          ensureTunnel(account)
        }
        await refreshCatalog(false).catch(() => undefined)
      })()
      return { ok: true, imported, mode }
    },

    listModelsOpenAi,
  }

  /* ---------------------------------------------------------- 生命周期 */

  loadCatalog()
  loadPersistedSessions()
  for (const account of state.accounts) {
    if (account.enabled) {
      try {
        ensureTunnel(account)
      } catch {
        /* 单账号隧道启动失败不影响宿主 */
      }
    }
  }
  if (state.accounts.length > 0) void refreshCatalog(false).catch(() => undefined)
  const timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()
  const tokenTimer = setInterval(() => void warmSessionTokens(), 50_000)
  tokenTimer.unref?.()

  return {
    slug: CAPY_SLUG,
    prefix: CAPY_PREFIX,
    displayName: CAPY_DISPLAY_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    handleMessages,
    handleTokenCount,
    handleResponses,
    matchesModel: (model: string) => model.startsWith(`${CAPY_PREFIX}/`),
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      stopped = true
      clearInterval(timer)
      clearInterval(tokenTimer)
      cookieBrowser?.dispose()
      cookieBrowser = undefined
      for (const id of Array.from(tunnels.keys())) stopTunnel(id)
      restartRealtimeHubs()
      // 暖会话持久化保留（重启后仍可复用 jam）；仅落盘不清理上游。
      sessionsDirty = true
      flushSessions()
      await store.flush()
    },
  }
}

export { CAPY_PREFIX, CAPY_SLUG, CAPY_DISPLAY_NAME }
export { createCapy as default }
