/**
 * CatPaw（妙手）协议基础：模型表/目录、网关请求头与客户端、网页登录（passport）、
 * 凭据解析与积分查询。协议参考 magpie-catpaw-auth 与 AgentHub 的 catpaw 协议文件。
 */
import { fail } from "../parallel-kit/http.ts"
import type { GatewayClient } from "./conversation.ts"

export const CATPAW_SLUG = "catpaw"
export const CATPAW_PREFIX = "catpaw"
export const CATPAW_NAME = "CatPaw 妙手"

export const ORIGIN = "https://ai.catpaw.meituan.com"

const balanceUrl = () => process.env["CATPAW_BALANCE_URL"] || "https://catx.nocode.cn/api/gateway/credit/balance"
const passportBase = () => process.env["CATPAW_PASSPORT_BASE"] || "https://catx.nocode.cn"

export interface CatpawModel {
  id: string
  name: string
  type: number
  image: boolean
  reasoning: boolean
  context?: number
}

interface StaticModel {
  name: string
  type: number
  image: boolean
}

const STATIC_MODELS: Record<string, StaticModel> = {
  "longcat-2.0": { name: "LongCat-2.0 (限时免费)", type: 77, image: true },
  "glm-5.3-flashx": { name: "GLM-5.3-FlashX", type: 98, image: true },
  "glm-5.3-flash": { name: "GLM-5.3-Flash", type: 91, image: true },
  "glm-5.3": { name: "GLM-5.3", type: 89, image: false },
  "deepseek-v4-flash": { name: "DeepSeek-V4-Flash", type: 63, image: false },
  "deepseek-v4-pro": { name: "DeepSeek-V4-Pro", type: 64, image: false },
  "minimax-m3": { name: "MiniMax-M3", type: 70, image: true },
  "kimi-k3": { name: "Kimi-K3", type: 83, image: true },
}

export const DEFAULT_MODEL = "longcat-2.0"
const DEFAULT_MODEL_TYPE = 77
export const CATALOG_TTL_MS = 15 * 60 * 1000

/** 每个账号自己的模型目录（目录因账号而异，不合并到静态表）。 */
export const catalogModels = new Map<string, { at: number; models: Record<string, CatpawModel> }>()

export function knownModels(accountKey = ""): Record<string, CatpawModel> {
  const merged: Record<string, CatpawModel> = {}
  for (const [id, m] of Object.entries(STATIC_MODELS)) {
    merged[id] = { id, name: m.name, type: m.type, image: m.image, reasoning: false }
  }
  const cached = catalogModels.get(accountKey)?.models ?? {}
  for (const [id, m] of Object.entries(cached)) merged[id] = m
  return merged
}

export function modelTypeOf(id: any, accountKey = ""): number {
  const raw = String(id ?? "").trim()
  const text = raw.startsWith(`${CATPAW_PREFIX}/`) ? raw.slice(CATPAW_PREFIX.length + 1) : raw
  const known = knownModels(accountKey)[text]
  if (known) return known.type
  if (/^\d+$/.test(text)) return Number(text)
  return DEFAULT_MODEL_TYPE
}

/** 目录里的一条原始记录 → 可服务的模型。 */
export function catalogModel(entry: any): CatpawModel | null {
  const id = typeof entry?.modelTypeName === "string" ? entry.modelTypeName.trim() : ""
  const type = Number(entry?.modelTypeId)
  if (!id || !Number.isInteger(type)) return null
  if (
    entry?.extendedInfo?.isAuto ||
    String(entry?.provider ?? "")
      .trim()
      .toUpperCase() === "USER_CUSTOM"
  )
    return null
  const name = entry?.extendedInfo?.modelCaptionZhCN || entry?.description || id
  const definitions = Array.isArray(entry?.parameterDefinitions) ? entry.parameterDefinitions : []
  const contextDefinition = definitions.find((definition: any) => definition?.id === "context")
  const contextValues = (Array.isArray(contextDefinition?.values) ? contextDefinition.values : [])
    .map((value: any) => Number(value?.value))
    .filter(Number.isFinite)
  const image = Boolean(entry?.supportImage)
  const reasoning =
    Boolean(entry?.supportThinking) || definitions.some((definition: any) => definition?.id === "effort")
  return {
    id,
    type,
    name,
    image,
    reasoning,
    ...(contextValues.length ? { context: Math.max(...contextValues) } : {}),
  }
}

/** 读取账号目录；失败保留之前列出的模型。 */
export async function readCatalog(request: GatewayClient["request"]): Promise<Record<string, CatpawModel>> {
  const answer = await request(
    "/api/agent/maas/model-types",
    { tenant: "CatDesk", scene: "CATX_APP", env: "EXTERNAL" },
    "application/json",
    30_000,
  )
  let payload: any
  try {
    payload = JSON.parse(answer.text || "{}")
  } catch {
    throw new Error(`妙手模型目录返回了无法解析的内容（HTTP ${answer.status}）`)
  }
  if (answer.status < 200 || answer.status >= 300) throw new Error(`妙手模型目录返回 HTTP ${answer.status}`)
  if (typeof payload?.code === "number" && payload.code !== 0 && payload.code !== 200)
    throw new Error(`妙手模型目录返回异常 code=${payload.code}`)
  const entries = Array.isArray(payload?.data) ? payload.data : []
  const models: Record<string, CatpawModel> = {}
  for (const entry of entries) {
    const model = catalogModel(entry)
    if (!model) continue
    // 静态表里已有的模型，其 type 以静态表为准
    const staticModel = STATIC_MODELS[model.id]
    models[model.id] = staticModel ? { ...model, type: staticModel.type } : model
  }
  if (Object.keys(models).length === 0) throw new Error("妙手模型目录为空")
  return models
}

/** 合并所有账号已缓存的目录（供界面展示与 /v1/models）。 */
export function mergedKnownModels(): Record<string, CatpawModel> {
  const merged = knownModels()
  for (const cached of catalogModels.values()) {
    for (const [id, model] of Object.entries(cached.models)) {
      if (!merged[id]) merged[id] = model
    }
  }
  return merged
}

// ── 客户端身份与请求头 ───────────────────────────────────────────────────────

export function clientIdentity(): { appkey: string; version: string; agent: string } {
  if (process.env["CATPAW_CLIENT_IDENTITY"] === "reference")
    return { appkey: "fe_com.sankuai.catpaw.external.front", version: "1.0.1", agent: "axios/1.19.0" }
  return { appkey: "com.sankuai.mcopilot.cli", version: "1.2.0-beta.6", agent: "axios/1.19.0" }
}

export function gatewayHeaders(token: string, extra: Record<string, string> = {}, uid = ""): Record<string, string> {
  const traceId = crypto.randomUUID().replaceAll("-", "")
  const identity = clientIdentity()
  return {
    "Content-Type": "application/json",
    Cookie: `X-Passport-Token=${token}`,
    "User-Agent": identity.agent,
    "m-appkey": identity.appkey,
    "m-debug": "true",
    "m-traceid": traceId,
    "x-request-id": crypto.randomUUID(),
    "x-trace-id": traceId,
    "x-agent-version": identity.version,
    ...(uid ? { "user-uid": uid } : {}),
    ...extra,
  }
}

/** 登录态失效错误：401 → 由调用方触发自动重登或提示重登。 */
export function expired(message: string): Error {
  return Object.assign(new Error(message), { signIn: "expired" })
}

export function isExpiredError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as any).signIn === "expired")
}

export function gatewayClient(
  token: string,
  uid: string,
  accountKey = "",
  options: { onUnauthorized?: (reason: string) => void | Promise<void> } = {},
): GatewayClient {
  const uidText = String(uid ?? "").trim()
  const post = (pathname: string, body: any, accept: string, timeout: number, signal?: AbortSignal) =>
    fetch(ORIGIN + pathname, {
      method: "POST",
      headers: gatewayHeaders(token, { Accept: accept }, uidText),
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    })
  return {
    async request(pathname, body, accept, timeout) {
      const res = await post(pathname, body, accept, timeout)
      const text = await res.text()
      if (res.status === 401) {
        void options.onUnauthorized?.("妙手登录态已失效，请在妙手重新登录")
        throw expired("妙手登录态已失效，请在妙手重新登录")
      }
      return { status: res.status, text }
    },
    async stream(pathname, body, signal) {
      const res = await post(pathname, body, "text/event-stream", 15 * 60e3, signal)
      if (res.status === 401) {
        await res.body?.cancel().catch(() => undefined)
        void options.onUnauthorized?.("妙手登录态已失效，请在妙手重新登录")
        throw expired("妙手登录态已失效，请在妙手重新登录")
      }
      if (res.status !== 200) {
        const detail = (await res.text().catch(() => "")).slice(0, 500)
        const status = res.status >= 400 && res.status < 500 ? res.status : 502
        throw Object.assign(new Error(`妙手 turn 失败：HTTP ${res.status} ${detail}`.trim()), { status })
      }
      return res
    },
    modelTypeOf: (id) => modelTypeOf(id, accountKey),
  }
}

// ── 网页登录（passport 两通道，轮询 poll-token） ─────────────────────────────

export interface WebLoginSession {
  url: string
  sid: string
  state: string
}

export async function startWebLogin(): Promise<WebLoginSession> {
  const state = crypto.randomUUID().replaceAll("-", "")
  const sid = crypto.randomUUID().replaceAll("-", "")
  let entry = ""
  try {
    const res = await fetch(`${passportBase()}/api/gateway/passport/login-config`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    })
    const payload = (await res.json().catch(() => null)) as any
    entry = typeof payload?.data?.loginEntryUrl === "string" ? payload.data.loginEntryUrl : ""
  } catch (error: any) {
    throw fail(`无法连接妙手登录服务: ${error?.message ?? error}`, 502)
  }
  if (!entry) throw fail("妙手登录服务未返回登录入口地址", 502)
  const url = new URL(entry)
  url.searchParams.set("state", state)
  url.searchParams.set("sid", sid)
  url.searchParams.set("redirect", "http://127.0.0.1:9/catpaw-callback")
  return { url: url.href, sid, state }
}

/** 轮询一次 token；未完成返回 null。 */
export async function pollWebToken(sid: string): Promise<string | null> {
  try {
    const res = await fetch(`${passportBase()}/api/gateway/passport/poll-token?sid=${encodeURIComponent(sid)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    })
    const payload = (await res.json().catch(() => null)) as any
    const token = typeof payload?.data === "string" ? payload.data.trim() : ""
    return token !== "" ? token : null
  } catch {
    return null
  }
}

export async function fetchCurrentUser(token: string): Promise<{ uid: string; name: string }> {
  try {
    const res = await fetch(`${passportBase()}/api/gateway/passport/current-user`, {
      headers: { Accept: "application/json", "X-Auth-Token": token },
      signal: AbortSignal.timeout(10_000),
    })
    const payload = (await res.json().catch(() => null)) as any
    const data = payload?.data
    if (!data) return { uid: "", name: "" }
    const rawUid = String(data.userId ?? "")
    return {
      uid: rawUid === "null" ? "" : rawUid.trim(),
      name: String(data.userName ?? "").trim(),
    }
  } catch {
    return { uid: "", name: "" }
  }
}

// ── 凭据解析 ────────────────────────────────────────────────────────────────

export interface ParsedCredential {
  token: string
  uid: string
  name: string
}

/** 解析手动导入的 auth.json 内容（或仅含 token 的 JSON 对象）。 */
export function parsedCredential(raw: unknown): ParsedCredential {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fail("内容必须是一个 JSON 对象", 400)
  const file = raw as Record<string, any>
  const loginType = String(file?.auth?.loginType ?? file?.loginType ?? "")
    .trim()
    .toLowerCase()
  if (loginType && loginType !== "passport") throw fail(`暂不支持妙手登录方式 ${loginType}（仅支持 passport）`, 400)
  const token = String(
    file?.token ??
      file?.accessToken ??
      file?.access_token ??
      file?.auth?.accessToken ??
      file?.auth?.token ??
      file?.auth?.access_token ??
      "",
  ).trim()
  if (!token) throw fail("内容里没有 accessToken", 400)
  if (token.length > 8192 || /[\r\n;]/.test(token)) throw fail("accessToken 的格式不正确", 400)
  const uid = String(
    file?.uid ??
      file?.userId ??
      file?.auth?.uid ??
      file?.auth?.userId ??
      file?.account?.uid ??
      file?.account?.userId ??
      "",
  ).trim()
  const name = String(file?.name ?? file?.account?.name ?? file?.account?.loginName ?? file?.loginName ?? "").trim()
  return { token, uid, name }
}

/** 直接粘贴 token 字符串时使用。 */
export function parseRawToken(token: string): string {
  const trimmed = token.trim()
  if (!trimmed) throw fail("token 不能为空", 400)
  if (trimmed.length > 8192 || /[\r\n;]/.test(trimmed)) throw fail("accessToken 的格式不正确", 400)
  return trimmed
}

// ── 积分（余额）查询 ─────────────────────────────────────────────────────────

export interface BalanceInfo {
  credit: number | null
  plan: string
  expiresAt: string | null
  autoRenew: boolean | null
  userName: string
}

function planExpiresAt(raw: any): string | null {
  const text = String(raw ?? "").trim()
  if (!text) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text)
  if (!match) return null
  const [, year, month, day, hour = "0", minute = "0", second = "0"] = match
  const utc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
  if (Number.isNaN(utc)) return null
  return new Date(utc - 8 * 3600e3).toISOString()
}

export async function fetchBalance(token: string, fallbackName = ""): Promise<BalanceInfo> {
  let res: Response
  try {
    res = await fetch(balanceUrl(), {
      headers: {
        Accept: "application/json",
        "X-Auth-Token": token,
        "gray-set": "new-agent-sdk",
      },
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error: any) {
    throw fail(`妙手余额查询失败: ${error?.message ?? error}`, 502)
  }
  const payload = (await res.json().catch(() => null)) as any
  const code = typeof payload?.code === "number" ? payload.code : null
  if (res.status === 401 || code === 4010 || code === 4011) throw expired("妙手登录态已过期，请在妙手重新登录")
  if (!res.ok) throw fail(`妙手余额查询返回 HTTP ${res.status}`, 502)
  if (!payload) throw fail("妙手余额响应无法解析", 502)
  if (code !== 0) throw fail(`妙手余额查询返回异常 code=${code ?? "null"}`, 502)
  const data = payload.data
  if (!data || typeof data !== "object") throw fail("妙手余额响应缺少 data", 502)
  const rawCredit = data.availableCredits ?? data.credit ?? data.balance ?? data.available
  const credit = rawCredit === undefined || rawCredit === null || rawCredit === "" ? null : Number(rawCredit)
  const plan = data.userPlan ?? {}
  return {
    credit: credit !== null && Number.isFinite(credit) ? credit : null,
    plan: String(plan.planName || (plan.pro ? "妙手 CatPaw Pro" : CATPAW_NAME)),
    expiresAt: planExpiresAt(plan.expireTime ?? plan.expireAt),
    autoRenew: typeof plan.autoRenew === "boolean" ? plan.autoRenew : null,
    userName: fallbackName || String(plan.planName ?? "") || "",
  }
}
