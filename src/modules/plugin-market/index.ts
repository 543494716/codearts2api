/**
 * 插件市场模块装配。
 *
 * 结构与 `src/modules/dumate/index.ts` 一致：工厂返回 `{ services, router,
 * clientRouter, stop }`，由 `src/server.ts` 挂到 `adminApi` 上。这样做的原因
 * 是这个项目所有领域模块都是同一形状 —— 新增模块不该引入第二种装配方式。
 */
import type { RequestHandler } from "express"
import { join } from "node:path"

import { createCatalogService, type CatalogService } from "./server/catalog.service.ts"
import { createPluginMarketController, createPluginClientRouter } from "./server/controller.ts"
import { createInstaller, type Installer } from "./server/install.service.ts"
import { resolveProxyView } from "./server/proxy.service.ts"
import { createRuntimeService, type RuntimeService } from "./server/runtime.service.ts"
import {
  createPluginMarketStore,
  pluginMarketPaths,
  type PluginMarketPaths,
  type PluginMarketStore,
} from "./server/state.store.ts"

export interface PluginMarketLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface PluginMarketOptions {
  /** `<home>`：插件装到 `<home>/plugins`，状态也在那儿。 */
  home: string
  /** 程序根目录（含 `node_modules` 与 `vendor`）。 */
  rootDir: string
  logger?: PluginMarketLogger
  /** 是否在启动时自动装载 `enabled` 的插件（测试里关掉）。 */
  autoStart?: boolean
  /** 目录服务 TTL（测试可缩短）。 */
  catalogTtlMs?: number
}

export interface PluginMarketServices {
  store: PluginMarketStore
  catalog: CatalogService
  installer: Installer
  runtime: RuntimeService
  paths: PluginMarketPaths
}

export interface PluginMarket {
  services: PluginMarketServices
  router: RequestHandler
  clientRouter: RequestHandler
  /** 停掉全部插件（进程退出时调用）。 */
  stop(): Promise<void>
}

export async function createPluginMarket(options: PluginMarketOptions): Promise<PluginMarket> {
  const paths = pluginMarketPaths(options.home)
  const store = createPluginMarketStore(options.home)
  await store.load()

  const catalog = createCatalogService({
    store,
    cacheFile: join(options.home, "plugin-market-cache.json"),
    ...(options.catalogTtlMs === undefined ? {} : { ttlMs: options.catalogTtlMs }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  await catalog.load()
  const installer = createInstaller({
    home: options.home,
    rootDir: options.rootDir,
    // 安装时按「此刻生效的代理」临时取值：用户改完设置马上重装也要用新值。
    currentProxy: () => resolveProxyView(store.proxy()).effective,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  const runtime = createRuntimeService({
    home: options.home,
    rootDir: options.rootDir,
    store,
    installer,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  const router = createPluginMarketController({
    store,
    catalog,
    installer,
    runtime,
    paths,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  const clientRouter = createPluginClientRouter({
    store,
    runtime,
    paths,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  if (options.autoStart !== false) {
    // 不要 await：插件装载可能很慢（首次解依赖树），把后台启动拖住就本末倒置了。
    // 失败已经落在每个插件的 lastError 上，界面能看见。
    void runtime.startAll().catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      options.logger?.warn?.(`[plugin-market] 启动插件失败：${reason}`)
    })
  }

  return {
    services: { store, catalog, installer, runtime, paths },
    router,
    clientRouter,
    async stop() {
      await runtime.stopAll()
      await store.flush()
    },
  }
}
