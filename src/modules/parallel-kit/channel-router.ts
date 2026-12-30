/** 平行渠道统一管理路由（`/admin/api/<slug>`）。 */
import express, { type NextFunction, type Request, type Response, type Router } from "express"
import { readFile } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { join } from "node:path"

import { resolvePort } from "../../config/env.ts"
import { errorMessage, errorStatus } from "./http.ts"
import type { ImportMode, ParallelService } from "./types.ts"

/** 本机局域网可达的 `/v1` 地址（与旧平行渠道的接入信息一致）。 */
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

/** 网关 Key：环境变量优先，其次 `<home>/openai-gateway/api-key`（与 `/v1` 校验同一把）。 */
async function gatewayApiKey(dataDir: string | undefined): Promise<string> {
  const fromEnv = process.env["DSH_OPENAI_GATEWAY_API_KEY"]
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim()
  if (!dataDir) return ""
  try {
    return (await readFile(join(dataDir, "..", "openai-gateway", "api-key"), "utf8")).trim()
  } catch {
    return ""
  }
}

function asRecord(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function param(req: Request, name: string): string {
  const value = (req.params as Record<string, unknown>)[name]
  if (typeof value === "string") return value
  if (Array.isArray(value) && typeof value[0] === "string") return value[0]
  return ""
}

function wrap(handler: (req: Request, res: Response) => Promise<void> | void) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(next)
  }
}

export function createChannelRouter(service: ParallelService, options: { dataDir?: string } = {}): Router {
  const router = express.Router()
  router.use(express.json({ limit: "32mb" }))

  router.get(
    "/endpoint",
    wrap(async (_req, res) => {
      res.json({
        baseUrl: "/v1",
        baseUrls: lanBaseUrls(),
        apiKey: await gatewayApiKey(options.dataDir),
        modelsPath: "/v1/models",
        chatPath: "/v1/chat/completions",
        prefix: `${service.prefix}/`,
      })
    }),
  )

  router.get(
    "/system",
    wrap(async (_req, res) => {
      const info = service.system
        ? await service.system()
        : {
            slug: service.slug,
            prefix: service.prefix,
            displayName: service.displayName,
            accounts: (await service.accounts()).length,
          }
      res.json(info)
    }),
  )

  router.get(
    "/settings",
    wrap(async (_req, res) => {
      res.json(service.settings())
    }),
  )

  router.put(
    "/settings",
    wrap(async (req, res) => {
      res.json(await service.saveSettings(asRecord(req.body)))
    }),
  )

  if (service.clearRequestBlocklist) {
    router.post(
      "/request-blocklist/clear",
      wrap(async (_req, res) => {
        res.json(await service.clearRequestBlocklist!())
      }),
    )
  }

  if (service.clearSessionBindings) {
    router.post(
      "/session-bindings/clear",
      wrap(async (_req, res) => {
        res.json(await service.clearSessionBindings!())
      }),
    )
  }

  router.post(
    "/proxy/test",
    wrap(async (req, res) => {
      if (!service.testProxy) {
        res.status(400).json({ error: `${service.displayName} 不支持代理测试` })
        return
      }
      res.json(await service.testProxy(asRecord(req.body)))
    }),
  )

  router.post(
    "/connection/test",
    wrap(async (req, res) => {
      if (!service.testConnection) {
        res.status(400).json({ error: `${service.displayName} 不支持连接测试` })
        return
      }
      res.json(await service.testConnection(asRecord(req.body)))
    }),
  )

  router.get(
    "/accounts",
    wrap(async (_req, res) => {
      res.json({
        accounts: await service.accounts(),
        ...(service.selectedAccountId ? { selectedId: service.selectedAccountId() } : {}),
      })
    }),
  )

  router.post(
    "/accounts/import",
    wrap(async (req, res) => {
      const result = await service.importAccount(asRecord(req.body))
      // 账号列表统一以 accounts() 为准。`imported` / `errors` 是「一次导入多个凭据」的
      // 摘要（scnet 会解析纯文本里的多条凭据），只透传这两个**白名单**字段 ——
      // 渠道返回值里可能带凭据视图，不能整体回显给前端。
      const payload: Record<string, any> = { accounts: await service.accounts() }
      if (result !== null && typeof result === "object" && !Array.isArray(result)) {
        const summary = result as Record<string, any>
        if (typeof summary["imported"] === "number") payload["imported"] = summary["imported"]
        if (Array.isArray(summary["errors"])) payload["errors"] = summary["errors"].map(String)
      }
      res.json(payload)
    }),
  )

  if (service.importLocal) {
    router.post(
      "/accounts/import-local",
      wrap(async (req, res) => {
        await service.importLocal!(asRecord(req.body))
        res.json({ accounts: await service.accounts() })
      }),
    )
  }

  router.patch(
    "/accounts/:id",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const patch: { name?: string; enabled?: boolean; clearRestriction?: boolean; cookie?: string } = {}
      if (typeof body["name"] === "string" && body["name"].trim() !== "") patch.name = body["name"].trim()
      if (typeof body["enabled"] === "boolean") patch.enabled = body["enabled"]
      if (body["clearRestriction"] === true) patch.clearRestriction = true
      if (typeof body["cookie"] === "string") patch.cookie = body["cookie"]
      res.json({ account: await service.updateAccount(param(req, "id"), patch) })
    }),
  )

  router.post(
    "/accounts/:id/select",
    wrap(async (req, res) => {
      if (!service.selectAccount) {
        res.status(400).json({ error: `${service.displayName} 不支持指定账号` })
        return
      }
      res.json(await service.selectAccount(param(req, "id")))
    }),
  )

  router.delete(
    "/accounts/:id",
    wrap(async (req, res) => {
      await service.removeAccount(param(req, "id"))
      res.json({ ok: true })
    }),
  )

  router.post(
    "/accounts/:id/refresh",
    wrap(async (req, res) => {
      res.json(await service.refreshAccount(param(req, "id")))
    }),
  )

  router.post(
    "/accounts/:id/test",
    wrap(async (req, res) => {
      res.json(await service.testAccount(param(req, "id")))
    }),
  )

  router.post(
    "/accounts/:id/checkin",
    wrap(async (req, res) => {
      if (!service.checkinAccount) {
        res.status(400).json({ error: `${service.displayName} 不支持签到` })
        return
      }
      res.json(await service.checkinAccount(param(req, "id")))
    }),
  )

  router.post(
    "/checkin",
    wrap(async (_req, res) => {
      if (!service.checkinAll) {
        res.status(400).json({ error: `${service.displayName} 不支持签到` })
        return
      }
      res.json({ results: await service.checkinAll() })
    }),
  )

  router.get(
    "/models",
    wrap(async (_req, res) => {
      res.json(await service.modelsPayload())
    }),
  )

  router.post(
    "/models/refresh",
    wrap(async (_req, res) => {
      res.json(await service.refreshModels())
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
      res.json(await service.setModelHidden(slug, body["hidden"]))
    }),
  )

  router.post(
    "/login/start",
    wrap(async (req, res) => {
      if (!service.loginStart) {
        res.status(400).json({ error: `${service.displayName} 不支持交互式登录` })
        return
      }
      res.json(await service.loginStart(asRecord(req.body)))
    }),
  )

  router.get(
    "/login/poll",
    wrap(async (_req, res) => {
      if (!service.loginPoll) {
        res.status(400).json({ error: `${service.displayName} 不支持交互式登录` })
        return
      }
      res.json(await service.loginPoll())
    }),
  )

  router.post(
    "/login/choice",
    wrap(async (req, res) => {
      if (!service.loginChoice) {
        res.status(400).json({ error: `${service.displayName} 不支持选择授权委托` })
        return
      }
      res.json(await service.loginChoice(asRecord(req.body)))
    }),
  )

  router.post(
    "/login/cancel",
    wrap(async (_req, res) => {
      res.json(service.loginCancel?.() ?? { ok: true })
    }),
  )

  if (service.cookieLoginStart) {
    router.post(
      "/accounts/:id/cookie/start",
      wrap(async (req, res) => {
        res.json(await service.cookieLoginStart!(param(req, "id"), asRecord(req.body)))
      }),
    )
    router.get(
      "/accounts/:id/cookie/poll",
      wrap(async (req, res) => {
        if (!service.cookieLoginPoll) {
          res.status(400).json({ error: `${service.displayName} 不支持 Cookie 抓取` })
          return
        }
        res.json(await service.cookieLoginPoll(param(req, "id")))
      }),
    )
    router.post(
      "/accounts/:id/cookie/cancel",
      wrap(async (req, res) => {
        res.json((await service.cookieLoginCancel?.(param(req, "id"))) ?? { ok: true })
      }),
    )
  }

  router.post(
    "/login/sms/send",
    wrap(async (req, res) => {
      if (!service.loginSmsSend) {
        res.status(400).json({ error: `${service.displayName} 不支持短信验证码登录` })
        return
      }
      res.json(await service.loginSmsSend(asRecord(req.body)))
    }),
  )

  router.post(
    "/login/sms/verify",
    wrap(async (req, res) => {
      if (!service.loginSmsVerify) {
        res.status(400).json({ error: `${service.displayName} 不支持短信验证码登录` })
        return
      }
      res.json(await service.loginSmsVerify(asRecord(req.body)))
    }),
  )

  router.get(
    "/export",
    wrap(async (_req, res) => {
      res.setHeader("content-type", "application/json; charset=utf-8")
      res.setHeader(
        "content-disposition",
        `attachment; filename="${service.slug}-accounts-${new Date().toISOString().slice(0, 10)}.json"`,
      )
      res.send(`${JSON.stringify(service.exportBundle(), null, 2)}\n`)
    }),
  )

  router.post(
    "/import",
    wrap(async (req, res) => {
      const body = asRecord(req.body)
      const mode: ImportMode = body["mode"] === "replace" ? "replace" : "merge"
      const payload = body["bundle"] ?? body
      const outcome = service.importBundle(payload, mode)
      res.json({
        ...(typeof outcome === "object" && outcome !== null ? outcome : { ok: true }),
        accounts: await service.accounts(),
      })
    }),
  )

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return
    res.status(errorStatus(error)).json({ error: errorMessage(error) })
  })

  return router
}
