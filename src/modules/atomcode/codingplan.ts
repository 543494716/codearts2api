/**
 * AtomGit CodingPlan REST 客户端（`https://api.gitcode.com/api/v5/coding-plan/*`）。
 *
 * 提供：
 *   - `status-v2`：套餐（名称 / 到期）、当前窗口用量与 `rate_limit_windows`；
 *   - `models-v2?plan_type=`：按账号套餐档位返回的模型目录；
 *   - `claim-v2`：按 Max → Pro → Lite 幂等领取套餐（渠道「签到」语义）；
 *   - 模型归一化、目录缓存（按账号 + inflight 去重）与额度换算。
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import {
  AtomCodeError,
  CODING_PLAN_API_URL,
  DEFAULT_CLIENT_VERSION,
  readCappedResponseText,
  trustedModelBaseURL,
  userAgentOf,
  withBase,
} from "./protocol.ts"

export interface CodingPlanRequestOptions {
  clientVersion?: string
  timeoutMs?: number
}

async function request(base: string, path: string, token: string, opts: CodingPlanRequestOptions = {}): Promise<any> {
  const { clientVersion = DEFAULT_CLIENT_VERSION, timeoutMs = 20_000 } = opts
  let res: Response
  try {
    res = await fetchWithTimeout(
      withBase(base, path),
      {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "user-agent": userAgentOf(clientVersion),
        },
      },
      timeoutMs,
    )
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError"
    throw new AtomCodeError(0, aborted ? `CodingPlan 请求超时（${timeoutMs}ms）` : "CodingPlan 网络请求失败", error)
  }
  const text = await readCappedResponseText(res, { label: "CodingPlan response" })
  if (!res.ok) {
    const error = new AtomCodeError(
      res.status,
      `CodingPlan returned ${res.status}: ${text.slice(0, 200) || "empty response"}`,
      text,
    )
    if (res.status === 401 || res.status === 403) error.signIn = "expired"
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new AtomCodeError(
      res.status,
      `CodingPlan did not answer JSON: ${text.slice(0, 120) || "empty response"}`,
      text,
    )
  }
}

/* ------------------------------------------------------------ 套餐 */

export interface CodingPlanInfo {
  plan_name?: string
  plan_type?: string
  expires_at?: string
  remaining_days?: number | string
  [key: string]: unknown
}

/** 状态响应里的套餐对象：真实字段为 `codingplan_free`，`plan` 为防御性兜底。 */
export function planOf(status: any): CodingPlanInfo | null {
  if (!status || typeof status !== "object") return null
  const plan = status.codingplan_free ?? status.plan ?? null
  return plan && typeof plan === "object" ? (plan as CodingPlanInfo) : null
}

/** 套餐档位：名称含 max → Max，含 pro → Pro，其余 → Lite。 */
export function planTier(planName: unknown): "Max" | "Pro" | "Lite" {
  const name = String(planName ?? "").toLowerCase()
  if (name.includes("max")) return "Max"
  if (name.includes("pro")) return "Pro"
  return "Lite"
}

/**
 * 该账号是否需要（重新）领取 CodingPlan —— 渠道「签到」语义的判定。
 *
 * 协议没有独立每日打卡端点：官方 `/login` 的申领（`claim-v2`）是唯一写入点。
 * 因此「签到」= 套餐缺失 / 剩余 0 天 / 过期超 1 天宽限期时的自动重领；
 * 拿不准时一律返回 false，避免误判多打领取接口。
 */
export function planNeedsClaim(status: any, now = Date.now()): boolean {
  const plan = planOf(status)
  if (!plan) return true
  if (typeof plan.plan_name !== "string" || !plan.plan_name.trim()) return true
  const remaining = Number(plan.remaining_days)
  if (Number.isFinite(remaining) && remaining <= 0) return true
  const expires = Date.parse(String(plan.expires_at ?? ""))
  if (Number.isFinite(expires) && now > expires + 24 * 3600_000) return true
  return false
}

/** `GET /coding-plan/status-v2`：套餐 + 当前窗口 + rate_limit_windows。 */
export async function fetchStatus(base: string, token: string, opts: CodingPlanRequestOptions = {}): Promise<any> {
  return request(base, "coding-plan/status-v2", token, opts)
}

/** `GET /coding-plan/models-v2?plan_type=…`：过滤掉无名称 / 不可用 / 已下架条目。 */
export async function fetchModels(
  base: string,
  token: string,
  tier: string,
  opts: CodingPlanRequestOptions = {},
): Promise<Record<string, any>[]> {
  const r = await request(base, `coding-plan/models-v2?plan_type=${encodeURIComponent(tier)}`, token, opts)
  if (!Array.isArray(r)) throw new AtomCodeError(502, "models-v2 did not return a list", r)
  return r.filter((m: any) => {
    if (!m || typeof m !== "object") return false
    if (typeof m.display_model_name !== "string" || !m.display_model_name.trim()) return false
    if (m.plan_available === false) return false
    if (m.status === "deprecated") return false
    return true
  })
}

export interface ClaimAttempt {
  tier: string
  httpStatus: number
  success: boolean
  duplicate: boolean
  message: string
}

export interface ClaimResult {
  claimed: boolean
  duplicate: boolean
  tier: string
  planName: string
  message: string
  attempts: ClaimAttempt[]
}

/**
 * 领取 CodingPlan（签到）：按 Max → Pro → Lite 顺序 `POST /coding-plan/claim-v2`，
 * `success` 或 `duplicate`（已领取过）即停。绝不抛错：领不成就把原因作为结果返回。
 */
export async function claimCodingPlan(
  base: string,
  token: string,
  { clientVersion = DEFAULT_CLIENT_VERSION, timeoutMs = 8_000 }: CodingPlanRequestOptions = {},
): Promise<ClaimResult> {
  let lastMessage = "no Coding Plan tier is currently available"
  const attempts: ClaimAttempt[] = []
  for (const tier of ["Max", "Pro", "Lite"]) {
    let status = 0
    let response: any = null
    let raw = ""
    try {
      const res = await fetchWithTimeout(
        withBase(base, "coding-plan/claim-v2"),
        {
          method: "POST",
          redirect: "error",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "user-agent": userAgentOf(clientVersion),
          },
          body: JSON.stringify({ plan_type: tier }),
        },
        timeoutMs,
      )
      status = res.status
      raw = await readCappedResponseText(res, { label: "CodingPlan claim response" })
      try {
        response = JSON.parse(raw)
      } catch {
        /* 非 JSON 响应体 → message 退回原文 */
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      attempts.push({ tier, httpStatus: 0, success: false, duplicate: false, message })
      return { claimed: false, duplicate: false, tier: "", planName: "", message, attempts }
    }
    const success = status >= 200 && status < 300 && response?.success === true
    const duplicate = status >= 200 && status < 300 && response?.duplicate === true
    const message =
      typeof response?.message === "string" && response.message
        ? response.message
        : response
          ? ""
          : raw.slice(0, 200) || `HTTP ${status}`
    attempts.push({ tier, httpStatus: status, success, duplicate, message })
    if (success || duplicate) {
      return {
        claimed: true,
        duplicate,
        tier: typeof response?.plan_type === "string" && response.plan_type ? response.plan_type : tier,
        planName: typeof response?.plan_name === "string" ? response.plan_name : "",
        message,
        attempts,
      }
    }
    // 传输 / 鉴权 / 限流错误对所有档位都一样；只有资格类拒绝才值得尝试下一档。
    if (![400, 404, 409, 422].includes(status)) {
      return { claimed: false, duplicate: false, tier: "", planName: "", message, attempts }
    }
    if (message) lastMessage = message
  }
  return { claimed: false, duplicate: false, tier: "", planName: "", message: lastMessage, attempts }
}

/* ------------------------------------------------------------ 模型归一化 */

export interface AtomCodeModel {
  /** 真实 display_model_name。 */
  id: string
  /** 清洗后可作标识符的名字（对外 `atomcode/<key>`）。 */
  key: string
  /** 对话时还原的真实模型 id。 */
  rawId: string
  contextWindow: number
  maxOutput: number
  levels: string[]
  vision: boolean
  /** 已过可信 origin 校验的网关地址；空串表示使用默认网关。 */
  baseUrl: string
}

export const DEFAULT_CONTEXT = 1_000_000
export const DEFAULT_OUTPUT = 32768
/** 单账号目录缓存的信任时长。 */
export const MODELS_TTL_MS = 10 * 60_000

function num(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

/** 模型名清洗：非 `[A-Za-z0-9._-]` 一律替换为 `_`；清洗后为空则回退原名。 */
export function sanitizeModelKey(value: unknown): string {
  const id = String(value ?? "").trim()
  const key = id.replace(/[^A-Za-z0-9._-]/g, "_")
  return key || id
}

/** 内置兜底模型（2026-10-16 观测快照），未登录或拉取失败时使用。 */
export const FALLBACK_MODELS: AtomCodeModel[] = [
  {
    display_model_name: "qwen3.8-27b",
    context_window: 262144,
    reasoning_effort_levels: ["low", "medium", "xhigh"],
    supports_vision: true,
  },
  {
    display_model_name: "glm5.3-flash",
    context_window: 512000,
    reasoning_effort_levels: ["low", "high"],
    supports_vision: true,
  },
].map((row) => normalizeModel(row) as AtomCodeModel)

export interface NormalizeModelOptions {
  output?: number
  onReject?: (declaredBaseURL: string) => void
}

/** 把一条 `models-v2` 行归一化为内部模型结构；缺 display_model_name 返回 null。 */
export function normalizeModel(
  raw: Record<string, any> = {},
  { output = DEFAULT_OUTPUT, onReject }: NormalizeModelOptions = {},
): AtomCodeModel | null {
  const id = typeof raw.display_model_name === "string" ? raw.display_model_name.trim() : ""
  if (!id) return null
  const levels = Array.isArray(raw.reasoning_effort_levels)
    ? raw.reasoning_effort_levels
        .filter((l: unknown): l is string => typeof l === "string" && l.trim() !== "")
        .map((l: string) => l.trim())
    : []
  const declaredBaseURL = typeof raw.base_url === "string" ? raw.base_url.trim() : ""
  const baseUrl = declaredBaseURL ? trustedModelBaseURL(declaredBaseURL) : undefined
  if (declaredBaseURL && baseUrl === undefined) {
    try {
      onReject?.(declaredBaseURL)
    } catch {
      /* 上报尽力而为 */
    }
  }
  const context = num(raw.context_window)
  return {
    id,
    key: sanitizeModelKey(id),
    rawId: id,
    contextWindow: context !== undefined && context > 0 ? context : DEFAULT_CONTEXT,
    maxOutput: output,
    levels,
    vision: raw.supports_vision === true,
    baseUrl: baseUrl ?? "",
  }
}

/* ------------------------------------------------------------ 目录缓存 */

export interface CatalogCredentials {
  accessToken?: string
  access?: string
  uid?: string
}

export interface CatalogLoadOptions {
  clientVersion?: string
  output?: number
  /** 忽略缓存命中，强制向上游重新拉取（用户手动刷新目录时使用）。 */
  force?: boolean
}

export interface CatalogOptions {
  /** CodingPlan REST 底座；缺省 `CODING_PLAN_API_URL`。 */
  base?: string
  clientVersion?: string
  ttlMs?: number
  timeoutMs?: number
  output?: number
  onReject?: (declaredBaseURL: string) => void
}

export interface Catalog {
  load(credentials: CatalogCredentials, opts?: CatalogLoadOptions): Promise<AtomCodeModel[]>
  clear(): void
}

/**
 * 按账号缓存的模型目录：链路 `status-v2` → 套餐档位 → `models-v2?plan_type=`；
 * 缓存键为 `uid ?? access`，并发加载共用同一个 inflight Promise。
 */
export function createCatalog({
  base = CODING_PLAN_API_URL,
  clientVersion = DEFAULT_CLIENT_VERSION,
  ttlMs = MODELS_TTL_MS,
  timeoutMs = 20_000,
  output = DEFAULT_OUTPUT,
  onReject,
}: CatalogOptions = {}): Catalog {
  const cache = new Map<string, { at: number; models: AtomCodeModel[] }>()
  const inflight = new Map<string, Promise<AtomCodeModel[]>>()

  async function load(credentials: CatalogCredentials, opts: CatalogLoadOptions = {}): Promise<AtomCodeModel[]> {
    const access = String(credentials?.accessToken ?? credentials?.access ?? "").trim()
    if (!access) return []
    const key = String(credentials?.uid ?? "").trim() || access
    const hit = cache.get(key)
    if (opts.force !== true && hit !== undefined && Date.now() - hit.at < ttlMs) return hit.models
    const pending = inflight.get(key)
    if (pending !== undefined) return pending

    const version = opts.clientVersion ?? clientVersion
    const outputOverride = opts.output ?? output
    const p = (async () => {
      const status = await fetchStatus(base, access, { clientVersion: version, timeoutMs })
      const tier = planTier(planOf(status)?.plan_name)
      const rows = await fetchModels(base, access, tier, { clientVersion: version, timeoutMs })
      const models = rows
        .map((row) => normalizeModel(row, { output: outputOverride, onReject }))
        .filter((model): model is AtomCodeModel => model !== null)
      if (models.length > 0) cache.set(key, { at: Date.now(), models })
      return models
    })().finally(() => inflight.delete(key))

    inflight.set(key, p)
    return p
  }

  return {
    load,
    clear() {
      cache.clear()
      inflight.clear()
    },
  }
}

/* ------------------------------------------------------------ 额度换算 */

export interface QuotaWindow {
  /** 展示名，如「5 小时窗口」。 */
  name: string
  hours: number
  /** 已用百分比（可能 >100）。 */
  used: number
  /** 窗口时长（秒）。 */
  span: number
  callsUsed: number
  callLimit: number
  /** 主窗口剩余量：callLimit - callsUsed。 */
  remaining: number
  total: number
  resetSecs?: number
  resetsAt?: string
}

export interface AtomCodeQuota {
  plan: string
  planType: string
  until: string
  windows: QuotaWindow[]
  main: QuotaWindow | null
  remaining: number
  total: number
  at: number
}

function pctOf(used: number | undefined, limit: number | undefined): number | undefined {
  if (!limit) return undefined
  return ((used ?? 0) / limit) * 100
}

/**
 * 把 `status-v2` 响应换算为额度视图：
 *   - `windows` 保留全部 `rate_limit_windows`（无窗口行时回退 `current_usage`）；
 *   - `main` 取第一个窗口，供账号卡片展示「已用 / 总量」；
 *   - `remaining = call_limit - calls_used`，`total = call_limit`。
 */
export function quotaFromStatus(status: any, now = Date.now()): AtomCodeQuota {
  const plan = planOf(status) ?? {}
  const usage = status?.current_usage ?? {}
  const windows: QuotaWindow[] = []

  const rawWindows: Record<string, any>[] = Array.isArray(status?.rate_limit_windows)
    ? status.rate_limit_windows.filter((w: unknown) => w !== null && typeof w === "object")
    : []
  for (const raw of rawWindows) {
    const limit = num(raw.call_limit)
    const span = num(raw.window_size_seconds) ?? (num(raw.window_hours) ?? 5) * 3600
    const hours = num(raw.window_hours) ?? Math.round(span / 3600)
    const callsUsed = num(raw.calls_used) ?? 0
    const used = num(raw.usage_percent) ?? num(usage.usage_percent) ?? pctOf(callsUsed, limit) ?? 0
    const window: QuotaWindow = {
      name: `${hours} 小时窗口`,
      hours,
      used,
      span,
      callsUsed,
      callLimit: limit ?? 0,
      remaining: limit !== undefined ? limit - callsUsed : 0,
      total: limit ?? 0,
    }
    const resetSecs = num(raw.seconds_until_reset)
    if (resetSecs !== undefined) window.resetSecs = resetSecs
    else if (raw.reset_at || usage.reset_at) window.resetsAt = String(raw.reset_at || usage.reset_at)
    windows.push(window)
  }
  if (windows.length === 0 && (num(usage.usage_percent) !== undefined || num(usage.window_token_limit) !== undefined)) {
    const hours = num(usage.window_hours) ?? 5
    const window: QuotaWindow = {
      name: `${hours} 小时窗口`,
      hours,
      used: num(usage.usage_percent) ?? 0,
      span: hours * 3600,
      callsUsed: 0,
      callLimit: 0,
      remaining: 0,
      total: 0,
    }
    const resetSecs = num(usage.seconds_until_reset)
    if (resetSecs !== undefined) window.resetSecs = resetSecs
    else if (usage.reset_at) window.resetsAt = String(usage.reset_at)
    windows.push(window)
  }

  const main = windows[0] ?? null
  return {
    plan: typeof plan.plan_name === "string" && plan.plan_name ? plan.plan_name : "未领取套餐",
    planType: typeof plan.plan_type === "string" ? plan.plan_type : "",
    until: typeof plan.expires_at === "string" ? plan.expires_at : "",
    windows,
    main,
    remaining: main?.remaining ?? 0,
    total: main?.total ?? 0,
    at: now,
  }
}
