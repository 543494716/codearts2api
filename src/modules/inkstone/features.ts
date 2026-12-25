/**
 * 书生·端砚业务功能：模型目录、墨点额度（5 小时/7 天窗口 + 月度免费包）、每月免费墨点领取。
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import {
  INKSTONE_API,
  INKSTONE_CONSOLE,
  INKSTONE_DECISION_MODEL,
  INKSTONE_PATH,
  INKSTONE_UA,
  apiRequest,
  consoleRequest,
  inkstoneFail,
  joinUrl,
  looksLikeApiKey,
  num,
  numOrNull,
  parseBeijingMs,
  pickText,
  readJson,
  redactText,
  secretsOf,
  upstreamError,
  type InkstoneCreds,
} from "./protocol.ts"

/* ---------------------------------------------------------------- 模型目录 */

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export interface InkstoneModel {
  id: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  toolCall: boolean
  reasoning: boolean
  images: boolean
  source?: string
}

const CLIENT_FALLBACK_MODELS: readonly [string, string, number, number, boolean, boolean, boolean][] = [
  ["Auto", "Default", 1_000_000, 65_536, true, true, true],
  ["书生-S2.1-Flash", "书生-S2.1-Flash", 524_288, 131_072, true, true, true],
  ["书生-Atria-Dawn", "书生-Atria-Dawn", 512_000, 32_768, true, true, false],
  ["书生-A1.5", "书生-A1.5", 256_000, 16_384, true, true, true],
  ["Deepseek-v4.1-Flash-1017", "Deepseek-v4.1-Flash-1017", 1_000_000, 65_536, true, true, true],
  ["GLM-5.3", "GLM-5.3", 1_000_000, 131_072, true, true, false],
]

const API_FALLBACK_MODELS: readonly [string, number, boolean, boolean, boolean][] = [
  ["deepseek-v4.1-flash-1017", 1_048_576, true, true, true],
  ["glm-5.3", 1_048_576, true, true, false],
  ["kimi-k3.1-pro", 1_048_576, true, true, true],
  ["qwen3.8-27b", 262_144, true, true, true],
  ["Sage-A1.5", 524_288, true, true, true],
  ["Sage-A1.5-1124", 524_288, true, true, true],
  ["Sage-A1.5-Taiyi", 524_288, true, true, true],
  ["Sage-S2.1-Flash", 524_288, true, true, true],
  ["Atria-Dawn", 524_288, true, true, false],
]

const DEFAULT_MAX_OUTPUT = 32_768

export function decisionModel(): InkstoneModel {
  return {
    id: INKSTONE_DECISION_MODEL,
    name: "Intern Decision 4B · SystemOne",
    contextWindow: 32_768,
    maxOutputTokens: 4096,
    toolCall: false,
    reasoning: false,
    images: false,
    source: "builtin",
  }
}

export function clientFallbackModels(): InkstoneModel[] {
  return [
    ...CLIENT_FALLBACK_MODELS.map(([id, name, contextWindow, maxOutputTokens, toolCall, reasoning, images]) => ({
      id,
      name,
      contextWindow,
      maxOutputTokens,
      toolCall,
      reasoning,
      images,
    })),
    decisionModel(),
  ]
}

export function apiFallbackModels(): InkstoneModel[] {
  return [
    ...API_FALLBACK_MODELS.map(([id, contextWindow, reasoning, toolCall, images]) => ({
      id,
      name: id,
      contextWindow,
      maxOutputTokens: DEFAULT_MAX_OUTPUT,
      toolCall,
      reasoning,
      images,
    })),
    decisionModel(),
  ]
}

export function outputCap(model: string): number {
  if (model === INKSTONE_DECISION_MODEL) return 4096
  for (const row of [...clientFallbackModels(), ...apiFallbackModels()]) {
    if (row.id === model && row.maxOutputTokens > 0) return row.maxOutputTokens
  }
  return DEFAULT_MAX_OUTPUT
}

function isDecisionLike(id: string): boolean {
  const lower = id.toLowerCase()
  if (lower.startsWith("jev-") || lower.startsWith("intern-decision")) return true
  for (const prefix of ["systemone", "system-one", "system_one", "system one"]) {
    if (lower.startsWith(prefix)) {
      const rest = lower.slice(prefix.length)
      if (rest === "" || rest.startsWith("-") || rest.startsWith("_") || rest.startsWith(" ")) return true
    }
  }
  return false
}

function arrayOf(value: unknown, keys: readonly string[]): any[] {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    for (const key of keys) {
      if (Array.isArray(record[key])) return record[key] as any[]
    }
  }
  return []
}

/** 客户端通道实时模型目录（Bearer uaa-token + id: ssoUid）。 */
export async function fetchClientModels(
  uaa: string,
  ssoUid: string,
  secrets: readonly string[] = [],
): Promise<InkstoneModel[]> {
  const response = await fetchWithTimeout(
    joinUrl(INKSTONE_CONSOLE, INKSTONE_PATH.desktopModels),
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${uaa}`,
        id: ssoUid,
        "accept-language": "zh-CN",
        accept: "application/json",
        origin: INKSTONE_CONSOLE,
        referer: `${INKSTONE_CONSOLE}/`,
        "user-agent": INKSTONE_UA,
      },
    },
    25_000,
  )
  const payload = await readJson(response)
  if (response.status < 200 || response.status >= 300) {
    if (response.status === 401) {
      throw inkstoneFail("端砚登录态（uaa-token）已过期或被拒绝，请重新登录", 401, "login_required")
    }
    throw upstreamError(response.status, payload, secrets)
  }
  const data = payload?.data ?? payload
  const rows = arrayOf(data, ["models"])
  const seen = new Set<string>()
  const models: InkstoneModel[] = []
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue
    const id = pickText(row, ["id"])
    if (id === "" || id.length > 120 || hasControlChar(id) || seen.has(id)) continue
    seen.add(id)
    const name = pickText(row, ["display_name"]) || id
    models.push({
      id,
      name,
      contextWindow: num(row.context_window),
      maxOutputTokens: num(row.max_output_tokens),
      toolCall: row.supports_tools === true,
      reasoning: row.supports_thinking === true,
      images: row.supports_png_input === true,
    })
  }
  if (models.length === 0) return []
  models.push(decisionModel())
  return models
}

async function fetchPublicModels(): Promise<any[]> {
  try {
    const response = await fetchWithTimeout(
      joinUrl(INKSTONE_CONSOLE, INKSTONE_PATH.publicModels),
      {
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": INKSTONE_UA,
          origin: INKSTONE_CONSOLE,
          referer: `${INKSTONE_CONSOLE}/`,
        },
      },
      20_000,
    )
    const payload = await readJson(response)
    if (response.status < 200 || response.status >= 300) return []
    const data = payload?.data ?? payload
    return arrayOf(data, ["models", "items", "list"])
  } catch {
    return []
  }
}

/** API Key 通道模型目录（`/v1/models` + 公开元数据合并）。 */
export async function fetchApiModels(apiKey: string): Promise<InkstoneModel[]> {
  const secrets = [apiKey]
  const response = await apiRequest("GET", "/models", apiKey, { timeoutMs: 25_000 })
  const payload = await readJson(response)
  if (response.status < 200 || response.status >= 300) {
    throw upstreamError(response.status, payload, secrets)
  }
  const live = arrayOf(payload, ["data", "models", "items", "list"])
  const publicModels = await fetchPublicModels()
  const seen = new Set<string>()
  const rows: InkstoneModel[] = []
  for (const item of live) {
    if (item === null || typeof item !== "object") continue
    const id = pickText(item, ["id", "model_id", "model"])
    if (id === "" || id.length > 256 || seen.has(id) || isDecisionLike(id)) continue
    seen.add(id)
    const meta = publicModels.find((entry) => pickText(entry, ["id", "model_id"]) === id)
    if (meta !== undefined) {
      rows.push({
        id,
        name: pickText(meta, ["display_name", "display_name_en", "name"]) || id,
        contextWindow: numOrNull(meta.context_length) ?? 0,
        maxOutputTokens: DEFAULT_MAX_OUTPUT,
        toolCall: true,
        reasoning: true,
        images: Array.isArray(meta.input_types)
          ? (meta.input_types as unknown[]).some((value) => String(value).toLowerCase().includes("image"))
          : false,
      })
      continue
    }
    const boot = apiFallbackModels().find((row) => row.id === id)
    if (boot !== undefined) {
      rows.push({ ...boot })
      continue
    }
    rows.push({
      id,
      name: id,
      contextWindow: 0,
      maxOutputTokens: DEFAULT_MAX_OUTPUT,
      toolCall: true,
      reasoning: true,
      images: false,
    })
  }
  if (rows.length > 0) rows.push(decisionModel())
  return rows
}

export function apiKeyLooksValid(key: string): boolean {
  return looksLikeApiKey(key)
}

/* ---------------------------------------------------------------- 墨点额度 */

export interface InkstoneQuotaWindow {
  key: string
  label: string
  used: number
  limit: number
  remaining: number
  resetsAt: number
}

export interface InkstoneQuota {
  available: boolean
  availableCredits: number | null
  activePackageCount: number | null
  plan: string
  windows: InkstoneQuotaWindow[]
  packages: Record<string, any>[]
  note: string
}

function fmtNumber(value: number): string {
  const rounded = Math.round(value * 1000) / 1000
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")
}

function windowRow(
  key: string,
  label: string,
  used: number,
  limit: number,
  remaining: number,
  resetsAt: number,
): InkstoneQuotaWindow {
  return { key, label, used, limit, remaining, resetsAt }
}

/** 墨点额度：5 小时/7 天限速窗口 + 月度免费包。 */
export async function fetchQuota(creds: InkstoneCreds): Promise<InkstoneQuota> {
  const secrets = secretsOf(creds)
  const uaa = creds.uaaToken
  if (uaa === "") {
    return {
      available: false,
      availableCredits: null,
      activePackageCount: null,
      plan: "TokenPlan",
      windows: [],
      packages: [],
      note: "当前账号只有 API Key，未提供 uaa-token，无法查询额度与签到",
    }
  }
  const balance = await consoleRequest("GET", INKSTONE_PATH.balance, uaa, { secrets })
  const packages = await consoleRequest("GET", INKSTONE_PATH.packages, uaa, { secrets }).catch(() => null)
  const windows: InkstoneQuotaWindow[] = []
  for (const [key, label] of [
    ["5h", "5 小时窗口"],
    ["7d", "7 天窗口"],
  ] as const) {
    const item = balance?.usage_windows?.[key]
    if (item === null || typeof item !== "object") continue
    if (item.enabled === false) continue
    const limit = numOrNull(item.limit_credits) ?? 0
    const used = numOrNull(item.used_credits) ?? 0
    const remaining = numOrNull(item.remaining_credits) ?? Math.max(0, limit - used)
    if (limit <= 0 && used <= 0) continue
    const resetsAt = parseBeijingMs(item.next_recover_at)
    windows.push(windowRow(key, label, used, limit, remaining, resetsAt))
  }
  let plan = "TokenPlan"
  const packageRows = arrayOf(packages, ["packages"])
  const pkg = packageRows.find((item) => item?.status === "available") ?? packageRows[0] ?? null
  if (pkg !== null) {
    const total = num(pkg.total_credits)
    const remaining = num(pkg.remaining_credits)
    const used = Math.max(0, total - remaining)
    const resetsAt = parseBeijingMs(pkg?.current_cycle?.end_at)
    const label = pickText(pkg, ["remark"]) || "月度免费包"
    windows.push(windowRow("monthly", label, used, total, remaining, resetsAt))
    if (total > 0) plan = `TokenPlan · ${fmtNumber(total)} 墨点/月`
  }
  return {
    available: windows.length > 0,
    availableCredits: numOrNull(balance?.available_credits),
    activePackageCount: numOrNull(balance?.active_package_count),
    plan,
    windows,
    packages: packageRows,
    note: packages === null ? "墨点包读取失败，仅显示限速窗口" : "",
  }
}

/* ---------------------------------------------------------------- 每月免费墨点 */

export interface FreeGrantOutcome {
  outcome: "claimed" | "done" | "inactive" | "failed"
  message: string
  credit: number | null
}

/** 调用官方幂等接口领取每月免费墨点。 */
export async function claimFreeGrant(creds: InkstoneCreds): Promise<FreeGrantOutcome> {
  const uaa = creds.uaaToken
  if (uaa === "") {
    return {
      outcome: "failed",
      message: "签到需要 uaa-token，请重新登录或使用包含 uaa-token 的凭据",
      credit: null,
    }
  }
  const secrets = secretsOf(creds)
  try {
    const value = await consoleRequest("POST", INKSTONE_PATH.freeGrant, uaa, { body: {}, secrets })
    const received = value?.has_received === true || value?.received === true
    const nextAction = pickText(value, ["next_action"])
    const credit = numOrNull(value?.credits) ?? numOrNull(value?.amount)
    if (received) {
      return { outcome: "done", message: "本月免费墨点已领取（官方记录）", credit }
    }
    if (
      (value?.has_received === false || value?.received === false) &&
      (nextAction === "" || nextAction === "none" || nextAction === "not_eligible") &&
      (credit ?? 0) <= 0
    ) {
      return { outcome: "inactive", message: "当前没有可领取的免费墨点", credit }
    }
    return { outcome: "claimed", message: "官方已确认本月免费墨点发放", credit }
  } catch (error) {
    const message = error instanceof Error ? redactText(error.message, secrets) : String(error)
    return { outcome: "failed", message, credit: null }
  }
}

export { INKSTONE_API }
