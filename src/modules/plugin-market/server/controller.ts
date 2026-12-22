/**
 * 插件市场的 REST 控制器。
 *
 * 全部接口都在 `server.ts` 里挂了 `adminGuard`，这里只做「解析请求 → 调服务 →
 * 用统一信封回包」，不重复鉴权逻辑。
 *
 * ## 安装为什么要 `confirm: true`
 *
 * 安装会**下载代码并写入磁盘**（还可能是 git 依赖，需要跑 prepare 脚本）。
 * 这类动作不接受「一个 POST 就发生」：请求必须显式回显它将安装的 spec 与目标
 * 目录，前端据此弹确认框。少这个字段一律 400，避免误触与隐藏下载。
 */
import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"

import express from "express"

import type { CatalogService } from "./catalog.service.ts"
import type { Installer } from "./install.service.ts"
import { detectProxyCandidates, normalizeProxyInput, resolveProxyView, testProxy } from "./proxy.service.ts"
import type { RuntimeService } from "./runtime.service.ts"
import type { PluginMarketStore, PluginMarketPaths } from "./state.store.ts"
import { slugFor, sourceIdFor } from "./state.store.ts"
import { installSpec, pickRecommended } from "./index-source.service.ts"
import type { CatalogItem, IndexVersion, InstalledPlugin, MarketSource } from "../shared/types.ts"

export interface PluginMarketControllerOptions {
  store: PluginMarketStore
  catalog: CatalogService
  installer: Installer
  runtime: RuntimeService
  paths: PluginMarketPaths
  logger?: { info?: (message: string) => void; warn?: (message: string) => void }
}

interface ApiError {
  ok: false
  error: string
}

interface ApiOk<T> {
  ok: true
  data: T
}

const ok = <T>(data: T): ApiOk<T> => ({ ok: true, data })
const fail = (error: string): ApiError => ({ ok: false, error })

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/** 把已安装插件转成界面 DTO（补上「是否真的在跑」）。 */
function installedView(plugin: InstalledPlugin, running: boolean, paths: PluginMarketPaths) {
  return {
    name: plugin.name,
    slug: plugin.slug,
    version: plugin.version,
    spec: plugin.spec,
    sourceId: plugin.sourceId,
    installedAt: plugin.installedAt,
    enabled: plugin.enabled,
    status: plugin.status,
    lastError: plugin.lastError,
    routes: plugin.routes,
    running,
    dir: join(paths.pluginsDir, plugin.slug),
  }
}

export function createPluginMarketController(options: PluginMarketControllerOptions) {
  const { store, catalog, installer, runtime, paths } = options
  const router = express.Router()
  router.use(express.json({ limit: "256kb" }))

  const wrap =
    (handler: (req: express.Request, res: express.Response) => Promise<void>) =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      handler(req, res).catch(next)
    }

  // ── 出网代理 ────────────────────────────────────────────────────────────
  /** 读当前代理设置 + 生效来源（设置 / 环境变量 / 直连）。 */
  router.get(
    "/proxy",
    wrap(async (_req, res) => {
      res.json(ok(resolveProxyView(store.proxy())))
    }),
  )

  /** 探测可用代理：系统代理 + 本地常见端口（只探测，不改变任何状态）。 */
  router.get(
    "/proxy/candidates",
    wrap(async (_req, res) => {
      const candidates = await detectProxyCandidates()
      res.json(ok({ candidates, current: resolveProxyView(store.proxy()) }))
    }),
  )

  /**
   * 保存代理设置。
   *
   * `input` 是用户原样输入（弹窗回显），`url` 由服务端归一化 —— 不信任前端传的
   * 最终值，避免「只输端口」这类写法在两边各有一套规则。
   * 传空 `input` 表示清空设置（回退环境变量/直连）。
   */
  router.put(
    "/proxy",
    wrap(async (req, res) => {
      const input = asString(req.body?.input)
      if (input === "") {
        store.setProxy({ url: "", input: "", updatedAt: Date.now() })
        await store.flush()
        // 代理变了，旧缓存可能是「用别的出口拉到的」，清掉更诚实。
        catalog.invalidate()
        res.json(ok(resolveProxyView(store.proxy())))
        return
      }
      const normalized = normalizeProxyInput(input)
      if (normalized.ok === false) {
        res.status(400).json(fail(normalized.reason))
        return
      }
      store.setProxy({ url: normalized.url, input, updatedAt: Date.now() })
      await store.flush()
      catalog.invalidate()
      options.logger?.info?.(`[plugin-market] 出网代理已设置：${normalized.url}`)
      res.json(ok(resolveProxyView(store.proxy())))
    }),
  )

  /** 连通性测试（不落盘）：验证这个地址是否真的能出网。 */
  router.post(
    "/proxy/test",
    wrap(async (req, res) => {
      const raw = asString(req.body?.input)
      // 空输入表示测「当前生效值」，方便用户先看一眼现状再决定改不改。
      const target = raw === "" ? resolveProxyView(store.proxy()).effective : raw
      let tested = ""
      if (target !== "") {
        const normalized = normalizeProxyInput(target)
        if (normalized.ok === false) {
          res.status(400).json(fail(normalized.reason))
          return
        }
        tested = normalized.url
      }
      const result = await testProxy(tested)
      res.json(ok({ ...result, url: tested }))
    }),
  )

  // ── 市场目录 ────────────────────────────────────────────────────────────
  router.get(
    "/catalog",
    wrap(async (req, res) => {
      const force = asString(req.query["force"]) === "1" || req.query["force"] === "true"
      const cachedOnly = asString(req.query["cached"]) === "1" || req.query["cached"] === "true"
      // `cached=1` 只读缓存、**不打网络**：首屏先用它渲染（立即出现上次成功的结果），
      // 再后台静默拉最新。默认行为仍是 `catalog({force})`，TTL 内复用缓存、过期才拉网。
      const result = cachedOnly ? catalog.cachedView() : await catalog.catalog({ force })
      res.json(
        ok({
          items: result.items,
          sources: result.sources,
          errors: result.errors,
          stale: result.stale,
          cachedAt: result.cachedAt,
        }),
      )
    }),
  )

  router.post(
    "/refresh",
    wrap(async (_req, res) => {
      const result = await catalog.refresh()
      res.json(
        ok({
          items: result.items,
          sources: result.sources,
          errors: result.errors,
          stale: result.stale,
          cachedAt: result.cachedAt,
        }),
      )
    }),
  )

  // ── 索引源管理 ──────────────────────────────────────────────────────────
  router.get(
    "/sources",
    wrap(async (_req, res) => {
      const sources = store.sources().map((source) => ({
        ...source,
        // 界面要回答「现在列表里显示的是哪次拉到的」，只有缓存时间能答。
        cachedAt: catalog.cachedAtOf(source.id),
      }))
      res.json(ok({ sources, pnpm: installer.pnpmBin() ?? "" }))
    }),
  )

  router.post(
    "/sources",
    wrap(async (req, res) => {
      const url = asString(req.body?.url)
      if (url === "") {
        res.status(400).json(fail("索引地址不能为空"))
        return
      }
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        res.status(400).json(fail("索引地址不是合法 URL"))
        return
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        res.status(400).json(fail("索引地址必须是 http/https"))
        return
      }
      if (parsed.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
        res.status(400).json(fail("索引地址必须是 https（仅本机回环允许 http）"))
        return
      }
      const created = store.addSource(url, asString(req.body?.title))
      await store.flush()
      // 新增源立刻拉一次：否则用户点完「添加」会看到一张空列表，误以为没生效。
      const refreshed = await catalog.catalog({ force: true })
      res.json(ok({ source: created, sources: refreshed.sources, items: refreshed.items, errors: refreshed.errors }))
    }),
  )

  router.patch(
    "/sources/:id",
    wrap(async (req, res) => {
      const id = asString(req.params["id"])
      const patch: Partial<MarketSource> = {}
      if (typeof req.body?.enabled === "boolean") patch.enabled = req.body.enabled
      if (typeof req.body?.title === "string") patch.title = req.body.title
      const updated = store.patchSource(id, patch)
      if (updated === undefined) {
        res.status(404).json(fail("源不存在"))
        return
      }
      await store.flush()
      catalog.invalidate()
      res.json(ok({ source: updated }))
    }),
  )

  router.delete(
    "/sources/:id",
    wrap(async (req, res) => {
      const id = asString(req.params["id"])
      const target = store.source(id)
      if (target === undefined) {
        res.status(404).json(fail("源不存在"))
        return
      }
      if (target.builtin) {
        res.status(400).json(fail("内置源不能删除，只能禁用"))
        return
      }
      store.removeSource(id)
      await store.flush()
      // 删除单个源只丢它的缓存；invalidate 会让所有源下次全量重拉，没必要。
      catalog.forget(id)
      res.json(ok({ removed: id }))
    }),
  )

  // ── 安装计划（确认框数据）──────────────────────────────────────────────
  router.get(
    "/install-plan",
    wrap(async (req, res) => {
      const name = asString(req.query["name"])
      if (name === "") {
        res.status(400).json(fail("缺少插件名"))
        return
      }
      const plan = resolvePlan(
        { store, catalog, paths },
        name,
        asString(req.query["version"]),
        asString(req.query["sourceId"]),
      )
      if ("error" in plan) {
        res.status(404).json(fail(plan.error))
        return
      }
      res.json(
        ok({
          ...plan,
          command: installCommand(installer, plan),
          pnpm: installer.pnpmBin() ?? "",
        }),
      )
    }),
  )

  // ── 安装 ────────────────────────────────────────────────────────────────
  router.post(
    "/install",
    wrap(async (req, res) => {
      if (req.body?.confirm !== true) {
        res.status(400).json(fail("安装属于下载行为，请在确认框中确认后再安装（缺少 confirm: true）"))
        return
      }
      const name = asString(req.body?.name)
      if (name === "") {
        res.status(400).json(fail("缺少插件名"))
        return
      }
      const plan = resolvePlan(
        { store, catalog, paths },
        name,
        asString(req.body?.version),
        asString(req.body?.sourceId),
      )
      if ("error" in plan) {
        res.status(404).json(fail(plan.error))
        return
      }

      const existing = store.pluginByName(name)
      if (existing !== undefined && runtime.isRunning(existing.slug)) {
        // 覆盖安装前先停掉：Windows 上正在被 require 的 .node / .dll 会锁住目录。
        await runtime.stop(existing.slug)
      }

      const outcome = await installer.install(plan)
      if (!outcome.ok) {
        const record: InstalledPlugin = {
          name: plan.name,
          slug: plan.slug,
          version: plan.version,
          spec: plan.spec,
          sourceId: plan.sourceId,
          installedAt: Date.now(),
          enabled: false,
          status: "incomplete",
          lastError: outcome.error,
          routes: [],
        }
        store.putPlugin(record)
        await store.flush()
        res.status(502).json({ ok: false, error: outcome.error, log: outcome.log })
        return
      }

      const manifest = await installer.readPluginManifest(plan.slug, plan.name)
      await installer.linkHostPackages(plan.slug, manifest)

      const record: InstalledPlugin = {
        name: plan.name,
        slug: plan.slug,
        version: manifest?.version !== undefined && manifest.version !== "" ? manifest.version : plan.version,
        spec: plan.spec,
        sourceId: plan.sourceId,
        installedAt: Date.now(),
        enabled: true,
        status: "installed",
        lastError: "",
        routes: [],
      }
      store.putPlugin(record)
      await store.flush()
      const started = await runtime.start(plan.slug)
      res.json(ok({ plugin: installedView(started, runtime.isRunning(started.slug), paths), log: outcome.log }))
    }),
  )

  // ── 已安装列表 ──────────────────────────────────────────────────────────
  router.get(
    "/installed",
    wrap(async (_req, res) => {
      const plugins = store.plugins()
      const views = await Promise.all(
        plugins.map(async (plugin) => {
          const hasClient = (await runtime.clientBundle(plugin.slug, plugin.name)) !== undefined
          const platform = await runtime.clientPlatform(plugin.slug, plugin.name)
          return {
            ...installedView(plugin, runtime.isRunning(plugin.slug), paths),
            hasClient,
            clientPlatform: platform ?? "",
          }
        }),
      )
      res.json(ok({ plugins: views }))
    }),
  )

  // ── 启停 ────────────────────────────────────────────────────────────────
  const lifecycle = (action: "start" | "stop" | "restart") =>
    wrap(async (req, res) => {
      const slug = asString(req.params["slug"])
      const target = store.pluginBySlug(slug)
      if (target === undefined) {
        res.status(404).json(fail("插件不存在"))
        return
      }
      try {
        const plugin = await runtime[action](slug)
        res.json(ok({ plugin: installedView(plugin, runtime.isRunning(plugin.slug), paths) }))
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        res.status(500).json(fail(reason))
      }
    })

  router.post("/:slug/start", lifecycle("start"))
  router.post("/:slug/stop", lifecycle("stop"))
  router.post("/:slug/restart", lifecycle("restart"))

  // ── 卸载（移入回收站）───────────────────────────────────────────────────
  router.delete(
    "/:slug",
    wrap(async (req, res) => {
      const slug = asString(req.params["slug"])
      const target = store.pluginBySlug(slug)
      if (target === undefined) {
        res.status(404).json(fail("插件不存在"))
        return
      }
      await runtime.stop(slug)
      const outcome = await installer.uninstall(slug)
      if (!outcome.ok) {
        res.status(500).json(fail(outcome.error))
        return
      }
      store.dropPlugin(slug)
      await store.flush()
      res.json(ok({ removed: slug, trashPath: outcome.trashPath }))
    }),
  )

  return router
}

/** 解析安装计划：版本缺省时用推荐版本。 */
function resolvePlan(
  deps: { store: PluginMarketStore; catalog: CatalogService; paths: PluginMarketPaths },
  name: string,
  version: string,
  sourceId: string,
):
  | {
      name: string
      version: string
      spec: string
      slug: string
      dir: string
      sourceId: string
      registry: string
    }
  | { error: string } {
  const items: CatalogItem[] = deps.catalog.cachedItems()
  let item = items.find((candidate) => candidate.name === name)
  if (sourceId !== "") {
    const fromSource = items.filter((candidate) => candidate.name === name && candidate.sourceId === sourceId)
    if (fromSource.length > 0) item = fromSource[0]
  }
  const slug = slugFor(name)
  const dir = join(deps.paths.pluginsDir, slug)

  if (item === undefined) {
    // 索引里没有：允许直接按 `name@version` 装（用户可能知道包名但索引未收录）。
    if (version === "") return { error: `市场里没有 ${name}，请先刷新索引，或指定版本后重试` }
    return {
      name,
      version,
      spec: `${name}@${version}`,
      slug,
      dir,
      sourceId,
      registry: "",
    }
  }

  const chosen = version === "" ? item.recommended : version
  const matched = item.versions.find((candidate) => candidate.version === chosen)
  if (matched === undefined) return { error: `${name} 没有版本 ${chosen}` }
  return {
    name,
    version: matched.version,
    spec: matched.spec,
    slug,
    dir,
    sourceId: item.sourceId,
    registry: matched.registry,
  }
}

function installCommand(installer: Installer, plan: { spec: string; dir: string; registry: string }): string {
  const bin = installer.pnpmBin() ?? "<未内置 pnpm>"
  const registry = plan.registry === "" ? "" : ` --registry=${plan.registry}`
  return `node "${bin}" add ${plan.spec} --dir "${plan.dir}" --config.node-linker=hoisted${registry}`
}

/**
 * 客户端 bundle 路由：把插件的浏览器产物同源吐给页面。
 *
 * 走 `adminGuard`（会话 Cookie 生效），所以页面里的 `<script src>` 不需要额外
 * 带凭证。路径必须解析后仍在该插件目录内 —— 插件的 `package.json` 是第三方
 * 内容，`exports["./client"]` 完全可能写成 `../../..`。
 */
export function createPluginClientRouter(options: {
  store: PluginMarketStore
  runtime: RuntimeService
  paths: PluginMarketPaths
  logger?: { warn?: (message: string) => void }
}) {
  const router = express.Router()

  router.get("/:slug", (req, res, next) => {
    const run = async () => {
      const slug = String(req.params["slug"] ?? "").trim()
      const plugin = options.store.pluginBySlug(slug)
      if (plugin === undefined) {
        res.status(404).type("text/plain; charset=utf-8").send("插件未安装")
        return
      }
      const file = await options.runtime.clientBundle(plugin.slug, plugin.name)
      if (file === undefined) {
        res.status(404).type("text/plain; charset=utf-8").send("该插件没有 Web 面板")
        return
      }
      const pluginRoot = resolve(options.paths.pluginsDir, plugin.slug)
      const resolved = resolve(file)
      if (!resolved.startsWith(pluginRoot)) {
        options.logger?.warn?.(`[plugin-market] 拒绝越界读取：${resolved}（插件目录 ${pluginRoot}）`)
        res.status(400).type("text/plain; charset=utf-8").send("插件的客户端入口指向了非法路径")
        return
      }
      if (!existsSync(resolved)) {
        res.status(404).type("text/plain; charset=utf-8").send("插件的客户端入口文件不存在")
        return
      }
      const source = await readFile(resolved, "utf8")
      res.type("text/javascript; charset=utf-8").send(source)
    }
    run().catch(next)
  })

  return router
}

/** 供测试：把 spec 与版本选择抽出来单独验证。 */
export function planFor(
  pluginName: string,
  versions: IndexVersion[],
  requestedVersion = "",
): { version: string; spec: string } | undefined {
  const picked =
    requestedVersion === ""
      ? pickRecommended({ name: pluginName, versions })
      : versions.find((item) => item.version === requestedVersion)
  if (picked === undefined) return undefined
  return { version: picked.version, spec: installSpec(pluginName, picked) }
}

export { sourceIdFor }
