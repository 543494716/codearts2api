import { join } from "node:path"
import type { CatalogSnapshot, ModelInfo, ProbeSummary } from "../../shared/types.ts"
import { ensureDir, readJsonFile, writeFileAtomic } from "../store/atomic.ts"
import type { StateStore } from "../store/state.ts"
import type { StoredAccount } from "../store/schema.ts"
import { logger as rootLogger } from "../logger.ts"
import { truncate } from "../util.ts"
import type { AccountService } from "./accounts.ts"
import type { AstronApi, CatalogModel, ModelConfig } from "./types.ts"

/** Efforts the live gateway is known to refuse even though the roster lists them. */
const REFUSED_EFFORTS: Record<string, readonly string[]> = {
  "spark-x2.5-4b": ["minimal", "medium", "max"],
  "spark-x2.6-4b": ["minimal", "medium", "max"],
}

const MAPPED_EFFORTS = new Set(["minimal", "low", "medium", "high", "max", "xhigh"])

/**
 * model-manager 目录里 `zhipu/*` 是客户端占位条目（真实推理恒 400，
 * 见 Gyl1219/magpie-providers-hub 的 `isAstudioUnsupportedModelId`），不对外暴露。
 */
export function isUnsupportedModelSlug(slug: string): boolean {
  const value = slug.trim().toLowerCase()
  return value === "" || value.startsWith("zhipu/")
}

/** 目录接口滞后于桌面端时的补位模型（Johorion/magpie-astudio-full EXTRA_CATALOG）。 */
const EXTRA_CATALOG: readonly CatalogModel[] = [
  {
    slug: "xdeepseek-flash-in",
    name: "DeepSeek-V4.1-Flash",
    description: "",
    contextWindow: 1048576,
    maxOutputTokens: 100000,
    priority: 0,
    visibility: "list",
    supportedInApi: true,
    inputModalities: ["text"],
    reasoningEfforts: ["high", "max"],
    defaultReasoning: "",
    canDisableThinking: true,
  },
]

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

function positive(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function fromCatalogModel(raw: CatalogModel): ModelInfo | undefined {
  const slug = raw.slug.trim()
  if (isUnsupportedModelSlug(slug)) return undefined
  if (raw.supportedInApi === false) return undefined
  if (raw.visibility !== "" && raw.visibility !== "list") return undefined
  const contextWindow = positive(raw.contextWindow)
  const maxOutputTokens = positive(raw.maxOutputTokens)
  if (contextWindow === 0 || maxOutputTokens === 0) return undefined
  const efforts = raw.reasoningEfforts.filter((effort) => MAPPED_EFFORTS.has(effort))
  const refused = REFUSED_EFFORTS[slug] ?? []
  const kept = efforts.filter((effort) => !refused.includes(effort))
  return {
    slug,
    name: raw.name !== "" ? raw.name : slug,
    directoryId: "",
    provider: "",
    contextWindow,
    maxOutputTokens,
    inputModalities: raw.inputModalities.length > 0 ? raw.inputModalities : ["text"],
    reasoningEfforts: kept,
    defaultReasoning: raw.defaultReasoning,
    canDisableThinking: raw.canDisableThinking,
    pointMultiplier: "",
    priority: raw.priority,
    source: "model-manager",
    available: true,
    availableAccountIds: [],
  }
}

function fromConfig(config: ModelConfig): ModelInfo | undefined {
  const slug = (config.model || config.id).trim()
  if (isUnsupportedModelSlug(slug)) return undefined
  return {
    slug,
    name: config.name !== "" ? config.name : slug,
    directoryId: config.id,
    provider: config.provider,
    contextWindow: 0,
    maxOutputTokens: 0,
    inputModalities: ["text"],
    reasoningEfforts: [],
    defaultReasoning: "",
    canDisableThinking: false,
    pointMultiplier: config.pointMultiplier,
    priority: 0,
    source: "bot-configs",
    available: true,
    availableAccountIds: [],
  }
}

/**
 * The live model directory, merged from AStudio's model-manager roster and each
 * account's `bot/models/configs` credential list.
 *
 * The model-manager document carries context windows and reasoning levels; the
 * per-account config carries which models the account can actually call. A
 * model that neither source names is never invented.
 */
export class CatalogService {
  private readonly log = rootLogger.child({ module: "catalog" })
  private snapshot: CatalogSnapshot = { fetchedAt: 0, source: "empty", error: "", models: [] }
  private refreshing: Promise<CatalogSnapshot> | undefined

  constructor(
    private readonly store: StateStore,
    private readonly client: AstronApi,
    private readonly accounts: AccountService,
    private readonly dataDir: string,
  ) {}

  private get path(): string {
    return join(this.dataDir, "catalog.json")
  }

  async load(): Promise<void> {
    await ensureDir(this.dataDir)
    const saved = await readJsonFile<CatalogSnapshot>(this.path)
    if (saved === undefined || !Array.isArray(saved.models)) return
    this.snapshot = {
      fetchedAt: saved.fetchedAt,
      source: saved.models.length === 0 ? "empty" : "saved",
      error: saved.error ?? "",
      models: saved.models,
    }
  }

  get current(): CatalogSnapshot {
    return this.snapshot
  }

  get models(): ModelInfo[] {
    return this.snapshot.models
  }

  visibleModels(): ModelInfo[] {
    const hidden = new Set(this.store.hiddenModels)
    return this.snapshot.models.filter((model) => !hidden.has(model.slug))
  }

  hidden(): string[] {
    return [...this.store.hiddenModels]
  }

  /** Resolve a client-supplied name through alias, slug, display name and directory id. */
  resolve(name: string): ModelInfo | undefined {
    const key = normalize(name)
    if (key === "") return undefined
    const aliases = this.store.aliases
    const aliasTarget = Object.entries(aliases).find(([alias]) => normalize(alias) === key)?.[1]
    const target = aliasTarget === undefined ? key : normalize(aliasTarget)
    return this.snapshot.models.find(
      (model) =>
        normalize(model.slug) === target || normalize(model.name) === target || normalize(model.directoryId) === target,
    )
  }

  /** All names a model answers to, used by the gateway to resolve aliases. */
  aliasesFor(slug: string): string[] {
    return Object.entries(this.store.aliases)
      .filter(([, target]) => normalize(target) === normalize(slug))
      .map(([alias]) => alias)
  }

  probeSummary(slug: string): ProbeSummary {
    const results = this.store.probesFor(slug).map((record) => ({
      accountId: record.accountId,
      effort: record.effort,
      state: record.state,
      validation: record.validation,
      reason: record.reason,
      testedAt: record.testedAt,
      expiresAt: record.expiresAt,
    }))
    return { slug, results }
  }

  private async fetchAccount(account: StoredAccount): Promise<{
    models: ModelInfo[]
    configs: ModelConfig[]
    errors: string[]
  }> {
    const errors: string[] = []
    const session = this.accounts.sessionFor(account)
    let models: ModelInfo[] = []
    let configs: ModelConfig[] = []
    if (session.modelBearerToken !== "") {
      try {
        const catalog = await this.client.fetchCatalog(session.modelBearerToken)
        models = catalog.map(fromCatalogModel).filter((model): model is ModelInfo => model !== undefined)
      } catch (error: unknown) {
        errors.push(
          `catalog[${account.name}]: ${truncate(error instanceof Error ? error.message : String(error), 200)}`,
        )
      }
    }
    if (session.token !== "" || session.ssoSessionId !== "") {
      try {
        const result = await this.client.fetchModelConfigs(session)
        configs = result.configs
        this.accounts.rememberConfigs(account.id, result.configs)
      } catch (error: unknown) {
        errors.push(
          `configs[${account.name}]: ${truncate(error instanceof Error ? error.message : String(error), 200)}`,
        )
      }
    }
    return { models, configs, errors }
  }

  refresh(): Promise<CatalogSnapshot> {
    if (this.refreshing !== undefined) return this.refreshing
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  private async doRefresh(): Promise<CatalogSnapshot> {
    const accounts = this.store.accounts.filter((account) => account.enabled)
    if (accounts.length === 0) {
      this.snapshot = { fetchedAt: Date.now(), source: "empty", error: "没有可用账号", models: [] }
      await this.persist()
      return this.snapshot
    }

    const results = await Promise.all(
      accounts.map(async (account) => ({ account, ...(await this.fetchAccount(account)) })),
    )
    const errors = results.flatMap((result) => result.errors)
    const configs = results.flatMap((result) => result.configs)

    const bySlug = new Map<string, ModelInfo>()
    for (const result of results) {
      for (const model of result.models) {
        const existing = bySlug.get(normalize(model.slug))
        if (existing === undefined) {
          bySlug.set(normalize(model.slug), model)
        } else {
          existing.source = "merged"
          if (existing.contextWindow === 0) existing.contextWindow = model.contextWindow
          if (existing.maxOutputTokens === 0) existing.maxOutputTokens = model.maxOutputTokens
          if (existing.reasoningEfforts.length === 0) existing.reasoningEfforts = model.reasoningEfforts
        }
      }
    }

    // Per-account availability from bot/models/configs. Each config answers to
    // its slug, display name and directory id.
    const availability = new Map<string, Set<string>>()
    for (const result of results) {
      const account = result.account
      for (const config of result.configs) {
        for (const key of [config.model, config.id, config.name]) {
          const normalized = normalize(key)
          if (normalized === "") continue
          const set = availability.get(normalized) ?? new Set<string>()
          set.add(account.id)
          availability.set(normalized, set)
        }
        const model = fromConfig(config)
        if (model === undefined) continue
        const key = normalize(model.slug)
        if (!bySlug.has(key)) bySlug.set(key, model)
      }
    }

    const extraSlugs = new Set<string>()
    for (const extra of EXTRA_CATALOG) {
      const key = normalize(extra.slug)
      extraSlugs.add(key)
      if (bySlug.has(key)) continue
      const model = fromCatalogModel(extra)
      if (model === undefined) continue
      bySlug.set(key, model)
    }

    for (const model of bySlug.values()) {
      const ids = new Set<string>()
      for (const key of [model.slug, model.name, model.directoryId]) {
        const set = availability.get(normalize(key))
        if (set !== undefined) for (const id of set) ids.add(id)
      }
      model.availableAccountIds = [...ids]
      // 补位模型即使 configs 没有提到也保持可用（桌面端同样直接暴露它）。
      if (ids.size === 0 && extraSlugs.has(normalize(model.slug))) {
        model.available = true
      } else {
        model.available = configs.length === 0 ? true : ids.size > 0
      }
    }

    const models = [...bySlug.values()].sort((left, right) => {
      if (left.available !== right.available) return left.available ? -1 : 1
      if (left.priority !== right.priority) return right.priority - left.priority
      return left.name.localeCompare(right.name)
    })

    if (models.length === 0) {
      if (this.snapshot.models.length > 0) {
        this.snapshot = { ...this.snapshot, error: errors.join("; ") || "目录为空" }
      } else {
        this.snapshot = { fetchedAt: Date.now(), source: "empty", error: errors.join("; ") || "目录为空", models: [] }
      }
    } else {
      this.snapshot = {
        fetchedAt: Date.now(),
        source: "live",
        error: errors.join("; "),
        models,
      }
    }
    if (errors.length > 0) this.log.warn("catalog refresh partially failed", { errors: errors.length })
    await this.persist()
    return this.snapshot
  }

  private async persist(): Promise<void> {
    try {
      await ensureDir(this.dataDir)
      await writeFileAtomic(this.path, `${JSON.stringify(this.snapshot, null, 2)}\n`)
    } catch (error: unknown) {
      this.log.warn("could not persist catalog snapshot", error)
    }
  }
}
