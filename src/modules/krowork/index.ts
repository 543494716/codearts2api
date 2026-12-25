/**
 * KroWork 平行渠道（国内版 / 国际版共用实现，按 region 区分）。
 *
 * 协议来源：PrivateServe `platforms/adapters.mjs`、`platforms/krowork-login.mjs`。
 * - 模型目录：`GET {llmBase}/config/model-map`（按 region 取 slots）；
 * - 对话：按 `provider_type` 分 chat / responses / messages 三种上游路由；
 * - 登录：浏览器 OAuth PKCE（client_id=krow-app，回调 127.0.0.1:17321/callback）；
 * - 余额/签到：`{commerceBase}/krow/commerce/...`（签到仅国内版）。
 */
import { createHash, createPublicKey, createVerify, randomUUID } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { ServerResponse } from "node:http"

import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { fail, errorMessage, readBody, relayOpenAiResponse, sendOpenAiText, writeJson } from "../parallel-kit/http.ts"
import {
  browserProxyServer,
  DEFAULT_PROXY_CONFIG,
  describeProxy,
  normalizeProxyConfig,
  parseProxyConfig,
  readProxyConfig,
  testProxyConnection,
  type ProxyConfig,
} from "../parallel-kit/proxy.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import { openAuthBrowser, randomId, randomToken, type AuthBrowserHandle } from "../parallel-kit/index.ts"
import type { ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { fetchViaProxy, type ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"

type Region = "cn" | "global"

const REGIONS: Record<
  Region,
  { label: string; authOrigin: string; realm: string; llmBase: string; commerceBase: string }
> = {
  cn: {
    label: "KroWork 国内版",
    authOrigin: "https://auth.krowork.com",
    realm: "https://auth.krowork.com/realms/krow",
    llmBase: "https://llm.krowork.com",
    commerceBase: "https://api.krowork.com",
  },
  global: {
    label: "KroWork 国际版",
    authOrigin: "https://auth.kro.work",
    realm: "https://auth.kro.work/realms/krow",
    llmBase: "https://llm.kro.work",
    commerceBase: "https://api.kro.work",
  },
}

const CLIENT_ID = "krow-app"
const REDIRECT_URI = "http://127.0.0.1:17321/callback"
const CALLBACK_PORT = 17321

interface KroCreds {
  key: string
  refresh?: string
  userId: string
  deviceId: string
}

interface KroModel {
  rawId: string
  name: string
  protocol: "chat" | "responses" | "messages"
  proxyPath: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean | null
  images: boolean | null
  toolCall: boolean | null
}

export interface KroworkOptions {
  dataDir: string
  region: Region
  prefix: string
}

function asNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function normalizeModels(payload: any, region: Region): KroModel[] {
  const data = payload?.data ?? payload ?? {}
  const table: Record<string, any> = data.models && typeof data.models === "object" ? data.models : {}
  const slots: Record<string, any> = data.slots?.[region] ?? {}
  const allowed = new Set(Object.values(slots).map((slot: any) => String(slot?.model_id ?? slot?.modelId ?? "")))
  const names = new Map(
    Object.values(slots).map((slot: any) => [
      String(slot?.model_id ?? ""),
      String(slot?.display_name ?? slot?.model_name ?? ""),
    ]),
  )
  const out: KroModel[] = []
  for (const [id, spec] of Object.entries(table)) {
    if (!id || spec === null || typeof spec !== "object" || spec.enabled === false) continue
    if (allowed.size > 0 && !allowed.has(id)) continue
    let protocol: KroModel["protocol"]
    if (spec.provider_type === "openai") protocol = "responses"
    else if (spec.provider_type === "anthropic") protocol = "messages"
    else if (["dashscope", "openai-chat"].includes(String(spec.provider_type))) protocol = "chat"
    else continue
    const proxyPath = String(spec.proxy_path || "/openai/v1").replace(/\/+$/, "")
    if (protocol === "chat" && !/^\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i.test(proxyPath)) continue
    const gateway = spec.gateway ?? {}
    const limits = gateway.limits ?? spec.params ?? spec
    out.push({
      rawId: id,
      name: names.get(id) || String(spec.display_name || spec.model_name || id),
      protocol,
      proxyPath,
      contextWindow: asNumber(
        limits.context_window_tokens ?? spec.context_window ?? spec.context_length ?? spec.window?.context_length,
      ),
      maxTokens: asNumber(limits.max_output_tokens ?? spec.max_tokens),
      reasoning: gateway.capabilities?.reasoning === true || spec.capabilities?.reasoning === true ? true : null,
      images: Array.isArray(gateway.modalities?.input) && gateway.modalities.input.includes("image") ? true : null,
      toolCall: gateway.capabilities?.tool_call ?? spec.capabilities?.tools ?? null,
    })
  }
  return out
}

function decodeJwtPart(part: string): any {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
}

/** 读取 ID Token（JWT）的到期时间（毫秒）；无法解析时返回 0。 */
function tokenExpiresAt(token: string): number {
  try {
    const claims = decodeJwtPart(String(token).split(".")[1] ?? "")
    const exp = Number(claims?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

const TOKEN_RENEW_LEAD_MS = 5 * 60_000
const RENEW_FAILURE_BACKOFF_MS = 10 * 60_000
const CHECKIN_SWEEP_INTERVAL_MS = 10 * 60_000

export async function createKrowork(options: KroworkOptions): Promise<ParallelChannel> {
  const region = options.region
  const cfg = REGIONS[region]
  const store = new ChannelStore(options.dataDir, {
    settings: {
      rotate: false,
      ...(region === "cn" ? { autoCheckin: false, checkinHour: 9 } : {}),
      ...(region === "global" ? { proxy: { ...DEFAULT_PROXY_CONFIG } } : {}),
    },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["KROWORK_SECRET_KEY"])
  const aad = (id: string) => `krowork:${region}:${id}`
  let cursor = 0
  /** 同一账号并发续期时复用同一次 refresh，避免 refresh_token 被并发消耗导致账号掉线。 */
  const renewing = new Map<string, Promise<KroCreds>>()
  /** 最近一次成功续期时间（用于无法解析 exp 的令牌做节流）。 */
  const lastRenewedAt = new Map<string, number>()
  /** 续期失败后的退避截止时间，避免定时器反复冲击上游。 */
  const renewBlockedUntil = new Map<string, number>()
  let maintaining = false
  let lastCheckinSweepAt = 0

  /** 国际版的代理设置（国内版不启用代理）。 */
  function proxyConfig(): ProxyConfig {
    return readProxyConfig(store.state.settings.proxy)
  }

  function activeProxy(): ParsedProxyUrl | undefined {
    if (region !== "global") return undefined
    const config = proxyConfig()
    if (!config.enabled) return undefined
    try {
      return parseProxyConfig(config)
    } catch (error) {
      throw fail(`KroWork 代理配置无效：${errorMessage(error)}`, 400)
    }
  }

  /** 统一出网请求：国际版启用代理时经代理转发，否则直连；行为与 fetchWithTimeout 一致。 */
  async function request(url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
      const proxy = activeProxy()
      if (proxy) {
        try {
          return await fetchViaProxy(url, { ...init, signal, redirect: init.redirect ?? "error" }, proxy, {
            connectTimeoutMs: timeoutMs,
          })
        } catch (error) {
          if ((error as { name?: string } | null)?.name === "AbortError") throw error
          throw fail(`KroWork 代理请求失败（${describeProxy(proxyConfig())}）：${errorMessage(error)}`, 502)
        }
      }
      return await fetch(url, { ...init, signal, redirect: init.redirect ?? "error" })
    } finally {
      clearTimeout(timer)
    }
  }

  const modelMapUrl = () => `${cfg.llmBase}/config/model-map`
  const tokenUrl = () => `${cfg.realm}/protocol/openid-connect/token`
  const certsUrl = () => `${cfg.realm}/protocol/openid-connect/certs`
  const authUrl = () => `${cfg.realm}/protocol/openid-connect/auth`

  function authHeaders(creds: KroCreds, extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${creds.key}`,
      "x-user-id": creds.userId,
      "x-device-id": creds.deviceId,
      "x-app": "codearts2api",
      "x-source": "codearts2api",
      ...extra,
    }
  }

  function accountCreds(account: StoredAccount): KroCreds {
    const creds = openJson<KroCreds>(account.credsEnc, aad(account.id), key)
    if (!creds?.key || !creds.userId) throw fail("账号凭据已损坏，请重新登录", 401)
    return creds
  }

  function publicAccount(account: StoredAccount): any {
    const creds = openJson<KroCreds>(account.credsEnc, aad(account.id), key)
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      region,
      userId: creds?.userId ?? "",
      models: Number(account.status?.models ?? 0),
      balance: account.status?.balance ?? null,
      checkin: account.status?.checkin ?? null,
      error: String(account.status?.error ?? ""),
      lastCheckedAt: Number(account.status?.lastCheckedAt ?? 0),
      lastUsedAt: Number(account.status?.lastUsedAt ?? 0),
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function getCatalog(): KroModel[] {
    const cached = store.state.extra.catalog
    return Array.isArray(cached) ? cached : []
  }

  function setCatalog(models: KroModel[]) {
    store.state.extra.catalog = models
    store.touch()
  }

  function allModelViews() {
    const hidden = new Set(store.state.hidden)
    return getCatalog()
      .map((model) => {
        const id = `${options.prefix}/${model.rawId}`
        return {
          id,
          slug: id,
          rawId: model.rawId,
          name: model.name,
          protocol: model.protocol,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          reasoning: model.reasoning === true,
          images: model.images === true,
          toolCall: model.toolCall === true,
          available: !hidden.has(id),
        }
      })
      .filter(Boolean)
  }

  async function discover(creds: KroCreds): Promise<KroModel[]> {
    const response = await request(
      modelMapUrl(),
      { headers: authHeaders(creds, { Accept: "application/json" }) },
      15000,
    )
    const payload = await readBody(response)
    if (!response.ok) throw fail(`KroWork 模型目录失败（HTTP ${response.status}）`, response.status === 401 ? 401 : 502)
    const models = normalizeModels(payload, region)
    if (models.length === 0) throw fail("KroWork 未返回可用模型", 502)
    setCatalog(models)
    return models
  }

  async function fetchBalance(creds: KroCreds): Promise<{ remaining: number; unit: string; updatedAt: number }> {
    const response = await request(
      `${cfg.commerceBase}/krow/commerce/credit/balance`,
      { headers: authHeaders(creds, { Accept: "application/json" }) },
      15000,
    )
    const payload = await readBody(response)
    if (!response.ok) throw fail(`KroWork 余额查询失败（HTTP ${response.status}）`, response.status === 401 ? 401 : 502)
    const data = payload?.data ?? payload ?? {}
    const remaining = Number(data.totalCredits ?? data.total ?? 0)
    if (!Number.isFinite(remaining)) throw fail("KroWork 未返回有效余额", 502)
    return { remaining, unit: "积分", updatedAt: Date.now() }
  }

  async function verifyIdToken(token: string, nonce?: string): Promise<any> {
    const parts = String(token).split(".")
    if (parts.length !== 3) throw fail("KroWork ID Token 格式异常", 401)
    try {
      const header = decodeJwtPart(parts[0])
      if (header.alg !== "RS256" || !header.kid) throw new Error("unsupported alg")
      const response = await request(certsUrl(), { headers: { Accept: "application/json" } }, 10000)
      const { keys } = (await readBody(response)) ?? {}
      const jwk = Array.isArray(keys)
        ? keys.find((item: any) => item?.kid === header.kid && item?.kty === "RSA" && (!item.use || item.use === "sig"))
        : undefined
      if (!jwk) throw new Error("unknown kid")
      const valid = createVerify("RSA-SHA256")
        .update(`${parts[0]}.${parts[1]}`)
        .verify(createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(parts[2], "base64url"))
      if (!valid) throw new Error("bad signature")
      const claims = decodeJwtPart(parts[1])
      const now = Date.now() / 1000
      const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
      if (claims.iss !== cfg.realm && claims.iss !== cfg.authOrigin) throw new Error("issuer mismatch")
      if (!audience.includes(CLIENT_ID) && claims.azp !== CLIENT_ID) throw new Error("audience mismatch")
      if (typeof claims.sub !== "string" || !claims.sub) throw new Error("missing sub")
      if (!Number.isFinite(claims.exp) || claims.exp <= now) throw new Error("expired")
      if (nonce !== undefined && claims.nonce !== nonce) throw new Error("nonce mismatch")
      return claims
    } catch (error) {
      throw fail(`KroWork 身份校验失败：${errorMessage(error)}`, 401)
    }
  }

  async function saveGrant(
    grant: { key: string; refresh?: string; userId: string; deviceId: string },
    existing?: StoredAccount,
  ): Promise<StoredAccount> {
    const id = existing?.id ?? randomId("kro")
    const account: StoredAccount = {
      id,
      name: existing?.name ?? `KroWork ${grant.userId.slice(0, 8)}`,
      enabled: true,
      credsEnc: seal(JSON.stringify(grant), aad(id), key),
      meta: { userId: grant.userId, deviceId: grant.deviceId },
      status: existing?.status ?? {},
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    }
    const index = store.state.accounts.findIndex(
      (item) => item.id === id || (item.meta?.userId !== undefined && item.meta.userId === grant.userId),
    )
    if (index === -1) store.state.accounts.push(account)
    else
      store.state.accounts[index] = {
        ...account,
        id: store.state.accounts[index].id,
        createdAt: store.state.accounts[index].createdAt,
      }
    // 重新登录/导入后清除旧的续期退避与节流状态，让保活按新令牌重新计算。
    const savedId = index === -1 ? id : store.state.accounts[index].id
    renewBlockedUntil.delete(savedId)
    lastRenewedAt.delete(savedId)
    store.touch()
    return index === -1 ? account : store.state.accounts[index]
  }

  async function refreshAccountData(account: StoredAccount): Promise<any> {
    try {
      const models = await callWithRenew(account, (creds) => discover(creds))
      account.status = { ...account.status, models: models.length, error: "", lastCheckedAt: Date.now() }
      try {
        const balance = await callWithRenew(account, (creds) => fetchBalance(creds))
        account.status = { ...account.status, balance }
      } catch (error) {
        account.status = { ...account.status, error: errorMessage(error) }
      }
    } catch (error) {
      account.status = { ...account.status, error: errorMessage(error), lastCheckedAt: Date.now() }
      throw error
    } finally {
      store.touch()
    }
    return publicAccount(account)
  }

  async function renewGrant(account: StoredAccount): Promise<KroCreds> {
    const pending = renewing.get(account.id)
    if (pending) return pending
    const task = (async (): Promise<KroCreds> => {
      try {
        const creds = accountCreds(account)
        if (!creds.refresh) throw fail("KroWork 登录已过期，请重新登录", 401)
        const body = new URLSearchParams({
          grant_type: "refresh_token",
          client_id: CLIENT_ID,
          refresh_token: creds.refresh,
          scope: "openid",
        })
        const response = await request(
          tokenUrl(),
          { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() },
          15000,
        )
        const payload = await readBody(response)
        if (!response.ok) throw fail("KroWork 登录已失效，请重新登录", 401)
        const idToken = String(payload?.id_token ?? "")
        if (!idToken) throw fail("KroWork 续期未返回 ID Token", 502)
        const claims = await verifyIdToken(idToken)
        const next: KroCreds = {
          key: idToken,
          refresh: String(payload?.refresh_token ?? creds.refresh),
          userId: String(claims.sub),
          deviceId: creds.deviceId,
        }
        account.credsEnc = seal(JSON.stringify(next), aad(account.id), key)
        lastRenewedAt.set(account.id, Date.now())
        renewBlockedUntil.delete(account.id)
        // 续期成功说明登录仍有效：清掉上次续期失败留下的 error（其它阶段写入的 error 保留）。
        const lastError = String(account.status?.error ?? "")
        if (lastError.startsWith("KroWork 登录已") || lastError.startsWith("KroWork 续期")) {
          account.status = { ...account.status, error: "" }
        }
        store.touch()
        return next
      } catch (error) {
        // 续期失败（授权失效/网络异常）后做退避，避免后台保活反复冲击上游。
        renewBlockedUntil.set(account.id, Date.now() + RENEW_FAILURE_BACKOFF_MS)
        account.status = { ...account.status, error: errorMessage(error) }
        store.touch()
        throw error
      }
    })().finally(() => {
      if (renewing.get(account.id) === task) renewing.delete(account.id)
    })
    renewing.set(account.id, task)
    return task
  }

  /** 判断令牌是否到期或即将到期（需要续期）。 */
  function tokenDue(account: StoredAccount, creds: KroCreds): boolean {
    if (!creds.refresh) return false
    const expiresAt = tokenExpiresAt(creds.key)
    // 无法解析 exp 的历史令牌：登录/续期后每 20 分钟主动续期一次。
    return expiresAt > 0
      ? expiresAt <= Date.now() + TOKEN_RENEW_LEAD_MS
      : Date.now() - (lastRenewedAt.get(account.id) ?? 0) >= 20 * 60_000
  }

  /**
   * 令牌到期（或即将到期）时自动用 refresh_token 续期。
   * 后台保活与签到等调用在发请求前先走到这里，避免过夜后 ID Token 过期导致上游 401。
   */
  async function ensureFreshCreds(account: StoredAccount): Promise<KroCreds> {
    const creds = accountCreds(account)
    if (!tokenDue(account, creds)) return creds
    if ((renewBlockedUntil.get(account.id) ?? 0) > Date.now()) return creds
    try {
      return await renewGrant(account)
    } catch {
      // 定时保活等场景不希望因续期失败中断流程，返回旧凭据由调用方按需 401 处理。
      return accountCreds(account)
    }
  }

  /** 上游返回 401/403 时先续期再用新凭据重试一次（签到、刷新余额/模型等共用）。 */
  async function callWithRenew<T>(account: StoredAccount, fn: (creds: KroCreds) => Promise<T>): Promise<T> {
    const creds = accountCreds(account)
    const due = tokenDue(account, creds)
    const blocked = (renewBlockedUntil.get(account.id) ?? 0) > Date.now()
    let attempted = false
    let current = creds
    if (due && !blocked) {
      attempted = true
      try {
        current = await renewGrant(account)
      } catch {
        current = accountCreds(account)
      }
    }
    try {
      return await fn(current)
    } catch (error) {
      const status = Number((error as any)?.status)
      if (attempted || (status !== 401 && status !== 403)) throw error
      if (!accountCreds(account).refresh) throw error
      const renewed = await renewGrant(account)
      return await fn(renewed)
    }
  }

  /* ── 登录流程（OAuth PKCE，回调 127.0.0.1:17321/callback） ── */
  interface LoginFlow {
    state: string
    nonce: string
    verifier: string
    expiresAt: number
    server?: Server
    status: "waiting" | "exchanging" | "done" | "error" | "cancelled"
    error: string
    accountId: string
    url: string
    browser?: AuthBrowserHandle
    browserPath: string
  }
  let flow: LoginFlow | undefined

  function closeFlowServer(active: LoginFlow) {
    const server = active.server
    active.server = undefined
    if (server) {
      try {
        server.close()
        ;(server as any).closeAllConnections?.()
      } catch {
        /* ignore */
      }
    }
    active.browser?.stop()
    active.browser = undefined
    active.browserPath = ""
  }

  function openAuthWindow(active: LoginFlow): void {
    active.browser?.stop()
    // 国际版配置了代理时，授权浏览器也带上代理（回调回环地址已绕过代理）。
    let proxyArg = ""
    if (region === "global") {
      const config = proxyConfig()
      if (config.enabled) proxyArg = browserProxyServer(config)
    }
    active.browser = openAuthBrowser(active.url, "c2a-krowork", proxyArg !== "" ? { proxy: proxyArg } : {})
    active.browserPath = active.browser?.exe ?? ""
  }

  async function exchangeCode(active: LoginFlow, code: string): Promise<string> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code,
      code_verifier: active.verifier,
    })
    const response = await request(
      tokenUrl(),
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() },
      20000,
    )
    const payload = await readBody(response)
    if (!response.ok)
      throw fail(`KroWork 授权换取失败：${payload?.error_description ?? payload?.error ?? response.status}`, 401)
    if (!payload || typeof payload !== "object") throw fail("KroWork 未返回授权结果", 502)
    if (typeof payload.access_token !== "string" || payload.access_token === "") {
      throw fail("KroWork 未返回 access_token", 502)
    }
    if (String(payload.token_type ?? "").toLowerCase() !== "bearer") {
      throw fail("KroWork 返回的 token_type 异常", 502)
    }
    const idToken = String(payload?.id_token ?? "")
    if (!idToken) throw fail("KroWork 未返回 ID Token", 502)
    const claims = await verifyIdToken(idToken, active.nonce)
    const account = await saveGrant({
      key: idToken,
      refresh: typeof payload?.refresh_token === "string" ? payload.refresh_token : undefined,
      userId: String(claims.sub),
      deviceId: randomUUID(),
    })
    void refreshAccountData(account).catch(() => undefined)
    return account.id
  }

  async function startLogin(): Promise<any> {
    // 已有进行中的登录时幂等处理：重新拉起授权窗口并返回同一个 URL，而不是报 409
    // （前端自动发起后再点「重新打开授权页」、或双击按钮都不该显示「登录失败」）。
    if (flow && (flow.status === "waiting" || flow.status === "exchanging") && Date.now() < flow.expiresAt) {
      if (flow.status === "waiting") openAuthWindow(flow)
      return {
        status: flow.status,
        url: flow.url,
        expiresAt: flow.expiresAt,
        browser: flow.browserPath,
      }
    }
    const state = randomToken()
    const nonce = randomToken()
    const verifier = randomToken()
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const expiresAt = Date.now() + 300_000
    const active: LoginFlow = {
      state,
      nonce,
      verifier,
      expiresAt,
      status: "waiting",
      error: "",
      accountId: "",
      url: "",
      browserPath: "",
    }
    flow = active
    const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 }, (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const page = (status: number, text: string) => {
        res.writeHead(status, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          connection: "close",
        })
        res.end(`<!doctype html><meta charset="utf-8"><title>KroWork</title><p>${text}</p>`)
      }
      if (req.method !== "GET" || url.pathname !== "/callback") {
        res.writeHead(404).end()
        return
      }
      if (
        url.searchParams.getAll("state").length !== 1 ||
        url.searchParams.get("state") !== active.state ||
        Date.now() >= active.expiresAt
      ) {
        page(400, "授权校验失败，请返回 codearts2api 重新发起登录。")
        return
      }
      const iss = url.searchParams.get("iss")
      if (iss !== null && iss !== cfg.realm) {
        page(400, "授权来源校验失败，请返回 codearts2api 重新发起登录。")
        return
      }
      const error = url.searchParams.get("error")
      const code = url.searchParams.get("code")
      if (error || !code || !/^[!-~]{1,4096}$/.test(code)) {
        active.status = "error"
        active.error = error ? `授权失败：${error}` : "授权未返回有效 code"
        closeFlowServer(active)
        page(400, "授权未完成，请返回 codearts2api 重试。")
        return
      }
      active.status = "exchanging"
      // 等换取与身份校验完成再回应页面，这样浏览器里看到的结果与界面一致。
      void exchangeCode(active, code)
        .then((accountId) => {
          active.status = "done"
          active.accountId = accountId
          closeFlowServer(active)
          page(200, "已收到授权并登录成功，请返回 codearts2api 查看，可以关闭此页。")
        })
        .catch((err) => {
          active.status = "error"
          active.error = errorMessage(err)
          console.warn("[krowork] browser login exchange failed:", errorMessage(err))
          closeFlowServer(active)
          page(400, "授权换取失败，请返回 codearts2api 查看原因后重试。")
        })
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error: any) =>
        reject(
          fail(
            error?.code === "EADDRINUSE"
              ? `登录端口 ${CALLBACK_PORT} 被占用，请先完成或取消其它 KroWork 登录`
              : `无法打开本机登录端口 ${CALLBACK_PORT}：${errorMessage(error)}`,
            409,
          ),
        ),
      )
      server.listen({ host: "127.0.0.1", port: CALLBACK_PORT, exclusive: true }, () => resolve())
    })
    server.unref()
    active.server = server
    const url = new URL(authUrl())
    url.search = new URLSearchParams({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: "openid",
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: challenge,
    }).toString()
    active.url = url.toString()
    // 由服务端拉起本机浏览器打开授权页（WebView2 里的 window.open 常被拦截）。
    openAuthWindow(active)
    return { status: "waiting", url: active.url, expiresAt, browser: active.browserPath }
  }

  function loginPoll(): any {
    if (!flow) return { status: "idle" }
    if (flow.status === "waiting" && Date.now() >= flow.expiresAt) {
      flow.status = "error"
      flow.error = "登录已超时，请重新发起"
      closeFlowServer(flow)
    }
    const account = flow.accountId ? store.account(flow.accountId) : undefined
    return {
      status: flow.status,
      error: flow.error,
      expiresAt: flow.expiresAt,
      url: flow.url,
      browser: flow.browserPath,
      ...(account ? { account: publicAccount(account) } : {}),
    }
  }

  function loginCancel(): any {
    if (flow && (flow.status === "waiting" || flow.status === "exchanging")) {
      flow.status = "cancelled"
      closeFlowServer(flow)
    }
    return { ok: true }
  }

  /* ── 对话 ── */
  async function upstreamChat(creds: KroCreds, model: KroModel, body: any, signal?: AbortSignal): Promise<Response> {
    const headers = authHeaders(creds, {
      "content-type": "application/json",
      Accept: body.stream === true ? "text/event-stream" : "application/json",
      "x-model": model.rawId,
    })
    if (model.protocol === "chat") {
      const url = `${cfg.llmBase}${model.proxyPath}/chat/completions`
      return request(
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ ...body, model: model.rawId }),
          ...(signal ? { signal } : {}),
        },
        120_000,
      )
    }
    if (model.protocol === "responses") {
      const input = translateToResponses(body)
      const url = `${cfg.llmBase}/openai/v1/responses`
      return request(
        url,
        {
          method: "POST",
          headers: { ...headers, Accept: "application/json" },
          body: JSON.stringify({ model: model.rawId, ...input, stream: false }),
          ...(signal ? { signal } : {}),
        },
        120_000,
      )
    }
    const url = `${cfg.llmBase}/anthropic/v1/messages`
    const messages = Array.isArray(body.messages) ? body.messages : []
    const system = messages
      .filter((m: any) => m.role === "system" || m.role === "developer")
      .map((m: any) => contentText(m.content))
      .join("\n\n")
    const rest = messages
      .filter((m: any) => m.role !== "system" && m.role !== "developer")
      .map((m: any) => ({ role: m.role, content: contentText(m.content) }))
    const payload = {
      model: model.rawId,
      max_tokens: Math.min(32_000, Number(body.max_tokens ?? body.max_completion_tokens ?? 4096) || 4096),
      ...(system ? { system } : {}),
      messages: rest,
      stream: false,
    }
    return request(
      url,
      {
        method: "POST",
        headers: { ...headers, "anthropic-version": "2023-06-01", Accept: "application/json" },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      },
      120_000,
    )
  }

  function contentText(content: unknown): string {
    if (typeof content === "string") return content
    if (!Array.isArray(content)) return ""
    return content
      .map((part: any) =>
        typeof part === "string"
          ? part
          : part?.type === "text" || typeof part?.text === "string"
            ? String(part.text ?? "")
            : "",
      )
      .join("")
  }

  function translateToResponses(body: any): Record<string, unknown> {
    const messages = Array.isArray(body.messages) ? body.messages : []
    const input = messages.map((message: any) => ({
      role: message.role === "developer" ? "system" : message.role,
      content: contentText(message.content),
    }))
    return { input, ...(body.max_tokens ? { max_output_tokens: body.max_tokens } : {}) }
  }

  async function replyText(upstream: Response, model: KroModel): Promise<string> {
    const payload = await readBody(upstream)
    if (model.protocol === "messages") {
      return Array.isArray(payload?.content)
        ? payload.content.map((part: any) => (part?.type === "text" ? String(part.text ?? "") : "")).join("")
        : ""
    }
    if (model.protocol === "responses") {
      if (typeof payload?.output_text === "string") return payload.output_text
      if (Array.isArray(payload?.output)) {
        return payload.output
          .flatMap((item: any) => (Array.isArray(item?.content) ? item.content : []))
          .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
          .join("")
      }
      return ""
    }
    return payload?.choices?.[0]?.message?.content ?? ""
  }

  /** 关闭轮换时当前生效的账号：显式指定的启用账号，否则第一个启用账号（对齐参考工程 fixed 语义）。 */
  function effectiveSelectedId(): string {
    if (store.state.settings?.rotate === true) return ""
    const explicit = store.state.accounts.find(
      (account) => account.id === store.state.extra.selectedId && account.enabled,
    )
    if (explicit) return explicit.id
    return store.state.accounts.find((account) => account.enabled)?.id ?? ""
  }

  function selectAccount(id: string): { selectedId: string } {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    if (!account.enabled) throw fail("请先启用该账号再指定为当前账号", 400)
    // 对齐参考工程：指定账号后停止轮换。
    store.state.extra.selectedId = id
    store.state.settings.rotate = false
    store.touch()
    return { selectedId: id }
  }

  function pickAccount(): StoredAccount {
    const enabled = store.state.accounts.filter((account) => account.enabled)
    if (enabled.length === 0) throw fail(`没有启用的 ${cfg.label} 账号，请先登录或导入凭据`, 401)
    if (store.state.settings?.rotate !== true) {
      const selected = enabled.find((account) => account.id === store.state.extra.selectedId)
      return selected ?? enabled[0]
    }
    const start = cursor++ % enabled.length
    return enabled[start]
  }

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录；模型名对不上目录直接回 400。
   */
  const modelCheck = createDailyModelCheck({
    bare: (requested) =>
      requested.startsWith(`${options.prefix}/`) ? requested.slice(options.prefix.length + 1) : requested,
    names: () => getCatalog().map((model) => model.rawId),
    refresh: async () => {
      const account = pickAccount()
      await callWithRenew(account, (creds) => discover(creds))
    },
    lastCheckDay: () =>
      typeof store.state.extra["lastModelCheckDay"] === "string" ? store.state.extra["lastModelCheckDay"] : undefined,
    setCheckDay: (day) => {
      store.state.extra["lastModelCheckDay"] = day
      store.touch()
    },
  })

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[krowork] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const raw = model.slice(options.prefix.length + 1)
    let entry = getCatalog().find((item) => item.rawId === raw)
    if (!entry) {
      const account = pickAccount()
      await callWithRenew(account, (creds) => discover(creds)).catch(() => undefined)
      entry = getCatalog().find((item) => item.rawId === raw)
    }
    if (!entry) {
      writeJson(res, 400, { error: `该模型不在 ${cfg.label} 目录中：${model}` })
      return
    }
    let account = pickAccount()
    try {
      let upstream = await upstreamChat(await ensureFreshCreds(account), entry, body, signal)
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => undefined)
        await renewGrant(account)
        upstream = await upstreamChat(accountCreds(account), entry, body, signal)
      }
      account.status = { ...account.status, lastUsedAt: Date.now() }
      store.touch()
      if (entry.protocol === "chat") {
        await relayOpenAiResponse(res, upstream, model)
        return
      }
      if (!upstream.ok) {
        const payload = await readBody(upstream).catch(() => null)
        writeJson(res, upstream.status, payload ?? { error: { message: `上游返回 HTTP ${upstream.status}` } })
        return
      }
      const content = await replyText(upstream, entry)
      if (!content) {
        writeJson(res, 502, { error: { message: "上游未返回有效文本" } })
        return
      }
      sendOpenAiText(res, {
        id: `chatcmpl-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        model,
        content,
        stream: body.stream === true,
      })
    } catch (error) {
      if (!res.headersSent) writeJson(res, (error as any)?.status ?? 502, { error: { message: errorMessage(error) } })
      else res.end()
    }
  }

  async function callModelText(account: StoredAccount, entry: KroModel, text: string): Promise<string> {
    const body = { model: entry.rawId, messages: [{ role: "user", content: text }], max_tokens: 48, stream: false }
    const upstream = await callWithRenew(account, async (creds) => {
      const response = await upstreamChat(creds, entry, body, AbortSignal.timeout(45_000))
      // 401/403 抛错交给 callWithRenew 续期并重试；其它状态由调用方统一报错。
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined)
        throw fail(`上游返回 HTTP ${response.status}`, response.status)
      }
      return response
    })
    if (!upstream.ok) throw fail(`上游返回 HTTP ${upstream.status}`, upstream.status)
    return String(await replyText(upstream, entry)).trim()
  }

  /* ── 签到（仅国内版） ── */
  async function checkinAccount(id: string, automatic = false): Promise<any> {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    if (region !== "cn") throw fail("KroWork 国际版不支持签到", 400)
    const mode = automatic ? "auto" : "manual"
    const logCheckin = (
      state: "done" | "skipped" | "blocked" | "unknown" | "error",
      message: string,
      points: number | null = null,
    ) =>
      appendParallelCheckin({
        channel: "kroworkcn",
        channelName: cfg.label,
        accountId: id,
        accountName: account.name,
        mode,
        state,
        message,
        points,
      })
    // 签到接口同样走 callWithRenew：令牌过期（过夜）时先续期再重试，避免第二天签到直接 401 失败。
    const checkinHeaders = (creds: KroCreds) =>
      authHeaders(creds, { Accept: "application/json", "X-User-Timezone": "Asia/Shanghai" })
    const checkinRequest = (path: string, init: { method?: string } = {}) =>
      callWithRenew(account, async (creds) => {
        const response = await request(
          `${cfg.commerceBase}/krow/commerce/checkin/${path}`,
          { ...init, headers: checkinHeaders(creds) },
          15000,
        )
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel().catch(() => undefined)
          throw fail(`KroWork 签到请求返回 HTTP ${response.status}`, response.status)
        }
        return response
      })
    let statusResponse: Response
    try {
      statusResponse = await checkinRequest("status")
    } catch (error) {
      logCheckin("error", errorMessage(error))
      throw error
    }
    const statusPayload = await readBody(statusResponse)
    const statusData = statusPayload?.data ?? statusPayload
    if (!statusResponse.ok) {
      const message = `KroWork 签到状态查询失败（HTTP ${statusResponse.status}）`
      logCheckin("error", message)
      throw fail(message, 502)
    }
    const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    if (statusData?.claimedToday === true) {
      account.status = { ...account.status, checkin: { day, state: "done", message: "今日已领取" } }
      store.touch()
      logCheckin("done", "今日已签到（已领取）", 0)
      return account.status.checkin
    }
    if (statusData?.canClaim === false) {
      account.status = { ...account.status, checkin: { day, state: "inactive", message: "当前没有可领取的每日积分" } }
      store.touch()
      logCheckin("blocked", "当前没有可领取的每日积分")
      return account.status.checkin
    }
    let claimResponse: Response
    try {
      claimResponse = await checkinRequest("claim", { method: "POST" })
    } catch (error) {
      logCheckin("error", errorMessage(error))
      throw error
    }
    const claimPayload = await readBody(claimResponse)
    const claimData = claimPayload?.data ?? claimPayload
    const state =
      claimResponse.ok && (claimData?.credits != null || claimData?.claimedToday === true) ? "done" : "error"
    const message =
      state === "done"
        ? claimData?.credits != null
          ? `已领取 ${Number(claimData.credits)} 积分`
          : "领取成功"
        : String(claimPayload?.message ?? "签到失败，请稍后重试")
    const points =
      state === "done" && claimData?.credits != null && Number.isFinite(Number(claimData.credits))
        ? Number(claimData.credits)
        : null
    account.status = { ...account.status, checkin: { day, state, message } }
    store.touch()
    logCheckin(state === "done" ? "done" : "error", message, points)
    return account.status.checkin
  }

  async function checkinAll(): Promise<any[]> {
    const results: any[] = []
    for (const account of store.state.accounts) {
      if (!account.enabled) continue
      try {
        results.push({ id: account.id, name: account.name, ...(await checkinAccount(account.id)) })
      } catch (error) {
        results.push({ id: account.id, name: account.name, state: "error", message: errorMessage(error) })
      }
    }
    return results
  }

  /* ── 备份 ── */
  function exportBundle(): any {
    const accounts = store.state.accounts.flatMap((account) => {
      const creds = openJson<KroCreds>(account.credsEnc, aad(account.id), key)
      if (!creds) return []
      return [
        {
          name: account.name,
          enabled: account.enabled,
          region,
          userId: creds.userId,
          deviceId: creds.deviceId,
          key: creds.key,
          refresh: creds.refresh ?? "",
        },
      ]
    })
    return { format: "krowork/accounts", version: 1, exported_at: new Date().toISOString(), region, accounts }
  }

  function importBundle(raw: unknown, mode: "merge" | "replace"): any {
    if (!raw || typeof raw !== "object") throw fail("不是有效的 KroWork 备份", 400)
    const root = raw as Record<string, any>
    const bundle = (root[region] && typeof root[region] === "object" ? root[region] : root) as Record<string, any>
    const entries = Array.isArray(bundle.accounts) ? bundle.accounts : []
    const valid = entries.filter(
      (entry: any) =>
        entry && typeof entry === "object" && typeof (entry.key ?? entry.idToken ?? entry.token) === "string",
    )
    if (valid.length === 0) throw fail("备份里没有可导入的 KroWork 账号", 400)
    let removed = 0
    if (mode === "replace") {
      removed = store.state.accounts.length
      store.state.accounts = []
    }
    let imported = 0
    let skipped = 0
    for (const entry of valid) {
      const token = String(entry.key ?? entry.idToken ?? entry.token)
      let userId = String(entry.userId ?? "")
      if (!userId) {
        try {
          userId = String(decodeJwtPart(token.split(".")[1]).sub ?? "")
        } catch {
          userId = ""
        }
      }
      if (!userId) continue
      if (store.state.accounts.some((account) => account.meta?.userId === userId)) {
        if (mode === "merge") {
          skipped += 1
          continue
        }
        store.state.accounts = store.state.accounts.filter((account) => account.meta?.userId !== userId)
      }
      const id = randomId("kro")
      store.state.accounts.push({
        id,
        name: String(entry.name ?? `KroWork ${userId.slice(0, 8)}`),
        enabled: entry.enabled !== false,
        credsEnc: seal(
          JSON.stringify({
            key: token,
            refresh: entry.refresh || undefined,
            userId,
            deviceId: String(entry.deviceId ?? randomUUID()),
          }),
          aad(id),
          key,
        ),
        meta: { userId, deviceId: String(entry.deviceId ?? "") },
        status: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      imported += 1
    }
    if (
      store.state.extra.selectedId &&
      !store.state.accounts.some((account) => account.id === store.state.extra.selectedId)
    ) {
      store.state.extra.selectedId = ""
    }
    store.touch()
    return { imported, skipped, removed, mode }
  }

  const service: ParallelService = {
    slug: region === "cn" ? "kroworkcn" : "krowork",
    prefix: options.prefix,
    displayName: cfg.label,
    system() {
      return {
        slug: region === "cn" ? "kroworkcn" : "krowork",
        prefix: options.prefix,
        displayName: cfg.label,
        region,
        accounts: store.state.accounts.length,
        models: allModelViews().filter((model) => model.available).length,
        supportsCheckin: region === "cn",
      }
    },
    settings: () => store.state.settings,
    async saveSettings(patch) {
      if (typeof patch.rotate === "boolean") store.state.settings.rotate = patch.rotate
      if (region === "cn" && typeof patch.autoCheckin === "boolean")
        store.state.settings.autoCheckin = patch.autoCheckin
      if (region === "cn" && typeof patch.checkinHour === "number" && Number.isFinite(patch.checkinHour)) {
        store.state.settings.checkinHour = Math.min(23, Math.max(0, Math.floor(patch.checkinHour)))
      }
      if (region === "global" && patch.proxy !== undefined) {
        try {
          store.state.settings.proxy = normalizeProxyConfig(patch.proxy, proxyConfig())
        } catch (error) {
          throw fail(errorMessage(error), 400)
        }
      }
      // 代理等设置保存后立即落盘，避免刚保存就退出时丢配置。
      await store.flush()
      return store.state.settings
    },
    async testProxy(body) {
      if (region !== "global") throw fail("仅 KroWork 国际版支持代理设置", 400)
      let config: ProxyConfig
      try {
        // 测试时强制视为启用，这样即使暂未保存也能校验主机/端口是否完整。
        config = normalizeProxyConfig({ ...proxyConfig(), ...body, enabled: true }, proxyConfig())
      } catch (error) {
        throw fail(errorMessage(error), 400)
      }
      const target = `${cfg.realm}/.well-known/openid-configuration`
      return testProxyConnection(config, target, 12_000)
    },
    accounts: () => store.state.accounts.map(publicAccount),
    selectedAccountId: () => effectiveSelectedId(),
    selectAccount: (id) => selectAccount(id),
    async importAccount(body) {
      const token = String(body.idToken ?? body.token ?? body.key ?? "").trim()
      if (!token) throw fail("请提供 KroWork 的 ID Token", 400)
      const claims = await verifyIdToken(token)
      const existing = store.state.accounts.find((account) => account.meta?.userId === claims.sub)
      const account = await saveGrant(
        {
          key: token,
          refresh:
            typeof body.refreshToken === "string"
              ? body.refreshToken
              : openJson<KroCreds>(existing?.credsEnc, aad(existing?.id ?? ""), key)?.refresh,
          userId: String(claims.sub),
          deviceId: typeof body.deviceId === "string" && body.deviceId ? body.deviceId : randomUUID(),
        },
        existing,
      )
      if (typeof body.name === "string" && body.name.trim() !== "") {
        account.name = body.name.trim()
        store.touch()
      }
      await refreshAccountData(account).catch(() => undefined)
      return publicAccount(account)
    },
    updateAccount(id, patch) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      if (patch.name !== undefined) account.name = patch.name
      if (patch.enabled !== undefined) {
        account.enabled = patch.enabled
        if (!account.enabled && store.state.extra.selectedId === id) store.state.extra.selectedId = ""
      }
      account.updatedAt = Date.now()
      store.touch()
      return publicAccount(account)
    },
    removeAccount(id) {
      store.state.accounts = store.state.accounts.filter((account) => account.id !== id)
      if (store.state.extra.selectedId === id) store.state.extra.selectedId = ""
      store.touch()
    },
    async refreshAccount(id) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      return refreshAccountData(account)
    },
    async testAccount(id) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      const model = getCatalog()[0]
      if (!model) throw fail("请先刷新模型目录", 400)
      const started = Date.now()
      const text = await callModelText(account, model, "Reply OK only.")
      if (!text) throw fail("上游未返回有效文本", 502)
      return {
        ok: true,
        model: `${options.prefix}/${model.rawId}`,
        latencyMs: Date.now() - started,
        reply: text.slice(0, 80),
      }
    },
    ...(region === "cn" ? { checkinAccount, checkinAll } : {}),
    async modelsPayload() {
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    async refreshModels() {
      const account = pickAccount()
      await callWithRenew(account, (creds) => discover(creds))
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    async setModelHidden(slug, hidden) {
      const full = slug.includes("/") ? slug : `${options.prefix}/${slug}`
      store.setHidden(full, hidden)
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    loginStart: () => startLogin(),
    loginPoll: () => loginPoll(),
    loginCancel: () => loginCancel(),
    exportBundle: () => exportBundle(),
    importBundle: (raw, mode) => importBundle(raw, mode),
    listModelsOpenAi() {
      return allModelViews()
        .filter((model) => model.available)
        .map((model) => ({
          id: model.id,
          object: "model",
          created: 0,
          owned_by: region === "global" ? "krowork-global" : "krowork-cn",
          name: model.name,
          context_window: Math.max(model.contextWindow, 1_000_000),
          max_tokens: model.maxTokens,
          input: model.images ? ["text", "image"] : ["text"],
          max_output_tokens: model.maxTokens,
          supports_tools: model.toolCall === true,
          available: model.available,
        }))
    },
  }

  const dayKey = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  let timer: NodeJS.Timeout | undefined
  async function maintain(): Promise<void> {
    if (maintaining) return
    maintaining = true
    try {
      // 自动保活：所有启用账号在 ID Token 到期前用 refresh_token 续期；
      // 过夜后令牌过期会导致第二天签到/对话直接 401，这里必须独立于自动签到开关持续运行。
      for (const account of store.state.accounts) {
        if (!account.enabled) continue
        const creds = openJson<KroCreds>(account.credsEnc, aad(account.id), key)
        if (!creds?.refresh) continue
        const expiresAt = tokenExpiresAt(creds.key)
        const due =
          expiresAt > 0
            ? expiresAt <= Date.now() + TOKEN_RENEW_LEAD_MS
            : Date.now() - (lastRenewedAt.get(account.id) ?? 0) >= 20 * 60_000
        if (!due) continue
        if ((renewBlockedUntil.get(account.id) ?? 0) > Date.now()) continue
        await renewGrant(account).catch(() => undefined)
      }
      // 自动签到按每 10 分钟一轮节流（定时器本身每分钟触发一次，让令牌续期更及时）。
      if (region !== "cn" || store.state.settings.autoCheckin !== true) return
      if (Date.now() - lastCheckinSweepAt < CHECKIN_SWEEP_INTERVAL_MS) return
      lastCheckinSweepAt = Date.now()
      const hour = new Date(Date.now() + 8 * 3600_000).getUTCHours()
      const checkinHour = Number.isFinite(Number(store.state.settings.checkinHour))
        ? Number(store.state.settings.checkinHour)
        : 9
      if (hour < checkinHour) return
      const day = dayKey()
      for (const account of store.state.accounts) {
        if (!account.enabled) continue
        if (account.status?.checkin?.day === day && account.status?.checkin?.state === "done") continue
        try {
          await checkinAccount(account.id, true)
        } catch {
          /* 自动签到失败不打断其它账号 */
        }
      }
    } finally {
      maintaining = false
    }
  }
  timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()
  // 启动后立即跑一轮保活：若服务停机期间令牌已过期，不用等下一个定时周期就能续期。
  void maintain()

  return {
    slug: service.slug,
    prefix: options.prefix,
    displayName: cfg.label,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => exportBundle(),
    importBundle: (raw, mode) => importBundle(raw, mode),
    async stop() {
      if (timer) clearInterval(timer)
      if (flow) {
        flow.status = "cancelled"
        closeFlowServer(flow)
      }
      await store.flush()
    },
  }
}
