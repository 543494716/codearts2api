/**
 * TeleAgent 平行渠道独立启动入口。
 *
 * 自包含实现：账号密码登录、签到、保活、云端 sapi 对话全部内置，
 * 不依赖 Agent2API 或本机 TeleAgent 客户端。
 * 本入口只暴露 TeleAgent 渠道自身的 /v1 与 /admin/api/teleagent 接口，
 * 不经过 Jet Hub 上游网关，也不需要主服务启动即可单独运行。
 */
import express, { type NextFunction, type Request, type Response } from "express"
import { randomBytes } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import type { Server } from "node:http"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import type { ParallelChannel } from "../parallel-kit/types.ts"
import { compactOpenAiBody } from "../parallel-kit/compaction.ts"
import { createTeleagent, TELEAGENT_ALIASES, TELEAGENT_PREFIX } from "./index.ts"

export const TELEAGENT_STANDALONE_DEFAULT_HOST = "127.0.0.1"
export const TELEAGENT_STANDALONE_DEFAULT_PORT = 8090
const CLIENT_KEY_FILE = "client-key"

export interface TeleagentStandaloneOptions {
  host?: string
  port?: number
  dataDir?: string
  clientApiKey?: string
  adminApiKey?: string
}

export interface TeleagentStandalone {
  app: express.Express
  channel: ParallelChannel
  host: string
  port: number
  dataDir: string
  clientApiKey: string
  adminApiKey: string
  start(): Promise<{ host: string; port: number; url: string }>
  stop(): Promise<void>
}

function envString(name: string): string {
  return String(process.env[name] ?? "").trim()
}

function parsePort(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(String(value ?? "").trim())
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return fallback
  return parsed
}

function parseArgv(argv: string[]): Partial<TeleagentStandaloneOptions> {
  const out: Partial<TeleagentStandaloneOptions> = {}
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = argv[index + 1]
    const take = () => {
      if (next === undefined) return undefined
      index++
      return next
    }
    if (arg === "--host") out.host = take()
    else if (arg === "--port") out.port = parsePort(take(), TELEAGENT_STANDALONE_DEFAULT_PORT)
    else if (arg === "--data-dir") out.dataDir = take()
    else if (arg === "--client-api-key") out.clientApiKey = take()
    else if (arg === "--admin-api-key") out.adminApiKey = take()
  }
  return out
}

function defaultDataDir(): string {
  const home = envString("CODEARTS2API_HOME") || join(homedir(), ".codearts2api")
  return join(home, "teleagent")
}

function isLoopbackAddress(address: string | undefined): boolean {
  const value = String(address ?? "")
    .trim()
    .toLowerCase()
  if (value === "::1" || value === "localhost") return true
  if (value.startsWith("127.")) return true
  if (value.startsWith("::ffff:127.")) return true
  return false
}

async function resolveClientApiKey(dataDir: string, explicit: string | undefined): Promise<string> {
  const provided = String(explicit ?? envString("TELEAGENT_API_KEY")).trim()
  if (provided !== "") return provided
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, CLIENT_KEY_FILE)
  try {
    const saved = (await readFile(file, "utf8")).trim()
    if (saved !== "") return saved
  } catch {
    // 首次启动生成并落盘
  }
  const generated = `sk-teleagent-${randomBytes(24).toString("hex")}`
  await writeFile(file, `${generated}\n`, { encoding: "utf8", mode: 0o600 })
  return generated
}

function bearerToken(header: unknown): string {
  const match = /^Bearer\s+(.+)$/i.exec(String(header ?? "").trim())
  return match ? match[1].trim() : ""
}

function sendError(res: Response, status: number, message: string, type: string): void {
  res.status(status).json({ error: { message, type } })
}

/** 创建可独立运行的 TeleAgent 渠道（自包含，不依赖 Agent2API）。 */
export async function createTeleagentStandalone(
  options: TeleagentStandaloneOptions = {},
): Promise<TeleagentStandalone> {
  const argv = parseArgv(process.argv.slice(2))
  const merged = { ...argv, ...options }
  const dataDir = resolve(merged.dataDir || envString("TELEAGENT_DATA_DIR") || defaultDataDir())
  const hostname = String(merged.host || envString("TELEAGENT_HOST") || TELEAGENT_STANDALONE_DEFAULT_HOST).trim()
  const configuredPort = parsePort(merged.port ?? envString("TELEAGENT_PORT"), TELEAGENT_STANDALONE_DEFAULT_PORT)
  const clientApiKey = await resolveClientApiKey(dataDir, merged.clientApiKey)
  const adminApiKey = String(merged.adminApiKey ?? envString("TELEAGENT_ADMIN_KEY")).trim()

  const channel = await createTeleagent({ dataDir })

  const app = express()
  app.disable("x-powered-by")
  app.use(express.json({ limit: "8mb" }))

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      channel: TELEAGENT_PREFIX,
      prefix: TELEAGENT_PREFIX,
      aliases: [...TELEAGENT_ALIASES],
      models: channel.listModels().length,
    })
  })

  // /v1：独立入口只服务 TeleAgent，前缀不匹配直接 400，不回落任何上游网关。
  app.use("/v1", (req, res, next) => {
    const token = bearerToken(req.headers.authorization)
    if (token === "" || token !== clientApiKey) {
      sendError(res, 401, "Invalid API key", "authentication_error")
      return
    }
    next()
  })

  app.get("/v1/models", (_req, res) => {
    res.json({ object: "list", data: channel.listModels() })
  })

  app.post("/v1/chat/completions", async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}
    const model = typeof body.model === "string" ? body.model.trim() : ""
    if (model === "") {
      sendError(res, 400, "model is required", "invalid_request_error")
      return
    }
    if (channel.matchesModel?.(model) !== true) {
      sendError(
        res,
        400,
        `该独立入口仅接受 ${TELEAGENT_PREFIX}/ 或 ${TELEAGENT_ALIASES.map((alias) => `${alias}/`).join(" / ")} 前缀模型`,
        "invalid_request_error",
      )
      return
    }
    const controller = new AbortController()
    res.on("close", () => {
      if (!res.writableEnded) controller.abort()
    })
    // 与主服务网关一致：独立入口转发前同样按模型目录的 context_window 压缩历史，
    // 避免长会话超出上下文被上游拒收（规则见 parallel-kit/compaction.ts）。
    if (Array.isArray(body.messages)) {
      let catalog: any[] = []
      try {
        catalog = channel.listModels()
      } catch {
        catalog = []
      }
      const compression = compactOpenAiBody(body, {
        model,
        catalog,
        maxOutputTokens: body.max_tokens ?? body.max_completion_tokens,
      })
      if (compression.compacted) {
        console.error(
          `[parallel] compacted conversation: channel=${TELEAGENT_PREFIX} removed=${compression.removed} ` +
            `tokens=${compression.estimatedBefore}->${compression.estimatedAfter} model=${model}`,
        )
      }
    }
    await channel.handleChat(res, body, model, controller.signal)
  })

  // 管理接口：默认仅回环可达；配置 TELEAGENT_ADMIN_KEY 后要求 Bearer。
  const adminGuard = (req: Request, res: Response, next: NextFunction) => {
    if (adminApiKey !== "") {
      if (bearerToken(req.headers.authorization) !== adminApiKey) {
        sendError(res, 401, "Invalid admin key", "authentication_error")
        return
      }
      next()
      return
    }
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendError(res, 403, "未配置 TELEAGENT_ADMIN_KEY 时，管理接口只允许本机访问", "authentication_error")
      return
    }
    next()
  }
  app.use("/admin/api/teleagent", adminGuard, channel.router)

  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return
    const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 500
    sendError(res, status, String(error?.message ?? "Internal Server Error"), "server_error")
  })

  let server: Server | undefined
  let actualPort = configuredPort

  return {
    app,
    channel,
    host: hostname,
    get port() {
      return actualPort
    },
    dataDir,
    clientApiKey,
    adminApiKey,
    async start() {
      if (server) return { host: hostname, port: actualPort, url: `http://${hostname}:${actualPort}` }
      server = await new Promise<Server>((resolveServer, reject) => {
        const instance = app.listen(configuredPort, hostname, () => resolveServer(instance))
        instance.once("error", reject)
      })
      const address = server.address()
      if (address && typeof address === "object") actualPort = address.port
      return { host: hostname, port: actualPort, url: `http://${hostname}:${actualPort}` }
    },
    async stop() {
      const current = server
      server = undefined
      if (current) {
        await new Promise<void>((resolveClose) => current.close(() => resolveClose()))
      }
      await channel.stop()
    },
  }
}

async function main(): Promise<void> {
  const standalone = await createTeleagentStandalone()
  const address = await standalone.start()
  console.log(`[teleagent] standalone listening on ${address.url}`)
  console.log("[teleagent] 自包含模式：账号密码登录 / 签到 / 保活 / 云端 sapi 对话（不依赖 Agent2API）")
  console.log(
    `[teleagent] models: ${standalone.channel.listModels().length}（前缀 ${TELEAGENT_PREFIX}/，兼容 ${TELEAGENT_ALIASES.map((alias) => `${alias}/`).join(" / ")}）`,
  )
  console.log(`[teleagent] client API key: ${standalone.clientApiKey}`)
  if (standalone.adminApiKey !== "") {
    console.log(`[teleagent] admin API key: ${standalone.adminApiKey}`)
  } else {
    console.log(`[teleagent] admin API: http://${address.host}:${address.port}/admin/api/teleagent（仅本机访问）`)
  }
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    await standalone.stop().catch(() => undefined)
    process.exit(0)
  }
  process.on("SIGINT", () => void shutdown())
  process.on("SIGTERM", () => void shutdown())
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ""
if (entry !== "" && import.meta.url === entry) {
  main().catch((error) => {
    console.error("[teleagent] standalone failed:", error)
    process.exit(1)
  })
}
