/**
 * 装载上游浏览器 bundle（`dsh-providers-hub/client`）里的整页组件 `JetHubPage`。
 *
 * 流程：注入脚本 → `main.tsx` 的垫片把 bundle 行登记进共享注册表 → 这里用
 * `instantiateModule` 执行它的 factory（externals 由 `module-loader` 统一提供）
 * → 用桩 ctx 调 `apply()` → 从 slots 里捞整页组件。
 *
 * externals 表在 `./module-loader`：上游与插件面板必须用**同一份** React 实例，
 * 否则 hooks 会报 `Invalid hook call`。
 */
import * as React from "react"

import upstreamUrl from "dsh-providers-hub/client?url"

import { hasModule, instantiateModule, loadScriptOnce, moduleIds } from "./module-loader"
import { hostRpcCall } from "./rpc"

/** 上游 bundle 自报的 id（用于在注册表里找它）。 */
const UPSTREAM_MODULE_ID = "dsh-providers-hub"

/** 上游客户端 bundle 的单次加载（失败也缓存 Promise，避免并发重复注入脚本）。 */
let loadPromise: Promise<void> | null = null

export function loadUpstreamClient(): Promise<void> {
  if (loadPromise === null) loadPromise = loadScriptOnce(upstreamUrl)
  return loadPromise
}

/**
 * 在注册表里定位上游 bundle。
 *
 * 优先按 id 精确匹配；匹配不到时退回 `__JET_HUB_ROW__`（垫片总会写它），
 * 这样即使上游改了 bundle id，渠道页也不会突然白屏。
 */
function upstreamModuleId(): string {
  if (hasModule(UPSTREAM_MODULE_ID)) return UPSTREAM_MODULE_ID
  const captured: any = (globalThis as any).__JET_HUB_ROW__
  if (captured !== null && typeof captured === "object" && typeof captured.id === "string" && hasModule(captured.id)) {
    return captured.id
  }
  const ids = moduleIds()
  if (ids.length === 1) return ids[0]
  throw new Error(
    `上游 jet-hub 客户端 bundle 未先加载（已登记模块：${ids.join(", ") || "无"}）。` +
      "若上游改了 bundle id，请把新的 id 写进 web/api/upstream.tsx 的 UPSTREAM_MODULE_ID。",
  )
}

/**
 * 从上游 bundle 行里取出 `JetHubPage`。任何一步失败都抛出可读错误（而不是白屏）。
 * 结果缓存（只装载一次）。
 */
function loadUpstreamPage(): React.ComponentType<any> {
  const upstream: any = instantiateModule(upstreamModuleId())

  let mainPage: React.ComponentType<any> | null = null
  let settingsPage: React.ComponentType<any> | null = null

  upstream.apply({
    effect: (body: any) => body(),
    inject: (_deps: any, callback: any) => {
      callback({})
      return () => {}
    },
    modelDirectories: {
      directoryFor() {
        throw new Error("本宿主不提供 ctx.modelDirectories（/admin 不渲染会话槽位）")
      },
    },
    slots: {
      inject: (_name: any, callback: any) => callback(),
      register: (options: any, component: any) => {
        if (options?.name === "main") mainPage = component
        if (options?.name === "settings.section") settingsPage = component
        return () => {}
      },
    },
    connection: {
      rpc: {
        async call(_channel: any, _endpoint: any, request: any, signal: any) {
          return hostRpcCall(request?.method, request?.payload, signal)
        },
      },
    },
  })

  const page = mainPage ?? settingsPage
  if (page === null) throw new Error("上游未注册 main / settings.section，无法渲染管理界面")
  return page
}

let cached: React.ComponentType<any> | null = null
let cachedError: Error | null = null

/** 取上游整页组件（缓存）。 */
export function getUpstreamPage(): React.ComponentType<any> {
  if (cached !== null) return cached
  if (cachedError !== null) throw cachedError
  try {
    cached = loadUpstreamPage()
    return cached
  } catch (error: any) {
    cachedError = error
    throw error
  }
}

/**
 * 登录后才需要上游界面：先加载浏览器 bundle，再取整页组件。
 * 登录页不依赖它，避免上游资源故障时连登录框都出不来。
 */
export async function ensureUpstreamPage(): Promise<React.ComponentType<any>> {
  await loadUpstreamClient()
  return getUpstreamPage()
}
