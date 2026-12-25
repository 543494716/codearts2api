import { join } from "node:path"
import { LINGXI_PREFIX } from "../shared/constants.ts"
import type { CatalogSnapshot, ModelInfo } from "../shared/types.ts"
import { ensureDir, readJsonFile, writeFileAtomic } from "./store/atomic.ts"
import type { StateStore } from "./store/state.ts"
import type { LingxiAuth, LingxiClient } from "./upstream/client.ts"

const CATALOG_FILE = "catalog.json"

/**
 * 模型目录：从上游 `sessions/plans` 拉取并按 `<suffix>` 暴露为 `lingxi/<slug>`。
 *
 * 落盘缓存，重启后先用手上的快照，拉取失败不清空旧目录
 * （否则上游抖一下，所有模型就凭空消失）。
 */
export class CatalogService {
  private snapshot: CatalogSnapshot = { fetchedAt: 0, error: "", models: [] }
  private inflight: Promise<void> | undefined

  constructor(
    private readonly client: LingxiClient,
    private readonly store: StateStore,
    private readonly pickAuth: () => LingxiAuth | undefined,
    private readonly dataDir: string,
  ) {}

  get current(): CatalogSnapshot {
    return this.snapshot
  }

  /** 启动时读缓存文件。 */
  async load(): Promise<void> {
    await ensureDir(this.dataDir)
    const cached = await readJsonFile<CatalogSnapshot>(join(this.dataDir, CATALOG_FILE))
    if (cached !== undefined && Array.isArray(cached.models)) {
      this.snapshot = { fetchedAt: cached.fetchedAt ?? 0, error: "", models: cached.models }
    }
  }

  async refresh(): Promise<void> {
    if (this.inflight !== undefined) return this.inflight
    const task = (async (): Promise<void> => {
      const auth = this.pickAuth()
      if (auth === undefined) {
        this.snapshot = { ...this.snapshot, error: "没有可用账号，无法拉取模型目录" }
        return
      }
      try {
        const models = await this.client.models(auth, AbortSignal.timeout(20_000))
        this.snapshot = { fetchedAt: Date.now(), error: "", models }
        this.store.setScheduler({ lastCatalogAt: Date.now() })
        await writeFileAtomic(join(this.dataDir, CATALOG_FILE), `${JSON.stringify(this.snapshot, null, 2)}\n`)
      } catch (error) {
        this.snapshot = { ...this.snapshot, error: error instanceof Error ? error.message : String(error) }
      }
    })()
    this.inflight = task
    try {
      await task
    } finally {
      this.inflight = undefined
    }
  }

  /** 按需刷新：目录为空或过期才真去拉。 */
  async ensure(maxAgeMs: number): Promise<void> {
    if (this.snapshot.models.length > 0 && Date.now() - this.snapshot.fetchedAt < maxAgeMs) return
    await this.refresh()
  }

  find(slug: string): ModelInfo | undefined {
    return this.snapshot.models.find((model) => model.slug === slug)
  }

  /** 上游目录里的全部模型名（裸名、含被隐藏的项），用于请求前的模型名校验。 */
  names(): string[] {
    return this.snapshot.models.map((model) => model.slug)
  }

  /** 对外暴露的模型列表（带 `lingxi/` 前缀，已剔除隐藏项）。 */
  visible(): ModelInfo[] {
    const hidden = new Set(this.store.hiddenModels)
    return this.snapshot.models
      .filter((model) => !hidden.has(model.slug))
      .map((model) => ({ ...model, slug: `${LINGXI_PREFIX}${model.slug}` }))
  }
}
