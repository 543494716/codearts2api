/**
 * `ctx.webServer` seam：插件自带的 HTTP 接口（面板 / 状态 / 动作）的唯一接入点。
 *
 * ## 为什么必须有它
 *
 * 有些插件的界面不是纯 React 组件，而是「一段前端 + 自己的后端接口」：
 * `dsh-checkin-all` 的设置页会 `fetch('/api-dsh-checkin-all/status')`，
 * `dsh-deveco-connect` 的面板会轮询 `/plugins/dsh-deveco-connect/status`。
 * 这些接口由插件自己在 `apply()` 里用 `ctx.webServer.register({...})` 挂出来。
 *
 * 宿主不提供这个服务时，插件的 `ctx.inject(['webServer'], …)` **永久 pending**：
 * 不报错、日志里也没有一行提示，界面上只表现为「面板能打开但一片空白 / 所有
 * 数字都是空的」—— 因为 fetch 打到本服务的 404。
 *
 * ## 与 `connection` 的分工（两者不能合并）
 *
 * - `connection.fetch.register`：**WHATWG** `Request → Response`，用于 Jet Hub
 *   那种 RPC 信封端点，路径固定、宿主顶层挂载；
 * - `webServer.register`：**Node** `(req, res)`，插件自己 writeHead/end、
 *   自带静态文件与多段路由，且 `register()` 用 `kind: 'prefix' | 'exact'`
 *   描述匹配方式。
 *
 * 两种签名来自上游两个不同的服务，强行让插件改签名就等于让它不能同时跑在
 * 两个宿主里，所以这里各实现一份、都只做「登记 + 原样转交」。
 *
 * ## 这里只存路由，不做鉴权
 *
 * 鉴权由 HTTP 层统一施加（与 `/admin` 同一把管理密钥/会话 Cookie）。插件自己
 * 也会做一层 loopback 或 `connection.requestRejection` 校验 —— 那是它给自己
 * 的原生宿主做的，我们的 `connection.requestRejection` 一律放行（见
 * `connection.ts`），判定权只保留在宿主一处，避免两套鉴权互相打架。
 */

/** 插件注册的 handler：直接拿 Node 的 req / res。 */
export type WebServerHandler = (request: any, response: any) => unknown

export interface WebServerRoute {
  /** `prefix`：路径前缀匹配；`exact`：完全相等。 */
  kind: "prefix" | "exact"
  path: string
  /** 仅 `exact` 常用；缺省表示不限方法。 */
  method?: string
  handler: WebServerHandler
}

export interface WebServerSeam {
  /** 交给 `ctx.provide('webServer', …)` 的对象。 */
  service: {
    register(route: WebServerRoute): () => void
  }
  /** 已登记的路由（供 HTTP 层分发与诊断）。 */
  routes: WebServerRoute[]
  /** 这个请求是否会命中某条已登记的路由（不发请求，纯判断）。 */
  matches(request: any): boolean
  /**
   * 尝试把请求交给某条路由。
   *
   * @returns 命中并已接管返回 `true`；没有匹配返回 `false`（由调用方继续往下走）。
   */
  dispatch(request: any, response: any): boolean
}

/** 路径匹配：`prefix` 要求边界落在 `/`，避免 `/api-x` 命中 `/api-xyz`。 */
function matches(route: WebServerRoute, pathname: string): boolean {
  if (route.kind === "exact") return pathname === route.path
  if (!pathname.startsWith(route.path)) return false
  const rest = pathname.slice(route.path.length)
  return rest === "" || rest.startsWith("/")
}

/**
 * 去掉管理端挂载前缀 `/admin`：`/admin/api/x` → `/api/x`。
 *
 * 本宿主页面在 `/admin/` 下，插件前端按根路径相对解析（`document.baseURI`）时
 * 会多出一段 `/admin`；插件后端注册的仍是根路径。入口只对 `/admin` 整段匹配，
 * 避免误伤 `/administrator` 之类。
 */
function stripAdminPrefix(pathname: string): string {
  if (pathname === "/admin") return "/"
  if (pathname.startsWith("/admin/")) return pathname.slice("/admin".length)
  return pathname
}

export function createWebServer(): WebServerSeam {
  const routes: WebServerRoute[] = []

  const service = {
    register(route: WebServerRoute): () => void {
      // 校验从严：插件把 `kind` 写错（比如 `'startsWith'`）时立刻报错，
      // 好过登记一条永远匹配不上的路由、事后对着空白面板猜。
      if (route === null || typeof route !== "object") {
        throw new TypeError("webServer.register: 参数必须是对象")
      }
      if (typeof route.path !== "string" || !route.path.startsWith("/")) {
        throw new TypeError("webServer.register: route.path 必须是以 / 开头的字符串")
      }
      if (typeof route.handler !== "function") {
        throw new TypeError("webServer.register: route.handler 必须是函数")
      }
      const kind = route.kind === "exact" ? "exact" : "prefix"
      const stored: WebServerRoute = {
        kind,
        path: route.path,
        ...(typeof route.method === "string" && route.method !== "" ? { method: route.method.toUpperCase() } : {}),
        handler: route.handler,
      }
      routes.push(stored)
      return () => {
        const index = routes.indexOf(stored)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }

  /**
   * 解析出 `{ pathname, pluginPathname, search, method }`；URL 不可解析时返回 `undefined`。
   *
   * Node 的 `req.url` 是**相对路径**（`/api-x/status`），用一个假 base 补全即可。
   */
  const parse = (
    request: any,
  ): { pathname: string; pluginPathname: string; search: string; method: string } | undefined => {
    const rawUrl = typeof request?.url === "string" ? request.url : "/"
    try {
      const url = new URL(rawUrl, "http://127.0.0.1")
      return {
        pathname: url.pathname,
        // 本宿主把管理页挂在 `/admin/` 下，插件却按根路径（`/api/...`）注册路由；
        // 插件前端用 `document.baseURI` 相对解析时会带上 `/admin` 前缀
        // （`dsh-get-it-for-free` 的 `new URL('api/get-it-for-free', baseURI)`）。
        // 匹配时两种形态都认，命中后 dispatch 会把 url 重写成插件期望的根路径。
        pluginPathname: stripAdminPrefix(url.pathname),
        search: url.search,
        method: String(request?.method ?? "GET").toUpperCase(),
      }
    } catch {
      return undefined
    }
  }

  /** 按「后注册先匹配」找出命中的路由；带 `rewriteUrl` 表示命中的是剥离 `/admin` 后的形态。 */
  const pick = (request: any): { route: WebServerRoute; rewriteUrl?: string } | undefined => {
    const parsed = parse(request)
    if (parsed === undefined) return undefined
    // 后注册的先匹配：同一前缀下插件通常「先挂通用、再挂具体」，
    // 与 Express 的挂载直觉一致（具体路由最后注册）。
    for (let index = routes.length - 1; index >= 0; index -= 1) {
      const route = routes[index]
      if (route.method !== undefined && route.method !== parsed.method) continue
      if (matches(route, parsed.pathname)) return { route }
      if (parsed.pluginPathname !== parsed.pathname && matches(route, parsed.pluginPathname)) {
        return { route, rewriteUrl: parsed.pluginPathname + parsed.search }
      }
    }
    return undefined
  }

  function matchesRequest(request: any): boolean {
    return pick(request) !== undefined
  }

  /** 兜底：把 handler 的同步抛错 / 异步 reject 都变成一包可读 JSON。 */
  const fail = (response: any, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    if (response?.writableEnded === true) return
    if (!response?.headersSent) {
      response.statusCode = 500
      // 测试/嵌入方可能传入精简的 mock 响应对象：缺 setHeader/end 时不能二次抛错，
      // 否则 .catch 里的异常会变成 unhandledRejection。
      if (typeof response.setHeader === "function") {
        response.setHeader("content-type", "application/json; charset=utf-8")
      }
    }
    if (typeof response.end === "function") {
      response.end(JSON.stringify({ error: `插件路由处理失败：${message}` }))
    }
  }

  function dispatch(request: any, response: any): boolean {
    const found = pick(request)
    if (found === undefined) return false
    // 命中的是剥离 `/admin` 后的形态：把 url 改写成插件 handler 期望的根路径
    // （handler 里按 `^/api/...` 剥前缀算子路由，不改则解析错、返回 404）。
    if (found.rewriteUrl !== undefined && typeof request?.url === "string") {
      request.url = found.rewriteUrl
    }
    // handler 可能是 async（`dsh-checkin-all` 的 handler 就是）：
    // 只包 try/catch 抓不到 reject，会变成 unhandledRejection 并让请求悬着 ——
    // 客户端表现是「面板一直转圈」，日志里什么也没有。
    Promise.resolve()
      .then(() => found.route.handler(request, response))
      .catch((error: unknown) => fail(response, error))
    return true
  }

  return { service, routes, matches: matchesRequest, dispatch }
}
