/**
 * Meoo 模型目录：内置模型 + 上游目录并集、5 分钟缓存、失败保留上次成功目录、
 * 别名解析与隐藏过滤。
 *
 * 上游 `GET {aiBase}/models`（Bearer 项目 AK）兼容两种响应：
 * - Meoo 原生 `{ models: [id] | [entry], defaultModel }`
 * - OpenAI `{ data: [{ id, ... }] }`
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import { BUILTIN_MODELS, DEFAULT_ALIASES, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, asRecord } from "./protocol.ts"

export const CATALOG_TTL_MS = 5 * 60_000
export const CATALOG_FAILURE_BACKOFF_MS = 30_000
const CATALOG_TIMEOUT_MS = 15_000

export interface CatalogEntry {
  id: string
  object: "model"
  created: number
  ownedBy: string
  contextWindow: number
  maxTokens: number
  vision: boolean
  reasoning: boolean
  toolCall: boolean
}

export interface CatalogSnapshot {
  data: CatalogEntry[]
  source: "builtin" | "upstream"
  updatedAt: number
  stale: boolean
  error: string
  defaultModel: string
}

function entryOf(id: string, partial: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    id,
    object: "model",
    created: partial.created ?? 0,
    ownedBy: partial.ownedBy ?? "meoo",
    contextWindow: partial.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: partial.maxTokens ?? DEFAULT_MAX_TOKENS,
    vision: partial.vision ?? false,
    reasoning: partial.reasoning ?? false,
    toolCall: partial.toolCall ?? true,
  }
}

/** 内置目录（上游同步成功前或从未成功时的回退）。 */
export function builtinSnapshot(): CatalogSnapshot {
  return {
    data: BUILTIN_MODELS.map((id) => entryOf(id)),
    source: "builtin",
    updatedAt: 0,
    stale: true,
    error: "",
    defaultModel: BUILTIN_MODELS[0],
  }
}

function positiveNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value)
  return undefined
}

function entryFromUpstream(raw: any): CatalogEntry | null {
  const id = typeof raw === "string" ? raw.trim() : typeof raw?.id === "string" ? raw.id.trim() : ""
  if (id === "" || id.length > 256) return null
  const obj = asRecord(raw)
  const contextWindow =
    positiveNumber(obj.context_window) ??
    positiveNumber(obj.context_length) ??
    positiveNumber(obj.max_context_tokens) ??
    positiveNumber(obj.contextWindow)
  const maxTokens =
    positiveNumber(obj.max_tokens) ?? positiveNumber(obj.max_output_tokens) ?? positiveNumber(obj.maxTokens)
  const caps = asRecord(obj.capabilities)
  return entryOf(id, {
    created: typeof obj.created === "number" && Number.isFinite(obj.created) ? Math.floor(obj.created) : 0,
    ownedBy: typeof obj.owned_by === "string" && obj.owned_by !== "" ? obj.owned_by : "meoo",
    contextWindow,
    maxTokens,
    vision: obj.vision === true || caps.vision === true,
    reasoning: obj.reasoning === true || caps.reasoning === true,
    toolCall: obj.tool_call === true || obj.toolCall === true || caps.tool_call === true || caps.tools === true,
  })
}

/** 解析上游模型目录；返回 null 表示格式不合法（整次刷新失败）。 */
export function parseUpstreamCatalog(payload: any): { entries: CatalogEntry[]; defaultModel: string } | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null
  if (payload.error !== undefined && payload.error !== null) return null
  if (payload.success === false) return null
  const list: any[] | null = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.models)
      ? payload.models
      : null
  if (list === null) return null
  const entries: CatalogEntry[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    const entry = entryFromUpstream(raw)
    if (entry === null) return null
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  let defaultModel = ""
  if (typeof payload.defaultModel === "string" && seen.has(payload.defaultModel)) {
    defaultModel = payload.defaultModel
  }
  return { entries, defaultModel }
}

/**
 * 与内置目录取并集：内置模型始终在前（保留默认能力），上游条目可覆盖内置字段，
 * 上游新增模型追加在后。
 */
export function mergeCatalog(
  upstream: readonly CatalogEntry[],
  builtin: readonly CatalogEntry[] = builtinSnapshot().data,
): CatalogEntry[] {
  const upstreamById = new Map(upstream.map((entry) => [entry.id, entry]))
  const out: CatalogEntry[] = []
  const seen = new Set<string>()
  for (const base of builtin) {
    const over = upstreamById.get(base.id)
    const merged: CatalogEntry = over
      ? {
          ...base,
          ...over,
          contextWindow: over.contextWindow > 0 ? over.contextWindow : base.contextWindow,
          maxTokens: over.maxTokens > 0 ? over.maxTokens : base.maxTokens,
        }
      : { ...base }
    out.push(merged)
    seen.add(base.id)
  }
  for (const entry of upstream) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push({ ...entry })
  }
  return out
}

export async function fetchUpstreamModels(
  aiBase: string,
  projectAK: string,
  signal?: AbortSignal,
): Promise<{ entries: CatalogEntry[]; defaultModel: string }> {
  if (projectAK === "") throw new Error("没有可用的项目 AK")
  let response: Response
  try {
    response = await fetchWithTimeout(
      `${aiBase.replace(/\/+$/, "")}/models`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${projectAK}`, accept: "application/json" },
        signal,
        redirect: "error",
      },
      CATALOG_TIMEOUT_MS,
    )
  } catch {
    throw new Error("上游模型目录请求失败")
  }
  if (response.status !== 200) throw new Error(`上游模型目录 HTTP ${response.status}`)
  const raw = await response.text().catch(() => "")
  if (raw.length > 1024 * 1024) throw new Error("上游模型目录超出大小限制")
  let payload: any = null
  try {
    payload = JSON.parse(raw)
  } catch {
    throw new Error("上游模型目录不是合法 JSON")
  }
  const parsed = parseUpstreamCatalog(payload)
  if (parsed === null) throw new Error("上游模型目录响应格式无效")
  return parsed
}

/** 别名解析：先用户自定义，后默认别名，均为小写键匹配。 */
export function resolveAlias(name: string, aliases: Record<string, string>): string {
  const key = name.trim().toLowerCase()
  if (key === "") return name.trim()
  if (Object.prototype.hasOwnProperty.call(aliases, key)) return aliases[key]
  if (Object.prototype.hasOwnProperty.call(DEFAULT_ALIASES, key)) return DEFAULT_ALIASES[key]
  return name.trim()
}

/** 有效别名表：默认别名 + 用户覆盖。 */
export function effectiveAliases(aliases: Record<string, string>): Record<string, string> {
  return { ...DEFAULT_ALIASES, ...aliases }
}

/**
 * 目录缓存：按需要合并刷新，失败保留上次成功目录并退避 30 秒。
 */
export class CatalogCache {
  private snapshot: CatalogSnapshot = builtinSnapshot()
  private updatedAt = 0
  private retryAfter = 0
  private inflight: Promise<void> | undefined

  current(): CatalogSnapshot {
    const stale =
      this.snapshot.source !== "upstream" ||
      this.snapshot.updatedAt === 0 ||
      Date.now() >= this.updatedAt + CATALOG_TTL_MS ||
      this.snapshot.error !== ""
    return { ...this.snapshot, data: this.snapshot.data.map((entry) => ({ ...entry })), stale }
  }

  /** 用内置目录重置（无账号时）。 */
  reset(): void {
    this.snapshot = builtinSnapshot()
    this.updatedAt = 0
    this.retryAfter = 0
  }

  /**
   * 刷目录：`credentials` 依次尝试，成功第一个即用。
   * - 成功：全量替换为内置 + 上游并集，source=upstream。
   * - 失败：保留上次成功目录并记录 error，退避 30 秒。
   */
  async refresh(
    credentials: readonly string[],
    fetcher: (projectAK: string) => Promise<{ entries: CatalogEntry[]; defaultModel: string }>,
    force = false,
  ): Promise<CatalogSnapshot> {
    const now = Date.now()
    const fresh =
      this.snapshot.source === "upstream" &&
      this.snapshot.error === "" &&
      this.updatedAt > 0 &&
      now < this.updatedAt + CATALOG_TTL_MS
    if (!force && (fresh || now < this.retryAfter)) return this.current()
    if (this.inflight !== undefined) {
      await this.inflight.catch(() => undefined)
      return this.current()
    }
    const task = (async () => {
      let lastError: unknown = new Error("没有可用的项目 AK 用于刷新模型目录")
      let success: { entries: CatalogEntry[]; defaultModel: string } | null = null
      for (const projectAK of credentials) {
        if (typeof projectAK !== "string" || projectAK === "") continue
        try {
          success = await fetcher(projectAK)
          break
        } catch (error) {
          lastError = error
        }
      }
      if (success !== null) {
        this.snapshot = {
          data: mergeCatalog(success.entries),
          source: "upstream",
          updatedAt: Date.now(),
          stale: false,
          error: "",
          defaultModel: success.defaultModel,
        }
        this.updatedAt = Date.now()
        this.retryAfter = 0
      } else {
        this.snapshot = { ...this.snapshot, error: lastError instanceof Error ? lastError.message : String(lastError) }
        this.retryAfter = Date.now() + CATALOG_FAILURE_BACKOFF_MS
      }
    })()
    this.inflight = task
    try {
      await task
    } finally {
      if (this.inflight === task) this.inflight = undefined
    }
    return this.current()
  }
}
