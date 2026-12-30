/**
 * freecode 平行渠道协议层：常量、配置类型、Cookie 导入解析、脱敏与错误分类。
 *
 * 上游契约（freecode.sh，参考 freecode2api）：
 * - REST：`https://auth.freecode.sh`（函数式读取 env，便于测试覆盖），凭据为 Cookie
 *   `__Secure-freecode.session_token`（Better Auth）。
 * - 对话：REST 提交 prompt + WebSocket 只收事件，工具调用通过 `<<<RELAY>>>` 纯文本中继。
 * - 签到：上游没有签到活动。
 */
import { randomUUID } from "node:crypto"

import { DEFAULT_PROXY_CONFIG, readProxyConfig, type ProxyConfig } from "../parallel-kit/proxy.ts"
import { maskSecret } from "../parallel-kit/http.ts"

export const FREECODE_SLUG = "freecode"
export const FREECODE_PREFIX = "freecode"
export const FREECODE_DISPLAY_NAME = "Freecode"

export const FREECODE_COOKIE_NAME = "__Secure-freecode.session_token"
export const FREECODE_DEFAULT_AUTH_BASE = "https://auth.freecode.sh"
export const FREECODE_DEFAULT_ORIGIN = "https://freecode.sh"
export const FREECODE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

/** 上游硬限制 16,000 字符；默认留出一点余量。 */
export const FREECODE_HARD_PROMPT_LIMIT = 16000
export const FREECODE_ACCOUNT_LIMIT = 20

/** 对话模型上下文保守常量（上游不提供窗口字段）。 */
export const FREECODE_CONTEXT_WINDOW = 131072
export const FREECODE_MAX_TOKENS = 8192

export interface FreecodeUpstreamConfig {
  authBase: string
  origin: string
  wsBase: string
  cookieName: string
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "")
}

/** 解析上游地址（env 覆盖 + createFreecode 选项覆盖）。 */
export function resolveFreecodeUpstream(overrides: Partial<FreecodeUpstreamConfig> = {}): FreecodeUpstreamConfig {
  const authBase = stripTrailingSlash(
    overrides.authBase || process.env["FREECODE_AUTH_BASE"] || FREECODE_DEFAULT_AUTH_BASE,
  )
  const origin = stripTrailingSlash(overrides.origin || process.env["FREECODE_ORIGIN"] || FREECODE_DEFAULT_ORIGIN)
  const wsBase =
    overrides.wsBase ||
    process.env["FREECODE_WS_BASE"] ||
    (authBase.startsWith("https://")
      ? `wss://${authBase.slice("https://".length)}`
      : authBase.replace(/^http:\/\//, "ws://"))
  return {
    authBase,
    origin,
    wsBase: stripTrailingSlash(wsBase),
    cookieName: overrides.cookieName || FREECODE_COOKIE_NAME,
  }
}

export type LongPromptMode = "chunk" | "truncate" | "reject"
export type PluginsMode = "default" | "empty"

export interface FreecodeSettings {
  rotate: boolean
  selectedAccountId: string
  requestTimeoutSeconds: number
  generationTimeoutSeconds: number
  maxPromptChars: number
  longPromptMode: LongPromptMode
  maxPromptChunks: number
  pluginsMode: PluginsMode
  useScratchProject: boolean
  resetChatPerRequest: boolean
  autoCleanStoragePercent: number
  keepaliveEnabled: boolean
  keepaliveRefreshSec: number
  queueWaitSeconds: number
  serializePerAccount: boolean
  maxAccountRetries: number
  modelAliases: Record<string, string>
  proxy: ProxyConfig
}

export const DEFAULT_SETTINGS: FreecodeSettings = {
  rotate: false,
  selectedAccountId: "",
  requestTimeoutSeconds: 120,
  generationTimeoutSeconds: 420,
  maxPromptChars: 15500,
  longPromptMode: "chunk",
  maxPromptChunks: 24,
  pluginsMode: "empty",
  useScratchProject: true,
  resetChatPerRequest: true,
  autoCleanStoragePercent: 90,
  keepaliveEnabled: true,
  keepaliveRefreshSec: 21600,
  queueWaitSeconds: 120,
  serializePerAccount: true,
  maxAccountRetries: 2,
  modelAliases: {},
  proxy: DEFAULT_PROXY_CONFIG,
}

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim())
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** 把已存设置安全地读成完整设置（不抛错，供加载/展示用）。 */
export function readFreecodeSettings(value: unknown): FreecodeSettings {
  const raw = asRecord(value)
  const mode =
    raw["longPromptMode"] === "truncate" || raw["longPromptMode"] === "reject" ? raw["longPromptMode"] : "chunk"
  const pluginsMode = raw["pluginsMode"] === "default" ? "default" : "empty"
  const aliases: Record<string, string> = {}
  for (const [key, target] of Object.entries(asRecord(raw["modelAliases"]))) {
    const name = key.trim().toLowerCase()
    const value = typeof target === "string" ? target.trim() : ""
    if (name !== "" && value !== "") aliases[name] = value
  }
  return {
    rotate: raw["rotate"] === true,
    selectedAccountId: typeof raw["selectedAccountId"] === "string" ? raw["selectedAccountId"] : "",
    requestTimeoutSeconds: clampInt(raw["requestTimeoutSeconds"], 15, 600, DEFAULT_SETTINGS.requestTimeoutSeconds),
    generationTimeoutSeconds: clampInt(
      raw["generationTimeoutSeconds"],
      60,
      1200,
      DEFAULT_SETTINGS.generationTimeoutSeconds,
    ),
    maxPromptChars: clampInt(raw["maxPromptChars"], 1000, FREECODE_HARD_PROMPT_LIMIT, DEFAULT_SETTINGS.maxPromptChars),
    longPromptMode: mode as LongPromptMode,
    maxPromptChunks: clampInt(raw["maxPromptChunks"], 1, 48, DEFAULT_SETTINGS.maxPromptChunks),
    pluginsMode: pluginsMode as PluginsMode,
    useScratchProject: raw["useScratchProject"] !== false,
    resetChatPerRequest: raw["resetChatPerRequest"] !== false,
    autoCleanStoragePercent: clampInt(raw["autoCleanStoragePercent"], 0, 99, DEFAULT_SETTINGS.autoCleanStoragePercent),
    keepaliveEnabled: raw["keepaliveEnabled"] !== false,
    keepaliveRefreshSec: clampInt(raw["keepaliveRefreshSec"], 120, 86400, DEFAULT_SETTINGS.keepaliveRefreshSec),
    queueWaitSeconds: clampInt(raw["queueWaitSeconds"], 10, 600, DEFAULT_SETTINGS.queueWaitSeconds),
    serializePerAccount: raw["serializePerAccount"] !== false,
    maxAccountRetries: clampInt(raw["maxAccountRetries"], 0, 5, DEFAULT_SETTINGS.maxAccountRetries),
    modelAliases: aliases,
    proxy: readProxyConfig(raw["proxy"]),
  }
}

/** 参考 freecode2api 的内置模型别名（自定义别名优先）。 */
export const FREECODE_BUILT_IN_ALIASES: Record<string, string> = {
  "deepseek-4.1-flash": "free",
  "deepseek-4.1-flash-12-14": "free",
  deepseek: "free",
  "deepseek-flash": "free",
  "muse-ember-1.1": "muse-ember",
  muse: "muse-ember",
}

/** 模型别名解析：自定义别名 → 内置别名 → 目录 id/label → `*` 兜底 → 原样返回。 */
export function resolveModelAlias(
  bare: string,
  aliases: Record<string, string>,
  models: FreecodeModelInfo[] = [],
): string {
  const key = bare.trim()
  if (key === "") return key
  const lower = key.toLowerCase()
  const direct = aliases[lower] ?? aliases[key]
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim()
  const builtIn = FREECODE_BUILT_IN_ALIASES[lower]
  if (builtIn !== undefined) return builtIn
  for (const model of models) {
    if (lower === model.id.toLowerCase() || lower === model.label.toLowerCase()) return model.id
  }
  const fallback = aliases["*"]
  if (typeof fallback === "string" && fallback.trim() !== "") return fallback.trim()
  return key
}

/** 解析请求模型：空值 / auto 使用默认模型，其余走别名与目录匹配。 */
export function resolveRequestedModel(
  bare: string,
  aliases: Record<string, string>,
  models: FreecodeModelInfo[] = [],
  defaultModel = "",
): string {
  const key = bare.trim()
  if (key === "" || key.toLowerCase() === "auto") return defaultModel.trim() || "muse-ember"
  return resolveModelAlias(key, aliases, models)
}

/** 别名入口是否指向该上游模型（供每日模型校验的 matches 使用）。 */
export function aliasResolvesTo(alias: string, target: string, aliases: Record<string, string>): boolean {
  const resolved = resolveModelAlias(alias, aliases)
  return resolved.toLowerCase() === target.toLowerCase()
}

/* ------------------------------------------------------------------ 凭据（Cookie） */

export interface FreecodeCredentialInput {
  cookie: string
  token: string
  email: string
  name: string
}

function normalizeCookiePairs(cookie: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  const seen = new Map<string, number>()
  for (const part of cookie.split(";")) {
    const trimmed = part.trim()
    if (trimmed === "") continue
    const eq = trimmed.indexOf("=")
    if (eq <= 0) continue
    const name = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (name === "") continue
    const index = seen.get(name)
    if (index !== undefined) pairs[index] = [name, value]
    else {
      seen.set(name, pairs.length)
      pairs.push([name, value])
    }
  }
  return pairs
}

export function buildCookieHeader(pairs: Array<[string, string]>): string {
  return pairs
    .filter(([name, value]) => name !== "" && value !== "")
    .map(([name, value]) => `${name}=${value}`)
    .join("; ")
}

/** 从 Cookie 字符串中提取会话令牌（也接受裸令牌）。 */
export function extractSessionToken(cookieOrToken: string, cookieName = FREECODE_COOKIE_NAME): string {
  const text = cookieOrToken.trim()
  if (text === "") return ""
  const pairs = normalizeCookiePairs(text)
  for (const [name, value] of pairs) {
    if (name.toLowerCase() === cookieName.toLowerCase() && value !== "") return value
  }
  if (pairs.length === 1) {
    const [name, value] = pairs[0]!
    if (/session/i.test(name) && value !== "") return value
  }
  return ""
}

/** 把任意凭据文本规整成标准 Cookie（补齐 `__Secure-freecode.session_token=`）。 */
export function normalizeFreecodeCookie(cookieOrToken: string, cookieName = FREECODE_COOKIE_NAME): string {
  const text = cookieOrToken.trim()
  if (text === "") return ""
  const pairs = normalizeCookiePairs(text)
  if (
    pairs.length > 0 &&
    (extractSessionToken(text, cookieName) !== "" || pairs.some(([name]) => /session/i.test(name)))
  ) {
    return buildCookieHeader(pairs)
  }
  return `${cookieName}=${text}`
}

/** 合并 Cookie：新 Cookie 的键覆盖旧值，保留旧 Cookie 中的其它键。 */
export function mergeCookies(current: string, incoming: string): string {
  const map = new Map<string, string>()
  for (const [name, value] of normalizeCookiePairs(current)) map.set(name, value)
  for (const [name, value] of normalizeCookiePairs(incoming)) map.set(name, value)
  return buildCookieHeader([...map.entries()])
}

/** 吸收响应里的 `Set-Cookie`（删除/过期项移除，其余覆盖合并）。 */
export function absorbSetCookies(current: string, setCookies: string[], cookieName = FREECODE_COOKIE_NAME): string {
  if (setCookies.length === 0) return current
  const map = new Map<string, string>()
  for (const [name, value] of normalizeCookiePairs(current)) map.set(name, value)
  let changed = false
  for (const line of setCookies) {
    const first = line.split(";")[0] ?? ""
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (name === "") continue
    const maxAge = /;\s*max-age\s*=\s*(-?\d+)/i.exec(line)
    const expired =
      (maxAge !== null && Number(maxAge[1]) <= 0) || /;\s*expires\s*=\s*thu,\s*01\s*jan\s*1970/i.test(line)
    if (expired || value === "") {
      if (map.delete(name)) changed = true
    } else if (map.get(name) !== value) {
      map.set(name, value)
      changed = true
    }
  }
  if (!changed) return current
  const merged = buildCookieHeader([...map.entries()])
  if (merged === "") return current
  // 会话令牌被删除时保留旧值（避免异常响应把登录态清空）。
  if (extractSessionToken(merged, cookieName) === "") {
    const token = extractSessionToken(current, cookieName)
    if (token !== "") return mergeCookies(merged, `${cookieName}=${token}`)
  }
  return merged
}

function cleanCurlCookie(raw: string): string {
  return raw.replace(/\^\^/g, "^").replace(/\^&/g, "&").replace(/\^\|/g, "|").replace(/\r?\n/g, "").trim()
}

/** 从 cURL 命令（bash / cmd）里提取 Cookie。 */
export function extractCookieFromCurl(raw: string): string {
  const text = raw.replace(/\\\r?\n/g, " ").replace(/\^\r?\n/g, " ")
  const patterns = [
    /(?:^|\s)(?:-H|--header)\s+(['"])\s*Cookie\s*:\s*([\s\S]*?)\1/i,
    /(?:^|\s)(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match !== null && match[2] !== undefined && match[2].trim() !== "") return cleanCurlCookie(match[2])
  }
  return ""
}

function credFromToken(
  token: string,
  options: { cookie?: string; email?: string; name?: string } = {},
  cookieName = FREECODE_COOKIE_NAME,
): FreecodeCredentialInput | undefined {
  const value = token.trim()
  if (value === "") return undefined
  const cookie = options.cookie ? normalizeFreecodeCookie(options.cookie, cookieName) : `${cookieName}=${value}`
  const finalCookie =
    extractSessionToken(cookie, cookieName) === value ? cookie : mergeCookies(cookie, `${cookieName}=${value}`)
  return {
    cookie: finalCookie,
    token: extractSessionToken(finalCookie, cookieName) || value,
    email: (options.email ?? "").trim(),
    name: (options.name ?? "").trim(),
  }
}

function parseCredentialObject(value: unknown, cookieName: string): FreecodeCredentialInput | undefined {
  const raw = asRecord(value)
  const email = typeof raw["email"] === "string" ? raw["email"] : ""
  const name = typeof raw["name"] === "string" ? raw["name"] : ""
  const cookieCandidate = [raw["cookie"], raw["cookies"], raw["cookieHeader"]].find(
    (item) => typeof item === "string",
  ) as string | undefined
  const tokenCandidate = [raw["sessionToken"], raw["session_token"], raw["token"], raw["value"]].find(
    (item) => typeof item === "string" && item.trim() !== "",
  ) as string | undefined
  if (typeof cookieCandidate === "string" && cookieCandidate.trim() !== "") {
    const cookie = normalizeFreecodeCookie(cookieCandidate, cookieName)
    const token = extractSessionToken(cookie, cookieName)
    if (token !== "") return credFromToken(token, { cookie, email, name }, cookieName)
    if (tokenCandidate !== undefined) return credFromToken(tokenCandidate, { cookie, email, name }, cookieName)
  }
  if (tokenCandidate !== undefined) return credFromToken(tokenCandidate, { email, name }, cookieName)
  return undefined
}

/** 解析单条凭据文本（裸令牌 / Cookie / Cookie-Editor JSON / 凭据 JSON / cURL）。 */
export function parseCookieCredential(
  raw: string,
  cookieName = FREECODE_COOKIE_NAME,
): FreecodeCredentialInput | undefined {
  const text = raw.trim()
  if (text === "") return undefined
  // JSON
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown
      if (Array.isArray(parsed)) {
        const cookies = parsed
          .map((item) => asRecord(item))
          .filter((item) => typeof item["name"] === "string" && typeof item["value"] === "string")
        if (cookies.length > 0) {
          const cookie = buildCookieHeader(cookies.map((item) => [String(item["name"]), String(item["value"])]))
          const token = extractSessionToken(cookie, cookieName)
          if (token !== "") return credFromToken(token, { cookie }, cookieName)
        }
      } else {
        const cred = parseCredentialObject(parsed, cookieName)
        if (cred !== undefined) return cred
      }
    } catch {
      /* 不是合法 JSON，继续按文本解析 */
    }
  }
  // cURL
  if (/^(?:.*\s)?curl(?:\.exe)?\s/i.test(text)) {
    const cookie = extractCookieFromCurl(text)
    if (cookie !== "") {
      const normalized = normalizeFreecodeCookie(cookie, cookieName)
      const token = extractSessionToken(normalized, cookieName)
      if (token !== "") {
        const email = /email[^"'\s]*[:=]\s*([\w.+-]+@[\w.-]+)/i.exec(text)?.[1] ?? ""
        return credFromToken(token, { cookie: normalized, email }, cookieName)
      }
    }
  }
  // Cookie 头或裸令牌
  const normalized = normalizeFreecodeCookie(text, cookieName)
  const token = extractSessionToken(normalized, cookieName)
  if (token === "") return undefined
  // 明显不是令牌的文本（含空白或换行）不接受为裸令牌
  if (!text.includes("=") && /[\s;]/.test(text)) return undefined
  return credFromToken(token, { cookie: normalized }, cookieName)
}

/**
 * 解析粘贴内容，支持一次导入多条凭据（多行裸令牌/Cookie，或 JSON 数组）。
 * Cookie-Editor 数组整体视为一个账号（含完整 Cookie）。
 */
export function parseCookieInputs(raw: string, cookieName = FREECODE_COOKIE_NAME): FreecodeCredentialInput[] {
  const text = raw.trim()
  if (text === "") return []
  const out: FreecodeCredentialInput[] = []
  const seen = new Set<string>()
  const push = (cred: FreecodeCredentialInput | undefined) => {
    if (cred === undefined || cred.token === "" || seen.has(cred.token)) return
    seen.add(cred.token)
    out.push(cred)
  }
  // JSON 整体（Cookie-Editor 数组 / 凭据对象）视为一条凭据
  if ((text.startsWith("{") || text.startsWith("[")) && (text.endsWith("}") || text.endsWith("]"))) {
    try {
      JSON.parse(text)
      push(parseCookieCredential(text, cookieName))
      return out
    } catch {
      /* 多行多个 JSON 对象：交给逐行解析 */
    }
  }
  // cURL 命令整体解析（可能多行）
  if (/^(?:.*\s)?curl(?:\.exe)?\s/i.test(text)) {
    push(parseCookieCredential(text, cookieName))
    if (out.length > 0) return out
  }
  // 单行：整体解析；多行：逐行解析
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
  if (lines.length === 1) {
    push(parseCookieCredential(lines[0]!, cookieName))
    return out
  }
  for (const line of lines) push(parseCookieCredential(line, cookieName))
  return out
}

/** 脱敏：Cookie 整串只保留名称，令牌值隐藏。 */
export function maskCookie(cookie: string): string {
  if (cookie.trim() === "") return ""
  return normalizeCookiePairs(cookie)
    .map(([name, value]) => `${name}=${value.length <= 8 ? "***" : maskSecret(value)}`)
    .join("; ")
}

/** 文本脱敏（错误信息、日志里不出现完整令牌）。 */
export function redactFreecodeText(text: string): string {
  return text
    .replace(
      /(__Secure-freecode\.session_token=)([^;\s"']+)/gi,
      (_all, prefix: string, value: string) => `${prefix}${maskSecret(value)}`,
    )
    .replace(/\b([A-Za-z0-9_-]{32,})\b/g, (value) => maskSecret(value))
}

/* ------------------------------------------------------------------ 错误分类 */

export type FreecodeErrorKind =
  | "auth_fatal"
  | "vpn_blocked"
  | "monetization_limit"
  | "daily_budget"
  | "rate_limit"
  | "busy"
  | "project_limit"
  | "project_not_found"
  | "prompt_too_long"
  | "transient"
  | "unknown"

export interface FreecodeErrorInfo {
  kind: FreecodeErrorKind
  /** 上游错误码（原样或 `http_<status>` / 合成的 `TURN_TIMEOUT` 等）。 */
  code: string
  message: string
  /** 给客户端的 HTTP 状态码。 */
  clientStatus: number
  cooldownMs: number
  retryable: boolean
  disableAccount: boolean
  recreateProject: boolean
  resetsAt: number
}

const AUTH_CODES = new Set([
  "sign_in_required",
  "authentication_required",
  "registered_account_required",
  "invalid_session",
  "unauthenticated",
  "device_revoked",
  "account_blocked",
  "session_not_fresh",
])

const DAILY_BUDGET_CODES = new Set([
  "model_user_daily_budget_exhausted",
  "model_promo_credit_exhausted",
  "provider_usage_limit_reached",
  "provider_third_party_quota",
  "model_budget_exhausted",
  "model_token_budget_exhausted",
  "model_spend_budget_exhausted",
])

const RATE_LIMIT_CODES = new Set([
  "model_rate_limited",
  "model_device_rate_limited",
  "rate_limited",
  "too_many_requests",
  "model_risk_throttled",
])

const BUSY_CODES = new Set([
  "model_account_concurrency_limited",
  "workspace_turn_busy",
  "local_chat_busy",
  "turn_running_in_other_chat",
])

const PROJECT_LIMIT_CODES = new Set([
  "owner_project_limit",
  "daily_project_limit",
  "ip_project_limit",
  "unsaved_account_storage",
])

const TRANSIENT_CODES = new Set([
  "model_gateway_unavailable",
  "model_gateway_timeout",
  "model_capacity_unavailable",
  "model_admission_unavailable",
  "turn_timeout",
  "turn_failed",
  "turn_no_reply",
  "network_unavailable",
  "auth_network_unavailable",
  "connection_timeout",
  "internal_error",
  "vpn_blocked",
])

const DEFAULT_MESSAGES: Record<FreecodeErrorKind, string> = {
  auth_fatal: "Freecode 账号登录态失效或被限制，请重新登录该账号",
  vpn_blocked: "Freecode 拒绝当前出口 IP（vpn_blocked），请在渠道设置里配置代理后重试",
  monetization_limit: "Freecode 本轮对话次数受限，请稍后再试",
  daily_budget: "Freecode 账号今日额度已用尽，请等待额度重置后再试",
  rate_limit: "Freecode 请求频率受限，请稍后重试",
  busy: "Freecode 账号正忙（已有其他回合在运行），请稍后重试",
  project_limit: "Freecode 云端项目数量已达上限，请稍后重试",
  project_not_found: "Freecode 云端项目不存在，已尝试重建",
  prompt_too_long: "提示词超过 Freecode 单轮 16,000 字符上限",
  transient: "Freecode 上游暂时不可用，请稍后重试",
  unknown: "Freecode 请求失败",
}

/** 解析上游时间戳（支持 ISO 字符串、秒或毫秒时间戳）。 */
export function parseTimeMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value > 0 && value < 1e12 ? value * 1000 : value
  if (typeof value === "string" && value.trim() !== "") {
    const trimmed = value.trim()
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric)) return numeric > 0 && numeric < 1e12 ? numeric * 1000 : numeric
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

export function classifyFreecodeError(input: {
  code?: string
  message?: string
  status?: number
  resetsAt?: number
  retryAfter?: number
  now?: number
}): FreecodeErrorInfo {
  const now = input.now ?? Date.now()
  const code = (input.code ?? "").trim()
  const lower = code.toLowerCase()
  const status = typeof input.status === "number" ? input.status : 0
  const detail = (input.message ?? "").trim()
  const resetsAt = input.resetsAt ?? 0
  const base = {
    code: code !== "" ? code : status > 0 ? `http_${status}` : "unknown",
    resetsAt,
    disableAccount: false,
    recreateProject: false,
  }
  const make = (kind: FreecodeErrorKind, extra: Partial<FreecodeErrorInfo>): FreecodeErrorInfo => {
    const info: FreecodeErrorInfo = {
      kind,
      ...base,
      message: "",
      clientStatus: 502,
      cooldownMs: 0,
      retryable: false,
      disableAccount: false,
      recreateProject: false,
      ...extra,
    }
    info.message = extra.message ?? (detail !== "" ? detail : DEFAULT_MESSAGES[kind])
    return info
  }
  if (AUTH_CODES.has(lower) || status === 401) {
    return make("auth_fatal", { clientStatus: 401, cooldownMs: 3600_000, retryable: true, disableAccount: true })
  }
  if (lower === "vpn_blocked") {
    return make("vpn_blocked", { clientStatus: 403, cooldownMs: 600_000, retryable: true })
  }
  if (lower === "monetization_turn_limit") {
    return make("monetization_limit", { clientStatus: 429, cooldownMs: 900_000, retryable: true })
  }
  if (DAILY_BUDGET_CODES.has(lower)) {
    const cooldown = resetsAt > now ? Math.max(300_000, resetsAt - now) : 3600_000
    return make("daily_budget", { clientStatus: 429, cooldownMs: cooldown, retryable: true })
  }
  if (RATE_LIMIT_CODES.has(lower) || status === 429) {
    const cooldown = Math.max(15_000, (input.retryAfter ?? 0) > 0 ? input.retryAfter! * 1000 : 60_000)
    return make("rate_limit", { clientStatus: 429, cooldownMs: cooldown, retryable: true })
  }
  if (BUSY_CODES.has(lower)) {
    return make("busy", { clientStatus: 409, cooldownMs: 10_000, retryable: true })
  }
  if (PROJECT_LIMIT_CODES.has(lower)) {
    return make("project_limit", { clientStatus: 429, cooldownMs: 1800_000, retryable: true })
  }
  if (status === 404 || /project not found/i.test(detail)) {
    return make("project_not_found", { clientStatus: 404, cooldownMs: 0, retryable: true, recreateProject: true })
  }
  if (lower === "prompt_too_long" || /16,?000\s+characters|prompt\s+(?:is\s+)?too\s+long/i.test(detail)) {
    return make("prompt_too_long", { clientStatus: 400, cooldownMs: 0, retryable: false })
  }
  if (TRANSIENT_CODES.has(lower) || status === 408 || status >= 500) {
    const clientStatus = status === 408 || status === 504 ? status : status === 503 ? 503 : 502
    return make("transient", { clientStatus, cooldownMs: 30_000, retryable: true })
  }
  if (status >= 400 && status < 500) {
    return make("unknown", {
      clientStatus: status,
      cooldownMs: 0,
      retryable: false,
      message: detail || `${DEFAULT_MESSAGES.unknown}（HTTP ${status}${code ? `，${code}` : ""}）`,
    })
  }
  return make("transient", { clientStatus: 502, cooldownMs: 30_000, retryable: true })
}

/** 上游/网络异常：携带分类后的错误信息。 */
export class FreecodeApiError extends Error {
  readonly info: FreecodeErrorInfo
  constructor(info: FreecodeErrorInfo) {
    super(info.message)
    this.name = "FreecodeApiError"
    this.info = info
  }
  get clientStatus(): number {
    return this.info.clientStatus
  }
  get code(): string {
    return this.info.code
  }
  get retryable(): boolean {
    return this.info.retryable
  }
}

/** 构造「连接超时 / 网络不可达」错误（与上游错误走同一分类）。 */
export function freecodeTimeoutError(message = "Freecode 上游响应超时"): FreecodeApiError {
  return new FreecodeApiError(
    classifyFreecodeError({ code: "connection_timeout", message, status: 0, now: Date.now() }),
  )
}

export function freecodeNetworkError(message: string): FreecodeApiError {
  return new FreecodeApiError(classifyFreecodeError({ code: "network_unavailable", message, status: 0 }))
}

/** 上游错误体解析：`{code, message, resetsAt}` 或嵌套 `{error:{...}}`/`{error:"..."}`。 */
export function errorPayloadFields(payload: unknown): { code: string; message: string; resetsAt: number } {
  const body = asRecord(payload)
  const inner = asRecord(body["error"])
  const codes = [inner["code"], body["code"], inner["errorCode"], body["errorCode"], body["error"]]
  const code = codes.find((item): item is string => typeof item === "string" && item.trim() !== "") ?? ""
  const messages = [
    inner["message"],
    body["message"],
    typeof body["error"] === "string" ? body["error"] : "",
    body["error_description"],
  ]
  const message = messages.find((item): item is string => typeof item === "string" && item.trim() !== "") ?? ""
  const resetsAt = parseTimeMs(body["resetsAt"] ?? body["resets_at"] ?? inner["resetsAt"] ?? inner["resets_at"])
  return { code, message, resetsAt }
}

/** 从 HTTP 响应（含 200 业务错误体）构造分类错误。 */
export function freecodeErrorFromPayload(payload: unknown, status: number, retryAfterSec = 0): FreecodeApiError {
  const fields = errorPayloadFields(payload)
  const code = fields.code !== "" ? fields.code : status > 0 ? `http_${status}` : "unknown"
  return new FreecodeApiError(
    classifyFreecodeError({
      code,
      message: fields.message,
      status,
      resetsAt: fields.resetsAt,
      retryAfter: retryAfterSec,
      now: Date.now(),
    }),
  )
}

/* ------------------------------------------------------------------ 模型 */

export interface FreecodeModelInfo {
  id: string
  label: string
}

/** 上游 funded-models 失败/为空时的兜底目录。 */
export const FREECODE_FALLBACK_MODELS: FreecodeModelInfo[] = [
  { id: "free", label: "DeepSeek 4.1 Flash 12-14" },
  { id: "gemini-neon", label: "Gemini Neon" },
  { id: "muse-ember", label: "Muse Ember 1.1" },
  { id: "freecode-desktop", label: "Freecode Desktop" },
]

/** 规范化上游模型目录（接受 `{models:[...]}` 或数组）。 */
export function normalizeFundedModels(payload: unknown): { models: FreecodeModelInfo[]; defaultModel: string } {
  const body = asRecord(payload)
  const list = Array.isArray(payload) ? payload : Array.isArray(body["models"]) ? body["models"] : []
  const seen = new Set<string>()
  const models: FreecodeModelInfo[] = []
  for (const item of list) {
    const raw = asRecord(item)
    const id = typeof raw["id"] === "string" ? raw["id"].trim() : typeof item === "string" ? item.trim() : ""
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    const label = typeof raw["label"] === "string" && raw["label"].trim() !== "" ? raw["label"].trim() : id
    models.push({ id, label })
  }
  const defaultModel = typeof body["defaultModel"] === "string" ? body["defaultModel"].trim() : ""
  return { models, defaultModel }
}

/** 生成新的 UUID（项目 / 子对话 / operationId / view 共用）。 */
export function newFreecodeUuid(): string {
  return randomUUID()
}
