/**
 * PhanthyWork 业务功能：模型目录、积分钱包/套餐额度、每日登录签到与伴随上报。
 */
import {
  APP_VERSION,
  DAILY_LOGIN_CLAIM_PATH,
  MODELS_PATH,
  REWARDS_PATH,
  RESPONSE_FEEDBACK_PATH,
  SUBSCRIPTION_PATH,
  TASK_QUALITY_PATH,
  USAGE_REQUESTS_PATH,
  WALLET_PATH,
  dataFetch,
  desktopHeaders,
  formatPoints,
  iso8601Ms,
  pickMs,
  pickNum,
  pickStr,
  postJson,
  redactSecrets,
  signedFetch,
  type PhanthyCreds,
} from "./protocol.ts"
import { companionOwnerKey, ensureAccessToken } from "./session.ts"
import { fail } from "../parallel-kit/http.ts"

export interface PhanthyModel {
  id: string
  name: string
  description: string
  protocol: "anthropic" | "responses" | "chat"
  limits?: any
  modalities?: any
  context_window?: any
  max_tokens?: any
  pricing?: any
  tags?: any
}

export interface PhanthyQuota {
  available: boolean
  availablePoints: number | null
  totalPoints: number | null
  plan: string
  until: number | null
  planLeft: number | null
  bonusLeft: number | null
  credits: Record<string, any>[]
  sources: Record<string, any>[]
  windows: Record<string, any>[]
  subscription: Record<string, any>
  note: string
}

function protocolFor(id: string): PhanthyModel["protocol"] {
  const lower = id.toLowerCase()
  if (
    lower.includes("claude") ||
    lower.includes("phana") ||
    lower.includes("phanthy-pro") ||
    lower.includes("phanthy-ultra")
  ) {
    return "anthropic"
  }
  if (lower.includes("gpt") || lower.includes("phano") || lower.includes("o1") || lower.includes("o3"))
    return "responses"
  return "chat"
}

export async function fetchModels(creds: PhanthyCreds): Promise<PhanthyModel[]> {
  const token = await ensureAccessToken(creds)
  const response = await dataFetch(creds, token, MODELS_PATH)
  if (response.status < 200 || response.status >= 300) throw fail(errorOf(response.body), response.status)
  const raw = response.body
  const items = Array.isArray(raw?.models)
    ? raw.models
    : Array.isArray(raw?.data)
      ? raw.data
      : Array.isArray(raw)
        ? raw
        : []
  const out: PhanthyModel[] = []
  for (const item of items) {
    const id = pickStr(item, ["id", "model", "model_id", "slug"])
    if (id === "") continue
    const name = pickStr(item, ["name", "display_name", "label"]) || id
    const model: PhanthyModel = {
      id,
      name,
      description: pickStr(item, ["description", "desc"]),
      protocol: protocolFor(id),
    }
    for (const key of ["limits", "modalities", "context_window", "max_tokens", "pricing", "tags"]) {
      if (item?.[key] !== undefined && item?.[key] !== null) (model as any)[key] = item[key]
    }
    out.push(model)
  }
  return out
}

function errorOf(body: any): string {
  return redactSecrets(
    pickStr(body, ["message", "detail", "error_description", "msg"]) ||
      pickStr(body?.error, ["message", "detail"]) ||
      `HTTP 异常`,
    [],
  )
}

function percentOf(remaining: number | null, total: number | null): number | null {
  if (remaining === null || total === null || total <= 0) return null
  return Math.min(100, Math.max(0, (remaining / total) * 100))
}

function beijingDatetime(ms: number): string {
  const text = new Date(ms + 8 * 3600_000).toISOString()
  return `${text.slice(0, 10)} ${text.slice(11, 16)}`
}

function sourcePack(purse: any, key: string, label: string, plan: string): Record<string, any> | null {
  const node = purse?.sourceSummaries?.[key]
  if (node === null || typeof node !== "object") return null
  const remain = pickNum(node, ["remainingPoints", "remaining", "remain"])
  const total = pickNum(node, ["totalPoints", "total"])
  const used = pickNum(node, ["usedPoints", "used"])
  if ((remain ?? 0) <= 0 && (total ?? 0) <= 0 && (used ?? 0) <= 0) return null
  const expiry = pickMs(node, ["expiresAt", "latestExpiresAt", "expireAt"])
  const pack: Record<string, any> = {
    name: key === "subscription" && plan !== "" ? plan : label,
    remain,
    total,
    used,
    unit: "积分",
    remainingPercent: percentOf(remain, total),
    expireAt: expiry ?? 0,
  }
  if (key === "subscription") {
    pack["rolling"] = true
    pack["resetAt"] = expiry ?? 0
  }
  return pack
}

function campaignPoolPacks(purse: any): Record<string, any>[] {
  const pools = purse?.campaignPools
  if (!Array.isArray(pools)) return []
  const packs: Record<string, any>[] = []
  for (const pool of pools) {
    const remain = pickNum(pool, ["remainingPoints", "remaining", "remain"])
    const total = pickNum(pool, ["totalPoints", "total"])
    const used = pickNum(pool, ["usedPoints", "used"])
    if ((remain ?? 0) <= 0 && (total ?? 0) <= 0 && (used ?? 0) <= 0) continue
    packs.push({
      name: pickStr(pool, ["name", "title"]) || "每日登录积分",
      remain,
      total,
      used,
      unit: "积分",
      remainingPercent: percentOf(remain, total),
      expireAt: pickMs(pool, ["expiresAt", "expireAt", "expires_at"]) ?? 0,
    })
  }
  return packs
}

function sourceSummaryTotals(purse: any): [number | null, number | null] {
  const summaries = purse?.sourceSummaries
  if (summaries === null || typeof summaries !== "object" || Array.isArray(summaries)) return [null, null]
  let remaining = 0
  let total = 0
  let hasRemaining = false
  let hasTotal = false
  for (const node of Object.values(summaries)) {
    if (node === null || typeof node !== "object") continue
    const remain = pickNum(node, ["remainingPoints", "remaining", "remain"])
    const totalPart = pickNum(node, ["totalPoints", "total"])
    if (remain !== null) {
      remaining += Math.max(0, remain)
      hasRemaining = true
    }
    if (totalPart !== null) {
      total += Math.max(0, totalPart)
      hasTotal = true
    }
  }
  return [hasRemaining ? remaining : null, hasTotal ? total : null]
}

function sourceAvailableTotal(purse: any): number | null {
  const map = purse?.availableBySource
  if (map && typeof map === "object" && !Array.isArray(map)) {
    let sum = 0
    let hasValue = false
    for (const value of Object.values(map)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        sum += Math.max(0, value)
        hasValue = true
      }
    }
    if (hasValue && sum > 0) return sum
  }
  const [remaining] = sourceSummaryTotals(purse)
  const reserved = Math.max(0, pickNum(purse, ["reservedPoints", "reserved_points", "reserved"]) ?? 0)
  return remaining === null ? null : Math.max(0, remaining - reserved)
}

function combinedBalance(wallet: number | null, fallback: number | null): number | null {
  if (wallet !== null && wallet > 0) return wallet
  if (fallback !== null && fallback > 0) return fallback
  return wallet ?? fallback
}

export async function fetchQuota(creds: PhanthyCreds): Promise<PhanthyQuota> {
  const token = await ensureAccessToken(creds)
  const errors: string[] = []
  const [walletRes, summaryRes] = await Promise.all([
    dataFetch(creds, token, WALLET_PATH, "?limit=5").catch((error: unknown) => ({
      status: 0,
      body: { message: String(error) },
    })),
    dataFetch(creds, token, SUBSCRIPTION_PATH).catch((error: unknown) => ({
      status: 0,
      body: { message: String(error) },
    })),
  ])
  if (walletRes.status < 200 || walletRes.status >= 300) errors.push(`积分钱包读取失败（HTTP ${walletRes.status}）`)
  if (summaryRes.status < 200 || summaryRes.status >= 300) errors.push(`套餐信息读取失败（HTTP ${summaryRes.status}）`)
  const wallet = walletRes.status >= 200 && walletRes.status < 300 ? walletRes.body : {}
  const summary = summaryRes.status >= 200 && summaryRes.status < 300 ? summaryRes.body : {}
  const purse = wallet?.wallet && typeof wallet.wallet === "object" ? wallet.wallet : wallet
  const walletAvailable = pickNum(purse, [
    "availablePoints",
    "available_points",
    "available",
    "balancePoints",
    "balance",
  ])
  const walletTotal = pickNum(purse, ["totalPoints", "total_points", "total"])
  const reserved = pickNum(purse, ["reservedPoints", "reserved_points", "reserved"]) ?? 0
  const expiring = pickNum(purse, ["expiringWithin30Days", "expiring_within_30_days", "expiring"])
  const expiry = pickMs(purse, ["nextExpiry", "next_expiry", "expiresAt", "expires_at"])
  const plan =
    pickStr(summary?.plan, ["name", "display_name", "displayName"]) ||
    pickStr(summary, ["plan", "plan_name", "planName"])
  const until =
    pickMs(summary?.plan, ["expires_at", "expiresAt", "until"]) ?? pickMs(summary, ["expires_at", "expiresAt", "until"])
  const planLeft = pickNum(purse?.sourceSummaries?.subscription, ["remainingPoints", "remaining", "remain"])
  const planTotal = pickNum(purse?.sourceSummaries?.subscription, ["totalPoints", "total"])
  const bonusLeft = pickNum(purse?.sourceSummaries?.campaign, ["remainingPoints", "remaining", "remain"])
  const [, sourceTotal] = sourceSummaryTotals(purse)
  const available = combinedBalance(walletAvailable, sourceAvailableTotal(purse))
  const total = combinedBalance(walletTotal, sourceTotal)
  const sources: Record<string, any>[] = []
  if (available !== null) {
    sources.push({
      id: "account",
      label: "积分余额",
      provider: "phanthy",
      unit: "积分",
      remaining: available,
      total,
      remainingPercent: percentOf(available, total),
      used: total === null ? null : Math.max(0, total - available),
      expiresAt: expiry ?? 0,
    })
  }
  if (planLeft !== null && (planLeft > 0 || (planTotal ?? 0) > 0)) {
    sources.push({
      id: "subscription",
      label: "套餐积分",
      provider: "phanthy",
      unit: "积分",
      remaining: planLeft,
      total: planTotal,
      remainingPercent: percentOf(planLeft, planTotal),
      used: planTotal === null ? null : Math.max(0, planTotal - planLeft),
      resetsAt: until ?? 0,
      expiresAt: until ?? 0,
    })
  }
  const windows: Record<string, any>[] = []
  if (available !== null) {
    const used = total === null ? null : Math.max(0, total - available)
    const main: Record<string, any> = {
      name: "积分",
      label: "积分",
      key: "points",
      unit: "积分",
      amount: used,
      used,
      remaining: available,
      display:
        total !== null && total > 0
          ? `${formatPoints(available)} / ${formatPoints(total)} 积分`
          : `${formatPoints(available)} 积分`,
    }
    if (total !== null) {
      main["limit"] = total
      main["total"] = total
    }
    windows.push(main)
  }
  const creditPacks: Record<string, any>[] = []
  for (const [key, label] of [
    ["subscription", "体验版套餐"],
    ["campaign", "每日登录奖励"],
    ["referral", "推荐奖励"],
    ["compensation", "补偿积分"],
    ["refund", "退款积分"],
    ["adjustment", "调整积分"],
    ["carryover", "结转积分"],
    ["migration", "迁移积分"],
  ] as const) {
    if (key === "campaign") {
      const pools = campaignPoolPacks(purse)
      if (pools.length > 0) {
        creditPacks.push(...pools)
        continue
      }
    }
    const pack = sourcePack(purse, key, label, plan)
    if (pack !== null) creditPacks.push(pack)
  }
  if (creditPacks.length === 0 && expiring !== null && expiry !== null && expiring > 0) {
    creditPacks.push({
      name: "30 天内到期积分",
      remain: expiring,
      total: expiring,
      unit: "积分",
      expireAt: expiry,
    })
  }
  const subscription: Record<string, any> = {
    planName: plan || null,
    status: "active",
    state: "active",
    until,
    expireAt: until,
    reserved,
  }
  if (planLeft !== null) subscription["remainQuota"] = planLeft
  if (planTotal !== null) subscription["totalQuota"] = planTotal
  if (until !== null) subscription["resetDate"] = beijingDatetime(until)
  return {
    available: errors.length === 0 || available !== null,
    availablePoints: available,
    totalPoints: total,
    plan,
    until,
    planLeft,
    bonusLeft,
    credits: creditPacks,
    sources,
    windows,
    subscription,
    note: errors.join("；"),
  }
}

/* ---------------------------------------------------------------- 每日签到 */

function dayKeyOf(ms: number, offsetMinutes = 480): string {
  return new Date(ms + offsetMinutes * 60_000).toISOString().slice(0, 10)
}

function dayKey(offsetMinutes = 480): string {
  return dayKeyOf(Date.now(), offsetMinutes)
}

/** 日期统一成 `YYYY-MM-DD`：上游可能给 `2026/12/29`、`2026.12.29` 或带时分秒的时间串。 */
function normalizeDay(value: string): string {
  const text = value.trim().replace(/[/.]/g, "-")
  return text.length > 10 ? text.slice(0, 10) : text
}

function serverDay(rewards: any): string {
  const raw =
    pickStr(rewards?.daily, ["server_date", "serverDate", "date"]) ||
    pickStr(rewards, ["server_date", "serverDate", "today"])
  return normalizeDay(raw) !== "" ? normalizeDay(raw) : dayKey(480)
}

const BILL_KEYS = ["bills", "rewards", "items", "list", "records", "entries", "history"]
const BILL_CONTAINERS = ["data", "result", "page", "payload", "pagination"]

function billList(node: any, depth = 0): any[] | null {
  if (node === null || typeof node !== "object" || Array.isArray(node) || depth > 2) return null
  for (const key of BILL_KEYS) {
    if (Array.isArray(node[key])) return node[key]
  }
  for (const key of BILL_CONTAINERS) {
    const nested = billList(node[key], depth + 1)
    if (nested !== null) return nested
  }
  return null
}

/**
 * 账单明细可能直接在顶层（`bills` / `rewards` / `items` / `list`），也可能被包一层
 * （`data.items` / `result.records` 之类）。旧实现只看顶层，一旦上游改成嵌套结构，
 * 「今日是否已到账」就永远判为未签，于是每分钟重复提交签到并被上游幂等重放成「签到成功」。
 */
function bills(rewards: any): any[] {
  const list = billList(rewards) ?? []
  return list.filter((item) => item !== null && typeof item === "object")
}

function billEvent(bill: any): string {
  return pickStr(bill, ["event_name", "eventName", "event", "type", "reason", "source"])
    .toLowerCase()
    .replaceAll("-", "_")
    .replaceAll(" ", "_")
}

function billDay(bill: any): string {
  const time = pickStr(bill, ["created_at", "createdAt", "time", "granted_at", "grantedAt", "date"])
  if (time === "") return ""
  // 个别账单时间给的是毫秒/秒时间戳字符串。
  if (/^\d{9,}$/.test(time)) {
    const raw = Number(time)
    return dayKeyOf(time.length >= 13 ? raw : raw * 1000)
  }
  return normalizeDay(time)
}

function billPoints(bill: any): number {
  return pickNum(bill, ["points", "amount", "delta", "credit", "value"]) ?? 0
}

function billId(bill: any): string {
  return pickStr(bill, ["id", "bill_id", "billId", "bill_no", "billNo"])
}

function isDailyLoginBill(bill: any): boolean {
  const event = billEvent(bill)
  return event.includes("daily_login") || event.includes("dailylogin")
}

const GRANTED_STATUSES = new Set([
  "granted_today",
  "granted",
  "already_granted",
  "already_granted_today",
  "claimed",
  "claimed_today",
  "done",
  "completed",
  "received",
])

function granted(rewards: any, day: string): boolean {
  const status = pickStr(rewards?.daily, ["status", "state", "claim_status", "claimStatus"])
    .toLowerCase()
    .replaceAll("-", "_")
    .replaceAll(" ", "_")
  if (GRANTED_STATUSES.has(status)) return true
  for (const flag of ["granted", "claimed", "received", "done"]) {
    if (rewards?.daily?.[flag] === true) return true
  }
  return bills(rewards).some((bill) => isDailyLoginBill(bill) && billDay(bill) === day)
}

function diffPoints(before: any, after: any, day: string): number {
  if (after === null || typeof after !== "object") return 0
  const known = new Set(
    bills(before)
      .map(billId)
      .filter((id) => id !== ""),
  )
  return bills(after)
    .filter((bill) => billDay(bill) === day)
    .filter(isDailyLoginBill)
    .filter((bill) => !known.has(billId(bill)))
    .reduce((sum, bill) => sum + billPoints(bill), 0)
}

/** 领取接口明确回「今天已领过」的错误码时，视为今日已到账而不是成功。 */
function alreadyClaimedError(body: any): boolean {
  const code = pickStr(body, ["code", "error_code", "errorCode"]) || pickStr(body?.error, ["code", "type"])
  const text = `${code} ${pickStr(body, ["message", "msg"])} ${pickStr(body?.error, ["message"])}`.toLowerCase()
  return text.includes("already") || text.includes("duplicate") || text.includes("已领")
}

export interface CheckinOutcome {
  outcome: "claimed" | "done" | "failed"
  credit: number | null
  streak: number
  serverDate: string
  message: string
}

function checkinResult(outcome: string, credit: number, rewards: any, day: string, message: string): CheckinOutcome {
  return {
    outcome: outcome as CheckinOutcome["outcome"],
    credit: credit > 0 ? credit : null,
    streak: Math.floor(
      pickNum(rewards?.daily, ["streak", "streak_days", "streakDays"]) ?? pickNum(rewards, ["streak"]) ?? 0,
    ),
    serverDate: day,
    message,
  }
}

export async function checkinInfo(creds: PhanthyCreds): Promise<Record<string, any>> {
  const token = await ensureAccessToken(creds)
  try {
    await prepareCheckin(creds, token)
  } catch (error) {
    return { available: false, message: String(error) }
  }
  const installation = creds.device.installationId ?? ""
  const idempotency = `status:${installation}:${dayKey(480)}`
  const queryResponse = await signedFetch(
    creds,
    token,
    "GET",
    `${REWARDS_PATH}?type=daily_login`,
    undefined,
    idempotency,
    15_000,
  )
  if (queryResponse.status < 200 || queryResponse.status >= 300) {
    return { available: false, message: errorOf(queryResponse.body) }
  }
  const day = serverDay(queryResponse.body)
  return {
    available: true,
    claimed: granted(queryResponse.body, day),
    streak: checkinResult("done", 0, queryResponse.body, day, "").streak,
    serverDate: day,
  }
}

export async function claimCheckin(creds: PhanthyCreds): Promise<CheckinOutcome> {
  const token = await ensureAccessToken(creds)
  await prepareCheckin(creds, token)
  const installation = creds.device.installationId ?? ""
  const statusIdem = `status:${installation}:${dayKey(480)}`
  const beforeRes = await signedFetch(
    creds,
    token,
    "GET",
    `${REWARDS_PATH}?type=daily_login`,
    undefined,
    statusIdem,
    15_000,
  )
  if (beforeRes.status < 200 || beforeRes.status >= 300) {
    throw fail(errorOf(beforeRes.body), beforeRes.status)
  }
  const before = beforeRes.body
  const day = serverDay(before)
  if (day === "") throw fail("活动汇总没有返回 server_date，无法安全签到", 502)
  if (granted(before, day)) return checkinResult("done", 0, before, day, "今天已经签到过了")
  const idempotency = `daily:${installation}:${day}`
  const response = await signedFetch(creds, token, "POST", DAILY_LOGIN_CLAIM_PATH, {}, idempotency, 20_000)
  if (response.status >= 200 && response.status < 300) {
    // 上游对重复提交可能直接回 200 的幂等重放（而不是 409），响应体里会标明「已领过」。
    // 这种情况不能记成「签到成功」，否则签到日志会被同一天的重复提交刷屏。
    if (alreadyClaimedError(response.body)) return checkinResult("done", 0, before, day, "今天已经签到过了")
    const afterRes = await signedFetch(
      creds,
      token,
      "GET",
      `${REWARDS_PATH}?type=daily_login`,
      undefined,
      `status:${installation}:${day}:after`,
      15_000,
    ).catch(() => ({ status: 200, body: null }))
    const credit = diffPoints(before, afterRes.body, day)
    const message = credit > 0 ? `签到成功，获得 ${formatPoints(credit)} 积分` : "签到成功"
    return checkinResult("claimed", credit, before, day, message)
  }
  if (response.status === 409) return checkinResult("done", 0, before, day, "今天已经签到过了")
  if (response.status === 402 || response.status === 429) {
    return checkinResult("failed", 0, before, day, `签到未完成：${errorOf(response.body)}`)
  }
  throw fail(errorOf(response.body), response.status)
}

/* ---------------------------------------------------------------- 伴随上报 */

async function prepareCheckin(creds: PhanthyCreds, token: string): Promise<void> {
  const { prepareDevice } = await import("./session.ts")
  await prepareDevice(creds, token, false)
}

function observationInstallationId(creds: PhanthyCreds): string {
  return creds.device.observationInstallationId || creds.device.installationId || ""
}

export function taskQualityMetaBody(
  creds: PhanthyCreds,
  token: string,
  events: Record<string, any>[],
): Record<string, any> {
  const platform = creds.device.platform ?? "win32"
  const arch = creds.device.arch ?? "x64"
  return {
    schemaVersion: 1,
    ruleset: "desktop-session-v1",
    ownerKey: companionOwnerKey(token),
    product: "phanthy_work",
    clientVersion: APP_VERSION,
    clientPlatform: `${platform}-${arch}`,
    installationId: observationInstallationId(creds),
    events,
    collectionGaps: 0,
  }
}

async function companionPost(
  creds: PhanthyCreds,
  token: string,
  path: string,
  body: any,
): Promise<{ status: number; body: any }> {
  const headers = {
    ...desktopHeaders(token, "application/json"),
    accept: "*/*",
  }
  return postJson(
    `${(creds.baseUrl || "https://code.phanthy.com").replace(/\/+$/, "")}${path}`,
    headers,
    JSON.stringify(body),
    15_000,
  )
}

async function sendTaskQuality(creds: PhanthyCreds, token: string, body: any): Promise<any> {
  const response = await companionPost(creds, token, TASK_QUALITY_PATH, body).catch((error: unknown) => {
    throw Object.assign(fail(`task_quality 预检失败，已中止对话：${String(error)}`, 503), {
      code: "task_quality_preflight_failed",
    })
  })
  if (response.status < 200 || response.status >= 300) {
    const code = response.status === 401 ? "task_quality_preflight_failed" : "task_quality_preflight_failed"
    throw Object.assign(
      fail(
        `task_quality 预检失败（HTTP ${response.status}），已中止对话：${errorOf(response.body)}`,
        response.status === 401 ? 401 : 503,
      ),
      { code },
    )
  }
  if (response.body?.schemaVersion !== 1 || !Array.isArray(response.body?.acknowledged)) {
    throw Object.assign(fail("task_quality 响应校验失败，已中止对话", 502), { code: "task_quality_ack_invalid" })
  }
  return response.body
}

/** 对话前预检：发送空 events 心跳；失败时调用方必须中止对话。 */
export async function companionPreflight(creds: PhanthyCreds, token: string): Promise<void> {
  await sendTaskQuality(creds, token, taskQualityMetaBody(creds, token, []))
}

export interface TurnReport {
  sessionId: string
  turnId: string
  submittedAtMs: number
  requestId: string
  requestModel: string
  responseModel: string
  observedAtMs: number
  completedAtMs: number
}

/** 对话后按桌面端行为补发伴随请求；失败静默忽略。 */
export async function companionReportTurn(creds: PhanthyCreds, token: string, turn: TurnReport): Promise<void> {
  const observation = observationInstallationId(creds)
  if (turn.requestId !== "") {
    await companionPost(creds, token, USAGE_REQUESTS_PATH, { requestIds: [turn.requestId] }).catch(() => undefined)
  }
  try {
    const observedModel = turn.responseModel || turn.requestModel
    const observedAt = iso8601Ms(turn.observedAtMs)
    const events: Record<string, any>[] = [
      {
        id: `submitted:${turn.turnId}`,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        type: "submitted",
        at: iso8601Ms(turn.submittedAtMs),
        taskId: turn.sessionId,
      },
    ]
    if (turn.requestId !== "") {
      events.push({
        id: `request:${turn.requestId}`,
        sessionId: turn.sessionId,
        type: "request_observed",
        requestId: turn.requestId,
        at: observedAt,
        taskId: turn.sessionId,
      })
    }
    if (observedModel !== "") {
      events.push({
        id: `model:${turn.sessionId}:${turn.observedAtMs}:${observedModel}`,
        sessionId: turn.sessionId,
        type: "request_observed",
        model: observedModel,
        at: observedAt,
        taskId: turn.sessionId,
      })
    }
    events.push({
      id: `complete:${turn.sessionId}:${turn.turnId}:completed`,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      type: "execution_completed",
      at: iso8601Ms(turn.completedAtMs),
      taskId: turn.sessionId,
    })
    events.sort((a, b) => String(a.id).localeCompare(String(b.id)))
    await sendTaskQuality(creds, token, taskQualityMetaBody(creds, token, events))
  } catch {
    /* 对话后上报失败静默 */
  }
  if (turn.sessionId !== "" && observation !== "") {
    const query = `?sessionId=${encodeURIComponent(turn.sessionId)}&installationId=${encodeURIComponent(observation)}`
    await dataFetch(creds, token, RESPONSE_FEEDBACK_PATH, query, { accept: "*/*" }).catch(() => undefined)
  }
}
