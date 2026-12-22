/**
 * 插件市场的共享契约。
 *
 * ## 索引格式来自官方（不是本项目自创）
 *
 * 字段定义对齐 DSH 的「插件索引格式 1」（`docs/user/guide/plugin-market.zh.md`）：
 * `format` 必须为 `1`，`plugins[].name` 必填且在**同一源内**唯一，
 * `versions[]` 必须带 SemVer 与 unix 秒级 `publishTimestamp`。
 * 本项目只做解析与展示，不发明任何新字段。
 */

/** 本地化文本：字符串或 `{ en, zh }`（对象必须含 `en`）。 */
export type LocalizedText = string | { en: string; zh?: string }

/** npm 来源。 */
export interface IndexSourceNpm {
  type: "npm"
  registry?: string
}

/** git 来源（`url` 必须是 https，`commit` 是 40 位十六进制）。 */
export interface IndexSourceGit {
  type: "git"
  url: string
  commit: string
  path?: string
}

export type IndexVersionSource = IndexSourceNpm | IndexSourceGit

/** 索引里的一个可用版本。 */
export interface IndexVersion {
  version: string
  /** unix 秒。 */
  publishTimestamp: number
  source: IndexVersionSource
  engines?: { dsh?: string; node?: string }
}

/** 索引里的一个插件（同一 `name` 在一个源里只能出现一次）。 */
export interface IndexPlugin {
  name: string
  title?: LocalizedText
  description?: LocalizedText
  icon?: string
  author?: string
  homepage?: string
  repository?: { url: string; directory?: string }
  metadata?: {
    category?: string
    labels?: string[]
    sortKeys?: Record<string, string>
  }
  versions: IndexVersion[]
}

/** 索引文件本身。 */
export interface IndexFile {
  format: 1
  title: LocalizedText
  description?: LocalizedText
  metadata?: {
    categories?: Record<string, LocalizedText>
    labels?: Record<string, LocalizedText>
    sortKeys?: Record<string, { title: LocalizedText; order?: "asc" | "desc" }>
  }
  plugins: IndexPlugin[]
}

/** 索引源（持久化到 `<home>/plugin-market.json`）。 */
export interface MarketSource {
  id: string
  url: string
  title: string
  /** 内置源只能禁用、不能删除。 */
  builtin: boolean
  enabled: boolean
  lastFetchedAt: number
  lastError: string
  pluginCount: number
}

/** 插件的运行状态（对外展示用）。 */
export type PluginStatus = "installed" | "running" | "failed" | "incomplete"

/** 已安装插件（持久化到 `<home>/plugins/plugins-state.json`）。 */
export interface InstalledPlugin {
  name: string
  slug: string
  version: string
  /** 安装时实际使用的 spec（npm 为 `name@version`，git 为 `git+url#commit`）。 */
  spec: string
  sourceId: string
  installedAt: number
  /** 用户意图：下次启动是否自动装载。 */
  enabled: boolean
  status: PluginStatus
  lastError: string
  /** 该插件自己注册的 `connection` 路由（便于判断「跑起来了没」）。 */
  routes: string[]
}

/** 对外 DTO：索引里的插件 + 推荐版本 + 是否已安装。 */
export interface CatalogItem {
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
    /** 供界面展示的安装 spec。 */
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

/** 源的健康状态（供界面直接显示）。 */
export interface SourceView {
  id: string
  url: string
  title: string
  builtin: boolean
  enabled: boolean
  /** 上次**尝试**拉取的时间（失败也会更新），用于「最近拉取」。 */
  lastFetchedAt: number
  lastError: string
  pluginCount: number
  /**
   * 上次**成功**拉取并在用其缓存的时间（0 = 从未成功过）。
   *
   * 与 `lastFetchedAt` 分开：失败会把 `lastFetchedAt` 推到当下，但界面要回答的是
   * 「现在列表里的内容是哪次拉到的」，只有这个字段能答。
   */
  cachedAt: number
}

/** 市场目录的一次返回：条目 + 源状态 + 本次拉取的失败明细。 */
export interface CatalogView {
  items: CatalogItem[]
  sources: SourceView[]
  errors: { sourceId: string; url: string; error: string }[]
  /**
   * 本次返回的条目是否**不是**刚拉到的全量结果（有源失败并沿用了旧缓存）。
   * 界面据此把提示从「已刷新」改成「刷新未完成，正在显示缓存」。
   */
  stale: boolean
  /** 缓存里最近一次成功拉取的时间（0 = 从未成功），用于「正在显示 X 时的缓存」。 */
  cachedAt: number
}

/** 安装请求（必须带 `confirm: true`：安装属于下载行为）。 */
export interface InstallRequest {
  name: string
  version?: string
  sourceId?: string
  registry?: string
  confirm: true
}

/**
 * 插件市场的出网代理设置（持久化到 `<home>/plugin-market.json`）。
 *
 * 市场里的两类网络动作都由它管：拉索引（走 `fetchViaProxy`）与安装
 * （pnpm 子进程的 `npm_config_proxy`）。空 `url` 表示直连。
 */
export interface ProxySetting {
  /** 归一化后的代理 URL（`http://127.0.0.1:7897`），空串表示直连。 */
  url: string
  /** 用户原始输入，界面回显用（支持「只输端口」这种写法）。 */
  input: string
  /** 最后修改时间（ms）。0 表示从未设置过。 */
  updatedAt: number
}

/** 代理来源：本地端口探测 / Windows 系统代理 / 手动输入 / 未设置。 */
export type ProxyOrigin = "port" | "system" | "manual" | "none"

/** 探测到的一个可用代理候选。 */
export interface ProxyCandidate {
  url: string
  port: number
  origin: ProxyOrigin
  /** 该端口当前是否可连（TCP 探测结果）。 */
  alive: boolean
}

/** 代理设置视图（接口返回）。 */
export interface ProxyView {
  setting: ProxySetting
  /** 当前实际生效的 URL（设置优先，其次环境变量），空串表示直连。 */
  effective: string
  /** 生效来源：`settings` / `env` / `direct`。 */
  effectiveFrom: "settings" | "env" | "direct"
  /** 环境变量里的代理（只读展示，说明「没设置时走这里」）。 */
  envProxy: string
}
