/**
 * 对外 HTTP 服务 —— 基于 **Express** 的路由编排层。
 * 具体职责在 `src/http/*`：security / body / admin-login / gateway / frontend。
 * 管理端 handler（dashboard/callers/models/oauth-relay）以 Express 中间件方式挂载；
 * `/v1/*` 仍以原始 handler 调用（streaming + caller-gate 记账保持不变）。
 */
import { createServer } from "node:http"
import { join } from "node:path"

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
  return new Request(href, { method, headers, body, ...(body === undefined ? {} : { duplex: "half" }) })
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
      autoDisable502.disableAccountOn502({ provider, accountId, reason: `积分查询返回 502：${error}` }),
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
      return { ok: state?.running === true && state?.enabled !== false, gateway: state, providers: providerIds(host) }
    },
    logger,
  })
  const modelsService = createModelsService({ rpc: (method, payload) => adminRpc(method, payload, "models"), logger })
  const modelsAdmin = createModelsController({ service: modelsService })

  const throttle = new LoginThrottle()
  const astudio2 = await createAstudio2({ home: host.home, logger })
  const lingxi = await createLingxi({ dataDir: join(host.home, "lingxi") })
  const kuku = await createKuku({ dataDir: join(host.home, "kuku") })
  const dumate = await createDumate({ dataDir: join(host.home, "dumate") })
  const { proxyToGateway } = createGatewayController({
    host,
    callerGate,
    logger,
    upstreamTimeoutMs: options.upstreamTimeoutMs,
    astudio2,
    lingxi,
    kuku,
    dumate,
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
  app.use("/admin", adminApi)
  app.use("/relay", adminGuard, oauthRelay.relayRouter)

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

      // astudio2 账号并进上游「备份与恢复」：
      // 上游的备份文件字段是由它自己拼的（accounts/credentials/disabledModels/…），
      // 这里在**透传前后**各贴一段独立子结构 `astudio2`，两边都不需要改上游代码。
      // 老备份没有这个字段 ⇒ 导入时按「没有 astudio2 数据」处理，不删本地账号。
      if (rpcMethodForBypass === "backup.export") {
        const outcome = await host.handleRpc(JET_HUB_PATH, webRequest)
        if (outcome === undefined) {
          sendAdminJson(res, 404, { error: "Jet Hub 端点未注册" })
          return
        }
        try {
          const parsed: any = await outcome.json()
          if (parsed?.result?.ok === true && parsed.result.value?.payload) {
            parsed.result.value.payload.astudio2 = exportAstudioBackup(
              astudio2.services.store,
              astudio2.services.masterKey,
            )
            parsed.result.value.payload.lingxi = lingxi.exportBundle()
            parsed.result.value.payload.kuku = kuku.exportBundle()
            parsed.result.value.payload.dumate = dumate.exportBundle()
            sendAdminJson(res, 200, parsed)
            return
          }
          sendAdminJson(res, outcome.status ?? 200, parsed)
          return
        } catch (err: any) {
          sendAdminJson(res, 200, {
            type: "server-response",
            rpcId: parsedRpc?.rpcId ?? "rpc",
            result: { ok: false, error: { message: `astudio2 备份合并失败：${String(err?.message ?? err)}` } },
          })
          return
        }
      }

      if (rpcMethodForBypass === "backup.import") {
        const requestPayload: any = parsedRpc?.payload?.payload ?? {}
        const astudioPart = requestPayload?.payload?.astudio2
        const lingxiPart = requestPayload?.payload?.lingxi
        const kukuPart = requestPayload?.payload?.kuku
        const dumatePart = requestPayload?.payload?.dumate
        const mode = requestPayload?.mode === "merge" ? "merge" : "replace"
        let astudioResult: any = null
        let astudioError: string | null = null
        if (astudioPart !== undefined) {
          try {
            astudioResult = await importAstudioBackup(
              astudio2.services.store,
              astudio2.services.masterKey,
              astudioPart,
              mode,
            )
          } catch (err: any) {
            // astudio2 数据坏了不该连累上游账号池的导入：记下来，继续走上游。
            astudioError = err?.message ?? String(err)
          }
        }
        let lingxiResult: any = null
        let lingxiError: string | null = null
        if (lingxiPart !== undefined) {
          try {
            lingxiResult = lingxi.importBundle(lingxiPart, mode)
          } catch (err: any) {
            // 同理：灵犀数据不可用也不该拖垮上游导入。
            lingxiError = err?.message ?? String(err)
          }
        }
        let kukuResult: any = null
        let kukuError: string | null = null
        if (kukuPart !== undefined) {
          try {
            kukuResult = kuku.importBundle(kukuPart, mode)
          } catch (err: any) {
            // 酷酷账号坏掉同样只记账，不影响上游与其它渠道。
            kukuError = err?.message ?? String(err)
          }
        }
        // 剔除平行渠道字段后再交给上游，避免它的格式校验把未知字段当脏数据。
        const sanitized = structuredClone(requestPayload)
        if (sanitized?.payload && typeof sanitized.payload === "object") {
          delete sanitized.payload.astudio2
          delete sanitized.payload.lingxi
          delete sanitized.payload.kuku
          delete sanitized.payload.dumate
        }
        let dumateResult: any = null
        let dumateError: string | null = null
        if (dumatePart !== undefined) {
          try {
            dumateResult = dumate.importBundle(dumatePart, mode)
          } catch (err: any) {
            // 搭子账号坏掉同样只记账，不影响上游与其它渠道。
            dumateError = err?.message ?? String(err)
          }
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
          if (
            parsed?.result?.ok === true &&
            (astudioPart !== undefined ||
              lingxiPart !== undefined ||
              kukuPart !== undefined ||
              dumatePart !== undefined)
          ) {
            const value = parsed.result.value ?? {}
            const merged: any = { ...value }
            if (astudioPart !== undefined) {
              merged.astudio2 = astudioResult ?? {
                accountsImported: 0,
                accountsSkipped: [],
                credentialsImported: 0,
                warnings: [],
              }
              if (astudioError !== null) merged.astudio2Error = astudioError
            }
            if (lingxiPart !== undefined) {
              merged.lingxi = lingxiResult ?? { imported: 0, skipped: 0, removed: 0, mode }
              if (lingxiError !== null) merged.lingxiError = lingxiError
            }
            if (kukuPart !== undefined) {
              merged.kuku = kukuResult ?? { imported: 0, skipped: 0, removed: 0, mode }
              if (kukuError !== null) merged.kukuError = kukuError
            }
            if (dumatePart !== undefined) {
              merged.dumate = dumateResult ?? { imported: 0, skipped: 0, removed: 0, mode }
              if (dumateError !== null) merged.dumateError = dumateError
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
            result: { ok: false, error: { message: `备份导入响应解析失败：${String(err?.message ?? err)}` } },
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
