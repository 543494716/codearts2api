import type { ServerResponse } from "node:http"
import { readFile } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import express, { type NextFunction, type Request, type Response, type Router } from "express"

import { resolvePort } from "../../config/env.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { APP_VERSION, DUMATE_MODELS, DUMATE_PREFIX } from "./shared/constants.ts"
import type { AccountPublic, ModelInfo, Settings, SystemInfo } from "./shared/types.ts"
import { AccountService } from "./server/accounts.ts"
import { exportBundle, importBundle, type ImportMode } from "./server/backup.ts"
import { BrowserLogin } from "./server/browser-login.ts"
import { CatalogService, stripPrefix } from "./server/catalog.ts"
import { CheckinService } from "./server/checkin.ts"
import { defaultConfig, defaultSettings, type AppConfig } from "./server/config.ts"
import { loadOrCreateSecretKey } from "./server/crypto/secretbox.ts"
import { DumateGateway } from "./server/gateway/chat.ts"
import { logger, setLogLevel } from "./server/logger.ts"
import { Scheduler } from "./server/scheduler.ts"
import { StateStore } from "./server/store/state.ts"
import { DumateClient } from "./server/upstream/client.ts"

export interface DumateChannelOptions {
  /** 数据目录（`<home>/dumate`）。 */
  dataDir: string
  config?: Partial<AppConfig>
  version?: string
}

export interface DumateServices {
  store: StateStore
  accounts: AccountService
  catalog: CatalogService
  checkin: CheckinService
  client: DumateClient
  scheduler: Scheduler
}

export interface DumateChannel {
  services: DumateServices
  /** 处理一次 `/v1/chat/completions`（model 以 `dumate/` 开头）。 */
  handleChat(res: ServerResponse, body: unknown, model: string, signal?: AbortSignal): Promise<void>
  /** 提供给 `/v1/models` 的 OpenAI 模型对象（id 带 `dumate/` 前缀）。 */
  listModels(): any[]
  /** 管理接口，挂到 `/admin/api/dumate`。 */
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

/** 本机局域网可达的 `/v1` 地址（从 exe 窗口打开时 origin 是 127.0.0.1，别的设备用不了）。 */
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
  for (const key of ["checkinHour", "keepaliveMinutes", "requestTimeoutSeconds"] as const) {
    const value = input[key]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) patch[key] = Math.floor(value)
  }
  if (patch.checkinHour !== undefined) patch.checkinHour = Math.min(23, Math.max(0, patch.checkinHour))
  return patch
}

export async function createDumate(options: DumateChannelOptions): Promise<DumateChannel> {
  const config: AppConfig = { ...defaultConfig(options.dataDir), ...options.config }
  setLogLevel(config.logLevel)

  const store = new StateStore(config.dataDir, defaultSettings())
  await store.load()

  const key = loadOrCreateSecretKey(config.dataDir, process.env["DUMATE_SECRET_KEY"])
  const client = new DumateClient({ requestTimeoutSeconds: () => store.settings.requestTimeoutSeconds })
  const accounts = new AccountService({ store, client, masterKey: key, log: logger.child({ module: "accounts" }) })
  const catalog = new CatalogService(store, logger.child({ module: "catalog" }))
  const checkin = new CheckinService({ store, client, accounts, log: logger.child({ module: "checkin" }) })
  const gateway = new DumateGateway({
    client,
    accounts,
    catalog,
    log: logger.child({ module: "gateway" }),
    maxAttempts: 2,
  })
  const scheduler = new Scheduler(store, accounts, checkin)
  // 浏览器登录只在「服务与浏览器同机」时有意义；profile 与账号目录同级，便于清理。
  // 抓到的 Cookie 是刚登录的新鲜凭证：直接入池（不等验活），再用后台刷新补昵称/积分。
  const browserLogin = new BrowserLogin({
    profileDir: join(config.dataDir, "browser-profile"),
    onCaptured: async (cookie) => {
      const account = await accounts.add(cookie, undefined, { verify: false, raw: true })
      void accounts.refresh(account.id).catch(() => undefined)
      return account
    },
  })

  const state = { startedAt: Date.now() }

  const router = express.Router()
  router.use(express.json({ limit: `${config.maxBodyMb}mb` }))

  const systemInfo = (): SystemInfo => ({
    version: options.version ?? APP_VERSION,
    startedAt: state.startedAt,
    uptimeSeconds: Math.floor((Date.now() - state.startedAt) / 1000),
    accounts: store.accounts.length,
    models: catalog.visible().length,
    tokenOk: store.accounts.some((account) => account.sessionOk),
    lastKeepaliveAt: store.scheduler.lastKeepaliveAt ?? 0,
    nextKeepaliveAt: scheduler.nextKeepaliveAt(),
    lastCheckinDay: store.scheduler.lastCheckinDay ?? "",
  })

  /** 网关 Key：环境变量优先，其次 `<home>/openai-gateway/api-key`（与 `/v1` 校验同一把）。 */
  const gatewayApiKey = async (): Promise<string> => {
    const fromEnv = process.env["DSH_OPENAI_GATEWAY_API_KEY"]
    if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim()
    try {
      return (await readFile(join(config.dataDir, "..", "openai-gateway", "api-key"), "utf8")).trim()
    } catch {
      return ""
    }
  }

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

  // 浏览器登录：本机拉起独立 profile 的 Chromium，CDP 抓 HttpOnly 的 BDUSS。
  router.post(
    "/accounts/browser/start",
    wrap(async (_req, res) => {
      res.json(await browserLogin.start())
    }),
  )

  router.get(
    "/accounts/browser/poll",
    wrap(async (_req, res) => {
      res.json(await browserLogin.poll())
    }),
  )

  router.post(
    "/accounts/browser/cancel",
    wrap(async (_req, res) => {
      res.json(browserLogin.cancel())
    }),
  )

  router.patch(
    "/accounts/:id",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      if (typeof body["name"] === "string" && body["name"].trim() !== "") {
        store.updateAccount(param(req, "id"), { name: body["name"].trim() })
      }
      if (typeof body["enabled"] === "boolean") {
        res.json(accounts.setEnabled(param(req, "id"), body["enabled"]))
        return
      }
      res.json(accounts.list().find((item) => item.id === param(req, "id")) ?? null)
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
    "/accounts/:id/test",
    wrap(async (req, res) => {
      res.json(await accounts.probe(param(req, "id")))
    }),
  )

  router.post(
    "/accounts/:id/checkin",
    wrap(async (req, res) => {
      res.json(await checkin.claim(param(req, "id")))
    }),
  )

  router.get(
    "/accounts/:id/board",
    wrap(async (req, res) => {
      res.json(await checkin.board(param(req, "id")))
    }),
  )

  router.post(
    "/checkin",
    wrap(async (_req, res) => {
      res.json({ results: await checkin.claimAll() })
    }),
  )

  router.get(
    "/models",
    wrap(async (_req, res) => {
      res.json({ models: catalog.visible(), hidden: store.hiddenModels })
    }),
  )

  router.post(
    "/models/visibility",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const slug = typeof body["slug"] === "string" ? body["slug"] : ""
      if (slug === "" || typeof body["hidden"] !== "boolean") {
        res.status(400).json({ error: "需要 slug 与 hidden" })
        return
      }
      const full = slug.startsWith(DUMATE_PREFIX) ? slug : `${DUMATE_PREFIX}${slug}`
      const updated = catalog.setVisibility(full, body["hidden"])
      if (updated === undefined) {
        res.status(404).json({ error: "没有这个模型" })
        return
      }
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
        `attachment; filename="dumate-accounts-${new Date().toISOString().slice(0, 10)}.json"`,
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
   * 每日模型名校验：静态目录无需刷新，但请求的模型名必须与目录一致，
   * 对不上直接回 400，避免悄悄回退到缺省模型。
   */
  const modelCheck = createDailyModelCheck({
    bare: stripPrefix,
    names: () => DUMATE_MODELS.map((seed) => seed.id),
  })

  scheduler.start()

  return {
    services: { store, accounts, catalog, checkin, client, scheduler },
    async handleChat(res, body, model, signal) {
      if (await modelCheck.rejectMismatch(res, model)) {
        logger.warn("模型名与上游目录不一致", { model, available: modelCheck.names().length })
        return
      }
      await gateway.handleChat(res, body, model, signal)
    },
    listModels() {
      return catalog.visible().map((model: ModelInfo) => ({
        id: model.slug,
        object: "model",
        created: 0,
        owned_by: "baidu-dumate",
        name: model.name,
        // OpenAI 兼容字段：agent 客户端靠它判断上下文窗口与输出预算。
        context_window: Math.max(model.contextWindow, 1_000_000),
        max_tokens: model.maxOutputTokens,
        input: model.supportsImages ? ["text", "image"] : ["text"],
        max_output_tokens: model.maxOutputTokens,
        reasoning_efforts: model.efforts,
        input_modalities: model.supportsImages ? ["text", "image"] : ["text"],
        supports_tools: model.supportsToolCall,
        available: model.available,
        description: model.description,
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

export type { AccountPublic }
