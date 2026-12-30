/**
 * Codar 渠道功能：模型目录、额度（gettoken）、每日签到、免费模型领取、令牌续期。
 *
 * 移植自 refs/codar2api（Go）的 upstream.go / store.go 调度逻辑。
 */
import {
  API_BASE,
  PAY_BASE,
  DEFAULT_UA,
  TOKEN_PATTERN,
  CodarCreds,
  CodarError,
  codarJsonRequest,
  isoTimeMs,
  jwtExpiresAt,
  jwtUsername,
} from "./protocol.ts"
import { identityOf } from "./session.ts"

/* ------------------------------------------------------------ 模型目录 */

export interface CodarModel {
  id: string
  name: string
  description: string
  protocol: string
  contextWindow: number
  maxOutput: number
  tools: boolean
  streaming: boolean
  reasoning: boolean
  summary: string
  sortOrder: number
}

function pickNumber(...values: unknown[]): number {
  for (const value of values) {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

function asRecord(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

/** 拉取会话模型目录：GET /v1/codar/models（无需鉴权）。 */
export async function fetchModels(): Promise<CodarModel[]> {
  const out = await codarJsonRequest(API_BASE, "/v1/codar/models", {
    method: "GET",
    timeoutMs: 15_000,
    userAgent: DEFAULT_UA,
  })
  const list = Array.isArray(out["data"]) ? out["data"] : []
  const models: CodarModel[] = []
  for (const item of list) {
    const row = asRecord(item)
    const id = String(row["id"] ?? "")
    if (id === "" || id.startsWith("_")) continue
    const protocol = String(asRecord(row["protocol"])["type"] ?? "")
    const schema = asRecord(row["request_schema"])
    const props = asRecord(schema["properties"])
    const caps = asRecord(row["capabilities"])
    const reasoning = asRecord(row["reasoning"])
    const summary = String(asRecord(row["summary"])["zh"] ?? "")
    models.push({
      id,
      name: String(row["display_name"] ?? row["name"] ?? id),
      description: summary,
      protocol,
      contextWindow: pickNumber(row["context_window"]),
      maxOutput: pickNumber(
        asRecord(props["max_output_tokens"])["maximum"],
        asRecord(props["max_completion_tokens"])["maximum"],
        asRecord(props["max_tokens"])["maximum"],
      ),
      tools: Boolean(caps["function_tools"]),
      streaming: Boolean(caps["streaming"]),
      reasoning: Boolean(Array.isArray(reasoning["levels"])),
      summary,
      sortOrder: pickNumber(row["sort_order"]),
    })
  }
  return models
}

/* ------------------------------------------------------------ 额度 */

export interface CodarBalance {
  agentToken: number
  generalToken: number
  rewriteToken: number
  at: number
  partial: boolean
}

/**
 * 查询额度：POST /v1/gettoken → {token, agent_token, rewrite_token}。
 * 失败（除 401/网络层）时回退 POST /v1/agent/balance → data.agent_balance。
 */
export async function fetchBalance(creds: CodarCreds): Promise<CodarBalance> {
  const username = identityOf(creds)
  const result: CodarBalance = { agentToken: 0, generalToken: 0, rewriteToken: 0, at: Date.now(), partial: false }
  try {
    const out = await codarJsonRequest(PAY_BASE, "/v1/gettoken", {
      body: { username, token: 0 },
      token: creds.token,
      timeoutMs: 15_000,
    })
    result.generalToken = Number(out["token"] ?? 0) || 0
    result.agentToken = Number(out["agent_token"] ?? 0) || 0
    result.rewriteToken = Number(out["rewrite_token"] ?? 0) || 0
  } catch (error) {
    if (error instanceof CodarError && (error.status === 401 || error.status === 0)) throw error
    const fallback = await codarJsonRequest(PAY_BASE, "/v1/agent/balance", {
      body: { username },
      token: creds.token,
      timeoutMs: 15_000,
    }).catch(() => {
      throw error
    })
    result.agentToken = Number(asRecord(fallback["data"])["agent_balance"] ?? 0) || 0
    result.partial = true
  }
  return result
}

/* ------------------------------------------------------------ 每日签到 */

export interface CodarSignStatus {
  signed: boolean
  retryAfter: number
  at: number
}

/** 签到状态：POST /v1/daily-sign/status → data.isSigned / data.retry_after。 */
export async function fetchSignStatus(creds: CodarCreds): Promise<CodarSignStatus> {
  const username = identityOf(creds)
  const out = await codarJsonRequest(PAY_BASE, "/v1/daily-sign/status", {
    body: { username },
    token: creds.token,
    timeoutMs: 15_000,
  })
  const d = asRecord(out["data"])
  return {
    signed: Boolean(d["isSigned"] ?? d["is_signed"]),
    retryAfter: Number(d["retry_after"] ?? 0) || 0,
    at: Date.now(),
  }
}

export interface CodarSignResult {
  granted: number
  expireAt: number
  agentBalance?: number
}

/** 执行签到：POST /v1/daily-sign → data.granted / data.expire_at / data.agent_balance。 */
export async function claimDailySign(creds: CodarCreds): Promise<CodarSignResult> {
  const username = identityOf(creds)
  const out = await codarJsonRequest(PAY_BASE, "/v1/daily-sign", {
    body: { username },
    token: creds.token,
    timeoutMs: 15_000,
  })
  const d = asRecord(out["data"])
  const granted = Number(d["granted"] ?? 0) || 0
  if (granted === 0) throw new CodarError(200, "签到响应缺少发放额度")
  return {
    granted,
    expireAt: isoTimeMs(d["expire_at"] ?? d["expires_at"]),
    agentBalance:
      d["agent_balance"] === undefined || d["agent_balance"] === null ? undefined : Number(d["agent_balance"]) || 0,
  }
}

/* ------------------------------------------------------------ 免费模型 */

export interface CodarFreeInfo {
  raw: Record<string, any>
  at: number
}

/** 免费模型信息：GET /api/codar/activities/free-model。 */
export async function fetchFreeModel(creds: CodarCreds): Promise<CodarFreeInfo> {
  const out = await codarJsonRequest(API_BASE, "/api/codar/activities/free-model", {
    method: "GET",
    token: creds.token,
    timeoutMs: 15_000,
  })
  return { raw: asRecord(out["data"]), at: Date.now() }
}

/** 领取免费模型：POST /api/codar/activities/free-model/claim。 */
export async function claimFreeModel(creds: CodarCreds): Promise<CodarFreeInfo> {
  const out = await codarJsonRequest(API_BASE, "/api/codar/activities/free-model/claim", {
    method: "POST",
    token: creds.token,
    timeoutMs: 15_000,
  })
  return { raw: asRecord(out["data"]), at: Date.now() }
}

/* ------------------------------------------------------------ 令牌续期 */

export interface CodarRenewResult {
  token: string
  username: string
  expiresAt: number
}

/** 续期令牌：POST /v1/token/refresh → data.token（校验 JWT 身份一致）。 */
export async function renewToken(creds: CodarCreds): Promise<CodarRenewResult> {
  const out = await codarJsonRequest(PAY_BASE, "/v1/token/refresh", {
    method: "POST",
    token: creds.token,
    timeoutMs: 15_000,
  })
  const d = asRecord(out["data"])
  const next = String(d["token"] ?? out["token"] ?? "").trim()
  if (next === "" || !TOKEN_PATTERN.test(next)) throw new CodarError(0, "续期响应缺少有效令牌")
  const nextUsername = jwtUsername(next)
  if (nextUsername !== "" && nextUsername !== creds.username) throw new CodarError(0, "续期令牌身份不一致")
  return {
    token: next,
    username: nextUsername !== "" ? nextUsername : creds.username,
    expiresAt: jwtExpiresAt(next),
  }
}
