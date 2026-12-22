/**
 * 插件市场接口（`/admin/plugins/api/*`）。
 *
 * 后端统一信封是 `{ ok: true, data } | { ok: false, error }`（见
 * `src/modules/plugin-market/server/controller.ts`），这里把它压平成
 * 「成功返回 data、失败抛错」，页面侧就只需要 try/catch。
 */
const API = "/admin/plugins/api"

/** 市场卡片（后端 `CatalogItem` 的镜像，只保留界面用到的字段）。 */
export interface MarketPlugin {
  name: string
  title: string
  description: string
  icon: string
  author: string
  homepage: string
  repository: string
  category: string
  labels: string[]
  versions: {
    version: string
    publishTimestamp: number
    kind: "npm" | "git"
    registry: string
    spec: string
    engines: string
    prerelease: boolean
  }[]
  recommended: string
  sourceId: string
  sourceTitle: string
  installed: boolean
  installedVersion: string
}

export interface MarketSource {
  id: string
  url: string
  title: string
  builtin: boolean
  enabled: boolean
  lastFetchedAt: number
  lastError: string
  pluginCount: number
  /** 上次**成功**拉取并在用其缓存的时间（0 = 从未成功过）。 */
  cachedAt: number
}

export interface InstalledPlugin {
  name: string
  slug: string
  version: string
  spec: string
  sourceId: string
  installedAt: number
  enabled: boolean
  status: "installed" | "running" | "failed" | "incomplete"
  lastError: string
  routes: string[]
  running: boolean
  dir: string
  hasClient: boolean
  clientPlatform: string
}

export interface InstallPlan {
  name: string
  version: string
  spec: string
  slug: string
  dir: string
  sourceId: string
  registry: string
  command: string
  pnpm: string
}

/** 源拉取失败是「常态」之一（离线、代理没开），所以作为数据带回而不是抛错。 */
export interface SourceError {
  sourceId: string
  url: string
  error: string
}

export interface CatalogPayload {
  items: MarketPlugin[]
  sources: MarketSource[]
  errors: SourceError[]
  /**
   * 本次返回的条目是否**不是**刚拉到的全量结果（有源失败并沿用了旧缓存）。
   * 界面据此把提示从「已刷新」改成「刷新未完成，正在显示缓存」。
   */
  stale: boolean
  /** 缓存里最近一次成功拉取的时间（0 = 从未成功），用于「正在显示 X 时的缓存」。 */
  cachedAt: number
}

/** 出网代理设置（与后端 `ProxySetting` / `ProxyView` 对齐）。 */
export interface ProxySetting {
  url: string
  input: string
  updatedAt: number
}

export interface ProxyView {
  setting: ProxySetting
  /** 当前实际生效的地址（空串=直连）。 */
  effective: string
  effectiveFrom: "settings" | "env" | "direct"
  /** 环境变量里的代理（只读展示）。 */
  envProxy: string
}

/** 探测到的代理候选。 */
export interface ProxyCandidate {
  url: string
  port: number
  origin: "port" | "system" | "manual" | "none"
  alive: boolean
}

export interface ProxyTestResult {
  ok: boolean
  message: string
  via: string
  elapsedMs: number
  url: string
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(API + path, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers as Record<string, string> | undefined),
    },
  })
  const text = await res.text()
  let payload: any = null
  try {
    payload = text === "" ? null : JSON.parse(text)
  } catch {
    payload = null
  }
  if (!res.ok || payload?.ok === false) {
    const message = payload?.error ?? `请求失败（HTTP ${res.status}）`
    throw new Error(typeof message === "string" ? message : JSON.stringify(message))
  }
  return payload?.data as T
}

export const pluginMarketApi = {
  /**
   * 市场目录。
   * - 默认：TTL 内返回缓存，过期才拉网络（失败也仍返回缓存）；
   * - `force`：忽略 TTL，重新拉全部源（失败保留旧缓存）；
   * - `cached`：只读缓存、**不打网络**，首屏先渲染它。
   */
  catalog: (force = false, cached = false) => {
    const query = new URLSearchParams()
    if (force) query.set("force", "1")
    if (cached) query.set("cached", "1")
    const suffix = query.toString() === "" ? "" : `?${query.toString()}`
    return request<CatalogPayload>(`/catalog${suffix}`)
  },

  /** 强制重新拉取所有源。 */
  refresh: () => request<CatalogPayload>("/refresh", { method: "POST" }),

  sources: () => request<{ sources: MarketSource[]; pnpm: string }>("/sources"),

  addSource: (url: string, title = "") =>
    request<{ source: MarketSource; sources: MarketSource[]; items: MarketPlugin[]; errors: SourceError[] }>(
      "/sources",
      {
        method: "POST",
        body: JSON.stringify({ url, title }),
      },
    ),

  patchSource: (id: string, patch: { enabled?: boolean; title?: string }) =>
    request<{ source: MarketSource }>(`/sources/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  removeSource: (id: string) =>
    request<{ removed: string }>(`/sources/${encodeURIComponent(id)}`, { method: "DELETE" }),

  /** 安装前取「将要执行什么」，用于确认框。 */
  installPlan: (name: string, version = "", sourceId = "") => {
    const query = new URLSearchParams({ name })
    if (version !== "") query.set("version", version)
    if (sourceId !== "") query.set("sourceId", sourceId)
    return request<InstallPlan>(`/install-plan?${query.toString()}`)
  },

  /** 真正安装（必须带 `confirm: true`）。失败时后端会带日志尾部。 */
  install: (name: string, version = "", sourceId = "") =>
    request<{ plugin: InstalledPlugin; log: string }>("/install", {
      method: "POST",
      body: JSON.stringify({ name, version, sourceId, confirm: true }),
    }),

  installed: () => request<{ plugins: InstalledPlugin[] }>("/installed"),

  start: (slug: string) =>
    request<{ plugin: InstalledPlugin }>(`/${encodeURIComponent(slug)}/start`, { method: "POST" }),
  stop: (slug: string) => request<{ plugin: InstalledPlugin }>(`/${encodeURIComponent(slug)}/stop`, { method: "POST" }),
  restart: (slug: string) =>
    request<{ plugin: InstalledPlugin }>(`/${encodeURIComponent(slug)}/restart`, { method: "POST" }),
  uninstall: (slug: string) =>
    request<{ removed: string; trashPath: string }>(`/${encodeURIComponent(slug)}`, { method: "DELETE" }),

  /** 插件面板的脚本地址（同源，Cookie 会话自动带上）。 */
  clientUrl: (slug: string) => `/admin/plugins/client/${encodeURIComponent(slug)}`,

  /** 当前代理设置与生效来源。 */
  proxy: () => request<ProxyView>("/proxy"),

  /** 探测系统代理与本地常见端口。 */
  proxyCandidates: () => request<{ candidates: ProxyCandidate[]; current: ProxyView }>("/proxy/candidates"),

  /** 保存代理设置（`input` 传空串表示清空设置）。 */
  saveProxy: (input: string) => request<ProxyView>("/proxy", { method: "PUT", body: JSON.stringify({ input }) }),

  /** 测试连通性（`input` 传空串表示测当前生效值）。 */
  testProxy: (input = "") =>
    request<ProxyTestResult>("/proxy/test", { method: "POST", body: JSON.stringify({ input }) }),
}
