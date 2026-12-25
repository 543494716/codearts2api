import { KUKU_DEFAULT_MODEL, KUKU_MODEL_IDS, KUKU_MODEL_LABELS, KUKU_PREFIX } from "../shared/constants.ts"
import type { ModelInfo } from "../shared/types.ts"
import type { Logger } from "./logger.ts"
import type { StateStore } from "./store/state.ts"

/**
 * 模型元数据都是**估计值**：上游 `/v1/models` 不给 context/max_tokens，
 * 这里按网页端已知能力给保守常量，不伪造成实测数据。
 */
const CONTEXT_WINDOW = 1_000_000
const MAX_OUTPUT_TOKENS = 8192

const DESCRIPTIONS: Record<string, string> = {
  auto: "按问题自动路由到合适的底座模型",
  "gateway-deepseek-v4.1-flash-tencent": "DeepSeek v4.1 Flash，速度优先",
  "gateway-deepseek-v4-pro-tencent": "DeepSeek v4 Pro，复杂推理",
  "gateway-deepseek-v4-flash-tencent": "DeepSeek v4 Flash，均衡",
  "gateway-glm-5.3-flash": "GLM 5.3 Flash，长文本",
  "glm-5.3": "GLM 5.3 完整版",
  "gateway-glm-5.2": "GLM 5.2 上一代旗舰",
  "gateway-glm-5.1-kuaishou": "GLM 5.1，快手通道",
  "ernie-5.1": "文心 ERNIE 5.1",
  "ms-kimi-k3": "Kimi K3，长上下文",
  "gateway-kimi-k2.7-code-tencent": "Kimi K2.7 Code，代码专用",
  "gateway-kimi-k2.6": "Kimi K2.6",
  "ali-minimax/minimax-m3": "MiniMax M3",
}

export function slugOf(upstreamModel: string): string {
  return `${KUKU_PREFIX}${upstreamModel}`
}

/** 去掉渠道前缀，拿上游模型名。 */
export function stripPrefix(model: string): string {
  return model.startsWith(KUKU_PREFIX) ? model.slice(KUKU_PREFIX.length) : model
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
    return KUKU_MODEL_IDS.map((id) => {
      const slug = slugOf(id)
      return {
        slug,
        name: KUKU_MODEL_LABELS[id] ?? id,
        contextWindow: CONTEXT_WINDOW,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        efforts: [],
        supportsImages: false,
        // 上游无原生 tools，靠 prompt 协议模拟，标注为可用但能力有限。
        supportsToolCall: true,
        description: DESCRIPTIONS[id] ?? "",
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

  /** 客户端给的模型名 → 上游模型名；未知模型回退 `auto` 并告警。 */
  resolve(requested: string): string {
    const candidate = stripPrefix(requested.trim()).toLowerCase()
    if (candidate === "") return KUKU_DEFAULT_MODEL
    const matched = KUKU_MODEL_IDS.find((id) => id.toLowerCase() === candidate)
    if (matched === undefined) {
      this.log.warn("未知模型，回退 auto", { requested })
      return KUKU_DEFAULT_MODEL
    }
    return matched
  }
}
