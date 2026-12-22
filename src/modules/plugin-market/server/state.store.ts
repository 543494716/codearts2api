/**
 * 插件市场的持久化状态。
 *
 * 两个文件分开存，理由：它们的写入频率与失败语义完全不同。
 *
 * - `<home>/plugin-market.json`：索引源列表（含每个源最近一次拉取的错误）。
 *   用户手动增删，写入极少；坏掉只影响「市场里能搜到什么」。
 * - `<home>/plugins/plugins-state.json`：已安装插件与启用意图。
 *   每次安装/启停都写；坏掉会影响「启动时装不装插件」，所以与源配置隔离，
 *   一次写坏不会连带把源配置一起毁掉。
 *
 * 内核用 `fs-store` 的原子写（tmp + rename，0o600），与账号池一致。
 */
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"

import { readJson, writeJsonAtomic } from "../../../core/fs-store.ts"
import type { MarketSource, InstalledPlugin, ProxySetting } from "../shared/types.ts"

/** 目录与文件布局（全部落在 `<home>` 下，与账号池同盘）。 */
export interface PluginMarketPaths {
  marketFile: string
  pluginsDir: string
  pluginsFile: string
  trashDir: string
}

/** 只保留路径拼装，方便测试直接断言。 */
export function pluginMarketPaths(home: string): PluginMarketPaths {
  const pluginsDir = join(home, "plugins")
  return {
    marketFile: join(home, "plugin-market.json"),
    pluginsDir,
    pluginsFile: join(pluginsDir, "plugins-state.json"),
    trashDir: join(pluginsDir, ".trash"),
  }
}

/**
 * 由 URL 派生稳定的源 id。
 *
 * 用内容哈希而不是自增序号：同一 URL 重复添加会得到同一个 id（自然去重），
 * 且删除后重新添加不会让 id 漂移，界面里正在显示的引用也不会指错。
 */
export function sourceIdFor(url: string): string {
  return "src-" + createHash("sha1").update(url.trim()).digest("hex").slice(0, 12)
}

/**
 * 由包名派生目录名。
 *
 * `@scope/name` 在 Windows 上不能直接当目录名（`/` 是分隔符），所以把 scope
 * 与名字拼成一个扁平目录 `scope__name`；映射必须**可逆且稳定**，因为它是
 * 「插件目录」与「状态文件里的记录」之间的唯一纽带。
 */
export function slugFor(name: string): string {
  const trimmed = name.trim()
  const flat = trimmed.startsWith("@") ? trimmed.slice(1).replace("/", "__") : trimmed.replace("/", "__")
  // 包名允许的字符集是 [a-z0-9-._~]（及 scope 的 @/），其余一律替换，杜绝路径穿越。
  const safe = flat.replace(/[^a-zA-Z0-9._-]+/g, "-")
  // 再去掉连续的 `..` 与首尾的点：目录名既不能是 `.` / `..`，也不该是隐藏目录
  // （Windows 上以点开头的目录同样容易被忽略，卸载时用户就找不到了）。
  const normalized = safe
    .replace(/\.{2,}/g, ".")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
  if (normalized === "" || normalized === "." || normalized === "..") {
    throw new TypeError(`无法把插件名 ${JSON.stringify(name)} 转换为安全目录名`)
  }
  return normalized
}

/** 内置社区源（用户可禁用、不可删除）。 */
export const BUILTIN_SOURCE_URL = "https://awesome-dsh-plugin.com/index.json"
export const BUILTIN_SOURCE_ID = "builtin-community"

function builtinSource(): MarketSource {
  return {
    id: BUILTIN_SOURCE_ID,
    url: BUILTIN_SOURCE_URL,
    title: "DSH 社区插件源",
    builtin: true,
    enabled: true,
    lastFetchedAt: 0,
    lastError: "",
    pluginCount: 0,
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function normalizeSource(raw: unknown): MarketSource | undefined {
  const input = asRecord(raw)
  const url = typeof input["url"] === "string" ? input["url"].trim() : ""
  if (url === "") return undefined
  const id = typeof input["id"] === "string" && input["id"] !== "" ? input["id"] : sourceIdFor(url)
  return {
    id,
    url,
    title: typeof input["title"] === "string" ? input["title"] : url,
    builtin: input["builtin"] === true,
    enabled: input["enabled"] !== false,
    lastFetchedAt: typeof input["lastFetchedAt"] === "number" ? input["lastFetchedAt"] : 0,
    lastError: typeof input["lastError"] === "string" ? input["lastError"] : "",
    pluginCount: typeof input["pluginCount"] === "number" ? input["pluginCount"] : 0,
  }
}

function normalizePlugin(raw: unknown): InstalledPlugin | undefined {
  const input = asRecord(raw)
  const name = typeof input["name"] === "string" ? input["name"].trim() : ""
  if (name === "") return undefined
  const slug = typeof input["slug"] === "string" && input["slug"] !== "" ? input["slug"] : slugFor(name)
  const status = input["status"]
  return {
    name,
    slug,
    version: typeof input["version"] === "string" ? input["version"] : "",
    spec: typeof input["spec"] === "string" ? input["spec"] : "",
    sourceId: typeof input["sourceId"] === "string" ? input["sourceId"] : "",
    installedAt: typeof input["installedAt"] === "number" ? input["installedAt"] : 0,
    enabled: input["enabled"] === true,
    status:
      status === "running" || status === "failed" || status === "incomplete" || status === "installed"
        ? status
        : "installed",
    lastError: typeof input["lastError"] === "string" ? input["lastError"] : "",
    routes: Array.isArray(input["routes"]) ? input["routes"].filter((item) => typeof item === "string") : [],
  }
}

/** 读盘时的代理设置清洗：任何字段坏了都退回「直连」，不让状态文件影响启动。 */
function normalizeProxySetting(raw: unknown): ProxySetting {
  const input = asRecord(raw)
  const url = typeof input["url"] === "string" ? input["url"].trim() : ""
  return {
    url,
    input: typeof input["input"] === "string" ? input["input"] : url,
    updatedAt: typeof input["updatedAt"] === "number" ? input["updatedAt"] : 0,
  }
}

export interface PluginMarketStore {
  paths: PluginMarketPaths
  load(): Promise<void>
  /** 市场的出网代理设置（空 `url` = 直连）。 */
  proxy(): ProxySetting
  setProxy(setting: ProxySetting): ProxySetting
  sources(): MarketSource[]
  source(id: string): MarketSource | undefined
  sourceByUrl(url: string): MarketSource | undefined
  addSource(url: string, title?: string): MarketSource
  patchSource(id: string, patch: Partial<MarketSource>): MarketSource | undefined
  removeSource(id: string): boolean
  plugins(): InstalledPlugin[]
  pluginBySlug(slug: string): InstalledPlugin | undefined
  pluginByName(name: string): InstalledPlugin | undefined
  putPlugin(plugin: InstalledPlugin): InstalledPlugin
  dropPlugin(slug: string): boolean
  flush(): Promise<void>
}

/**
 * 创建状态存储。
 *
 * 读盘失败（文件不存在/JSON 坏了）一律回退到「只有内置源、没有已安装插件」，
 * 而不是抛错 —— 状态文件坏掉不该让整个后台起不来。
 */
export function createPluginMarketStore(home: string): PluginMarketStore {
  const paths = pluginMarketPaths(home)
  let sources: MarketSource[] = [builtinSource()]
  let plugins: InstalledPlugin[] = []
  let proxySetting: ProxySetting = { url: "", input: "", updatedAt: 0 }
  let marketDirty = false
  let pluginsDirty = false

  const persistMarket = async () => {
    await mkdir(dirname(paths.marketFile), { recursive: true })
    // 代理设置与源配置同文件：它们都是「市场怎么用网络」的一部分，且写入频率
    // 同样极低（用户手动保存），没必要再开第三个文件。
    await writeJsonAtomic(paths.marketFile, { sources, proxy: proxySetting })
    marketDirty = false
  }

  const persistPlugins = async () => {
    await mkdir(dirname(paths.pluginsFile), { recursive: true })
    await writeJsonAtomic(paths.pluginsFile, { plugins })
    pluginsDirty = false
  }

  return {
    paths,

    async load() {
      const marketRaw = await readJson(paths.marketFile)
      const list = Array.isArray(marketRaw?.sources) ? marketRaw.sources : []
      const parsed = list.map(normalizeSource).filter(Boolean) as MarketSource[]
      // 内置源始终存在（用户删不掉它，只可能被禁用），缺失时补回来。
      const hasBuiltin = parsed.some((item) => item.url === BUILTIN_SOURCE_URL)
      sources = hasBuiltin ? parsed : [builtinSource(), ...parsed]
      // 同 URL 只保留第一条：手工编辑过的文件可能带重复项。
      const seen = new Set<string>()
      sources = sources.filter((item) => {
        if (seen.has(item.url)) return false
        seen.add(item.url)
        return true
      })

      const pluginsRaw = await readJson(paths.pluginsFile)
      const pluginList = Array.isArray(pluginsRaw?.plugins) ? pluginsRaw.plugins : []
      plugins = pluginList.map(normalizePlugin).filter(Boolean) as InstalledPlugin[]

      proxySetting = normalizeProxySetting(marketRaw?.proxy)
    },

    proxy() {
      return { ...proxySetting }
    },

    setProxy(setting) {
      proxySetting = { ...setting }
      marketDirty = true
      return { ...proxySetting }
    },

    sources() {
      return sources.map((item) => ({ ...item }))
    },

    source(id) {
      const found = sources.find((item) => item.id === id)
      return found === undefined ? undefined : { ...found }
    },

    sourceByUrl(url) {
      const target = url.trim()
      const found = sources.find((item) => item.url === target)
      return found === undefined ? undefined : { ...found }
    },

    addSource(url, title) {
      const trimmed = url.trim()
      const existing = sources.find((item) => item.url === trimmed)
      if (existing !== undefined) return { ...existing }
      const created: MarketSource = {
        id: sourceIdFor(trimmed),
        url: trimmed,
        title: title?.trim() || trimmed,
        builtin: false,
        enabled: true,
        lastFetchedAt: 0,
        lastError: "",
        pluginCount: 0,
      }
      sources = [...sources, created]
      marketDirty = true
      return { ...created }
    },

    patchSource(id, patch) {
      const index = sources.findIndex((item) => item.id === id)
      if (index < 0) return undefined
      const current = sources[index]!
      // 内置源不允许改 URL / 去掉 builtin 标记，只允许改标题与启用状态。
      const next: MarketSource = {
        ...current,
        ...patch,
        id: current.id,
        url: current.builtin ? current.url : (patch.url ?? current.url),
        builtin: current.builtin,
      }
      sources = sources.map((item, i) => (i === index ? next : item))
      marketDirty = true
      return { ...next }
    },

    removeSource(id) {
      const target = sources.find((item) => item.id === id)
      if (target === undefined || target.builtin) return false
      sources = sources.filter((item) => item.id !== id)
      marketDirty = true
      return true
    },

    plugins() {
      return plugins.map((item) => ({ ...item, routes: [...item.routes] }))
    },

    pluginBySlug(slug) {
      const found = plugins.find((item) => item.slug === slug)
      return found === undefined ? undefined : { ...found, routes: [...found.routes] }
    },

    pluginByName(name) {
      const found = plugins.find((item) => item.name === name)
      return found === undefined ? undefined : { ...found, routes: [...found.routes] }
    },

    putPlugin(plugin) {
      const next = { ...plugin, routes: [...plugin.routes] }
      const index = plugins.findIndex((item) => item.slug === plugin.slug)
      plugins = index < 0 ? [...plugins, next] : plugins.map((item, i) => (i === index ? next : item))
      pluginsDirty = true
      return { ...next, routes: [...next.routes] }
    },

    dropPlugin(slug) {
      const before = plugins.length
      plugins = plugins.filter((item) => item.slug !== slug)
      if (plugins.length === before) return false
      pluginsDirty = true
      return true
    },

    async flush() {
      if (marketDirty) await persistMarket()
      if (pluginsDirty) await persistPlugins()
    },
  }
}
