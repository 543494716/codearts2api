import { DUMATE_DEFAULT_MODEL, DUMATE_MODELS, DUMATE_PREFIX } from "../shared/constants.ts"
import type { ModelInfo } from "../shared/types.ts"
import type { Logger } from "./logger.ts"
import type { StateStore } from "./store/state.ts"

export function slugOf(upstreamModel: string): string {
  return `${DUMATE_PREFIX}${upstreamModel}`
}

/** 去掉渠道前缀，拿上游模型名。 */
export function stripPrefix(model: string): string {
  return model.startsWith(DUMATE_PREFIX) ? model.slice(DUMATE_PREFIX.length) : model
}

/**
 * 静态模型目录。
 *
 * 上游没有可拉取的目录接口（网页端把列表写死在前端），所以这里是常量快照 +
 * 本地可见性开关，不提供「刷新目录」接口。
 */
export class CatalogService {
  constructor(
    private readonly store: StateStore,
    private readonly log: Logger,
  ) {}

  list(): ModelInfo[] {
    const hidden = new Set(this.store.hiddenModels)
    return DUMATE_MODELS.map((seed) => {
      const slug = slugOf(seed.id)
      return {
        slug,
        name: seed.name,
        contextWindow: seed.contextWindow,
        maxOutputTokens: seed.maxOutputTokens,
        efforts: seed.efforts,
        supportsImages: seed.supportsImages,
        // 上游网关是标准 OpenAI 协议，原生支持 function calling，不需要文本模拟。
        supportsToolCall: seed.supportsToolCall,
        description: seed.supportsVideo === true ? "支持图片与视频输入" : "",
        available: !hidden.has(slug),
      } satisfies ModelInfo
    })
  }

  /** 只用于 `/v1/models`：隐藏的模型不下发。 */
  visible(): ModelInfo[] {
    return this.list().filter((model) => model.available)
  }

  setVisibility(slug: string, hidden: boolean): ModelInfo | undefined {
    const target = this.list().find((model) => model.slug === slug)
    if (target === undefined) return undefined
    this.store.setModelHidden(slug, hidden)
    return { ...target, available: !hidden }
  }

  /** 客户端给的模型名 → 上游模型名；未知模型回退默认并告警。 */
  resolve(requested: string): string {
    const candidate = stripPrefix(requested.trim()).toLowerCase()
    if (candidate === "") return DUMATE_DEFAULT_MODEL
    const matched = DUMATE_MODELS.find((seed) => seed.id.toLowerCase() === candidate)
    if (matched === undefined) {
      this.log.warn("未知模型，回退默认", { requested })
      return DUMATE_DEFAULT_MODEL
    }
    return matched.id
  }
}
