/**
 * QuWork 平行渠道（前缀 `QuWork2/`）。
 *
 * 协议来源：PrivateServe `quwork-adapter/{index,accounts,rewards}.mjs` 与 `quwork-login.cjs`。
 * - 模型/对话：`https://llm.quwork.cn/v1`（OpenAI 兼容，直通 SSE）；
 * - 积分/签到：`https://llm.rrzu.com/api/user/*`（accessToken）；
 * - 网页登录：打开 `https://quwork.cn/chat/login`，CDP 读 localStorage `quwork-chat-auth`。
 */
import { randomUUID } from "node:crypto"
import type { ServerResponse } from "node:http"

import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import {
  fail,
  errorMessage,
  fetchWithTimeout,
  readBody,
  relayOpenAiResponse,
  sendOpenAiText,
  writeJson,
} from "../parallel-kit/http.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import {
  cdpEvaluate,
  createTempProfile,
  findChromium,
  freePort,
  killTree,
  launchBrowser,
  removeProfile,
  beijingDay,
  randomId,
} from "../parallel-kit/index.ts"
import type { ParallelChannel, ParallelService } from "../parallel-kit/types.ts"

const PREFIX = "QuWork2"
const LLM_BASE = "https://llm.quwork.cn/v1"
const REWARDS_BASE = "https://llm.rrzu.com/api/user/"
const LOGIN_URL = "https://quwork.cn/chat/login"
const LOGIN_SCRIPT = `(() => {
  try {
    const raw = localStorage.getItem("quwork-chat-auth");
    if (!raw) return null;
    const session = JSON.parse(raw)?.session;
    if (!session || !session.llmToken) return null;
    return JSON.stringify({
      llmToken: session.llmToken,
      accessToken: session.accessToken ?? "",
      userId: session.user?.id ?? "",
      expiresAt: session.expiresAt ?? 0
    });
  } catch { return null; }
})()`

interface QuCreds {
  llmToken: string
  accessToken?: string
  expiresAt?: number
  userId?: string
}

interface QuModel {
  rawId: string
  name: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  images: boolean
  toolCall: boolean
  creditMultiplier: number | null
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value)
  return null
}

export function normalizeQuworkModels(payload: any): QuModel[] {
  const data = payload?.data
  if (!Array.isArray(data)) throw fail("QuWork 模型目录格式异常", 502)
  const unique = new Map<string, QuModel>()
  for (const item of data) {
    const id = typeof item?.id === "string" ? item.id : ""
    if (!/^[a-z0-9][a-z0-9._:+/-]{0,141}$/i.test(id)) continue
    const tags: string[] = Array.isArray(item.ability_tags) ? item.ability_tags.map((tag: unknown) => String(tag)) : []
    if (tags.some((tag) => /^(image|video|audio|embedding|tts|rerank)$/i.test(tag))) continue
    if (/(^|[-_/])(embedding|rerank|tts|whisper|text-to-image|text-to-video)([-_/]|$)/i.test(id)) continue
    unique.set(id, {
      rawId: id,
      name: typeof item.display_name === "string" ? item.display_name : id,
      contextWindow: asNumber(item.context_length) ?? 0,
      maxTokens: asNumber(item.max_tokens) ?? 0,
      reasoning: tags.some((tag) => tag === "reasoning" || tag === "thinking"),
      images: tags.includes("vision"),
      toolCall: tags.includes("tools"),
      creditMultiplier: asNumber(item.credit_multiplier),
    })
  }
  return [...unique.values()]
}

function expiryMs(value: unknown): number {
  if (!value) return 0
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) && parsed > Date.now() ? parsed : 0
}

export async function createQuWork(options: { dataDir: string }): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir, {
    settings: { rotate: false, strategy: "round-robin", autoCheckin: false, checkinHour: 9 },
    extra: { selectedId: "" },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["QUWORK2_SECRET_KEY"])
  const aad = (id: string) => `quwork2:${id}`
  let cursor = 0
  let timer: NodeJS.Timeout | undefined
  let maintaining = false

  function accountCreds(account: StoredAccount): QuCreds {
    const creds = openJson<QuCreds>(account.credsEnc, aad(account.id), key)
    if (!creds?.llmToken) throw fail("QuWork 凭据已损坏，请重新导入", 401)
    return creds
  }

  function publicAccount(account: StoredAccount): any {
    const creds = openJson<QuCreds>(account.credsEnc, aad(account.id), key)
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      userId: creds?.userId ?? "",
      creditsAvailable: Boolean(creds?.accessToken),
      models: Number(account.status?.models ?? 0),
      credits: account.status?.credits ?? null,
      reward: account.status?.reward ?? null,
      error: String(account.status?.error ?? ""),
      lastCheckedAt: Number(account.status?.lastCheckedAt ?? 0),
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function getCatalog(): QuModel[] {
    const cached = store.state.extra.catalog
    return Array.isArray(cached) ? cached : []
  }

  function setCatalog(models: QuModel[]) {
    store.state.extra.catalog = models
    store.touch()
  }

  function allModelViews() {
    const hidden = new Set(store.state.hidden)
    return getCatalog().map((model) => {
      const id = `${PREFIX}/${model.rawId}`
      return {
        id,
        slug: id,
        rawId: model.rawId,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        reasoning: model.reasoning,
        images: model.images,
        toolCall: model.toolCall,
        creditMultiplier: model.creditMultiplier,
        available: !hidden.has(id),
      }
    })
  }

  async function discover(creds: QuCreds): Promise<QuModel[]> {
    const response = await fetchWithTimeout(
      `${LLM_BASE}/models`,
      { headers: { Authorization: `Bearer ${creds.llmToken}`, Accept: "application/json" } },
      20_000,
    )
    const payload = await readBody(response)
    if (!response.ok) throw fail(`QuWork 模型目录失败（HTTP ${response.status}）`, response.status === 401 ? 401 : 502)
    const models = normalizeQuworkModels(payload)
    if (models.length === 0) throw fail("QuWork 未返回可用对话模型", 502)
    setCatalog(models)
    return models
  }

  async function rewardsApi(creds: QuCreds, path: string, claim = false): Promise<any> {
    if (!creds.accessToken) throw fail("查询积分和签到需要网页登录（缺少 accessToken）", 400)
    const response = await fetchWithTimeout(
      `${REWARDS_BASE}${path}`,
      {
        method: claim ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          Accept: "application/json",
          ...(claim ? { "content-type": "application/json" } : {}),
        },
        ...(claim ? { body: "{}" } : {}),
      },
      15_000,
    )
    const payload = await readBody(response)
    if (
      payload?.success === false &&
      /^(401|403|token_expired|unauthorized)$/i.test(String(payload?.code ?? payload?.data?.error_code ?? ""))
    ) {
      throw fail("QuWork 网页登录已过期，请重新登录", 401)
    }
    if (!response.ok || !payload?.data || payload.success === false) throw fail("QuWork 账号服务暂不可用", 502)
    return payload.data
  }

  async function fetchCredits(creds: QuCreds): Promise<any> {
    const data = await rewardsApi(creds, "self")
    const points = data?.points_entitlement
    if (!points) throw fail("QuWork 暂未返回积分信息", 502)
    const value = (n: unknown) =>
      n != null && String(n).trim() !== "" && Number.isFinite(Number(n)) ? Number(n) : null
    const expiring = [
      { type: "limited", amount: value(points.limited_points), at: expiryMs(points.limited_points_expires_at) },
      {
        type: "subscription",
        amount: value(points.active_subscription?.remaining_points),
        at: expiryMs(points.active_subscription?.expires_at),
      },
    ]
      .filter((entry) => (entry.amount ?? 0) > 0 && entry.at > 0)
      .sort((a, b) => a.at - b.at)
    return {
      total: value(points.total_points),
      permanent: value(points.permanent_points),
      limited: value(points.limited_points),
      subscription: value(points.active_subscription?.remaining_points),
      expiresAt: expiring[0]?.at ?? null,
      expiring,
      updatedAt: Date.now(),
    }
  }

  async function refreshAccessToken(account: StoredAccount, creds: QuCreds): Promise<QuCreds> {
    if (!creds.accessToken) throw fail("缺少网页登录凭据，无法续期", 400)
    // 参考工程：续期接口是 GET /api/user/refresh（不是 POST）。
    const data = await rewardsApi(creds, "refresh")
    if (!data?.token) throw fail("QuWork 积分登录续期失败，请重新网页登录", 401)
    const next: QuCreds = {
      ...creds,
      accessToken: String(data.token),
      ...(data.expire ? { expiresAt: expiryMs(data.expire) } : {}),
    }
    account.credsEnc = seal(JSON.stringify(next), aad(account.id), key)
    store.touch()
    return next
  }

  async function refreshAccountData(account: StoredAccount, force = false): Promise<any> {
    const creds = accountCreds(account)
    try {
      const models = await discover(creds)
      account.status = { ...account.status, models: models.length, error: "", lastCheckedAt: Date.now() }
      if (creds.accessToken) {
        try {
          account.status = { ...account.status, credits: await fetchCredits(creds) }
        } catch (error) {
          const status = (error as any)?.status
          if (status === 401) {
            try {
              const renewed = await refreshAccessToken(account, creds)
              account.status = { ...account.status, credits: await fetchCredits(renewed) }
            } catch (renewError) {
              account.status = { ...account.status, error: errorMessage(renewError) }
            }
          } else if (force || !account.status?.credits) {
            account.status = { ...account.status, error: errorMessage(error) }
          }
        }
      }
    } catch (error) {
      account.status = { ...account.status, error: errorMessage(error), lastCheckedAt: Date.now() }
      throw error
    } finally {
      store.touch()
    }
    return publicAccount(account)
  }

  function effectiveSelectedId(): string {
    if (store.state.settings?.rotate === true) return ""
    const enabled = store.state.accounts.filter((account) => account.enabled)
    const explicit = enabled.find((account) => account.id === store.state.extra.selectedId)
    return (explicit ?? enabled[0])?.id ?? ""
  }

  function selectAccount(id: string): { selectedId: string } {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    if (!account.enabled) throw fail("请先启用该账号再指定为当前账号", 400)
    // 对齐参考工程：指定账号后停止轮换与按策略挑选。
    store.state.extra.selectedId = id
    store.state.settings.rotate = false
    store.touch()
    return { selectedId: id }
  }

  function pickCandidates(pinAccountId?: string): StoredAccount[] {
    const enabled = store.state.accounts.filter((account) => account.enabled)
    if (enabled.length === 0) throw fail("没有启用的 QuWork2 账号，请先登录或导入令牌", 401)
    if (pinAccountId) return enabled.filter((account) => account.id === pinAccountId)
    const selectedId = String(store.state.extra.selectedId ?? "")
    // 指定了账号就固定用它（即使开着轮换，也等同参考工程「指定账号后停止轮换」）。
    const selected = enabled.find((account) => account.id === selectedId)
    if (selected) return [selected]
    if (store.state.settings.rotate !== true) return [enabled[0]]
    const start = cursor++ % enabled.length
    return [...enabled.slice(start), ...enabled.slice(0, start)]
  }

  /** 按设置里的策略（余额优先 / 到期优先）给轮换候选排序；参考工程同样只比较有明确余额/到期时间的积分。 */
  async function prioritizeCandidates(accounts: StoredAccount[]): Promise<StoredAccount[]> {
    const strategy = String(store.state.settings.strategy ?? "round-robin")
    if (!["balance", "expiry"].includes(strategy) || accounts.length < 2) return accounts
    const snapshots = new Map<string, any>()
    await Promise.all(
      accounts.map(async (account) => {
        try {
          const creds = accountCreds(account)
          if (!creds.accessToken) return
          const cached = account.status?.credits
          if (cached && Date.now() - Number(cached.updatedAt ?? 0) < 60_000) {
            snapshots.set(account.id, cached)
            return
          }
          snapshots.set(account.id, await fetchCredits(creds))
        } catch {
          /* 未知余额按轮换顺序兜底 */
        }
      }),
    )
    const now = Date.now()
    const rank = (account: StoredAccount): number => {
      const snapshot = snapshots.get(account.id)
      if (snapshot?.total === 0) return Number.POSITIVE_INFINITY
      if (strategy === "balance") return snapshot?.total > 0 ? -Number(snapshot.total) : 0
      return snapshot?.expiresAt > now ? Number(snapshot.expiresAt) : Number.MAX_SAFE_INTEGER
    }
    return accounts.slice().sort((a, b) => rank(a) - rank(b))
  }

  function saveAccount(creds: QuCreds, name: string, existing?: StoredAccount): StoredAccount {
    const id = existing?.id ?? randomId("quw")
    const account: StoredAccount = {
      id,
      name: existing?.name ?? (name || `QuWork ${creds.userId?.slice(0, 8) || creds.llmToken.slice(-6)}`),
      enabled: true,
      credsEnc: seal(JSON.stringify(creds), aad(id), key),
      meta: { userId: creds.userId ?? "" },
      status: existing?.status ?? {},
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    }
    const index = store.state.accounts.findIndex(
      (item) =>
        item.id === id || (creds.userId !== undefined && creds.userId !== "" && item.meta?.userId === creds.userId),
    )
    if (index === -1) store.state.accounts.push(account)
    else
      store.state.accounts[index] = {
        ...account,
        id: store.state.accounts[index].id,
        createdAt: store.state.accounts[index].createdAt,
      }
    store.touch()
    return index === -1 ? account : store.state.accounts[index]
  }

  /* ── 网页登录（CDP 读 localStorage） ── */
  interface LoginState {
    status: "idle" | "waiting" | "done" | "error" | "cancelled"
    error: string
    browser: string
    errorAt?: number
    accountId?: string
  }
  let login: LoginState = { status: "idle", error: "", browser: "" }
  let loginChild: any
  let loginProfile = ""

  function stopLoginBrowser() {
    killTree(loginChild)
    loginChild = undefined
    if (loginProfile) {
      removeProfile(loginProfile)
      loginProfile = ""
    }
  }

  async function startBrowserLogin(): Promise<any> {
    // 已有等待中的登录窗口时幂等返回（重复点击不报 409）。
    if (login.status === "waiting") {
      return { status: "waiting", browser: login.browser, url: LOGIN_URL, expiresAt: Date.now() + 5 * 60_000 }
    }
    const exe = findChromium()
    if (!exe) throw fail("没有找到 Chrome 或 Edge；可手动导入 QuWork 模型令牌", 400)
    const port = await freePort(9960, 9999)
    loginProfile = createTempProfile("c2a-quwork")
    loginChild = await launchBrowser({
      exe,
      args: [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${loginProfile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "--exclude-switches=enable-automation",
        "--remote-allow-origins=*",
        LOGIN_URL,
      ],
      cdpPort: port,
      visible: true,
    })
    login = { status: "waiting", error: "", browser: exe }
    const activeProfile = loginProfile
    void (async () => {
      try {
        const raw = await cdpEvaluate(port, LOGIN_SCRIPT, {
          urlPattern: /(^|\/\/)quwork\.cn\//,
          timeoutMs: 5 * 60_000,
          intervalMs: 2000,
        })
        if (login.status !== "waiting") return
        if (typeof raw !== "string" || raw === "") throw fail("等待 QuWork 登录超时（请在打开的窗口中完成登录）", 401)
        const session = JSON.parse(raw) as {
          llmToken: string
          accessToken?: string
          userId?: string
          expiresAt?: number
        }
        const account = saveAccount(
          {
            llmToken: String(session.llmToken),
            ...(session.accessToken ? { accessToken: String(session.accessToken) } : {}),
            ...(session.userId ? { userId: String(session.userId) } : {}),
            ...(session.expiresAt ? { expiresAt: expiryMs(session.expiresAt) } : {}),
          },
          "",
        )
        void refreshAccountData(account).catch(() => undefined)
        login = { status: "done", error: "", browser: "", accountId: account.id }
        stopLoginBrowser()
      } catch (error) {
        if (login.status === "waiting") login = { status: "error", error: errorMessage(error), browser: "" }
        stopLoginBrowser()
      } finally {
        if (loginProfile === activeProfile) {
          loginProfile = ""
          removeProfile(activeProfile)
        }
      }
    })()
    return { status: "waiting", browser: exe, url: LOGIN_URL, expiresAt: Date.now() + 5 * 60_000 }
  }

  function loginPoll(): any {
    if (login.status === "waiting" && Date.now() > Date.now() + 5 * 60_000) {
      /* never reached; keep as waiting */
    }
    const account = login.accountId ? store.account(login.accountId) : undefined
    return {
      status: login.status,
      error: login.error,
      browser: login.browser,
      ...(account ? { account: publicAccount(account) } : {}),
    }
  }

  function loginCancel(): any {
    if (login.status === "waiting") {
      login = { status: "cancelled", error: "", browser: "" }
      stopLoginBrowser()
    }
    return { ok: true }
  }

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录；模型名对不上目录直接回 400。
   */
  const modelCheck = createDailyModelCheck({
    bare: (requested) => (requested.startsWith(`${PREFIX}/`) ? requested.slice(PREFIX.length + 1) : requested),
    names: () => getCatalog().map((model) => model.rawId),
    refresh: async () => {
      await discover(accountCreds(pickCandidates()[0]))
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
      console.warn(`[quwork2] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const raw = model.slice(PREFIX.length + 1)
    let entry = getCatalog().find((item) => item.rawId === raw)
    if (!entry) {
      try {
        const first = pickCandidates()[0]
        const models = await discover(accountCreds(first))
        setCatalog(models)
      } catch {
        /* ignore */
      }
      entry = getCatalog().find((item) => item.rawId === raw)
    }
    if (!entry) {
      writeJson(res, 400, { error: `该模型不在 QuWork2 目录中：${model}` })
      return
    }
    let candidates: StoredAccount[]
    try {
      candidates = await prioritizeCandidates(pickCandidates())
    } catch (error) {
      writeJson(res, (error as any)?.status ?? 401, { error: { message: errorMessage(error) } })
      return
    }
    let lastError: any = null
    for (const account of candidates) {
      try {
        const creds = accountCreds(account)
        const upstream = await fetchWithTimeout(
          `${LLM_BASE}/chat/completions`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${creds.llmToken}`,
              "content-type": "application/json",
              Accept: body.stream === true ? "text/event-stream" : "application/json",
            },
            body: JSON.stringify({ ...body, model: entry.rawId }),
            ...(signal ? { signal } : {}),
          },
          120_000,
        )
        if (!upstream.ok) {
          const errorPayload = await readBody(upstream).catch(() => null)
          const status = upstream.status
          lastError = fail(`QuWork 返回 HTTP ${status}`, status)
          if (candidates.length > 1 && [401, 402, 403, 429, 500, 502, 503, 504].includes(status)) continue
          writeJson(res, status, errorPayload ?? { error: { message: `QuWork 返回 HTTP ${status}` } })
          return
        }
        account.status = { ...account.status, lastUsedAt: Date.now() }
        store.touch()
        await relayOpenAiResponse(res, upstream, model)
        return
      } catch (error) {
        lastError = error
        if (candidates.length > 1 && [401, 402, 403, 429, 500, 502, 503, 504].includes(Number((error as any)?.status)))
          continue
        break
      }
    }
    if (!res.headersSent)
      writeJson(res, (lastError as any)?.status ?? 502, {
        error: { message: errorMessage(lastError ?? "QuWork 请求失败") },
      })
    else res.end()
  }

  const autoAttempted = new Map<string, string>()

  async function checkinAccount(id: string, automatic = false): Promise<any> {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    const day = beijingDay()
    const mode = automatic ? "auto" : "manual"
    const logCheckin = (
      state: "done" | "skipped" | "blocked" | "unknown" | "error",
      message: string,
      points: number | null = null,
    ) =>
      appendParallelCheckin({
        channel: "quwork2",
        channelName: "QuWork",
        accountId: id,
        accountName: account.name,
        mode,
        state,
        message,
        points,
      })
    const previous = account.status?.reward
    if (previous?.day === day && previous?.state === "done") {
      logCheckin("done", String(previous.message ?? "今日已签到"), 0)
      return previous
    }
    let creds = accountCreds(account)
    if (!creds.accessToken) {
      const message = "请先用网页登录 QuWork，模型令牌不支持签到"
      logCheckin("blocked", message)
      throw fail(message, 400)
    }
    const record = (state: string, message: string) => {
      account.status = { ...account.status, reward: { day, state, message, at: Date.now() } }
      store.touch()
      return account.status.reward
    }
    // 参考工程：积分接口 401/403 时先续期 accessToken 再重试一次。
    const callWithRenew = async <T>(fn: (current: QuCreds) => Promise<T>): Promise<T> => {
      try {
        return await fn(creds)
      } catch (error) {
        const status = (error as any)?.status
        if (status === 401 || status === 403) {
          creds = await refreshAccessToken(account, creds)
          return await fn(creds)
        }
        throw error
      }
    }
    let status: any
    try {
      status = await callWithRenew((current) => rewardsApi(current, "daily-reward/status"))
    } catch (error) {
      const message = `${errorMessage(error)}（未能核对签到状态，本次未提交领取）`
      logCheckin("error", message)
      throw fail(message, (error as any)?.status ?? 502)
    }
    if (status?.claimed === true) {
      const done = record("done", "今日已签到")
      logCheckin("done", "今日已签到", 0)
      return done
    }
    if (previous?.day === day && previous?.state === "unknown") {
      logCheckin("unknown", String(previous.message ?? "领取结果待确认"))
      return previous
    }
    if (status?.wechat_required) {
      const blocked = record("blocked", "请先在 QuWork 绑定微信")
      logCheckin("blocked", "请先在 QuWork 绑定微信")
      return blocked
    }
    if (status?.can_claim !== true) {
      const blocked = record("blocked", "当前不可领取")
      logCheckin("blocked", "当前不可领取")
      return blocked
    }
    if (automatic && store.state.settings.autoCheckin !== true) {
      logCheckin("skipped", "自动签到已关闭")
      return previous
    }
    // 提交前先落「待确认」，避免结果丢失后重复提交。
    await record("unknown", "领取结果待确认，请到 QuWork 核对")
    let result: any
    try {
      result = await callWithRenew((current) => rewardsApi(current, "daily-reward/claim", true))
    } catch (error) {
      if ((error as any)?.status === 405) {
        const unknown = record("unknown", "领取结果待确认，今天仅核对状态。")
        logCheckin("unknown", "领取结果待确认，今天仅核对状态。")
        return unknown
      }
      const unknown = record("unknown", "领取结果待确认，请到 QuWork 核对")
      logCheckin("unknown", "领取结果待确认，请到 QuWork 核对")
      return unknown
    }
    if (result?.granted !== true && result?.claimed !== true) {
      const unknown = record("unknown", "领取结果待确认，请到 QuWork 核对")
      logCheckin("unknown", "领取结果待确认，请到 QuWork 核对")
      return unknown
    }
    const points = Number(result?.points)
    const message = Number.isFinite(points) && points > 0 ? `签到成功，+${points} 积分` : "今日已签到"
    const done = record("done", message)
    logCheckin("done", message, Number.isFinite(points) && points > 0 ? points : 0)
    // 签到成功后刷新积分余额（参考工程同样在成功后刷新）。
    void fetchCredits(creds)
      .then((credits) => {
        account.status = { ...account.status, credits }
        store.touch()
      })
      .catch(() => undefined)
    return done
  }

  async function checkinAll(automatic = false): Promise<any[]> {
    const results: any[] = []
    const day = beijingDay()
    for (const account of store.state.accounts) {
      if (!account.enabled) continue
      const creds = openJson<QuCreds>(account.credsEnc, aad(account.id), key)
      if (!creds?.accessToken) continue
      if (automatic) {
        if (autoAttempted.get(account.id) === day) continue
        autoAttempted.set(account.id, day)
      }
      try {
        results.push({ id: account.id, name: account.name, ...(await checkinAccount(account.id, automatic)) })
      } catch (error) {
        results.push({ id: account.id, name: account.name, state: "error", message: errorMessage(error) })
      }
    }
    return results
  }

  async function maintain(): Promise<void> {
    if (maintaining) return
    maintaining = true
    try {
      for (const account of store.state.accounts) {
        if (!account.enabled) continue
        const creds = openJson<QuCreds>(account.credsEnc, aad(account.id), key)
        if (creds?.accessToken && creds.expiresAt && creds.expiresAt < Date.now() + 300_000) {
          await refreshAccessToken(account, creds).catch(() => undefined)
        }
      }
      if (store.state.settings.autoCheckin === true) {
        const hour = new Date(Date.now() + 8 * 3600_000).getUTCHours()
        const checkinHour = Number.isFinite(Number(store.state.settings.checkinHour))
          ? Number(store.state.settings.checkinHour)
          : 9
        if (hour >= checkinHour) await checkinAll(true)
      }
    } finally {
      maintaining = false
    }
  }

  function exportBundle(): any {
    const accounts = store.state.accounts.flatMap((account) => {
      const creds = openJson<QuCreds>(account.credsEnc, aad(account.id), key)
      if (!creds) return []
      return [{ name: account.name, enabled: account.enabled, ...creds }]
    })
    return { format: "quwork2/accounts", version: 1, exported_at: new Date().toISOString(), accounts }
  }

  function importBundle(raw: unknown, mode: "merge" | "replace"): any {
    if (!raw || typeof raw !== "object") throw fail("不是有效的 QuWork2 备份", 400)
    const root = raw as Record<string, any>
    const bundle = root.quwork2 && typeof root.quwork2 === "object" ? root.quwork2 : root
    const entries = Array.isArray(bundle.accounts) ? bundle.accounts : []
    const valid = entries.filter(
      (entry: any) => entry && typeof entry.llmToken === "string" && entry.llmToken.trim() !== "",
    )
    if (valid.length === 0) throw fail("备份里没有可导入的 QuWork2 账号", 400)
    let removed = 0
    if (mode === "replace") {
      removed = store.state.accounts.length
      store.state.accounts = []
    }
    let imported = 0
    let skipped = 0
    for (const entry of valid) {
      const mock: QuCreds = {
        llmToken: String(entry.llmToken),
        ...(entry.accessToken ? { accessToken: String(entry.accessToken) } : {}),
        ...(entry.userId ? { userId: String(entry.userId) } : {}),
        ...(entry.expiresAt ? { expiresAt: expiryMs(entry.expiresAt) } : {}),
      }
      const exists = store.state.accounts.find((account) => {
        const creds = openJson<QuCreds>(account.credsEnc, aad(account.id), key)
        return creds?.llmToken === mock.llmToken || (mock.userId && creds?.userId === mock.userId)
      })
      if (exists) {
        if (mode === "merge") {
          skipped += 1
          continue
        }
        store.state.accounts = store.state.accounts.filter((account) => account !== exists)
      }
      const id = randomId("quw")
      store.state.accounts.push({
        id,
        name: String(entry.name ?? `QuWork ${mock.userId?.slice(0, 8) || mock.llmToken.slice(-6)}`),
        enabled: entry.enabled !== false,
        credsEnc: seal(JSON.stringify(mock), aad(id), key),
        meta: { userId: mock.userId ?? "" },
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
    slug: "quwork2",
    prefix: PREFIX,
    displayName: "QuWork",
    system() {
      return {
        slug: "quwork2",
        prefix: PREFIX,
        displayName: "QuWork",
        accounts: store.state.accounts.length,
        models: allModelViews().filter((model) => model.available).length,
        supportsCheckin: true,
        supportsBrowserLogin: true,
      }
    },
    settings: () => store.state.settings,
    saveSettings(patch) {
      if (typeof patch.rotate === "boolean") store.state.settings.rotate = patch.rotate
      if (typeof patch.autoCheckin === "boolean") store.state.settings.autoCheckin = patch.autoCheckin
      if (typeof patch.checkinHour === "number" && Number.isFinite(patch.checkinHour)) {
        store.state.settings.checkinHour = Math.min(23, Math.max(0, Math.floor(patch.checkinHour)))
      }
      if (["round-robin", "balance", "expiry"].includes(String(patch.strategy)))
        store.state.settings.strategy = patch.strategy
      store.touch()
      return store.state.settings
    },
    accounts: () => store.state.accounts.map(publicAccount),
    selectedAccountId: () => effectiveSelectedId(),
    selectAccount: (id) => selectAccount(id),
    async importAccount(body) {
      const llmToken = String(body.llmToken ?? body.token ?? "").trim()
      if (!llmToken) throw fail("请提供 QuWork 模型令牌（llmToken）", 400)
      const existing = store.state.accounts.find((account) => {
        const creds = openJson<QuCreds>(account.credsEnc, aad(account.id), key)
        return creds?.llmToken === llmToken || (body.userId && creds?.userId === String(body.userId))
      })
      const account = saveAccount(
        {
          llmToken,
          ...(typeof body.accessToken === "string" && body.accessToken.trim() !== ""
            ? { accessToken: body.accessToken.trim() }
            : {}),
          ...(typeof body.userId === "string" && body.userId.trim() !== "" ? { userId: body.userId.trim() } : {}),
          ...(body.expiresAt ? { expiresAt: expiryMs(body.expiresAt) } : {}),
        },
        String(body.name ?? ""),
        existing,
      )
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
      return refreshAccountData(account, true)
    },
    async testAccount(id) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      let model = getCatalog()[0]
      if (!model) {
        await discover(accountCreds(account))
        model = getCatalog()[0]
      }
      if (!model) throw fail("请先刷新模型目录", 400)
      const started = Date.now()
      const response = await fetchWithTimeout(
        `${LLM_BASE}/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accountCreds(account).llmToken}`,
            "content-type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            model: model.rawId,
            messages: [{ role: "user", content: "只回复 OK" }],
            max_tokens: 128,
            stream: false,
          }),
        },
        45_000,
      )
      const payload = await readBody(response)
      const reply = String(payload?.choices?.[0]?.message?.content ?? "").trim()
      if (!response.ok || reply === "") throw fail(`QuWork 未返回有效文本（HTTP ${response.status}）`, 502)
      return { ok: true, model: `${PREFIX}/${model.rawId}`, latencyMs: Date.now() - started, reply: reply.slice(0, 80) }
    },
    checkinAccount: (id) => checkinAccount(id, false),
    checkinAll: () => checkinAll(false),
    async modelsPayload() {
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    async refreshModels() {
      await discover(accountCreds(pickCandidates()[0]))
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    async setModelHidden(slug, hidden) {
      const full = slug.includes("/") ? slug : `${PREFIX}/${slug}`
      store.setHidden(full, hidden)
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    loginStart: () => startBrowserLogin(),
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
          owned_by: "quwork",
          name: model.name,
          context_window: Math.max(model.contextWindow, 1_000_000),
          max_tokens: model.maxTokens,
          input: model.images ? ["text", "image"] : ["text"],
          max_output_tokens: model.maxTokens,
          supports_tools: model.toolCall,
          available: model.available,
        }))
    },
  }

  timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  return {
    slug: "quwork2",
    prefix: PREFIX,
    displayName: "QuWork",
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => exportBundle(),
    importBundle: (raw, mode) => importBundle(raw, mode),
    async stop() {
      if (timer) clearInterval(timer)
      loginCancel()
      await store.flush()
    },
  }
}
