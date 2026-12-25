/**
 * SCNet 业务功能：模型目录、额度聚合、活动券签到。
 *
 * 三块都只依赖「一份 creds」，不持有渠道状态；缓存与落盘在 index.ts。
 */
import { beijingDay } from "../parallel-kit/index.ts"
import { fail } from "../parallel-kit/http.ts"
import {
  DEVICE_COUPONS,
  FALLBACK_MODELS,
  SCNET_PATH,
  couponCode,
  errorCode,
  llmRequest,
  mgmt,
  num,
  pickText,
  readJson,
  scnetFail,
  type ScnetCreds,
} from "./protocol.ts"
import { deviceSerial, hasSession } from "./session.ts"

/* ---------------------------------------------------------------- 模型 */

export interface ScnetModel {
  id: string
  name: string
  contextLength: number
  supportsToolCall: boolean
  supportsReasoning: boolean
  supportsImages: boolean
}

function toModel(raw: any): ScnetModel | null {
  const id = pickText(raw, ["id", "model", "modelId"])
  if (id === "") return null
  const context = num(raw?.["context_length"] ?? raw?.["contextWindow"] ?? raw?.["contextLength"])
  return {
    id,
    name: pickText(raw, ["name", "label"]) || id,
    contextLength: context > 0 ? context : 128_000,
    supportsToolCall: raw?.["supportsToolCall"] !== false,
    supportsReasoning: raw?.["supportsReasoning"] !== false,
    supportsImages: raw?.["supportsImages"] === true,
  }
}

/** 拉取模型目录；空列表按失败处理（避免把空目录覆盖进缓存）。 */
export async function fetchModels(creds: ScnetCreds): Promise<ScnetModel[]> {
  if (creds.apiKey === "") throw fail("账号缺少 API Key，无法拉取模型目录", 401)
  const response = await llmRequest(creds.apiKey, "/models", { timeoutMs: 30_000 })
  const payload = await readJson(response)
  if (response.status === 401 || response.status === 403) {
    throw scnetFail("SCNet API Key 已失效，请刷新账号", 401, "login_required")
  }
  if (!response.ok) throw scnetFail(`SCNet 模型目录 HTTP ${response.status}`, 502, "upstream_error")
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  const models = list.map(toModel).filter((item): item is ScnetModel => item !== null)
  if (models.length === 0) throw scnetFail("SCNet 模型目录为空", 502, "upstream_error")
  return models
}

/** 内置兜底目录（首次启动还没拉到远端时用）。 */
export function fallbackModels(): ScnetModel[] {
  return FALLBACK_MODELS.map((item) => ({
    id: item.id,
    name: item.name,
    contextLength: 128_000,
    supportsToolCall: true,
    supportsReasoning: true,
    supportsImages: false,
  }))
}

/* ---------------------------------------------------------------- 额度 */

export interface QuotaPlan {
  model: string
  balance: number
  limit: number
  plans: number
  /** 该模型所有套餐里最晚的到期时间（ms）；0 表示无到期时间。 */
  expiresAt: number
}

/** `YYYY-MM-DD[T ]HH:MM:SS[.fff][Z|±HH:MM]` → epoch ms；无时区后缀按北京时间。 */
export function parseIsoMs(text: string): number {
  const trimmed = text.trim()
  if (trimmed.length < 19) return 0
  if (trimmed[4] !== "-" || trimmed[7] !== "-" || trimmed[13] !== ":" || trimmed[16] !== ":") return 0
  if (trimmed[10] !== "T" && trimmed[10] !== " ") return 0
  const digits = (from: number, to: number): number => {
    const part = trimmed.slice(from, to)
    return /^\d+$/.test(part) ? Number(part) : NaN
  }
  const year = digits(0, 4)
  const month = digits(5, 7)
  const day = digits(8, 10)
  const hour = digits(11, 13)
  const minute = digits(14, 16)
  const second = digits(17, 19)
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return 0
  if (month < 1 || month > 12 || day < 1 || day > 31) return 0
  if (!Number.isFinite(hour) || hour > 23 || !Number.isFinite(minute) || minute > 59) return 0
  if (!Number.isFinite(second) || second > 60) return 0

  // 时区后缀：Z=UTC；±HH(:MM) 按偏移；缺省 UTC+8。
  let offsetSec = 8 * 3600
  const rest = trimmed.slice(19).replace(/^[.\d]+/, "")
  if (rest === "Z" || rest === "z") offsetSec = 0
  else if (rest.startsWith("+") || rest.startsWith("-")) {
    const body = rest.slice(1)
    const parts = body.includes(":") ? body.split(":") : [body.slice(0, 2), body.slice(2, 4)]
    const oh = Number(parts[0] ?? "")
    const om = Number(parts[1] ?? "0")
    if (!Number.isFinite(oh) || !Number.isFinite(om)) return 0
    offsetSec = (oh * 3600 + om * 60) * (rest.startsWith("-") ? -1 : 1)
  } else if (rest !== "") return 0

  const utc = Date.UTC(year, month - 1, day, hour, minute, second) / 1000 - offsetSec
  return Number.isFinite(utc) ? utc * 1000 : 0
}

/** 套餐到期时间（ms）：兼容 `expireTime` / `endTime` / `validEndTime` 的数值与 ISO 字符串。 */
export function planExpiry(raw: any): number {
  for (const key of ["expireTime", "endTime", "validEndTime"]) {
    const value = raw?.[key]
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      // 秒级时间戳 ~1e9，毫秒级 ~1e12
      return value < 100_000_000_000 ? value * 1000 : value
    }
    if (typeof value === "string" && value.trim() !== "") {
      const text = value.trim()
      if (/^\d+$/.test(text)) {
        const parsed = Number(text)
        return parsed < 100_000_000_000 ? parsed * 1000 : parsed
      }
      const iso = parseIsoMs(text)
      if (iso > 0) return iso
    }
  }
  return 0
}

/** 单个套餐 → (剩余, 总量)；总量优先取 `purchaseCount`，缺失时退回剩余量。 */
function planAmounts(raw: any): { balance: number; limit: number } {
  const balance = num(raw?.["balance"])
  const purchased = num(raw?.["purchaseCount"])
  const limit = purchased > 0 ? purchased : balance
  return { balance, limit: Math.max(limit, balance) }
}

/** 套餐是否有效：`status=disable` 剔除；其余再看到期时间，过期剔除（余额 0 要保留）。 */
function planEnabled(raw: any, now: number): boolean {
  const status = typeof raw?.["status"] === "string" ? raw["status"].toLowerCase() : String(raw?.["status"] ?? "")
  if (status === "disable") return false
  const expiry = planExpiry(raw)
  return expiry === 0 || expiry > now
}

/** 同模型多套餐叠加：剩余与总量各自求和，到期时间取最晚。 */
export function mergePlans(list: readonly any[], now = Date.now()): QuotaPlan[] {
  const out: QuotaPlan[] = []
  for (const raw of list) {
    const model = pickText(raw, ["resourceId", "model", "modelId"])
    if (model === "" || !planEnabled(raw, now)) continue
    const { balance, limit } = planAmounts(raw)
    if (limit <= 0) continue
    const expiry = planExpiry(raw)
    const existing = out.find((item) => item.model === model)
    if (existing === undefined) {
      out.push({ model, balance, limit, plans: 1, expiresAt: expiry })
    } else {
      existing.balance += balance
      existing.limit += limit
      existing.plans += 1
      existing.expiresAt = Math.max(existing.expiresAt, expiry)
    }
  }
  return out
}

export interface ScnetQuota {
  available: boolean
  note?: string
  totalLeft: number
  totalLimit: number
  plans: QuotaPlan[]
}

/** 按模型聚合额度；纯 API Key 账号没有管理面会话，返回 `available: false`。 */
export async function fetchQuota(creds: ScnetCreds): Promise<ScnetQuota> {
  if (!hasSession(creds)) {
    return {
      available: false,
      note: "API Key 账号无管理面会话，额度请在超算互联网控制台查看",
      totalLeft: 0,
      totalLimit: 0,
      plans: [],
    }
  }
  if (creds.accountId === "") {
    return { available: false, note: "账号缺少 accountId，无法查询额度", totalLeft: 0, totalLimit: 0, plans: [] }
  }
  const data = await mgmt(creds, "POST", SCNET_PATH.statistics, { accountId: creds.accountId })
  const plans = mergePlans(Array.isArray(data?.list) ? data.list : [])
  const totalLeft = plans.reduce((sum, item) => sum + item.balance, 0)
  const totalLimit = plans.reduce((sum, item) => sum + item.limit, 0)
  // 4.3.0 起上游直接给官方合计 totalBalance，优先采用。
  const official = num(data?.totalBalance)
  return { available: true, totalLeft: official > 0 ? official : totalLeft, totalLimit, plans }
}

/* ---------------------------------------------------------------- 活动券 */

export interface CheckinOutcome {
  claimed: string[]
  skipped: string[]
  failed: string[]
  serialUsed: boolean
}

function listActivityCodes(list: any): { code: string; name: string }[] {
  const records = Array.isArray(list?.records) ? list.records : []
  const out: { code: string; name: string }[] = []
  for (const record of records) {
    // 券接口的 activityCode 实际是列表里的 marketActivityId（桌面端同口径）。
    const code = pickText(record, ["marketActivityId"]) || pickText(record, ["activityCode"])
    if (code === "") continue
    out.push({ code, name: pickText(record, ["activityName"]) || code })
  }
  return out
}

const ACTIVITY_QUERY = {
  activityName: "",
  activityType: "clientActivity",
  createBy: "",
  endTime: "",
  page: 1,
  size: 20,
  startTime: "",
  status: "enable",
  timeType: "activityTime",
} as const

/** 上游「已领过 / 重复领取」类错误（含中文与 MARKET030037）。 */
function alreadyClaimed(message: string): boolean {
  return (
    message.includes("已") ||
    message.includes("重复") ||
    message.includes("试用") ||
    message.includes("MARKET030037") ||
    message.toLowerCase().includes("already") ||
    message.toLowerCase().includes("redeemed")
  )
}

export async function fetchActivities(creds: ScnetCreds): Promise<{ code: string; name: string }[]> {
  const list = await mgmt(creds, "POST", SCNET_PATH.activityList, ACTIVITY_QUERY).catch(() => null)
  return listActivityCodes(list)
}

/**
 * 签到（与桌面端登录后自动领取同一流程）：
 * 1) 拉启用中的 clientActivity 逐个 claim-and-redeem；
 * 2) 设备序列号活动券，每设备每账号只领一次。
 */
export async function runCheckin(creds: ScnetCreds): Promise<CheckinOutcome> {
  const claimed: string[] = []
  const skipped: string[] = []
  const failed: string[] = []

  for (const activity of await fetchActivities(creds)) {
    try {
      await mgmt(creds, "POST", SCNET_PATH.activityClaim, { activityCode: activity.code })
      claimed.push(activity.code)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (alreadyClaimed(message)) skipped.push(activity.code)
      else failed.push(`${activity.code}: ${message}`)
    }
  }

  const serial = deviceSerial(creds)
  const serialUsed = serial !== ""
  if (serialUsed) {
    const encrypted = couponCode(serial)
    for (const coupon of DEVICE_COUPONS) {
      if (creds.redeemed[coupon.code] === true) {
        skipped.push(coupon.code)
        continue
      }
      const couponCodeValue = coupon.encrypted ? encrypted : ""
      try {
        await mgmt(creds, "POST", SCNET_PATH.couponRedeem, {
          activityCode: coupon.code,
          couponCode: couponCodeValue,
        })
        creds.redeemed[coupon.code] = true
        claimed.push(coupon.code)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (alreadyClaimed(message)) {
          creds.redeemed[coupon.code] = true
          skipped.push(coupon.code)
        } else if (message.includes("1001")) {
          // 1001 = 服务端活动不可用（当前设备券即如此）：不标记已领，留待日后重试。
          skipped.push(`${coupon.code}(服务端1001)`)
        } else {
          failed.push(`${coupon.code}: ${message}`)
        }
      }
    }
  }

  return { claimed, skipped, failed, serialUsed }
}

/** 签到结果 → 单行摘要（写账号状态与签到日志用）。 */
export function checkinMessage(outcome: CheckinOutcome): { state: "done" | "skipped" | "error"; message: string } {
  if (outcome.claimed.length > 0) {
    return { state: "done", message: `已领取活动券：${outcome.claimed.join("、")}` }
  }
  if (outcome.failed.length > 0) {
    return { state: "error", message: `活动券领取失败：${outcome.failed.join("、")}` }
  }
  if (outcome.skipped.length > 0) {
    return { state: "skipped", message: `今日活动券已领取或无待领取项（${outcome.skipped.join("、")}）` }
  }
  return { state: "skipped", message: "今日没有可领取的活动券" }
}

/* ---------------------------------------------------------------- 自动签到 */

/** 纯 API Key 账号没有管理面会话，签到直接跳过（如实记录）。 */
export function checkinUnsupported(creds: ScnetCreds): string {
  return hasSession(creds) ? "" : "API Key 账号无管理面会话，无法签到（请在超算互联网控制台操作）"
}

/** 今天（北京时间）是否已签到过。 */
export function checkedInToday(creds: ScnetCreds): boolean {
  return creds.lastCheckinDay === beijingDay()
}

export function markCheckedIn(creds: ScnetCreds): void {
  creds.lastCheckinDay = beijingDay()
}

export { errorCode }
