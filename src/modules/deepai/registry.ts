/**
 * DeepAI Code 模型名注册表（纯函数、零 IO）。
 *
 * 语义对齐参考实现 `internal/registry/registry.go`：
 *  - 归一化：去空白、小写、剥离一次渠道前缀、空白转连字符；
 *  - 严格解析：精确 ID → 自定义别名 → 内置别名 → 展示名匹配，不做隐式回落；
 *  - 归属识别：`deepai/`、`deepai:` 前缀，或与目录 ID 裸名精确命中；
 *  - 近似建议：供 400 报错列出「是不是想用 xxx」。
 */
export const DEEPAI_PREFIX = "deepai"
export const DEEPAI_DEFAULT_MODEL = "glm-5.3-flash"

/** 上游模型目录条目（与 /deepai_code/models 对齐，仅列本渠道用到的字段）。 */
export interface DeepaiModel {
  id: string
  name?: string
  reasoning?: boolean
  input?: string[]
  contextWindow?: number
  maxTokens?: number
  premier?: boolean
  /** 空 = chat/completions；openai-responses = /responses。 */
  api?: string
  theosPerRequest?: string
  theosPerSecond?: Record<string, string>
}

/** 常见客户端模型名 → DeepAI 默认免费模型（用户可另配自定义别名覆盖）。 */
export const DEEPAI_BUILTIN_ALIASES: Readonly<Record<string, string>> = {
  deepai: DEEPAI_DEFAULT_MODEL,
  "deepai-code": DEEPAI_DEFAULT_MODEL,
  default: DEEPAI_DEFAULT_MODEL,
  "gpt-3.5-turbo": DEEPAI_DEFAULT_MODEL,
  "gpt-4": DEEPAI_DEFAULT_MODEL,
  "gpt-4o": DEEPAI_DEFAULT_MODEL,
  "gpt-4o-mini": DEEPAI_DEFAULT_MODEL,
  "gpt-4.1": DEEPAI_DEFAULT_MODEL,
  "claude-3-5-sonnet": DEEPAI_DEFAULT_MODEL,
  "claude-sonnet-4": DEEPAI_DEFAULT_MODEL,
  "claude-3-haiku": DEEPAI_DEFAULT_MODEL,
  "deepseek-chat": DEEPAI_DEFAULT_MODEL,
  "glm-4-flash": DEEPAI_DEFAULT_MODEL,
}

const CHANNEL_PREFIXES = ["deepai/", "deepai:", "openai/", "openai:"] as const

function stripPrefix(value: string): string {
  const lower = value.toLowerCase()
  for (const prefix of CHANNEL_PREFIXES) {
    if (lower.startsWith(prefix)) return value.slice(prefix.length).trim()
  }
  return value
}

/** 剥掉一次渠道前缀（`deepai/`、`deepai:`、`openai/`、`openai:`），保留原始大小写。 */
export function rawModel(name: string): string {
  const trimmed = String(name ?? "").trim()
  return stripPrefix(trimmed)
}

/** 归一化模型名：去空白、小写、剥离一次渠道前缀、空白转连字符。 */
export function normalizeModelName(name: string): string {
  const n = stripPrefix(String(name ?? "").trim().toLowerCase())
  return n
    .split(/\s+/)
    .filter((part) => part !== "")
    .join("-")
}

/** 渠道归属识别：`deepai/` 与 `deepai:` 前缀，或与目录 ID 裸名精确命中。 */
export function matchesDeepaiModel(model: string, catalog?: readonly DeepaiModel[]): boolean {
  const raw = String(model ?? "").trim()
  if (raw === "") return false
  const lower = raw.toLowerCase()
  if (lower.startsWith("deepai/") || lower.startsWith("deepai:")) return true
  if (!catalog || catalog.length === 0) return false
  const n = normalizeModelName(raw)
  if (n === "") return false
  return catalog.some((item) => item.id.toLowerCase() === n)
}

/** 严格解析：精确 ID → 自定义别名 → 内置别名 → 展示名匹配；不命中不做任何回落。 */
export function resolveDeepaiModel(
  catalog: readonly DeepaiModel[],
  name: string,
  aliases?: Readonly<Record<string, string>>,
): { model: DeepaiModel | undefined; matched: boolean } {
  const n = normalizeModelName(name)
  if (n === "") return { model: undefined, matched: false }
  const exact = lookupById(catalog, n)
  if (exact) return { model: exact, matched: true }
  if (aliases) {
    const target = lookupAlias(aliases, n)
    if (target) {
      const model = lookupById(catalog, target)
      if (model) return { model, matched: true }
    }
  }
  const builtin = DEEPAI_BUILTIN_ALIASES[n]
  if (builtin) {
    const model = lookupById(catalog, builtin)
    if (model) return { model, matched: true }
  }
  for (const item of catalog) {
    if (!item.name) continue
    const label = item.name.toLowerCase().replaceAll(" ", "-")
    if (n === label) return { model: item, matched: true }
  }
  return { model: undefined, matched: false }
}

/** 目录为空（从未拉到过）时的兜底条目，字段与上游实测的 glm-5.3-flash 一致。 */
export function defaultModelEntry(): DeepaiModel {
  return {
    id: DEEPAI_DEFAULT_MODEL,
    name: "GLM 5.3 Flash",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 320000,
    maxTokens: 131072,
    theosPerRequest: "0",
  }
}

/** 是否走 OpenAI Responses 端点（`/responses`）。 */
export function isResponsesModel(model: Pick<DeepaiModel, "api"> | undefined): boolean {
  return model?.api === "openai-responses"
}

/** 近似模型建议：子串命中，或忽略标点后前 4 个字符相同。 */
export function suggestDeepaiModels(catalog: readonly DeepaiModel[], name: string, max = 5): string[] {
  const n = normalizeModelName(name)
  if (n === "" || max <= 0) return []
  const key = similarityKey(n)
  const out: string[] = []
  for (const item of catalog) {
    const id = item.id.toLowerCase()
    const label = item.name ? normalizeModelName(item.name) : ""
    let near = id.includes(n) || n.includes(id) || (label !== "" && label.includes(n))
    if (!near) near = commonPrefix(key, similarityKey(item.id)) >= 4
    if (!near) continue
    out.push(item.id)
    if (out.length >= max) break
  }
  return out
}

function lookupById(catalog: readonly DeepaiModel[], id: string): DeepaiModel | undefined {
  if (id === "") return undefined
  return catalog.find((item) => item.id.toLowerCase() === id.toLowerCase())
}

function lookupAlias(aliases: Readonly<Record<string, string>>, key: string): string | undefined {
  for (const [k, v] of Object.entries(aliases)) {
    if (k.trim().toLowerCase() === key) return normalizeModelName(v)
  }
  return undefined
}

function similarityKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "")
}

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a[i] === b[i]) i += 1
  return i
}
