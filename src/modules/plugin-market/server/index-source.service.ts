/**
 * 索引源拉取与校验。
 *
 * 契约来自官方「插件索引格式 1」（`docs/user/guide/plugin-market.zh.md`）：
 * - `format` 必须是 `1`；
 * - `plugins[].name` 必填，且**同一源内**唯一；
 * - `versions[].version` 必须是 SemVer，`publishTimestamp` 是 unix 秒；
 * - 索引必须是 2xx **且不经过重定向**，正文 UTF-8。
 *
 * 这里的每个校验都对应「界面上能看见的错误」—— 我们宁可让某个源显示
 * 「索引格式不合法：plugins[2].name 缺失」，也不要把半截数据混进市场。
 */
import type { CatalogItem, IndexFile, IndexPlugin, IndexVersion, LocalizedText, MarketSource } from "../shared/types.ts"
import { fetchViaProxy, type ParsedProxyUrl } from "../../raccoon-proxy/proxy-transport.ts"

/** 索引正文硬上限（官方默认 128MiB，这里更保守，避免内存事故）。 */
export const MAX_INDEX_BYTES = 16 * 1024 * 1024
/** 图标内联 data URL 上限（官方 32KiB）。 */
export const MAX_ICON_BYTES = 32 * 1024
/** 拉取超时。 */
export const FETCH_TIMEOUT_MS = 20_000

export interface IndexFetchOutcome {
  ok: boolean
  source: MarketSource
  plugins: IndexPlugin[]
  /** 单个插件的校验失败数（不影响整源成败）。 */
  skipped: number
}

/** 取本地化文本：`zh` 优先，其次 `en`，再退化为第一个值。 */
export function localizedText(value: LocalizedText | undefined, fallback = ""): string {
  if (value === undefined || value === null) return fallback
  if (typeof value === "string") return value
  const zh = value.zh
  if (typeof zh === "string" && zh.trim() !== "") return zh
  const en = value.en
  if (typeof en === "string" && en.trim() !== "") return en
  const first = Object.values(value).find((item) => typeof item === "string" && item.trim() !== "")
  return typeof first === "string" ? first : fallback
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export function isSemver(value: string): boolean {
  return SEMVER_RE.test(value.trim())
}

/** 预发布版本（形如 `1.2.3-rc.1`）。 */
export function isPrerelease(value: string): boolean {
  const dash = value.indexOf("-", value.indexOf(".") + 1)
  if (dash < 0) return false
  const plus = value.indexOf("+", dash)
  const tail = plus < 0 ? value.slice(dash + 1) : value.slice(dash + 1, plus)
  return tail !== ""
}

/** 比较两个 SemVer（忽略构建元数据）。返回 -1 / 0 / 1。 */
export function compareSemver(a: string, b: string): number {
  const split = (value: string): { nums: number[]; pre: string } => {
    const clean = value.trim().replace(/^v/, "")
    const plus = clean.indexOf("+")
    const noBuild = plus < 0 ? clean : clean.slice(0, plus)
    const dash = noBuild.indexOf("-")
    const core = dash < 0 ? noBuild : noBuild.slice(0, dash)
    const pre = dash < 0 ? "" : noBuild.slice(dash + 1)
    const nums = core.split(".").map((item) => {
      const n = Number.parseInt(item, 10)
      return Number.isFinite(n) ? n : 0
    })
    while (nums.length < 3) nums.push(0)
    return { nums: nums.slice(0, 3), pre }
  }
  const left = split(a)
  const right = split(b)
  for (let i = 0; i < 3; i += 1) {
    const l = left.nums[i] ?? 0
    const r = right.nums[i] ?? 0
    if (l !== r) return l < r ? -1 : 1
  }
  // 有预发布标识的版本 < 同号正式版（SemVer 2.0 第 11 条）。
  if (left.pre === "" && right.pre === "") return 0
  if (left.pre === "") return 1
  if (right.pre === "") return -1
  const lParts = left.pre.split(".")
  const rParts = right.pre.split(".")
  const len = Math.max(lParts.length, rParts.length)
  for (let i = 0; i < len; i += 1) {
    const l = lParts[i]
    const r = rParts[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const ln = /^\d+$/.test(l) ? Number.parseInt(l, 10) : Number.NaN
    const rn = /^\d+$/.test(r) ? Number.parseInt(r, 10) : Number.NaN
    if (Number.isFinite(ln) && Number.isFinite(rn)) {
      if (ln !== rn) return ln < rn ? -1 : 1
      continue
    }
    // 数字标识符优先级低于字母标识符。
    if (Number.isFinite(ln)) return -1
    if (Number.isFinite(rn)) return 1
    if (l !== r) return l < r ? -1 : 1
  }
  return 0
}

/**
 * 判断引擎范围是否兼容当前 Node。
 *
 * 只支持 `>=` / `>` / `<=` / `<` / `=` / `^` / `~` / `||` / `*` 这类常见写法；
 * 解析不出来时**视为兼容**（宁可让用户看见插件、安装失败时报具体原因，
 * 也不要因为我们的简陋解析把可用插件藏起来）。
 */
export function engineSatisfies(range: string, version: string): boolean {
  const text = range.trim()
  if (text === "" || text === "*" || text === "x") return true
  const current = version.trim().replace(/^v/, "")
  const cache = new Map<string, { nums: number[]; pre: string }>()
  const normalize = (value: string) => {
    const key = value.trim()
    const hit = cache.get(key)
    if (hit !== undefined) return hit
    const clean = key.replace(/^v/, "")
    const plus = clean.indexOf("+")
    const noBuild = plus < 0 ? clean : clean.slice(0, plus)
    const dash = noBuild.indexOf("-")
    const core = dash < 0 ? noBuild : noBuild.slice(0, dash)
    const pre = dash < 0 ? "" : noBuild.slice(dash + 1)
    const nums = core.split(".").map((item) => {
      const n = Number.parseInt(item, 10)
      return Number.isFinite(n) ? n : 0
    })
    while (nums.length < 3) nums.push(0)
    const value2 = { nums: nums.slice(0, 3), pre }
    cache.set(key, value2)
    return value2
  }
  const cmp = (a: string, b: string) => compareSemver(a, b)

  const comparePartial = (left: string, right: string) => {
    const l = normalize(left)
    const r = normalize(right)
    for (let i = 0; i < 3; i += 1) {
      if (l.nums[i]! !== r.nums[i]!) return l.nums[i]! < r.nums[i]! ? -1 : 1
    }
    return 0
  }

  const testComparator = (comparator: string): boolean => {
    const token = comparator.trim()
    if (token === "") return true
    const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(token)
    if (match === null) return true
    const op = match[1] ?? ""
    const target = match[2] ?? ""
    if (target === "*" || target === "x") return true
    if (!/^[0-9]/.test(target)) return true
    if (op === "") return comparePartial(current, target) === 0
    if (op === "=") return comparePartial(current, target) === 0
    if (op === "^") {
      // 只锁主版本（0.x 时锁次版本，与 npm 语义一致）。
      const t = normalize(target)
      const c = normalize(current)
      if (cmp(current, target) < 0) return false
      if (t.nums[0] === 0) return c.nums[0] === 0 && c.nums[1] === t.nums[1]
      return c.nums[0] === t.nums[0]
    }
    if (op === "~") {
      const t = normalize(target)
      const c = normalize(current)
      if (cmp(current, target) < 0) return false
      return c.nums[0] === t.nums[0] && c.nums[1] === t.nums[1]
    }
    if (op === ">=") return cmp(current, target) >= 0
    if (op === ">") return cmp(current, target) > 0
    if (op === "<=") return cmp(current, target) <= 0
    return cmp(current, target) < 0
  }

  return text.split("||").some((clause) => {
    const parts = clause.trim().split(/\s+/).filter(Boolean)
    if (parts.length === 0) return true
    return parts.every(testComparator)
  })
}

/** 校验并规范化版本来源；不合法返回 undefined。 */
function normalizeVersionSource(raw: unknown): IndexVersion["source"] | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const input = raw as Record<string, unknown>
  if (input["type"] === "npm") {
    const registry = typeof input["registry"] === "string" ? input["registry"].trim() : ""
    return registry === "" ? { type: "npm" } : { type: "npm", registry }
  }
  if (input["type"] === "git") {
    const url = typeof input["url"] === "string" ? input["url"].trim() : ""
    const commit = typeof input["commit"] === "string" ? input["commit"].trim() : ""
    if (!url.startsWith("https://")) return undefined
    if (!/^[0-9a-f]{40}$/.test(commit)) return undefined
    const path = typeof input["path"] === "string" ? input["path"].trim().replace(/^\/+/, "") : ""
    return path === "" ? { type: "git", url, commit } : { type: "git", url, commit, path }
  }
  return undefined
}

/** 构造安装 spec（与官方安装语义一致）。 */
export function installSpec(name: string, version: IndexVersion): string {
  if (version.source.type === "npm") return `${name}@${version.version}`
  const base = `git+${version.source.url.replace(/\.git$/, "")}.git#${version.source.commit}`
  return version.source.path === undefined || version.source.path === ""
    ? base
    : `${base}&path:/${version.source.path.replace(/^\/+/, "")}`
}

/**
 * 校验单个插件。校验失败返回 `{ error }`，由调用方计数并跳过，
 * 而不是让整个源失败 —— 一个坏条目不该毁掉别人的插件。
 */
export function normalizePlugin(raw: unknown, index: number): { plugin?: IndexPlugin; error?: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: `plugins[${index}] 不是对象` }
  }
  const input = raw as Record<string, unknown>
  const name = typeof input["name"] === "string" ? input["name"].trim() : ""
  if (name === "") return { error: `plugins[${index}].name 缺失` }
  if (!Array.isArray(input["versions"]) || input["versions"].length === 0) {
    return { error: `插件 ${name} 没有 versions` }
  }
  const versions: IndexVersion[] = []
  for (const [vi, rawVersion] of input["versions"].entries()) {
    if (typeof rawVersion !== "object" || rawVersion === null) continue
    const item = rawVersion as Record<string, unknown>
    const version = typeof item["version"] === "string" ? item["version"].trim() : ""
    if (!isSemver(version)) continue
    const stamp = item["publishTimestamp"]
    if (typeof stamp !== "number" || !Number.isFinite(stamp)) continue
    const source = normalizeVersionSource(item["source"])
    if (source === undefined) continue
    const enginesRaw = item["engines"]
    const engines: IndexVersion["engines"] = {}
    if (typeof enginesRaw === "object" && enginesRaw !== null) {
      const e = enginesRaw as Record<string, unknown>
      if (typeof e["dsh"] === "string") engines.dsh = e["dsh"]
      if (typeof e["node"] === "string") engines.node = e["node"]
    }
    void vi
    versions.push({
      version,
      publishTimestamp: Math.floor(stamp),
      source,
      ...(Object.keys(engines).length > 0 ? { engines } : {}),
    })
  }
  if (versions.length === 0) return { error: `插件 ${name} 没有合法版本` }

  const repoRaw = input["repository"]
  let repository: IndexPlugin["repository"]
  if (typeof repoRaw === "object" && repoRaw !== null) {
    const r = repoRaw as Record<string, unknown>
    const url = typeof r["url"] === "string" ? r["url"].trim() : ""
    if (url !== "") {
      repository = { url }
      if (typeof r["directory"] === "string" && r["directory"].trim() !== "") {
        repository.directory = r["directory"].trim()
      }
    }
  }

  const metaRaw = input["metadata"]
  let metadata: IndexPlugin["metadata"]
  if (typeof metaRaw === "object" && metaRaw !== null) {
    const m = metaRaw as Record<string, unknown>
    metadata = {}
    if (typeof m["category"] === "string" && m["category"] !== "") metadata.category = m["category"]
    if (Array.isArray(m["labels"])) {
      metadata.labels = m["labels"].filter((item): item is string => typeof item === "string")
    }
  }

  const plugin: IndexPlugin = { name, versions }
  if (typeof input["title"] === "string" || (typeof input["title"] === "object" && input["title"] !== null)) {
    plugin.title = input["title"] as LocalizedText
  }
  if (
    typeof input["description"] === "string" ||
    (typeof input["description"] === "object" && input["description"] !== null)
  ) {
    plugin.description = input["description"] as LocalizedText
  }
  if (typeof input["icon"] === "string" && input["icon"].trim() !== "") plugin.icon = input["icon"].trim()
  if (typeof input["author"] === "string" && input["author"].trim() !== "") plugin.author = input["author"].trim()
  if (typeof input["homepage"] === "string" && input["homepage"].trim() !== "") {
    plugin.homepage = input["homepage"].trim()
  }
  if (repository !== undefined) plugin.repository = repository
  if (metadata !== undefined) plugin.metadata = metadata
  return { plugin }
}

/**
 * 解析整份索引文本。
 *
 * `ok: false` 时 `error` 是给人看的原因；`ok: true` 时 `total` 是原始条目数
 * （用于统计「有几个条目被校验跳过」，界面据此提示源作者）。
 */
export function parseIndex(
  text: string,
  indexUrl: string,
): { ok: true; file: IndexFile; total: number } | { ok: false; error: string } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: "索引不是合法 JSON" }
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "索引顶层必须是对象" }
  }
  const input = raw as Record<string, unknown>
  if (input["format"] !== 1) {
    return { ok: false, error: `不支持的索引格式 ${JSON.stringify(input["format"])}（仅支持 format: 1）` }
  }
  const titleRaw = input["title"]
  const title: LocalizedText =
    typeof titleRaw === "string"
      ? titleRaw
      : typeof titleRaw === "object" &&
          titleRaw !== null &&
          typeof (titleRaw as Record<string, unknown>)["en"] === "string"
        ? (titleRaw as LocalizedText)
        : indexUrl
  if (!Array.isArray(input["plugins"])) return { ok: false, error: "索引缺少 plugins 数组" }

  const plugins: IndexPlugin[] = []
  const seen = new Set<string>()
  for (const [index, rawPlugin] of input["plugins"].entries()) {
    const result = normalizePlugin(rawPlugin, index)
    if (result.plugin === undefined) continue
    if (seen.has(result.plugin.name)) continue
    seen.add(result.plugin.name)
    plugins.push(result.plugin)
  }

  const file: IndexFile = { format: 1, title, plugins }
  if (
    typeof input["description"] === "string" ||
    (typeof input["description"] === "object" && input["description"] !== null)
  ) {
    file.description = input["description"] as LocalizedText
  }
  const metaRaw = input["metadata"]
  if (typeof metaRaw === "object" && metaRaw !== null) {
    const m = metaRaw as Record<string, unknown>
    const metadata: NonNullable<IndexFile["metadata"]> = {}
    if (typeof m["categories"] === "object" && m["categories"] !== null) {
      metadata.categories = m["categories"] as Record<string, LocalizedText>
    }
    if (typeof m["labels"] === "object" && m["labels"] !== null) {
      metadata.labels = m["labels"] as Record<string, LocalizedText>
    }
    if (Object.keys(metadata).length > 0) file.metadata = metadata
  }
  return { ok: true, file, total: input["plugins"].length }
}

/**
 * 解析图标。
 *
 * - `data:` 内联：长度在 32KiB 内且类型在白名单里才接受；
 * - 绝对 URL：必须 https（跨源加载不该把 http 混进来）；
 * - 相对路径：相对**索引 URL** 解析（官方语义）。
 * 不合法返回空串，界面回退到首字母色块。
 */
export function resolveIcon(icon: string | undefined, indexUrl: string): string {
  if (icon === undefined || icon.trim() === "") return ""
  const value = icon.trim()
  if (value.startsWith("data:")) {
    if (value.length > MAX_ICON_BYTES) return ""
    return /^data:image\/(svg\+xml|png|jpeg|webp)[;,]/i.test(value) ? value : ""
  }
  try {
    const resolved = new URL(value, indexUrl)
    if (resolved.protocol !== "https:" && resolved.protocol !== "http:") return ""
    // 本地回环的自建源用 http 是合理的（开发场景），其它必须是 https。
    if (resolved.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(resolved.hostname)) return ""
    return resolved.href
  } catch {
    return ""
  }
}

/** 拉取一个源的索引。任何失败都转成 `lastError`，不抛。 */
export async function fetchIndex(
  source: MarketSource,
  options: { timeoutMs?: number; proxy?: ParsedProxyUrl | undefined; fetchImpl?: typeof fetch } = {},
): Promise<IndexFetchOutcome> {
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS
  const proxy = options.proxy
  const doFetch = options.fetchImpl ?? fetch
  const fail = (error: string): IndexFetchOutcome => ({
    ok: false,
    source: { ...source, lastError: error, lastFetchedAt: Date.now() },
    plugins: [],
    skipped: 0,
  })

  let url: URL
  try {
    url = new URL(source.url)
  } catch {
    return fail("索引地址不是合法 URL")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return fail("索引地址必须是 http/https")
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    return fail("索引地址必须是 https（仅本机回环允许 http）")
  }

  let response: Response
  try {
    const init: RequestInit = {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    }
    response =
      proxy === undefined
        ? await doFetch(url, init)
        : await fetchViaProxy(url, init, proxy, { connectTimeoutMs: Math.min(timeoutMs, 15_000) })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return fail(
      `拉取失败：${reason}${proxy === undefined ? "（当前直连，若需要代理请点插件市场页头的「代理」按钮设置）" : ""}`,
    )
  }

  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location") ?? ""
    return fail(`索引不应重定向（HTTP ${response.status}${location === "" ? "" : ` → ${location}`}）`)
  }
  if (!response.ok) return fail(`拉取失败：HTTP ${response.status} ${response.statusText}`.trim())

  const declared = Number.parseInt(response.headers.get("content-length") ?? "", 10)
  if (Number.isFinite(declared) && declared > MAX_INDEX_BYTES) {
    return fail(`索引过大（${declared} 字节，上限 ${MAX_INDEX_BYTES}）`)
  }

  let text: string
  try {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength > MAX_INDEX_BYTES) {
      return fail(`索引过大（${buffer.byteLength} 字节，上限 ${MAX_INDEX_BYTES}）`)
    }
    text = buffer.toString("utf8")
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return fail(`读取索引正文失败：${reason}`)
  }

  const parsed = parseIndex(text, source.url)
  if (parsed.ok === false) return fail(`索引格式不合法：${parsed.error}`)

  return {
    ok: true,
    source: {
      ...source,
      lastError: "",
      lastFetchedAt: Date.now(),
      pluginCount: parsed.file.plugins.length,
    },
    plugins: parsed.file.plugins,
    skipped: Math.max(0, parsed.total - parsed.file.plugins.length),
  }
}

export interface SourceIndex {
  sourceId: string
  file: IndexFile
}

/**
 * 把多个源的索引聚合成市场列表。
 *
 * 同 `name` 冲突时保留「推荐版本更高」的那条；完全相同则先到先得
 * （源顺序即用户排序，内置源在最前）。这样界面不会出现两张同名卡片。
 */
export function buildCatalog(
  indexes: SourceIndex[],
  sources: MarketSource[],
  installed: { name: string; version: string }[],
  nodeVersion: string = process.versions.node,
): CatalogItem[] {
  const sourceById = new Map(sources.map((item) => [item.id, item]))
  const installedByName = new Map(installed.map((item) => [item.name, item]))
  const byName = new Map<string, CatalogItem>()

  for (const { sourceId, file } of indexes) {
    const source = sourceById.get(sourceId)
    if (source === undefined || !source.enabled) continue
    for (const plugin of file.plugins) {
      const recommended = pickRecommended(plugin, nodeVersion)
      if (recommended === undefined) continue
      const item: CatalogItem = {
        name: plugin.name,
        title: localizedText(plugin.title, plugin.name),
        description: localizedText(plugin.description, ""),
        icon: resolveIcon(plugin.icon, source.url),
        author: plugin.author ?? "",
        homepage: plugin.homepage ?? "",
        repository: plugin.repository?.url ?? "",
        category: plugin.metadata?.category ?? "",
        labels: plugin.metadata?.labels ?? [],
        versions: [...plugin.versions]
          .sort((a, b) => compareSemver(b.version, a.version))
          .map((version) => ({
            version: version.version,
            publishTimestamp: version.publishTimestamp,
            kind: version.source.type,
            registry: version.source.type === "npm" ? (version.source.registry ?? "") : "",
            spec: installSpec(plugin.name, version),
            engines: version.engines?.dsh ?? version.engines?.node ?? "",
            prerelease: isPrerelease(version.version),
          })),
        recommended: recommended.version,
        sourceId,
        sourceTitle: source.title,
        installed: installedByName.has(plugin.name),
        installedVersion: installedByName.get(plugin.name)?.version ?? "",
      }
      const existing = byName.get(item.name)
      if (existing === undefined || compareSemver(item.recommended, existing.recommended) > 0) {
        byName.set(item.name, item)
      }
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 推荐版本：兼容当前 Node 且**非预发布**的最高版本；没有则退回最高预发布版本。
 * 这与官方选择规则一致（官方用 dsh 引擎，这里宿主是 Node）。
 */
export function pickRecommended(
  plugin: IndexPlugin,
  nodeVersion: string = process.versions.node,
): IndexVersion | undefined {
  const compatible = plugin.versions.filter((version) => {
    const range = version.engines?.node ?? version.engines?.dsh
    if (range === undefined || range.trim() === "") return true
    return engineSatisfies(range, nodeVersion)
  })
  const pool = compatible.length > 0 ? compatible : plugin.versions
  const stable = pool.filter((version) => !isPrerelease(version.version))
  const candidates = stable.length > 0 ? stable : pool
  return [...candidates].sort((a, b) => compareSemver(b.version, a.version))[0]
}
