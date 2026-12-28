/**
 * astudio 平行渠道（astudio2/ 前缀）。
 *
 * 业务层移植自 astudio2api-main，Fastify 边界改写为 Express：
 * - `/v1/chat/completions` 的 model 以 `astudio2/` 开头时由本模块处理，其余仍反代 8326；
 * - 入口鉴权复用 codearts2api 的 callerGate，本模块只做账号池与上游转发；
 * - 管理 API 挂在 `/admin/api/astudio2/*`，由 codearts2api 的 adminGuard 保护。
 */
import { readFile } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import express from "express"

import {
  APP_VERSION,
  DEFAULT_CLIENT_TYPE,
  DEFAULT_STUDIO_VERSION,
  MODELS_BASE,
  UPSTREAM_BASE,
  WORKSPACE_BASE,
} from "./shared/constants.ts"
import type { AppConfig } from "./server/config.ts"
import { createServices, type Services } from "./server/services.ts"
import { exportAstudioBackup, importAstudioBackup } from "./server/backup.ts"
import { resolvePort } from "../../config/env.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { localDayKey, randomId } from "./server/util.ts"
import type { StoredApiKey } from "./server/store/schema.ts"
import { AstronError } from "./server/astron/types.ts"

export const ASTUDIO2_PREFIX = "astudio2/"

export interface Astudio2Options {
  home: string
  logger?: any
  adminPassword?: string
}

export interface ChatCallOptions {
  res: any
  body: any
  /** 兼容字段：`handleChat` 内部从 `body.model` 推导，调用方无需填。 */
  requestedModel?: string
  caller?: any
  signal?: AbortSignal
}

export interface Astudio2Handle {
  services: Services
  handleChat: (options: ChatCallOptions) => Promise<boolean>
  listModels: () => any[]
  router: any
  stop: () => Promise<void>
}

function configOf(options: Astudio2Options): AppConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir: join(options.home, "astudio2"),
    logLevel: process.env["ASTUDIO_LOG_LEVEL"] ?? "info",
    maxBodyMb: 32,
    maxConcurrency: 8,
    trustProxy: false,
    upstreamBase: UPSTREAM_BASE,
    modelsBase: MODELS_BASE,
    workspaceBase: WORKSPACE_BASE,
    studioVersion: DEFAULT_STUDIO_VERSION,
    clientType: DEFAULT_CLIENT_TYPE,
    ...(options.adminPassword === undefined ? {} : { adminPassword: options.adminPassword }),
  }
}

/** callerGate 已完成鉴权；这里构造 astudio2 业务层需要的最小 key 视图。 */
function callerKey(caller: any): StoredApiKey {
  const id = typeof caller?.id === "string" ? caller.id : "caller"
  return {
    id,
    name: typeof caller?.name === "string" ? caller.name : id,
    prefix: id.slice(0, 14),
    last4: id.slice(-4),
    keyHmac: "",
    enabled: true,
    allowedModels: [],
    boundAccountId: null,
    rpm: 0,
    createdAt: 0,
    lastUsedAt: Date.now(),
  }
}

/**
 * 枚举本机可供局域网访问的 IPv4 地址（非回环、非链路本地、非未指定），
 * 拼上 `/v1` 作为接入地址候选，供前端模型卡片展示与复制。
 *
 * 从宿主机本机打开 exe 窗口时 `window.location.origin` 会是 127.0.0.1，
 * 那个地址局域网其它设备用不了，所以这里由后端直接给出可达地址。
 */
function lanBaseUrls(): string[] {
  const port = resolvePort()
  const seen = new Set<string>()
  const out: string[] = []
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4") continue
      if (a.internal) continue
      const ip = a.address
      if (ip === "0.0.0.0" || ip.startsWith("169.254.") || ip.startsWith("127.")) continue
      if (seen.has(ip)) continue
      seen.add(ip)
      out.push(`http://${ip}:${port}/v1`)
    }
  }
  return out
}

function json(res: any, status: number, payload: unknown): void {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  })
  res.end(body)
}

function fail(res: any, status: number, message: string, code = "invalid_request_error"): void {
  json(res, status, { error: { message, type: status >= 500 ? "api_error" : "invalid_request_error", code } })
}

function bodyOf(req: any): Record<string, any> {
  return req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}
}

/** 创建 astudio2 渠道服务、管理路由和 v1 分流入。 */
export async function createAstudio2(options: Astudio2Options): Promise<Astudio2Handle> {
  const logger = options.logger
  const services = await createServices(configOf(options))
  services.scheduler.start()
  void services.catalog.refresh().catch((error: unknown) => {
    logger?.warn?.(`[astudio2] 模型目录刷新失败：${String(error)}`)
  })
  logger?.info?.(
    `[astudio2] 已启用（数据目录 ${services.config.dataDir}，账号 ${services.store.accounts.length} 个，模型 ${services.catalog.models.length} 个）`,
  )

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录并记住当日已校验；
   * 模型名对不上目录（含别名/显示名解析）时直接回 400，避免悄悄回退或上游报错。
   */
  const modelCheck = createDailyModelCheck({
    bare: (requested) => (requested.startsWith(ASTUDIO2_PREFIX) ? requested.slice(ASTUDIO2_PREFIX.length) : requested),
    names: () => services.catalog.models.map((model) => model.slug),
    refresh: () => services.catalog.refresh(),
    fetchedAt: () => services.catalog.current.fetchedAt,
    lastCheckDay: () => services.store.scheduler.lastModelCheckDay,
    setCheckDay: (day) => services.store.setScheduler({ lastModelCheckDay: day }),
    matches: (bare) => services.catalog.resolve(bare) !== undefined,
  })

  async function handleChat(call: ChatCallOptions): Promise<boolean> {
    const raw = call.body
    const model = typeof raw?.model === "string" ? raw.model.trim() : ""
    if (!model.startsWith(ASTUDIO2_PREFIX)) return false
    const requested = model
    const upstreamName = model.slice(ASTUDIO2_PREFIX.length)
    if (upstreamName === "") {
      fail(call.res, 400, "模型名不完整：astudio2/ 后缺少模型名")
      return true
    }
    if (await modelCheck.rejectMismatch(call.res, model)) {
      logger?.warn?.(`[astudio2] 模型名与上游目录不一致：${model}`)
      return true
    }
    const upstream = services.catalog.resolve(upstreamName)?.slug ?? upstreamName
    const controller = new AbortController()
    const onClose = (): void => {
      if (!call.res.writableEnded) controller.abort()
    }
    call.res.once("close", onClose)
    const external = call.signal
    const onExternalAbort = (): void => controller.abort()
    if (external?.aborted) controller.abort()
    else external?.addEventListener("abort", onExternalAbort, { once: true })
    try {
      await services.chat.handle(call.res, {
        key: callerKey(call.caller),
        body: { ...raw, model: upstream },
        requestedModel: requested,
        upstreamModel: upstream,
        signal: controller.signal,
        requestId: randomId("req"),
        idleMs: Math.max(services.store.settings.idleTimeoutSeconds, 10) * 1000,
      })
    } finally {
      call.res.off("close", onClose)
      external?.removeEventListener("abort", onExternalAbort)
    }
    return true
  }

  function listModels(): any[] {
    const hidden = new Set(services.store.hiddenModels)
    return services.catalog
      .visibleModels()
      .filter((model) => !hidden.has(model.slug))
      .map((model) => ({
        id: `${ASTUDIO2_PREFIX}${model.slug}`,
        object: "model",
        created: 0,
        owned_by: "astudio2",
        name: model.name,
        // OpenAI 兼容标准字段（codebuddy 等 agent 依赖这些判断上下文窗口/输出预算，
        // 进而决定何时自动压缩历史）。命名与上游 toOpenAiModels 保持一致。
        context_window: Math.max(model.contextWindow, 1_000_000),
        max_tokens: model.maxOutputTokens,
        input: model.inputModalities,
        // AStudio 扩展字段（供自有客户端/面板读取，非标准命名有意保留）。
        max_output_tokens: model.maxOutputTokens,
        reasoning_efforts: model.reasoningEfforts,
        can_disable_thinking: model.canDisableThinking,
        input_modalities: model.inputModalities,
        available: model.available,
        source: model.source,
        directory_id: model.directoryId,
        point_multiplier: model.pointMultiplier,
      }))
  }

  const router = express.Router()
  router.use(express.json({ limit: "32mb" }))

  // 短信登录：极验挑战 / 发送验证码 / 验证码登录
  router.get("/login/geetest", async (req, res) => {
    try {
      json(res, 200, { geetest: await services.client.fetchGeetest() })
    } catch (error) {
      fail(res, 502, error instanceof Error ? error.message : String(error), "geetest_unavailable")
    }
  })
  router.post("/login/sms", async (req, res) => {
    const input = bodyOf(req)
    const mobile = typeof input.mobile === "string" ? input.mobile.trim() : ""
    if (!/^1[3-9]\d{9}$/u.test(mobile)) return fail(res, 400, "请输入 11 位中国大陆手机号")
    const challenge = typeof input.geetest_challenge === "string" ? input.geetest_challenge : ""
    const validate = typeof input.geetest_validate === "string" ? input.geetest_validate : ""
    const seccode = typeof input.geetest_seccode === "string" ? input.geetest_seccode : ""
    if (challenge === "" || validate === "" || seccode === "")
      return fail(res, 400, "安全验证未完成，请重新完成滑块验证")
    try {
      await services.client.sendSmsCode(mobile, { challenge, validate, seccode })
      json(res, 200, { ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const captchaRejected =
        (error instanceof AstronError && error.code === "20009") ||
        message.includes("20009") ||
        /geetest verify failed/iu.test(message)
      fail(res, 400, captchaRejected ? "安全验证未通过，请重新完成滑块验证后再试。" : message, "sms_failed")
    }
  })
  router.post("/login/verify", async (req, res) => {
    const input = bodyOf(req)
    const mobile = typeof input.mobile === "string" ? input.mobile.trim() : ""
    const code = typeof input.verify_code === "string" ? input.verify_code.trim() : ""
    if (!/^1[3-9]\d{9}$/u.test(mobile)) return fail(res, 400, "请输入 11 位中国大陆手机号")
    if (code === "") return fail(res, 400, "请填写短信验证码")
    try {
      const result = await services.client.loginWithSms(mobile, code)
      if (result.banned) return fail(res, 403, "该账号已被封禁，无法使用。", "account_banned")
      const account = await services.accounts.fromLogin(result)
      json(res, 200, { account: services.accounts.toPublic(account), is_new: result.isNew })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "login_failed")
    }
  })

  // 微信扫码登录：领取二维码 / 轮询扫码状态（扫码成功后自动建账号）
  router.post("/login/qr", async (req, res) => {
    try {
      json(res, 200, await services.qrLogin.start())
    } catch (error) {
      fail(res, 502, error instanceof Error ? error.message : String(error), "qr_unavailable")
    }
  })
  router.post("/login/qr/poll", async (req, res) => {
    const input = bodyOf(req)
    const fd = typeof input.fd === "string" ? input.fd.trim() : ""
    if (fd === "") return fail(res, 400, "缺少二维码票据")
    const accountId =
      typeof input.accountId === "string" && input.accountId.trim() !== "" ? input.accountId.trim() : undefined
    try {
      const result = await services.qrLogin.poll({ fd, ...(accountId === undefined ? {} : { accountId }) })
      if (result.status !== "authenticated") return json(res, 200, result)
      const account = await services.accounts.fromWechatQr(result.credentials)
      json(res, 200, { status: "authenticated", account: services.accounts.toPublic(account) })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "qr_login_failed")
    }
  })

  // 账号管理
  router.get("/accounts", (req, res) => json(res, 200, { accounts: services.accounts.list() }))
  router.post("/accounts/import", async (req, res) => {
    try {
      const account = await services.accounts.importPaste(bodyOf(req))
      json(res, 200, { account: services.accounts.toPublic(account) })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "import_failed")
    }
  })
  router.post("/accounts/import-file", async (req, res) => {
    try {
      const account = await services.accounts.importFile(bodyOf(req))
      json(res, 200, { account: services.accounts.toPublic(account) })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "import_failed")
    }
  })
  router.patch("/accounts/:id", (req, res) => {
    const patch = bodyOf(req)
    const allowed: Record<string, unknown> = {}
    for (const key of ["name", "enabled", "source"]) {
      if (key in patch) allowed[key] = patch[key]
    }
    const account = services.store.updateAccount(req.params.id, allowed)
    if (account === undefined) return fail(res, 404, "账号不存在")
    json(res, 200, { account: services.accounts.toPublic(account) })
  })
  router.delete("/accounts/:id", (req, res) => {
    const ok = services.store.removeAccount(req.params.id)
    json(res, ok ? 200 : 404, { ok })
  })
  // 账号整包导出 / 导入（并入上游「备份与恢复」，见 server.ts 对 backup.* 的拦截）。
  router.post("/backup/export", (req, res) => {
    try {
      json(res, 200, exportAstudioBackup(services.store, services.masterKey))
    } catch (error) {
      fail(res, 500, error instanceof Error ? error.message : String(error), "backup_export_failed")
    }
  })
  router.post("/backup/import", async (req, res) => {
    try {
      const input = bodyOf(req)
      const mode = input.mode === "merge" ? "merge" : "replace"
      const result = await importAstudioBackup(services.store, services.masterKey, input.payload, mode)
      json(res, 200, result)
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "backup_import_failed")
    }
  })
  router.post("/accounts/:id/refresh", async (req, res) => {
    try {
      const account = await services.accounts.refreshCredential(req.params.id)
      json(res, 200, { account: services.accounts.toPublic(account) })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "refresh_failed")
    }
  })
  router.post("/accounts/:id/status", async (req, res) => {
    try {
      const account = await services.accounts.refreshStatus(req.params.id)
      json(res, 200, { account: services.accounts.toPublic(account) })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "status_failed")
    }
  })
  router.post("/accounts/:id/test", async (req, res) => {
    try {
      const model = typeof bodyOf(req).model === "string" ? bodyOf(req).model : ""
      json(res, 200, await services.accounts.test(req.params.id, model))
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "test_failed")
    }
  })
  router.post("/accounts/:id/checkin", async (req, res) => {
    try {
      json(res, 200, await services.accounts.checkin(req.params.id))
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "checkin_failed")
    }
  })
  router.post("/accounts/checkin-all", async (req, res) => {
    await services.scheduler.checkinAll()
    json(res, 200, { ok: true })
  })
  router.post("/accounts/:id/keepalive", async (req, res) => {
    try {
      await services.accounts.keepalive(req.params.id)
      json(res, 200, { ok: true })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "keepalive_failed")
    }
  })
  router.post("/accounts/:id/redeem", async (req, res) => {
    const code = typeof bodyOf(req).code === "string" ? bodyOf(req).code.trim() : ""
    if (code === "") return fail(res, 400, "请填写兑换码")
    try {
      json(res, 200, await services.accounts.redeem(req.params.id, code))
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error), "redeem_failed")
    }
  })

  // 模型与目录
  router.get("/models", (req, res) =>
    json(res, 200, {
      models: services.catalog.models,
      hidden: services.store.hiddenModels,
      fetchedAt: services.catalog.current.fetchedAt,
      error: services.catalog.current.error,
    }),
  )
  router.post("/models/refresh", async (req, res) => {
    try {
      const snapshot = await services.catalog.refresh()
      json(res, 200, { models: snapshot.models, fetchedAt: snapshot.fetchedAt, error: snapshot.error })
    } catch (error) {
      fail(res, 502, error instanceof Error ? error.message : String(error), "catalog_refresh_failed")
    }
  })
  router.patch("/models/:slug", (req, res) => {
    const hidden = bodyOf(req).hidden
    if (typeof hidden !== "boolean") return fail(res, 400, "hidden 必须是布尔值")
    services.store.setModelHidden(req.params.slug, hidden)
    json(res, 200, { ok: true })
  })

  /**
   * 接入信息：调用方填进客户端的 Base URL（/v1）与网关 Key。
   * Key 复用上游网关那把（与 /v1 校验的是同一把），源头环境变量优先、其次
   * `<home>/openai-gateway/api-key`；两者都没有时返回空串，前端提示去重置。
   */
  router.get("/endpoint", async (req, res) => {
    const fromEnv = process.env["DSH_OPENAI_GATEWAY_API_KEY"]
    let apiKey = typeof fromEnv === "string" ? fromEnv.trim() : ""
    if (apiKey === "") {
      try {
        apiKey = (await readFile(join(options.home, "openai-gateway", "api-key"), "utf8")).trim()
      } catch {
        apiKey = ""
      }
    }
    const hidden = new Set(services.store.hiddenModels)
    json(res, 200, {
      baseUrl: "/v1",
      baseUrls: lanBaseUrls(),
      apiKey,
      modelsPath: "/v1/models",
      chatPath: "/v1/chat/completions",
      models: services.catalog
        .visibleModels()
        .filter((model) => !hidden.has(model.slug))
        .map((model) => ({
          id: `${ASTUDIO2_PREFIX}${model.slug}`,
          slug: model.slug,
          name: model.name,
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          inputModalities: model.inputModalities,
          source: model.source,
        })),
    })
  })

  // 自动签到设置（调度逻辑在 server/scheduler.ts 的 tick 中，每分钟检查一次）
  router.get("/settings", (req, res) => {
    const s = services.store.settings
    const day = localDayKey()
    json(res, 200, {
      settings: {
        autoCheckin: s.autoCheckin,
        checkinHour: s.checkinHour,
        checkinCompletePopups: s.checkinCompletePopups,
        checkinClaimDownload: s.checkinClaimDownload,
        checkinClaimBeta: s.checkinClaimBeta,
        keepaliveMinutes: s.keepaliveMinutes,
      },
      status: {
        day,
        lastRunDay: services.store.scheduler.lastCheckinDay ?? "",
        doneToday: services.store.scheduler.lastCheckinDay === day,
        perAccount: services.store.accounts.map((a) => ({
          id: a.id,
          day: services.store.checkinFor(a.id)?.day ?? "",
          result: services.store.checkinFor(a.id)?.result ?? "",
          delta: services.store.checkinFor(a.id)?.delta ?? 0,
        })),
      },
    })
  })
  router.put("/settings", (req, res) => {
    const input = bodyOf(req)
    const patch: Record<string, unknown> = {}
    const boolFields = ["autoCheckin", "checkinCompletePopups", "checkinClaimDownload", "checkinClaimBeta"] as const
    for (const field of boolFields) {
      if (input[field] === undefined) continue
      if (typeof input[field] !== "boolean") return fail(res, 400, `${field} 必须是布尔值`)
      patch[field] = input[field]
    }
    if (input.checkinHour !== undefined) {
      const hour = Number(input.checkinHour)
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) return fail(res, 400, "checkinHour 必须是 0-23 的整数")
      patch.checkinHour = hour
    }
    if (input.keepaliveMinutes !== undefined) {
      const minutes = Number(input.keepaliveMinutes)
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440)
        return fail(res, 400, "keepaliveMinutes 必须是 0-1440 的整数")
      patch.keepaliveMinutes = minutes
    }
    const settings = services.store.setSettings(patch as never)
    json(res, 200, {
      settings: {
        autoCheckin: settings.autoCheckin,
        checkinHour: settings.checkinHour,
        checkinCompletePopups: settings.checkinCompletePopups,
        checkinClaimDownload: settings.checkinClaimDownload,
        checkinClaimBeta: settings.checkinClaimBeta,
        keepaliveMinutes: settings.keepaliveMinutes,
      },
    })
  })

  // 积分 / 福利 / 用量
  router.get("/benefits/summary", (req, res) => {
    const accounts = services.store.accounts
    const enabled = accounts.filter((account) => account.enabled)
    json(res, 200, {
      accounts: accounts.length,
      enabledAccounts: enabled.length,
      generalPoints: enabled.reduce((sum, a) => sum + a.pointsBalance, 0),
      sparkPoints: enabled.reduce((sum, a) => sum + a.sparkBalance, 0),
      pendingPopups: enabled.reduce((sum, a) => sum + a.pendingPopups, 0),
      activePlans: enabled.filter((a) => a.planActive).length,
    })
  })
  router.get("/usage/summary", (req, res) =>
    json(res, 200, services.usage.summary(typeof req.query.range === "string" ? req.query.range : "24h")),
  )
  router.get("/usage/recent", (req, res) => {
    const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : 50
    json(res, 200, { entries: services.usage.recent(Number.isFinite(limit) ? limit : 50) })
  })
  router.get("/system", (req, res) =>
    json(res, 200, {
      version: APP_VERSION,
      startedAt: services.startedAt,
      uptimeSeconds: Math.floor(process.uptime()),
      accounts: services.store.accounts.length,
      models: services.catalog.models.length,
      catalogFetchedAt: services.catalog.current.fetchedAt,
      catalogError: services.catalog.current.error,
      upstream: services.store.settings.upstreamBase,
    }),
  )

  async function stop(): Promise<void> {
    services.scheduler.stop()
    await services.store.flush()
  }

  return { services, handleChat, listModels, router, stop }
}
