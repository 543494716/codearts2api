/**
 * 市场目录服务：把「多个索引源」聚合成界面直接可用的目录。
 *
 * ## 缓存契约（界面展示逻辑的唯一依据）
 *
 * 每个源缓存**上一次成功**的索引，并落到 `<home>/plugin-market-cache.json`：
 *
 * 1. **默认**（首屏 / 切 Tab）：先直接用缓存渲染，再去拉网络 —— 用户永远先看到
 *    上次成功的列表，而不是空白 + 报错；
 * 2. **手动刷新失败**：缓存**原样保留**，界面继续显示上次成功的结果，另附失败原因；
 * 3. **手动刷新成功**：缓存被本次结果替换。
 *
 * 换句话说：**失败只更新「错误」与「尝试时间」，绝不删数据**。这条规则是
 * 「刷新失败后界面无数据」那类问题的根因对策，任何「失败就清缓存」的改动都是
 * 回归。缓存写盘同样重要 —— 只存内存的话，进程一重启就又回到空白。
 *
 * 过期（TTL 到）只意味着「下次访问要重拉」，不代表要丢弃已有数据。
 */
import { readJson, writeJsonAtomic } from "../../../core/fs-store.ts"
import type {
  CatalogItem,
  CatalogView,
  IndexFile,
  InstalledPlugin,
  MarketSource,
  SourceView,
} from "../shared/types.ts"
import { buildCatalog, fetchIndex, type SourceIndex } from "./index-source.service.ts"
import { parseEffectiveProxy, resolveProxyView } from "./proxy.service.ts"
import type { PluginMarketStore } from "./state.store.ts"

/** 成功结果的缓存 TTL（过期只触发重拉，不清数据）。 */
export const CATALOG_TTL_MS = 10 * 60 * 1000

/** 缓存文件格式版本：结构变更时递增，读到旧版本直接忽略（重新拉即可）。 */
const CACHE_VERSION = 1

interface CachedIndex {
  file: IndexFile
  /** 该缓存**成功**拉到的时刻（ms）。 */
  fetchedAt: number
  /** 本地读取时刻，用于判断 TTL。与 `fetchedAt` 相同，单列出来避免调用方误用。 */
}

interface CacheFileShape {
  version?: number
  sources?: Record<string, { fetchedAt?: number; file?: unknown }>
}

export interface CatalogService {
  /** 读磁盘缓存（启动时调一次）。失败一律忽略：没有缓存也能正常工作。 */
  load(): Promise<void>
  /** 拉取（或复用缓存）所有启用源。 */
  catalog(options?: { force?: boolean }): Promise<CatalogView>
  /** 只读缓存、**不触发网络**：首屏先渲染这个。 */
  cachedView(): CatalogView
  /** 只读缓存里的条目（供安装计划等不需要网络的场景）。 */
  cachedItems(): CatalogItem[]
  /** 强制刷新全部启用源。 */
  refresh(): Promise<CatalogView>
  /** 单个源的索引（用于安装时确认版本存在）。 */
  indexFor(sourceId: string): IndexFile | undefined
  /** 某源的缓存成功时间（0 = 无缓存）。控制器拼 `/sources` 视图时用。 */
  cachedAtOf(sourceId: string): number
  /** 让缓存全部**过期**（数据保留，下次访问重拉）。代理变更等场景用。 */
  invalidate(): void
  /** 丢掉某个源的缓存（仅在该源被删除时用）。 */
  forget(sourceId: string): void
}

function toSourceView(source: MarketSource, cachedAt: number): SourceView {
  return {
    id: source.id,
    url: source.url,
    title: source.title,
    builtin: source.builtin,
    enabled: source.enabled,
    lastFetchedAt: source.lastFetchedAt,
    lastError: source.lastError,
    pluginCount: source.pluginCount,
    cachedAt,
  }
}

export function createCatalogService(options: {
  store: PluginMarketStore
  ttlMs?: number
  nodeVersion?: string
  /** 缓存文件路径（不传则只存内存，测试用）。 */
  cacheFile?: string
  logger?: { warn?: (message: string) => void }
}): CatalogService {
  const ttlMs = options.ttlMs ?? CATALOG_TTL_MS
  const nodeVersion = options.nodeVersion ?? process.versions.node
  const cache = new Map<string, CachedIndex>()
  /** 被 `invalidate()` 标记「下次访问必须重拉」的源（数据与成功时间都保留）。 */
  const expired = new Set<string>()
  let lastItems: CatalogItem[] = []
  let inFlight: Promise<CatalogView> | undefined

  const installedRef = (): InstalledPlugin[] => options.store.plugins()

  const rebuild = (): CatalogItem[] => {
    const sources = options.store.sources()
    const indexes: SourceIndex[] = []
    for (const source of sources) {
      if (!source.enabled) continue
      const hit = cache.get(source.id)
      if (hit === undefined) continue
      indexes.push({ sourceId: source.id, file: hit.file })
    }
    lastItems = buildCatalog(
      indexes,
      sources,
      installedRef().map((item) => ({ name: item.name, version: item.version })),
      nodeVersion,
    )
    return lastItems
  }

  /**
   * 汇总当前视图。
   *
   * `errors` 来自「本次拉取的失败」或（只读缓存时）「上次留存的错误」，
   * 两者都表示「列表里可能不是最新的」；`cachedAt` 取**最旧**的那份在用缓存，
   * 这样提示里说的时间对任何一张卡片都不会偏新。
   */
  const view = (errors: { sourceId: string; url: string; error: string }[], items: CatalogItem[]): CatalogView => {
    const sources = options.store.sources()
    let oldest = 0
    for (const source of sources) {
      if (!source.enabled) continue
      const hit = cache.get(source.id)
      if (hit === undefined) continue
      if (oldest === 0 || hit.fetchedAt < oldest) oldest = hit.fetchedAt
    }
    return {
      items,
      sources: sources.map((source) => toSourceView(source, cache.get(source.id)?.fetchedAt ?? 0)),
      errors,
      // 有失败即视为「不完整」；即便条目仍可显示，也要让界面能说清来路。
      stale: errors.length > 0,
      cachedAt: oldest,
    }
  }

  const errorsFromStore = (): { sourceId: string; url: string; error: string }[] =>
    options.store
      .sources()
      .filter((source) => source.enabled && source.lastError !== "")
      .map((source) => ({ sourceId: source.id, url: source.url, error: source.lastError }))

  const persist = async (): Promise<void> => {
    if (options.cacheFile === undefined) return
    // 缓存是纯优化：写盘失败不能让刷新结果变失败。
    try {
      const sources: Record<string, { fetchedAt: number; file: IndexFile }> = {}
      for (const [id, hit] of cache) sources[id] = { fetchedAt: hit.fetchedAt, file: hit.file }
      await writeJsonAtomic(options.cacheFile, { version: CACHE_VERSION, sources })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      options.logger?.warn?.(`[plugin-market] 索引缓存写盘失败（不影响使用）：${reason}`)
    }
  }

  const runFetch = async (force: boolean): Promise<CatalogView> => {
    // 设置里的代理优先（用户显式设置就该覆盖环境变量），没设才回退环境变量。
    const proxy = parseEffectiveProxy(resolveProxyView(options.store.proxy()).effective)
    const sources = options.store.sources()
    const errors: { sourceId: string; url: string; error: string }[] = []
    const now = Date.now()
    let changed = false

    for (const source of sources) {
      if (!source.enabled) continue
      const hit = cache.get(source.id)
      if (!force && !expired.has(source.id) && hit !== undefined && now - hit.fetchedAt < ttlMs) continue
      if (!force && source.lastFetchedAt > 0 && source.lastError !== "" && now - source.lastFetchedAt < ttlMs) {
        // 刚失败过：TTL 内不重复打网络，避免界面一直转圈。
        // 注意这里**只报错**，缓存照旧保留（可能正是界面上正在显示的内容）。
        errors.push({ sourceId: source.id, url: source.url, error: source.lastError })
        continue
      }

      const outcome = await fetchIndex(source, { proxy })
      options.store.patchSource(source.id, {
        lastFetchedAt: outcome.source.lastFetchedAt,
        lastError: outcome.ok ? "" : outcome.source.lastError,
        pluginCount: outcome.ok ? outcome.source.pluginCount : source.pluginCount,
      })
      changed = true
      if (outcome.ok) {
        expired.delete(source.id)
        cache.set(source.id, {
          file: { format: 1, title: source.title, plugins: outcome.plugins },
          fetchedAt: Date.now(),
        })
        if (outcome.skipped > 0) {
          options.logger?.warn?.(`[plugin-market] 源 ${source.url} 有 ${outcome.skipped} 个插件条目校验失败，已跳过`)
        }
      } else {
        // 失败时**保留**上一次成功的结果：单个源暂时拉不到（超时、源站 502）
        // 不该让用户已经能装的插件从列表里消失。错误照常上报，界面按需提示。
        errors.push({ sourceId: source.id, url: source.url, error: outcome.source.lastError })
      }
    }

    if (changed) {
      await options.store.flush()
      await persist()
    }
    return view(errors, rebuild())
  }

  return {
    async load() {
      if (options.cacheFile === undefined) return
      const raw = (await readJson(options.cacheFile)) as CacheFileShape | undefined
      if (raw === undefined || raw.version !== CACHE_VERSION) return
      const sources = raw.sources
      if (typeof sources !== "object" || sources === null) return
      for (const [id, entry] of Object.entries(sources)) {
        const file = entry?.file as IndexFile | undefined
        const fetchedAt = typeof entry?.fetchedAt === "number" ? entry.fetchedAt : 0
        if (fetchedAt <= 0) continue
        // 结构校验：只接受能聚合的最小形状，坏数据当没有（下次刷新会覆盖）。
        if (typeof file !== "object" || file === null || !Array.isArray((file as IndexFile).plugins)) continue
        cache.set(id, { file, fetchedAt })
      }
      rebuild()
    },

    async catalog({ force = false } = {}) {
      if (inFlight !== undefined) return inFlight
      const pending = runFetch(force).finally(() => {
        inFlight = undefined
      })
      inFlight = pending
      return pending
    },

    cachedView() {
      const items = lastItems.length > 0 ? lastItems : rebuild()
      return view(errorsFromStore(), items)
    },

    cachedItems() {
      return lastItems.length > 0 ? lastItems : rebuild()
    },

    refresh() {
      return this.catalog({ force: true })
    },

    indexFor(sourceId) {
      return cache.get(sourceId)?.file
    },

    cachedAtOf(sourceId) {
      return cache.get(sourceId)?.fetchedAt ?? 0
    },

    invalidate() {
      // 标记「下次访问必须重拉」、**保留数据与成功时间**：代理换了要重拉，
      // 但重拉失败时界面仍应显示原来那份（含它的时间），而不是变空白。
      for (const id of cache.keys()) expired.add(id)
    },

    forget(sourceId) {
      cache.delete(sourceId)
      expired.delete(sourceId)
      void persist()
    },
  }
}
