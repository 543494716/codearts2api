import type { ServerResponse } from "node:http"
import { readFile } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import express, { type NextFunction, type Request, type Response, type Router } from "express"

import { resolvePort } from "../../config/env.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { APP_VERSION, LINGXI_PREFIX } from "./shared/constants.ts"
import type { AccountPublic, ModelInfo, Settings, SystemInfo } from "./shared/types.ts"
import { AccountService } from "./server/accounts.ts"
import { BrowserLogin } from "./server/browser-login.ts"
import { CatalogService } from "./server/catalog.ts"
import { defaultConfig, defaultSettings, type AppConfig } from "./server/config.ts"
import { loadOrCreateSecretKey } from "./server/crypto/secretbox.ts"
import { exportBundle, importBundle, type ImportMode } from "./server/backup.ts"
import { handleChat } from "./server/gateway/chat.ts"
import { logger, setLogLevel } from "./server/logger.ts"
import { Scheduler } from "./server/scheduler.ts"
import { StateStore } from "./server/store/state.ts"
import { TaskService } from "./server/tasks.ts"
import { LingxiClient, bareModel } from "./server/upstream/client.ts"
import { parseCookieLine } from "./server/upstream/cookie.ts"
import { maskSecret } from "./server/util.ts"

export interface LingxiChannelOptions {
  /** 数据目录（`<home>/lingxi`）。 */
  dataDir: string
  config?: Partial<AppConfig>
  version?: string
}

export interface LingxiServices {
  store: StateStore
  accounts: AccountService
  catalog: CatalogService
  client: LingxiClient
  scheduler: Scheduler
}

export interface LingxiChannel {
  services: LingxiServices
  /** 处理一次 `/v1/chat/completions`。 */
  handleChat(res: ServerResponse, body: unknown, model: string, signal?: AbortSignal): Promise<void>
  /** 提供给 `/v1/models` 的 OpenAI 模型对象（id 带 `lingxi/` 前缀）。 */
  listModels(): any[]
  /** 管理接口，挂到 `/admin/api/lingxi`。 */
  router: Router
  /** 账号备份子结构（并入上游「备份与恢复」）。 */
  exportBundle(): unknown
  importBundle(raw: unknown, mode: ImportMode): unknown
  stop(): Promise<void>
}

function wrap(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    handler(req, res).catch(next)
  }
}

/**
 * 本机可供局域网访问的 IPv4 地址 + `/v1`，供前端接入信息展示与复制。
 *
 * 从 exe 窗口在本机打开时 `window.location.origin` 是 127.0.0.1，局域网里
 * 其它设备用不了这个地址，所以候选地址由后端枚举网卡给出。
 */
function lanBaseUrls(): string[] {
  const port = resolvePort()
  const seen = new Set<string>()
  const out: string[] = []
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family !== "IPv4" || addr.internal) continue
      const ip = addr.address
      if (ip === "0.0.0.0" || ip.startsWith("127.") || ip.startsWith("169.254.")) continue
      if (seen.has(ip)) continue
      seen.add(ip)
      out.push(`http://${ip}:${port}/v1`)
    }
  }
  return out
}

/** Express 5 的 params 值是 `string | string[]`。 */
function param(req: Request, name: string): string {
  const value: unknown = (req.params as Record<string, unknown>)[name]
  if (typeof value === "string") return value
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : ""
  return ""
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function settingsPatch(body: unknown): Partial<Settings> {
  const input = asRecord(body)
  const patch: Partial<Settings> = {}
  if (typeof input["autoCheckin"] === "boolean") patch.autoCheckin = input["autoCheckin"]
  if (typeof input["reportLifecycle"] === "boolean") patch.reportLifecycle = input["reportLifecycle"]
  if (typeof input["includeUsage"] === "boolean") patch.includeUsage = input["includeUsage"]
  for (const key of [
    "checkinHour",
    "catalogRefreshMinutes",
    "keepaliveMinutes",
    "idleTimeoutSeconds",
    "requestTimeoutSeconds",
  ] as const) {
    const value = input[key]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) patch[key] = Math.floor(value)
  }
  if (patch.checkinHour !== undefined) patch.checkinHour = Math.min(23, Math.max(0, patch.checkinHour))
  return patch
}

export async function createLingxi(options: LingxiChannelOptions): Promise<LingxiChannel> {
  const config: AppConfig = { ...defaultConfig(options.dataDir), ...options.config }
  setLogLevel(config.logLevel)

  const store = new StateStore(config.dataDir, defaultSettings(config))
  await store.load()

  const key = loadOrCreateSecretKey(config.dataDir, process.env["LINGXI_SECRET_KEY"])
  const client = new LingxiClient({
    lifecycle: () => store.settings.reportLifecycle,
    deviceId: config.deviceId,
  })
  const accounts = new AccountService(store, key, client)
  const catalog = new CatalogService(client, store, () => accounts.anyAuth(), join(config.dataDir, "catalog"))
  await catalog.load()
  const scheduler = new Scheduler(store, accounts, catalog)
  const tasks = new TaskService(store, accounts, client)
  // 浏览器登录只在「服务与浏览器同机」时有意义；profile 与账号目录同级，便于清理。
  const browserLogin = new BrowserLogin({
    profileDir: join(config.dataDir, "browser-profile"),
    onCaptured: (line) => accounts.importLine(line, ""),
  })

  const state = { startedAt: Date.now() }

  const router = express.Router()
  router.use(express.json({ limit: `${config.maxBodyMb}mb` }))

  const systemInfo = (): SystemInfo => ({
    version: options.version ?? APP_VERSION,
    startedAt: state.startedAt,
    uptimeSeconds: Math.floor((Date.now() - state.startedAt) / 1000),
    accounts: store.accounts.length,
    models: catalog.current.models.length,
    catalogFetchedAt: catalog.current.fetchedAt,
    catalogError: catalog.current.error,
    deviceId: config.deviceId,
  })

  /**
   * 网关 Key：环境变量优先，其次 `<home>/openai-gateway/api-key`
   * （与 `/v1` 校验的是同一把，与 AStudio 渠道同源）。
   */
  const gatewayApiKey = async (): Promise<string> => {
    const fromEnv = process.env["DSH_OPENAI_GATEWAY_API_KEY"]
    if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim()
    try {
      return (await readFile(join(config.dataDir, "..", "openai-gateway", "api-key"), "utf8")).trim()
    } catch {
      return ""
    }
  }

  /**
   * 接入信息：客户端要填的 Base URL（`/v1`）与网关 Key。
   * HTTPS 与自定义域名由反代提供，这里只给能直接连通的本机/局域网地址。
   */
  router.get(
    "/endpoint",
    wrap(async (_req, res) => {
      res.json({
        baseUrl: "/v1",
        baseUrls: lanBaseUrls(),
        apiKey: await gatewayApiKey(),
        modelsPath: "/v1/models",
        chatPath: "/v1/chat/completions",
      })
    }),
  )

  router.get(
    "/system",
    wrap(async (_req, res) => {
      res.json(systemInfo())
    }),
  )

  router.get(
    "/settings",
    wrap(async (_req, res) => {
      res.json(store.settings)
    }),
  )

  router.put(
    "/settings",
    wrap(async (req, res) => {
      res.json(store.setSettings(settingsPatch(req.body)))
    }),
  )

  router.get(
    "/accounts",
    wrap(async (_req, res) => {
      res.json({ accounts: accounts.list() })
    }),
  )

  router.post(
    "/accounts/import",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const text = typeof body["text"] === "string" ? body["text"] : ""
      const name = typeof body["name"] === "string" ? body["name"] : ""
      const lines = text
        .split(/\r?\n/u)
        .map((item) => item.trim())
        .filter((item) => item !== "")
      if (lines.length === 0) {
        res.status(400).json({ error: "请粘贴 wps_sid 或整段 Cookie" })
        return
      }
      // 批量导入多账号（参考 codar）：单行无效不影响其它行，失败行脱敏后汇总返回。
      const outcomes: AccountPublic[] = []
      const notices: string[] = []
      const errors: string[] = []
      for (const line of lines) {
        try {
          const outcome = await accounts.importLine(line, name)
          outcomes.push(outcome.account)
          if (outcome.notice !== "") notices.push(outcome.notice)
        } catch (error) {
          const parsed = parseCookieLine(line)
          const label = maskSecret(parsed.sid !== "" ? parsed.sid : line)
          errors.push(`${label}：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (outcomes.length === 0) {
        res.status(400).json({ error: `导入失败：${errors[0] ?? "没有可用账号"}` })
        return
      }
      res.json({ accounts: outcomes, notice: notices.join("；"), errors })
    }),
  )

  // 浏览器登录：本机拉起独立 profile 的 Chromium，CDP 抓 HttpOnly 的 wps_sid。
  router.post(
    "/accounts/browser/start",
    wrap(async (_req, res) => {
      res.json(await browserLogin.start())
    }),
  )

  router.get(
    "/accounts/browser/poll",
    wrap(async (_req, res) => {
      const result = await browserLogin.poll()
      if (result.status === "done") void catalog.refresh().catch(() => undefined)
      res.json(result)
    }),
  )

  router.post(
    "/accounts/browser/cancel",
    wrap(async (_req, res) => {
      res.json(browserLogin.cancel())
    }),
  )

  // 任务中心：灵犀只有「每日签到 + 三个体验任务」，没有接受/进度，只有领取与代跑。
  router.get(
    "/tasks",
    wrap(async (_req, res) => {
      res.json(await tasks.board())
    }),
  )

  router.post(
    "/tasks/run",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const ids = Array.isArray(body["ids"]) ? body["ids"].filter((id): id is string => typeof id === "string") : []
      const mode = body["mode"] === "claim" ? "claim" : "auto"
      res.json(await tasks.run(ids, mode))
    }),
  )

  router.post(
    "/accounts/:id/tasks/claim",
    wrap(async (req, res) => {
      res.json(await tasks.claimAccount(param(req, "id")))
    }),
  )

  router.post(
    "/accounts/:id/tasks/auto",
    wrap(async (req, res) => {
      res.json(await tasks.autoAccount(param(req, "id")))
    }),
  )

  router.patch(
    "/accounts/:id",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const patch: { name?: string; enabled?: boolean } = {}
      if (typeof body["name"] === "string") patch.name = body["name"]
      if (typeof body["enabled"] === "boolean") patch.enabled = body["enabled"]
      res.json(accounts.update(param(req, "id"), patch))
    }),
  )

  router.delete(
    "/accounts/:id",
    wrap(async (req, res) => {
      accounts.remove(param(req, "id"))
      res.json({ ok: true })
    }),
  )

  router.post(
    "/accounts/:id/refresh",
    wrap(async (req, res) => {
      res.json(await accounts.refresh(param(req, "id")))
    }),
  )

  router.post(
    "/accounts/:id/checkin",
    wrap(async (req, res) => {
      res.json(await accounts.checkin(param(req, "id")))
    }),
  )

  router.post(
    "/accounts/:id/test",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const model =
        typeof body["model"] === "string" && body["model"] !== "" ? body["model"] : (catalog.visible()[0]?.slug ?? "")
      res.json(await accounts.test(param(req, "id"), model))
    }),
  )

  router.post(
    "/checkin",
    wrap(async (_req, res) => {
      const results = []
      for (const account of store.accounts) {
        if (!account.enabled) continue
        results.push(await accounts.checkin(account.id))
      }
      res.json({ results })
    }),
  )

  router.get(
    "/models",
    wrap(async (_req, res) => {
      res.json({
        models: catalog.visible(),
        fetchedAt: catalog.current.fetchedAt,
        error: catalog.current.error,
        hidden: store.hiddenModels,
      })
    }),
  )

  router.post(
    "/models/refresh",
    wrap(async (_req, res) => {
      await catalog.refresh()
      res.json({ models: catalog.visible(), fetchedAt: catalog.current.fetchedAt, error: catalog.current.error })
    }),
  )

  router.post(
    "/models/visibility",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const slug = typeof body["slug"] === "string" ? body["slug"].replace(LINGXI_PREFIX, "") : ""
      if (slug === "" || typeof body["hidden"] !== "boolean") {
        res.status(400).json({ error: "需要 slug 与 hidden" })
        return
      }
      store.setModelHidden(slug, body["hidden"])
      res.json({ models: catalog.visible(), hidden: store.hiddenModels })
    }),
  )

  router.get(
    "/export",
    wrap(async (_req, res) => {
      const bundle = exportBundle(store, key)
      res.setHeader("content-type", "application/json; charset=utf-8")
      res.setHeader(
        "content-disposition",
        `attachment; filename="lingxi-accounts-${new Date().toISOString().slice(0, 10)}.json"`,
      )
      res.send(`${JSON.stringify(bundle, null, 2)}\n`)
    }),
  )

  router.post(
    "/import",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const mode: ImportMode = body["mode"] === "replace" ? "replace" : "merge"
      const payload = body["bundle"] ?? body
      const outcome = importBundle(payload, mode, store, key)
      void catalog.refresh().catch(() => undefined)
      res.json({ ...outcome, accounts: accounts.list() })
    }),
  )

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction): void => {
    const status =
      typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500
    const message = error instanceof Error ? error.message : String(error)
    if (status >= 500) logger.warn("接口异常", message)
    res.status(status).json({ error: message })
  })

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录并记住当日已校验；
   * 请求的模型名必须与目录完全一致（不区分大小写），对不上直接回 400，
   * 而不是让上游以含义不明的错误拒收（典型是客户端把 `-1214` 这类型号后缀写丢了）。
   * 目录为空（从没拉到过）时不做判断，避免把账号/网络问题误报成模型名错误。
   */
  const modelCheck = createDailyModelCheck({
    bare: bareModel,
    names: () => catalog.names(),
    refresh: () => catalog.refresh(),
    fetchedAt: () => catalog.current.fetchedAt,
    lastCheckDay: () => store.scheduler.lastModelCheckDay,
    setCheckDay: (day) => store.setScheduler({ lastModelCheckDay: day }),
  })

  scheduler.start()
  void catalog.refresh().catch(() => undefined)

  return {
    services: { store, accounts, catalog, client, scheduler },
    async handleChat(res, body, model, signal) {
      if (await modelCheck.rejectMismatch(res, model)) {
        logger.warn("模型名与上游目录不一致", { model, available: modelCheck.names().length })
        return
      }
      await handleChat(res, { accounts, client, settings: () => store.settings }, body, model, signal)
    },
    listModels() {
      return catalog.visible().map((model: ModelInfo) => ({
        id: model.slug,
        object: "model",
        created: 0,
        owned_by: "lingxi",
        name: model.name,
        // OpenAI 兼容字段：agent 客户端靠它判断上下文窗口与输出预算。
        context_window: Math.max(model.contextWindow, 1_000_000),
        max_tokens: model.maxOutputTokens,
        input: model.supportsImages ? ["text", "image"] : ["text"],
        max_output_tokens: model.maxOutputTokens,
        reasoning_efforts: model.efforts,
        input_modalities: model.supportsImages ? ["text", "image"] : ["text"],
        available: model.available,
      }))
    },
    router,
    exportBundle() {
      return exportBundle(store, key)
    },
    importBundle(raw, mode) {
      return importBundle(raw, mode, store, key)
    },
    async stop() {
      scheduler.stop()
      browserLogin.dispose()
      await store.flush()
    },
  }
}
