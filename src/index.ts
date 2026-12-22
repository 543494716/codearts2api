/**
 * 进程入口：装配宿主 → 起 HTTP → 优雅退出。
 *
 * ## 启动是两个独立的监听
 *
 * - 本站点（`PORT`）：管理界面 `/admin` 与 Jet Hub RPC；
 * - 插件网关（`DSH_OPENAI_GATEWAY_PORT`）：OpenAI 兼容接口。
 *
 * 网关由插件在 `apply()` 里**自行**根据开关启动，本站点**不**干预它 ——
 * 启停只经 `gateway.setEnabled` 这条 RPC。因此这里只确保本站点起来了，
 * 网关的状态由 `/healthz` 与 `/admin` 反映。
 *
 * ## 退出必须走 close()
 *
 * 插件的 `apply()` 用 `ctx.effect` 注册了若干清理器（续期定时器、
 * zcode 的 captcha 子进程、opencode 的代理连接池、网关的 HTTP server）。
 * 直接 `process.exit()` 会留下孤儿 chromium（数百 MB）与挂住的 socket，
 * 故 SIGINT/SIGTERM 都必须走 `host.close()`。
 */

import { createHost } from "./host/host.ts"
import { createHttpServer } from "./server.ts"
import { createCallerGate } from "./modules/caller-gate/caller-gate.service.ts"
import { createUpstreamKeyReader } from "./modules/gateway/gateway-key.service.ts"
import { resolvePort, resolveHost, resolveProxyGateway, resolveAdminAuth } from "./config/env.ts"

const port = resolvePort()
const bind = resolveHost()
const shown = bind === "0.0.0.0" ? "127.0.0.1" : bind
// 桌面启动器从日志里第一条 http:// 取窗口首页；插件网关会先打印自己的 8326 地址，
// 所以管理界面地址必须在 createHost() 之前落盘。
console.log(`[codearts2api] 管理界面 http://${shown}:${port}/admin`)

const host = await createHost()
const proxyGateway = resolveProxyGateway()

// >>> caller-gate
// data/caller-keys.json 不存在时闸门自动关闭，行为与改造前一致。

const readUpstreamKey = createUpstreamKeyReader({ home: host.home })

const callerGate = createCallerGate({
  home: host.home,
  logger: console,
  upstreamKey: readUpstreamKey,
})
// <<< caller-gate
const adminAuth = resolveAdminAuth()

const server = await createHttpServer(host, { logger: console, proxyGateway, adminAuth, callerGate })
await new Promise((resolve, reject) => {
  server.once("error", reject)
  server.once("listening", resolve)
  server.listen(port, bind)
})

console.log(`[codearts2api] state home: ${host.home}`)
console.log(`[codearts2api] 已注册路由: ${[...host.routes.keys()].join(", ") || "（无）"}`)
if (proxyGateway) console.log(`[codearts2api] /v1/* 已反代到本机插件网关（PROXY_GATEWAY=0 可关闭）`)
else console.log(`[codearts2api] PROXY_GATEWAY=0：本端口不提供 /v1/*，请直连插件网关（默认 127.0.0.1:8326）`)
if (!adminAuth) {
  console.warn(
    "[codearts2api] ⚠️ CODEARTS2API_ADMIN_AUTH=0：管理端鉴权已关闭，/admin 与 /api/jet-hub 无任何保护。" +
      "只应在本机调试时这样用。",
  )
}

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[codearts2api] 收到 ${signal}，正在关闭…`)
  // 兜底强制退出：插件清理里可能有等待网络的部分（如 captcha 子进程回收），
  // 不能让它无限期吊住进程。仍在飞行的请求由 closeAllConnections 收掉。
  const force = setTimeout(() => {
    console.warn("[codearts2api] 关闭超时，强制退出")
    server.closeAllConnections?.()
    process.exit(0)
  }, 10_000)
  force.unref?.()

  await new Promise<void>((resolve) => server.close(() => resolve()))
  // 先停用户插件：它们的 apply() 可能起了定时器/子进程，dispose 掉才能让进程真正退出。
  try {
    // `pluginMarket` 是 server.ts 挂到 host 上的可选字段（类型未声明，故走 any）：
    // 它属于 HTTP 装配层，不该让 host.ts 反过来依赖插件市场模块。
    await (host as any).pluginMarket?.stop?.()
  } catch (error) {
    console.error(`[codearts2api] 插件市场清理失败：${String(error)}`)
  }
  try {
    // 新增平行渠道（KroWork / KBot / QuWork）停掉定时器并把状态落盘。
    for (const channel of (host as any).extraChannels ?? []) {
      try {
        await channel?.stop?.()
      } catch (error) {
        console.error(`[codearts2api] 平行渠道清理失败：${String(error)}`)
      }
    }
  } catch {
    /* ignore */
  }
  try {
    await host.close()
  } catch (error) {
    console.error(`[codearts2api] 插件清理失败：${String(error)}`)
  }
  clearTimeout(force)
  process.exit(0)
}

process.once("SIGINT", () => void shutdown("SIGINT"))
process.once("SIGTERM", () => void shutdown("SIGTERM"))
// Windows 上启动器关窗发的是 CTRL_BREAK，Node 收到的是 SIGBREAK。
process.once("SIGBREAK", () => void shutdown("SIGBREAK"))
