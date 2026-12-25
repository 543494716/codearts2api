/**
 * 插件运行时：让装好的插件在本宿主里真的「跑起来」。
 *
 * ## 为什么每个插件一个独立的 `Context`
 *
 * 插件通过 `inject` 声明它要的服务，并通过 `connection.fetch.register` 注册
 * HTTP 路由。如果所有插件共用主 host 的那一个 `Context`：
 *
 * - 一个插件 `apply()` 抛错会污染整棵 fiber 树，主网关（jet-hub）跟着不可用；
 * - 「停用某个插件」在 cordis 里等价于 dispose **它自己的** fiber，共用
 *   Context 时兄弟插件的 fiber 也会被牵连；
 * - 两个插件注册同一路径时互相覆盖，且没有隔离边界可言。
 *
 * 独立 `Context` 后，`启停 = dispose 该插件的根 fiber`，语义干净；插件注册的
 * 路由也天然可以「按插件」列出来，状态页因此是可信的。
 *
 * ## 最小宿主面（与 `src/host/host.ts` 同序、同理由）
 *
 * | 服务 | 提供方式 | 缺了会怎样 |
 * | --- | --- | --- |
 * | `credentials` | 官方 `LocalCredentialProvider`（`watch:false`） | 需凭据的插件读不到配置 |
 * | `commands` | 空对象 | 声明 `inject:['commands']` 的插件永久 pending |
 * | `attachments` | 官方 `AttachmentLocal` | 图片能力静默消失（不报错） |
 * | `connection` | 独立注册表 | 插件无法注册管理端点 |
 * | `llm` | 真实 `LlmRuntime` | 需要发模型请求的插件不可用 |
 *
 * `credentials` 用 `watch:false` 是刻意的：主 host 已经在看同一份
 * `.credentials.yaml`，每个插件再开一个 watcher 只是白占句柄（Windows 上还会
 * 让目录删不掉），而插件只需要**读**凭据。
 *
 * ## 失败必须变成「看得见的错误」
 *
 * `await ctx.plugin(mod)` 可能因缺依赖、导出不对、`apply` 抛错而 reject，也可能
 * 卡住不返回。两种都记录到该插件的 `lastError` 并显示在界面上；**绝不静默吞掉**
 * ——「装上了但什么都没发生」是最难排查的状态。
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { Context } from "@deepseek-ai/cordis"
import AttachmentLocal from "@deepseek-ai/dsh-attachment-local"
import LocalCredentialProvider from "@deepseek-ai/dsh-credentials-local"
import LlmRuntime from "@deepseek-ai/dsh-llm"

import { createConnection } from "../../../core/connection.ts"
import { createWebServer, type WebServerSeam } from "../../../core/web-server.ts"
import { createInstaller, type Installer, type PluginManifest } from "./install.service.ts"
import type { InstalledPlugin, PluginStatus } from "../shared/types.ts"
import type { PluginMarketStore } from "./state.store.ts"

/** 单个插件装载超时（防某个插件卡在 `apply()` 里永不 resolve）。 */
export const LOAD_TIMEOUT_MS = 30_000

const CREDENTIALS_FILENAME = ".credentials.yaml"

export interface RuntimeLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

interface LoadedPlugin {
  ctx: Context
  routes: string[]
  /** 该插件用 `webServer.register` 挂出来的 HTTP 接口（面板/状态/动作）。 */
  webServer: WebServerSeam
}

export interface RuntimeService {
  /** 启动时把 `enabled` 的插件逐个装载（串行）。 */
  startAll(): Promise<void>
  /** 启用并装载单个插件。 */
  start(slug: string): Promise<InstalledPlugin>
  /** 停用单个插件（dispose 它的根 fiber）。 */
  stop(slug: string): Promise<InstalledPlugin>
  /** 全部停掉（进程退出时调用）。 */
  stopAll(): Promise<void>
  /** 重新装载（安装完成后用）。 */
  restart(slug: string): Promise<InstalledPlugin>
  /** 当前是否在运行。 */
  isRunning(slug: string): boolean
  /** 该插件解析出的 client bundle 绝对路径（没有则 undefined）。 */
  clientBundle(slug: string, name: string): Promise<string | undefined>
  /** 该插件声明的 client 平台（`web` 等）。 */
  clientPlatform(slug: string, name: string): Promise<string | undefined>
  /** 已登记的全部 webServer 路由（供 HTTP 层诊断）。 */
  webServerRoutes(): { slug: string; routes: WebServerRouteView[] }[]
  /**
   * 这个请求是否会命中某个插件接口。
   *
   * HTTP 层需要**先判断再鉴权**：不能对全部请求套 adminGuard，否则公开的
   * SPA 页面（登录页等）会被一起挡成 401。
   */
  matchesWebRequest(request: any): boolean
  /**
   * 把请求交给插件自己注册的 HTTP 接口。
   *
   * @returns 命中并已接管返回 `true`；没有任何插件匹配返回 `false`。
   */
  dispatchWebRequest(request: any, response: any): boolean
}

/** 供诊断/界面的路由视图（不含 handler）。 */
export interface WebServerRouteView {
  kind: string
  path: string
  method?: string
}

/** 解析包的入口文件：`exports["."]` → `main` → `index.js`。 */
function entryFile(manifest: PluginManifest): string | undefined {
  const flatten = (value: unknown): string | undefined => {
    if (typeof value === "string") return value
    if (typeof value !== "object" || value === null) return undefined
    const record = value as Record<string, unknown>
    for (const key of ["import", "require", "default", "node"]) {
      const found = flatten(record[key])
      if (found !== undefined) return found
    }
    return undefined
  }
  const fromExports = flatten(manifest.exports["."])
  if (fromExports !== undefined) return join(manifest.dir, fromExports)
  if (manifest.main !== "") return join(manifest.dir, manifest.main)
  const fallback = join(manifest.dir, "index.js")
  return existsSync(fallback) ? fallback : undefined
}

/**
 * 解析 `exports["./client"]`（或 `dsh.client` 里的入口字段）指向的浏览器产物。
 *
 * 三种写法都认，因为官方包用的是 `exports["./client"]`，而第三方插件更可能把
 * 路径写在 `dsh.client` 里 —— 它们表达的是同一件事，没理由让用户为此改包。
 */
export function resolveClientBundle(manifest: PluginManifest): string | undefined {
  const candidates: unknown[] = [manifest.exports["./client"]]
  const client = manifest.dsh["client"]
  if (typeof client === "object" && client !== null) {
    const record = client as Record<string, unknown>
    candidates.push(record["entry"], record["path"], record["file"])
  }
  for (const candidate of candidates) {
    let value: unknown = candidate
    if (typeof candidate === "object" && candidate !== null) {
      const record = candidate as Record<string, unknown>
      value = record["default"] ?? record["import"] ?? record["require"]
    }
    if (typeof value !== "string" || value.trim() === "") continue
    const file = join(manifest.dir, value.trim())
    if (existsSync(file)) return file
  }
  return undefined
}

/** 把任意异常转成一句可读原因（缺模块时点明缺哪个）。 */
export function describeLoadError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      const match = /Cannot find (?:module|package) '([^']+)'/.exec(error.message)
      return match === null ? `插件缺少依赖：${error.message}` : `插件缺少依赖 ${match[1]}（安装不完整，请重新安装）`
    }
    return error.message
  }
  return String(error)
}

export function createRuntimeService(options: {
  home: string
  rootDir: string
  store: PluginMarketStore
  installer?: Installer
  logger?: RuntimeLogger
  loadTimeoutMs?: number
}): RuntimeService {
  const home = options.home
  const logger = options.logger
  const loadTimeoutMs = options.loadTimeoutMs ?? LOAD_TIMEOUT_MS
  const installer = options.installer ?? createInstaller({ home, rootDir: options.rootDir, logger })
  const loaded = new Map<string, LoadedPlugin>()
  /** 串行队列：避免并发装载时多个插件同时解依赖、抢 CPU 与文件句柄。 */
  let queue: Promise<unknown> = Promise.resolve()

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task)
    queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const patch = (slug: string, patchValue: Partial<InstalledPlugin>): InstalledPlugin | undefined => {
    const current = options.store.pluginBySlug(slug)
    if (current === undefined) return undefined
    return options.store.putPlugin({ ...current, ...patchValue })
  }

  const disposePlugin = async (slug: string) => {
    const instance = loaded.get(slug)
    if (instance === undefined) return
    loaded.delete(slug)
    try {
      // dispose **根** fiber：凭据/附件服务是它的子 fiber，会被级联回收，
      // 不留 watcher 与句柄（与 src/host/host.ts 的 close() 同理）。
      await instance.ctx.fiber.dispose()
    } catch (error) {
      logger?.warn?.(`[plugin-market] 停用 ${slug} 时出错：${describeLoadError(error)}`)
    }
  }

  /**
   * 为单个插件搭最小宿主并装载。
   *
   * `credentials` / `attachments` 失败只记警告：插件未必用得到它们（比如一个
   * 纯 Web 面板插件），为此拒绝装载不合理。`connection` / `llm` 失败则直接算
   * 装载失败 —— 没有它们插件根本无从工作。
   */
  const loadPlugin = async (plugin: InstalledPlugin): Promise<InstalledPlugin> => {
    await disposePlugin(plugin.slug)

    const manifest = await installer.readPluginManifest(plugin.slug, plugin.name)
    if (manifest === undefined) {
      return (
        patch(plugin.slug, {
          status: "incomplete" satisfies PluginStatus,
          lastError: "插件文件不完整（找不到 package.json），请重新安装",
          routes: [],
        }) ?? plugin
      )
    }

    const entry = entryFile(manifest)
    if (entry === undefined) {
      return (
        patch(plugin.slug, {
          status: "incomplete" satisfies PluginStatus,
          lastError: '插件没有可装载的入口（package.json 缺 main / exports["."]）',
          routes: [],
        }) ?? plugin
      )
    }

    const ctx = new Context()
    const warnings: string[] = []
    try {
      // 与主 host 完全一致的顺序：凭据 → commands → attachments → connection → llm。
      try {
        await ctx.plugin(LocalCredentialProvider, { path: join(home, CREDENTIALS_FILENAME), watch: false })
      } catch (error) {
        warnings.push(`凭据服务不可用：${describeLoadError(error)}`)
      }
      ctx.provide("commands", {})
      try {
        await ctx.plugin(AttachmentLocal, { dshHome: home })
      } catch (error) {
        warnings.push(`附件服务不可用（图片能力将缺失）：${describeLoadError(error)}`)
      }
      const connection = createConnection()
      ctx.provide("connection", connection.service)
      // 插件的自带 HTTP 接口（面板 / 状态 / 动作）。缺了它，`dsh-checkin-all`
      // 这类插件的面板能打开但所有数据都是空的 —— 它的 fetch 全打到 404。
      const webServer = createWebServer()
      ctx.provide("webServer", webServer.service)
      new LlmRuntime(ctx)

      const mod = (await import(pathToFileURL(entry).href)) as unknown
      const target =
        typeof mod === "object" && mod !== null && "default" in (mod as Record<string, unknown>)
          ? ((mod as Record<string, unknown>)["default"] ?? mod)
          : mod

      // 超时保护：`await ctx.plugin()` 会一直等到 `apply` 完成，一个卡死的插件
      // 会阻塞整条队列（= 后面的插件全装不上）。
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`装载超时（${Math.round(loadTimeoutMs / 1000)} 秒）`)), loadTimeoutMs)
        timer.unref?.()
      })
      try {
        // 插件的 `Config` 类型在这里是未知的（来自运行时 import），故把 `plugin`
        // 当成无配置插件调用：`ctx.plugin(x)` 的签名要求第二参数存在与否由
        // `Config` 推断，绕过推断才不会因为 `never` 报「需要 2 个参数」。
        const load = (ctx.plugin as unknown as (plugin: unknown) => Promise<unknown>).bind(ctx)
        await Promise.race([load(target), timeout])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }

      const routes = [...connection.routes.keys()] as string[]
      loaded.set(plugin.slug, { ctx, routes, webServer })
      logger?.info?.(
        `[plugin-market] ${plugin.name} 已启用` +
          (routes.length === 0 ? "" : `（RPC 路由：${routes.join(", ")}）`) +
          (webServer.routes.length === 0
            ? ""
            : `（HTTP 接口：${webServer.routes.map((item) => item.path).join(", ")}）`),
      )
      return (
        patch(plugin.slug, {
          status: "running",
          lastError: warnings.length === 0 ? "" : warnings.join("；"),
          routes,
        }) ?? plugin
      )
    } catch (error) {
      // 装载失败：把已建好的 Context 收掉，避免半启动的插件继续占资源。
      try {
        await ctx.fiber.dispose()
      } catch {
        // 清理失败不影响错误上报
      }
      const reason = describeLoadError(error)
      const suffix = warnings.length === 0 ? "" : `（另外：${warnings.join("；")}）`
      logger?.warn?.(`[plugin-market] ${plugin.name} 装载失败：${reason}`)
      return patch(plugin.slug, { status: "failed", lastError: reason + suffix, routes: [] }) ?? plugin
    }
  }

  return {
    async startAll() {
      const plugins = options.store.plugins().filter((item) => item.enabled)
      if (plugins.length === 0) return
      logger?.info?.(`[plugin-market] 启动时装载 ${plugins.length} 个已启用插件`)
      for (const plugin of plugins) {
        await enqueue(() => loadPlugin(plugin))
      }
      await options.store.flush()
    },

    start(slug) {
      return enqueue(async () => {
        const plugin = options.store.pluginBySlug(slug)
        if (plugin === undefined) throw new Error(`插件 ${slug} 不存在`)
        const enabled = options.store.putPlugin({ ...plugin, enabled: true })
        const result = await loadPlugin(enabled)
        await options.store.flush()
        return result
      })
    },

    stop(slug) {
      return enqueue(async () => {
        const plugin = options.store.pluginBySlug(slug)
        if (plugin === undefined) throw new Error(`插件 ${slug} 不存在`)
        await disposePlugin(slug)
        const result = patch(slug, { enabled: false, status: "installed", lastError: "", routes: [] }) ?? plugin
        await options.store.flush()
        return result
      })
    },

    async stopAll() {
      const slugs = [...loaded.keys()]
      for (const slug of slugs) {
        await enqueue(() => disposePlugin(slug))
      }
    },

    restart(slug) {
      return enqueue(async () => {
        const plugin = options.store.pluginBySlug(slug)
        if (plugin === undefined) throw new Error(`插件 ${slug} 不存在`)
        await disposePlugin(slug)
        if (!plugin.enabled) {
          return patch(slug, { status: "installed", lastError: "", routes: [] }) ?? plugin
        }
        const result = await loadPlugin(plugin)
        await options.store.flush()
        return result
      })
    },

    isRunning(slug) {
      return loaded.has(slug)
    },

    async clientBundle(slug, name) {
      const manifest = await installer.readPluginManifest(slug, name)
      if (manifest === undefined) return undefined
      return resolveClientBundle(manifest)
    },

    async clientPlatform(slug, name) {
      const manifest = await installer.readPluginManifest(slug, name)
      if (manifest === undefined) return undefined
      const client = manifest.dsh["client"]
      if (typeof client !== "object" || client === null) return undefined
      const platform = (client as Record<string, unknown>)["platform"]
      return typeof platform === "string" ? platform : undefined
    },

    webServerRoutes() {
      return [...loaded.entries()].map(([slug, instance]) => ({
        slug,
        routes: instance.webServer.routes.map((route) => ({
          kind: route.kind,
          path: route.path,
          ...(route.method === undefined ? {} : { method: route.method }),
        })),
      }))
    },

    matchesWebRequest(request) {
      const entries = [...loaded.values()].reverse()
      return entries.some((instance) => instance.webServer.matches(request))
    },

    dispatchWebRequest(request, response) {
      // 先试「最近装载的」插件：后启用的插件通常才是用户此刻在看的那个。
      const entries = [...loaded.values()].reverse()
      for (const instance of entries) {
        if (instance.webServer.routes.length === 0) continue
        if (instance.webServer.dispatch(request, response)) return true
      }
      return false
    },
  }
}
