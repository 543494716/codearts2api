/**
 * 对外 HTTP 服务 —— 基于 **Express** 的路由编排层。
 * 具体职责在 `src/http/*`：security / body / admin-login / gateway / frontend。
 * 管理端 handler（dashboard/callers/models/oauth-relay）以 Express 中间件方式挂载；
 * `/v1/*` 仍以原始 handler 调用（streaming + caller-gate 记账保持不变）。
 */
import { createServer } from "node:http"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import cookieParser from "cookie-parser"
import express from "express"

import { LoginThrottle } from "./modules/auth/auth.service.ts"
import { createErrorHandler } from "./http/error.ts"
import { createCallersController } from "./modules/callers/callers.controller.ts"
import { createCallersService } from "./modules/callers/callers.service.ts"
import { createDashboardController } from "./modules/dashboard/dashboard.controller.ts"
import { createAdminGuard } from "./http/admin-guard.ts"
import { createAuthRouter } from "./modules/auth/login.controller.ts"
import { readBody } from "./http/body.ts"
import { serveFrontend } from "./modules/frontend/frontend.controller.ts"
import { createGatewayController } from "./modules/gateway/gateway.controller.ts"
import { createAstudio2 } from "./modules/astudio2/index.ts"
import { exportAstudioBackup, importAstudioBackup } from "./modules/astudio2/server/backup.ts"
import { createLingxi } from "./modules/lingxi/index.ts"
import { createKuku } from "./modules/kuku/index.ts"
import { createDumate } from "./modules/dumate/index.ts"
import { createKrowork } from "./modules/krowork/index.ts"
import { createKbot } from "./modules/kbot/index.ts"
import { createQuWork } from "./modules/quwork2/index.ts"
import { createTeleagent } from "./modules/teleagent/index.ts"
import { createCatpaw } from "./modules/catpaw/index.ts"
import { createScnet } from "./modules/scnet/index.ts"
import { createPhanthywork } from "./modules/phanthywork/index.ts"
import { createInkstone } from "./modules/inkstone/index.ts"
import { createCodar } from "./modules/codar/index.ts"
import { createAtomCode } from "./modules/atomcode/index.ts"
import { createMeoo } from "./modules/meoo/index.ts"
import { createCapy } from "./modules/capy/index.ts"
import { createFreecode } from "./modules/freecode/index.ts"
import { beijingDayKey, configureCheckinLogFile, readParallelCheckins } from "./modules/parallel-kit/checkin-log.ts"
import { createPluginMarket } from "./modules/plugin-market/index.ts"
import { providerIds, readGatewayState } from "./modules/gateway/gateway.service.ts"
import { send, sendAdmin, sendAdminJson } from "./http/security.ts"
import { createModelsController } from "./modules/models/models.controller.ts"
import { createModelsService } from "./modules/models/models.service.ts"
import { createOAuthRelay } from "./modules/oauth-relay/oauth-relay.controller.ts"
import {
  createAutoDisable502Service,
  createCredentialResolver,
  isHttp502Error,
} from "./modules/auto-disable/auto-disable-502.service.ts"
import { createCreditsCacheService } from "./modules/credits-cache/credits-cache.service.ts"
import { createRaccoonProxyController } from "./modules/raccoon-proxy/raccoon-proxy.controller.ts"
import { createRaccoonProxyPoolService } from "./modules/raccoon-proxy/raccoon-proxy.service.ts"
import { CARRIER_PATH, JET_HUB_ENDPOINT, JET_HUB_PATH, rpcEnvelope } from "./core/upstream.ts"

/**
 * 程序根目录。
 *
 * `src/server.ts` 与编译产物 `dist-server/server.js` 的上一级都是程序根，
 * 所以用模块自身位置推一次即可；桌面版从任意 cwd 启动时 `process.cwd()`
 * 可能指向别处，不能用来定位 `vendor/pnpm` 与 `node_modules`。
 */
const APP_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..")

/** node req/res ↔ WHATWG Request/Response 适配。 */
async function toWebRequest(request, href) {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const item of value) headers.append(key, item)
    else headers.set(key, value as string)
  }
  const method = request.method ?? "GET"
  const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request)
  return new Request(href, {
    method,
    headers,
    body,
    ...(body === undefined ? {} : { duplex: "half" }),
  })
}

async function sendWebResponse(response, web) {
  const headers = {}
  web.headers.forEach((value, key) => {
    headers[key] = value
  })
  response.writeHead(web.status, headers)
  response.end(Buffer.from(await web.arrayBuffer()))
}

/**
 * 创建 HTTP 服务。
 * @param host { logger, home, routes, handleRpc, ctx }
 * @param options { logger, proxyGateway, adminAuth, adminKey, callerGate, upstreamTimeoutMs }
 */
export async function createHttpServer(host, options: any = {}) {
  configureCheckinLogFile(join(host.home, "parallel-checkin-log.jsonl"))
  const proxyGateway = options.proxyGateway === true
  const callerGate = options.callerGate ?? null
  const logger = options.logger
  const callersService = createCallersService({ home: host.home, logger })
  const callerAdmin = createCallersController({ service: callersService })
  const oauthRelay = createOAuthRelay({ logger })
  const raccoonProxyPool =
    host.raccoonProxyPool ??
    (await (async () => {
      const svc = createRaccoonProxyPoolService({
        home: host.home,
        logger,
        resolveCredential: createCredentialResolver(host.ctx),
      })
      await svc.load()
      return svc
    })())
  const raccoonProxyAdmin = createRaccoonProxyController({ service: raccoonProxyPool })
  const autoDisable502 =
    host.autoDisable502 ??
    createAutoDisable502Service({
      home: host.home,
      logger,
      resolveCredential: createCredentialResolver(host.ctx),
      disableAccount: async (accountId) => {
        const route = host.routes?.get?.(JET_HUB_PATH)
        if (route === undefined) return
        await route.fetch(
          new Request(`http://127.0.0.1${JET_HUB_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              rpcEnvelope("account.update", { accountId, patch: { enabled: false } }, "auto-disable-502"),
            ),
          }),
        )
      },
    })
  const creditsCache = createCreditsCacheService({
    home: host.home,
    logger,
    onHttp502Account: ({ provider, accountId, error }) =>
      autoDisable502.disableAccountOn502({
        provider,
        accountId,
        reason: `积分查询返回 502：${error}`,
      }),
    onAccountSuccess: ({ accountId }) => autoDisable502.resetAccountCounter(accountId),
  })
  await creditsCache.load()
  const adminAuthEnabled = options.adminAuth !== false

  /** 管理密钥（读到就不变；null 表示鉴权已关闭）。 */
  let adminKey = typeof options.adminKey === "string" && options.adminKey !== "" ? options.adminKey : null
  if (adminAuthEnabled && adminKey === null) {
    const { loadOrCreateAdminKey } = await import("./modules/auth/auth.service.ts")
    const loaded = await loadOrCreateAdminKey(host.home)
    adminKey = loaded.value
    if (loaded.generated) {
      logger?.info?.(`[admin-auth] 已生成管理密钥（仅本次打印，之后请查看文件）：${loaded.value}`)
      logger?.info?.(`[admin-auth] 密钥文件：${loaded.path}`)
    } else if (loaded.fromEnv) {
      logger?.info?.("[admin-auth] 管理密钥取自 CODEARTS2API_ADMIN_KEY 环境变量")
    } else {
      logger?.info?.(`[admin-auth] 管理密钥文件：${loaded.path}`)
    }
  } else if (!adminAuthEnabled) {
    logger?.warn?.(
      "[admin-auth] ⚠️ 管理端鉴权已被 CODEARTS2API_ADMIN_AUTH=0 关闭 —— /admin 与 /api/jet-hub 对任何能访问该端口的人开放。",
    )
  }
  const adminKeyEnabled = () => adminAuthEnabled && typeof adminKey === "string" && adminKey !== ""

  // 管理端 RPC（dashboard/models 共用）：直接打在插件路由上，不走网络。
  const rawAdminRpc = async (method, payload, tag) => {
    const route = host.routes.get(JET_HUB_PATH)
    if (route === undefined) throw new Error("jet-hub 路由未注册")
    const web = await route.fetch(
      new Request(`http://127.0.0.1${JET_HUB_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rpcEnvelope(method, payload ?? {}, tag)),
      }),
    )
    const parsed = await web.json()
    if (parsed?.result?.error !== undefined) {
      const errObj = parsed.result.error
      const message = typeof errObj === "object" && errObj !== null && "message" in errObj ? errObj.message : errObj
      throw new Error(String(message))
    }
    if (parsed?.result?.value === undefined) throw new Error(parsed?.result?.message ?? "空响应")
    return parsed.result.value
  }
  const adminRpc = async (method, payload, tag) => {
    if (method === "credits.balances") {
      return creditsCache.query(payload ?? {}, (nextPayload) =>
        nextPayload?.force === true
          ? raccoonProxyPool.runWithBalanceBypass(() => rawAdminRpc(method, nextPayload, tag))
          : rawAdminRpc(method, nextPayload, tag),
      )
    }
    return rawAdminRpc(method, payload, tag)
  }

  const dashboardAdmin = createDashboardController({
    dataDir: host.home,
    rpc: (method, payload) => adminRpc(method, payload, "dashboard"),
    gateway: async () => {
      const state = await readGatewayState(host)
      return {
        ok: state?.running === true && state?.enabled !== false,
        gateway: state,
        providers: providerIds(host),
      }
    },
    logger,
  })
  const modelsService = createModelsService({
    rpc: (method, payload) => adminRpc(method, payload, "models"),
    logger,
  })
  const modelsAdmin = createModelsController({ service: modelsService })

  const throttle = new LoginThrottle()
  const astudio2 = await createAstudio2({ home: host.home, logger })
  const lingxi = await createLingxi({ dataDir: join(host.home, "lingxi") })
  const kuku = await createKuku({ dataDir: join(host.home, "kuku") })
  const dumate = await createDumate({ dataDir: join(host.home, "dumate") })
  const kroworkCn = await createKrowork({
    dataDir: join(host.home, "kroworkcn"),
    region: "cn",
    prefix: "KroWorkcn",
  })
  const kroworkGlobal = await createKrowork({
    dataDir: join(host.home, "krowork"),
    region: "global",
    prefix: "KroWork",
  })
  const kbot = await createKbot({ dataDir: join(host.home, "kbot") })
  const quwork2 = await createQuWork({ dataDir: join(host.home, "quwork2") })
  const teleagent = await createTeleagent({ dataDir: join(host.home, "teleagent") })
  const catpaw = await createCatpaw({ dataDir: join(host.home, "catpaw") })
  const scnet = await createScnet({ dataDir: join(host.home, "scnet") })
  const phanthywork = await createPhanthywork({ dataDir: join(host.home, "phanthywork") })
  const inkstone = await createInkstone({ dataDir: join(host.home, "inkstone") })
  const codar = await createCodar({ dataDir: join(host.home, "codar") })
  const atomcode = await createAtomCode({ dataDir: join(host.home, "atomcode") })
  const meoo = await createMeoo({ dataDir: join(host.home, "meoo") })
  const capy = await createCapy({ dataDir: join(host.home, "capy") })
  const freecode = await createFreecode({ dataDir: join(host.home, "freecode") })
  const extraChannels = [
    kroworkCn,
    kroworkGlobal,
    kbot,
    quwork2,
    teleagent,
    catpaw,
    scnet,
    phanthywork,
    inkstone,
    codar,
    atomcode,
    meoo,
    capy,
    freecode,
  ]
  // Jet Hub「备份 / 导出」统一挂载的全部平行渠道：导出写入同名子结构，导入按同名读取。
  const parallelBackupChannels: Record<
    string,
    {
      export(): Promise<unknown> | unknown
      import(raw: unknown, mode: "merge" | "replace"): Promise<unknown> | unknown
    }
  > = {
    astudio2: {
      export: () => exportAstudioBackup(astudio2.services.store, astudio2.services.masterKey),
      import: (raw, mode) => importAstudioBackup(astudio2.services.store, astudio2.services.masterKey, raw, mode),
    },
    lingxi: {
      export: () => lingxi.exportBundle(),
      import: (raw, mode) => lingxi.importBundle(raw, mode),
    },
    kuku: {
      export: () => kuku.exportBundle(),
      import: (raw, mode) => kuku.importBundle(raw, mode),
    },
    dumate: {
      export: () => dumate.exportBundle(),
      import: (raw, mode) => dumate.importBundle(raw, mode),
    },
    kroworkcn: {
      export: () => kroworkCn.exportBundle(),
      import: (raw, mode) => kroworkCn.importBundle(raw, mode),
    },
    krowork: {
      export: () => kroworkGlobal.exportBundle(),
      import: (raw, mode) => kroworkGlobal.importBundle(raw, mode),
    },
    kbot: {
      export: () => kbot.exportBundle(),
      import: (raw, mode) => kbot.importBundle(raw, mode),
    },
    quwork2: {
      export: () => quwork2.exportBundle(),
      import: (raw, mode) => quwork2.importBundle(raw, mode),
    },
    teleagent: {
      export: () => teleagent.exportBundle(),
      import: (raw, mode) => teleagent.importBundle(raw, mode),
    },
    catpaw: {
      export: () => catpaw.exportBundle(),
      import: (raw, mode) => catpaw.importBundle(raw, mode),
    },
    scnet: {
      export: () => scnet.exportBundle(),
      import: (raw, mode) => scnet.importBundle(raw, mode),
    },
    phanthy: {
      export: () => phanthywork.exportBundle(),
      import: (raw, mode) => phanthywork.importBundle(raw, mode),
    },
    inkstone: {
      export: () => inkstone.exportBundle(),
      import: (raw, mode) => inkstone.importBundle(raw, mode),
    },
    codar: {
      export: () => codar.exportBundle(),
      import: (raw, mode) => codar.importBundle(raw, mode),
    },
    atomcode: {
      export: () => atomcode.exportBundle(),
      import: (raw, mode) => atomcode.importBundle(raw, mode),
    },
    meoo: {
      export: () => meoo.exportBundle(),
      import: (raw, mode) => meoo.importBundle(raw, mode),
    },
    capy: {
      export: () => capy.exportBundle(),
      import: (raw, mode) => capy.importBundle(raw, mode),
    },
    freecode: {
      export: () => freecode.exportBundle(),
      import: (raw, mode) => freecode.importBundle(raw, mode),
    },
  }
  // 插件市场：插件装到 <home>/plugins，与账号池同盘；rootDir 用于定位 vendor/pnpm
  // 与补链宿主 @deepseek-ai/* 包（见 modules/plugin-market/server/install.service.ts）。
  // 用模块自身位置推程序根（src/ 与 dist-server/ 的上一级都是根，exe 里是运行时根），
  // 而不是 process.cwd()：桌面版从任意目录启动时 cwd 并不可靠。
  const pluginMarket = await createPluginMarket({
    home: host.home,
    rootDir: APP_ROOT,
    logger,
    ...(options.pluginMarketAutoStart === false ? { autoStart: false } : {}),
  })
  // 让 index.ts 在退出时能 dispose 插件 fiber（否则插件起的定时器会吊住进程）。
  if (host !== null && typeof host === "object") {
    host.pluginMarket = pluginMarket
    host.extraChannels = extraChannels
  }
  const { proxyToGateway } = createGatewayController({
    host,
    callerGate,
    logger,
    upstreamTimeoutMs: options.upstreamTimeoutMs,
    astudio2,
    lingxi,
    kuku,
    dumate,
    extraChannels,
  })
  const authRouter = createAuthRouter({ adminKeyEnabled, adminKey, throttle, logger })
  const adminGuard = createAdminGuard({ adminKeyEnabled, adminKey, throttle })

  const app = express()
  app.disable("x-powered-by")
  // 大小写敏感：防止 /API/JET-HUB、/ADMIN/... 之类的变体绕过路由级鉴权；
  // 受保护前缀另有 caseSensitive:false 的兜底中间件（见下方 protectedApi）。
  app.set("case sensitive routing", true)
  app.use(cookieParser())

  const urlOf = (req) => new URL(req.originalUrl ?? req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`)
  const a = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next)
  }
  // 健康检查（无鉴权）
  app.get(
    "/healthz",
    a(async (req, res) => {
      const gateway = await readGatewayState(host)
      sendAdminJson(res, 200, {
        ok: true,
        home: host.home,
        routes: [...host.routes.keys()],
        providers: providerIds(host),
        proxyGateway,
        adminAuth: adminKeyEnabled(),
        gateway,
      })
    }),
  )

  // 登录 / 登出 / 会话（公开）
  app.use("/admin", authRouter)

  // 首页与 /admin 等价 → /admin/
  app.get("/", (req, res) => sendAdmin(res, 302, "", { location: "/admin/" }))

  // /v1/* 反代（自带 Bearer 鉴权；保留 streaming + caller-gate）
  app.use("/v1", (req, res, next) => {
    if (!proxyGateway) {
      sendAdminJson(res, 404, {
        error: {
          message:
            "/v1/* 在本端口不可用：已通过 PROXY_GATEWAY=0 关闭反代。请改为直连插件网关（默认 127.0.0.1:8326，地址见 /healthz），或去掉 PROXY_GATEWAY=0 后重启。",
          type: "invalid_request_error",
          code: "proxy_disabled",
        },
      })
      return
    }
    proxyToGateway(req, res, urlOf(req)).catch(next)
  })

  // 验证码载体页（放行）
  app.all(
    CARRIER_PATH,
    a(async (req, res) => {
      const outcome = await host.handleRpc(CARRIER_PATH, await toWebRequest(req, urlOf(req).href))
      if (outcome === undefined) {
        send(res, 404, "载体页未注册")
        return
      }
      await sendWebResponse(res, outcome)
    }),
  )

  // 受保护前缀的大小写不敏感兜底：Express 路由 case-sensitive 后，大写变体不会被下面的小写
  // 路由命中，但也绝不能落到 SPA；这里统一按前缀跑鉴权中间件（仍返回 401/302，而不是 200 页面）。
  const protectedApi = express.Router({ caseSensitive: false })
  protectedApi.use(
    [
      "/api/jet-hub",
      "/relay",
      "/admin/callers/api",
      "/admin/dashboard/api",
      "/admin/models/api",
      "/admin/oauth-relay",
      "/admin/raccoon-proxy/api",
      "/admin/api/astudio2",
      "/admin/api/lingxi",
      "/admin/api/kuku",
      "/admin/api/dumate",
      "/admin/api/kroworkcn",
      "/admin/api/krowork",
      "/admin/api/kbot",
      "/admin/api/quwork2",
      "/admin/api/teleagent",
      "/admin/api/catpaw",
      "/admin/api/scnet",
      "/admin/api/phanthy",
      "/admin/api/inkstone",
      "/admin/api/codar",
      "/admin/api/atomcode",
      "/admin/api/meoo",
      "/admin/api/capy",
      "/admin/api/freecode",
      "/admin/api/parallel-checkin",
      "/admin/plugins/api",
      "/admin/plugins/client",
    ],
    adminGuard,
  )
  app.use(protectedApi)

  // 调用方管理：只路由 API（/admin/callers/api）。页面由前端 SPA 提供，
  // 避免 caller-admin 里的旧独立页（PAGE_PATH=/admin/callers）抢先响应 SPA 路由。
  const adminApi = express.Router()
  adminApi.use("/callers/api", adminGuard, callerAdmin.router)
  adminApi.use("/dashboard/api", adminGuard, dashboardAdmin.router)
  adminApi.use("/models/api", adminGuard, modelsAdmin.router)
  adminApi.use("/oauth-relay", adminGuard, oauthRelay.replayRouter)
  adminApi.use("/raccoon-proxy/api", adminGuard, raccoonProxyAdmin.router)
  adminApi.use("/api/astudio2", adminGuard, astudio2.router)
  adminApi.use("/api/lingxi", adminGuard, lingxi.router)
  adminApi.use("/api/kuku", adminGuard, kuku.router)
  adminApi.use("/api/dumate", adminGuard, dumate.router)
  adminApi.use("/api/kroworkcn", adminGuard, kroworkCn.router)
  adminApi.use("/api/krowork", adminGuard, kroworkGlobal.router)
  adminApi.use("/api/kbot", adminGuard, kbot.router)
  adminApi.use("/api/quwork2", adminGuard, quwork2.router)
  adminApi.use("/api/teleagent", adminGuard, teleagent.router)
  adminApi.use("/api/catpaw", adminGuard, catpaw.router)
  adminApi.use("/api/scnet", adminGuard, scnet.router)
  adminApi.use("/api/phanthy", adminGuard, phanthywork.router)
  adminApi.use("/api/inkstone", adminGuard, inkstone.router)
  adminApi.use("/api/codar", adminGuard, codar.router)
  adminApi.use("/api/atomcode", adminGuard, atomcode.router)
  adminApi.use("/api/meoo", adminGuard, meoo.router)
  adminApi.use("/api/capy", adminGuard, capy.router)
  adminApi.use("/api/freecode", adminGuard, freecode.router)
  // 总览「平行渠道签到记录」：手动 / 自动签到统一事件流（全部平行渠道共用一个 JSONL）。
  adminApi.get("/api/parallel-checkin", adminGuard, (req, res) => {
    const rawLimit = Number(req.query?.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 100
    const all = readParallelCheckins(500)
    const today = beijingDayKey()
    const todayRecords = all.filter((item) => item.day === today)
    sendAdminJson(res, 200, {
      generatedAt: new Date().toISOString(),
      today,
      summary: {
        total: all.length,
        todayTotal: todayRecords.length,
        todayManual: todayRecords.filter((item) => item.mode === "manual").length,
        todayAuto: todayRecords.filter((item) => item.mode === "auto").length,
        todayDone: todayRecords.filter((item) => item.state === "done").length,
        todayError: todayRecords.filter((item) => item.state === "error").length,
        todaySkipped: todayRecords.filter(
          (item) =>
            item.state === "skipped" ||
            item.state === "blocked" ||
            item.state === "unknown" ||
            item.state === "unavailable",
        ).length,
        channels: [...new Set(all.map((item) => item.channel))],
      },
      records: all.slice(0, limit),
    })
  })
  adminApi.use("/plugins/api", adminGuard, pluginMarket.router)
  // 插件的浏览器产物：同源吐出，页面里用 <script src> 加载即可（CSP script-src 'self'）。
  // 必须在 serveFrontend 之前挂，否则 /admin/plugins/client/* 会被 SPA 回退成 HTML。
  adminApi.use("/plugins/client", adminGuard, pluginMarket.clientRouter)
  app.use("/admin", adminApi)
  app.use("/relay", adminGuard, oauthRelay.relayRouter)

  /**
   * 插件自带的 HTTP 接口（面板 iframe、状态、动作）。
   *
   * 路径由插件自己定（`dsh-checkin-all` 用 `/api-dsh-checkin-all`），因此只能挂在
   * 根上、按「先问是否命中再鉴权」的方式转发 —— 不能整体套 adminGuard，否则所有
   * 页面请求都会被挡成 401。
   *
   * 鉴权仍只有一处（adminGuard）：插件内部还会查 `connection.requestRejection`，
   * 我们的实现一律放行（见 `core/connection.ts`），避免两套规则互相打架。
   */
  app.use(
    a(async (req, res, next) => {
      const runtime = pluginMarket.services.runtime
      if (!runtime.matchesWebRequest(req)) {
        next()
        return
      }
      adminGuard(req, res, () => {
        if (runtime.dispatchWebRequest(req, res)) return
        // 匹配上了却没接管：只可能是插件刚被停用，这里给一句可读的话。
        sendAdminJson(res, 404, { error: `插件接口暂时不可用：${req.originalUrl ?? req.url}` })
      })
    }),
  )

  const CREDITS_INVALIDATING_METHODS = new Set([
    "account.add",
    "account.delete",
    "account.import",
    "account.restore",
    "account.refresh",
    "credits.claimAll",
    "onboarding.claim",
  ])

  // Jet Hub 管理 RPC
  app.all(
    JET_HUB_PATH,
    adminGuard,
    a(async (req, res) => {
      const webRequest = await toWebRequest(req, urlOf(req).href)
      let parsedRpc: any = null
      if ((req.method ?? "GET").toUpperCase() === "POST") {
        try {
          parsedRpc = await webRequest.clone().json()
        } catch {
          parsedRpc = null
        }
      }

      if (
        parsedRpc &&
        parsedRpc.method === JET_HUB_ENDPOINT &&
        parsedRpc.payload &&
        parsedRpc.payload.method === "credits.balances"
      ) {
        const rpcId = parsedRpc.rpcId ?? "rpc"
        try {
          const value = await creditsCache.query(parsedRpc.payload.payload ?? {}, async (nextPayload) => {
            const runUpstream = async () => {
              const upstreamReq = new Request(urlOf(req).href, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(rpcEnvelope("credits.balances", nextPayload ?? {}, rpcId)),
              })
              const upstreamRes = await host.handleRpc(JET_HUB_PATH, upstreamReq)
              if (upstreamRes === undefined) throw new Error("Jet Hub 端点未注册")
              const upstreamJson: any = await upstreamRes.json()
              if (upstreamJson?.result?.ok === true) return upstreamJson.result.value
              const errMsg = upstreamJson?.result?.error?.message ?? upstreamJson?.result?.error ?? "积分查询失败"
              throw new Error(String(errMsg))
            }
            return nextPayload?.force === true ? raccoonProxyPool.runWithBalanceBypass(runUpstream) : runUpstream()
          })
          sendAdminJson(res, 200, { type: "server-response", rpcId, result: { ok: true, value } })
        } catch (err: any) {
          sendAdminJson(res, 200, {
            type: "server-response",
            rpcId,
            result: { ok: false, error: { message: err?.message ?? String(err) } },
          })
        }
        return
      }

      const rpcMethodForBypass =
        parsedRpc?.method === JET_HUB_ENDPOINT && typeof parsedRpc?.payload?.method === "string"
          ? parsedRpc.payload.method
          : ""

      // 所有平行渠道并进上游「备份与恢复」（备份 / 导出统一写入平行渠道子结构）：
      // 上游的备份文件字段是由它自己拼的（accounts/credentials/disabledModels/…），
      // 这里在**透传前后**各贴一段独立子结构，两边都不需要改上游代码。
      // 老备份没有这些字段 ⇒ 导入时按「没有该渠道数据」处理，不删本地账号。
      if (rpcMethodForBypass === "backup.export") {
        const outcome = await host.handleRpc(JET_HUB_PATH, webRequest)
        if (outcome === undefined) {
          sendAdminJson(res, 404, { error: "Jet Hub 端点未注册" })
          return
        }
        try {
          const parsed: any = await outcome.json()
          if (parsed?.result?.ok === true) {
            const value = parsed.result.value && typeof parsed.result.value === "object" ? parsed.result.value : {}
            const payload = value.payload && typeof value.payload === "object" ? value.payload : {}
            // 每个平行渠道同步导出；单个渠道异常只写入错误字段，不拖垮整个备份文件。
            for (const [name, channel] of Object.entries(parallelBackupChannels)) {
              try {
                payload[name] = await channel.export()
              } catch (err: any) {
                payload[`${name}Error`] = String(err?.message ?? err)
              }
            }
            value.payload = payload
            parsed.result.value = value
            sendAdminJson(res, 200, parsed)
            return
          }
          sendAdminJson(res, outcome.status ?? 200, parsed)
          return
        } catch (err: any) {
          sendAdminJson(res, 200, {
            type: "server-response",
            rpcId: parsedRpc?.rpcId ?? "rpc",
            result: {
              ok: false,
              error: { message: `平行渠道备份合并失败：${String(err?.message ?? err)}` },
            },
          })
          return
        }
      }

      if (rpcMethodForBypass === "backup.import") {
        const requestPayload: any = parsedRpc?.payload?.payload ?? {}
        const mode: "merge" | "replace" = requestPayload?.mode === "merge" ? "merge" : "replace"
        const parallelPayload =
          requestPayload?.payload && typeof requestPayload.payload === "object" ? requestPayload.payload : {}
        // 先导入各个平行渠道；单个渠道数据损坏时只记账，不影响上游与其它渠道。
        const parallelOutcomes: Record<string, { result?: unknown; error?: string | null }> = {}
        for (const [name, channel] of Object.entries(parallelBackupChannels)) {
          const part = parallelPayload[name]
          if (part === undefined) continue
          try {
            parallelOutcomes[name] = { result: await channel.import(part, mode), error: null }
          } catch (err: any) {
            parallelOutcomes[name] = { result: null, error: String(err?.message ?? err) }
          }
        }
        // 剔除平行渠道字段后再交给上游，避免它的格式校验把未知字段当脏数据。
        const sanitized = structuredClone(requestPayload)
        if (sanitized?.payload && typeof sanitized.payload === "object") {
          for (const name of Object.keys(parallelBackupChannels)) delete sanitized.payload[name]
        }
        const upstreamReq = new Request(urlOf(req).href, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...parsedRpc,
            payload: { ...parsedRpc.payload, payload: sanitized },
          }),
        })
        const outcome = await host.handleRpc(JET_HUB_PATH, upstreamReq)
        if (outcome === undefined) {
          sendAdminJson(res, 404, { error: "Jet Hub 端点未注册" })
          return
        }
        try {
          const parsed: any = await outcome.json()
          if (parsed?.result?.ok === true && Object.keys(parallelOutcomes).length > 0) {
            const value = parsed.result.value && typeof parsed.result.value === "object" ? parsed.result.value : {}
            const merged: any = { ...value }
            for (const [name, item] of Object.entries(parallelOutcomes)) {
              if (name === "astudio2") {
                merged.astudio2 = item.result ?? {
                  accountsImported: 0,
                  accountsSkipped: [],
                  credentialsImported: 0,
                  warnings: [],
                }
              } else {
                merged[name] = item.result ?? { imported: 0, skipped: 0, removed: 0, mode }
              }
              if (item.error) merged[`${name}Error`] = item.error
            }
            parsed.result.value = merged
            sendAdminJson(res, 200, parsed)
            return
          }
          sendAdminJson(res, outcome.status ?? 200, parsed)
          return
        } catch (err: any) {
          sendAdminJson(res, 200, {
            type: "server-response",
            rpcId: parsedRpc?.rpcId ?? "rpc",
            result: {
              ok: false,
              error: { message: `备份导入响应解析失败：${String(err?.message ?? err)}` },
            },
          })
          return
        }
      }

      const outcome =
        rpcMethodForBypass === "credits.claimAll" || rpcMethodForBypass === "onboarding.claim"
          ? await raccoonProxyPool.runWithBalanceBypass(() => host.handleRpc(JET_HUB_PATH, webRequest))
          : await host.handleRpc(JET_HUB_PATH, webRequest)
      if (outcome === undefined) {
        sendAdminJson(res, 404, { error: "Jet Hub 端点未注册" })
        return
      }

      if (parsedRpc?.method === JET_HUB_ENDPOINT && typeof parsedRpc?.payload?.method === "string") {
        const rpcMethod = parsedRpc.payload.method
        const rpcPayload = parsedRpc.payload.payload ?? {}
        if (CREDITS_INVALIDATING_METHODS.has(rpcMethod)) {
          const provider = typeof rpcPayload.provider === "string" ? rpcPayload.provider : undefined
          const deletedId =
            rpcMethod === "account.delete" && typeof rpcPayload.accountId === "string"
              ? rpcPayload.accountId
              : undefined
          creditsCache.invalidateProvider(provider, deletedId)
        } else if (rpcMethod === "account.test" && typeof rpcPayload.accountId === "string") {
          try {
            const testJson: any = await outcome.clone().json()
            const val = testJson?.result?.value
            const msg = val?.ok === false ? val?.message : testJson?.result?.error?.message
            if (isHttp502Error(msg)) {
              const provider = typeof rpcPayload.provider === "string" ? rpcPayload.provider : undefined
              await autoDisable502.disableAccountOn502({
                accountId: rpcPayload.accountId,
                provider,
                reason: `账号测试返回 502：${msg}`,
              })
            } else if (val?.ok === true) {
              autoDisable502.resetAccountCounter(rpcPayload.accountId)
            }
          } catch {
            /* 忽略非 JSON 响应 */
          }
        }
      }

      await sendWebResponse(res, outcome)
    }),
  )

  // 前端 dist/（assets + SPA 回退）
  app.use(
    a(async (req, res, next) => {
      if (await serveFrontend(req, res, urlOf(req).pathname)) return
      next()
    }),
  )

  // 404
  app.use((req, res) => {
    if (!res.headersSent) sendAdminJson(res, 404, { error: "not found" })
  })

  // 统一错误处理
  app.use(createErrorHandler(logger))

  return createServer(app)
}
