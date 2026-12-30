/** Shared constants used by both the gateway and the web console. */

export const APP_NAME = "AStudio2API"
export const APP_VERSION = "0.1.0"

export const DEFAULT_PORT = 8777
export const DEFAULT_HOST = "127.0.0.1"

export const UPSTREAM_BASE = "https://maas-api.cn-huabei-1.xf-yun.com/v1"
export const MODELS_BASE = "https://astronstudio-api-volces-prod.xf-yun.com/api/v1/model-manager"
/** 桌面端实际使用的模型网关（OpenAI Responses 协议，`/responses`）。 */
export const MODEL_GATEWAY_BASE = "https://astronstudio-api-volces-prod.xf-yun.com/model-gateway/v1"
/** 额度中心迁移接口：每个模型凭据首次推理前调用一次（幂等）。 */
export const BILLING_MIGRATION_URL =
  "https://astronstudio-api-volces-prod.xf-yun.com/billing-migration/api/migration/start"
export const WORKSPACE_BASE = "https://agent.xfyun.cn/xingchen-studio"
// 对齐最新桌面端（2026-12-11 实测 3.7.3；见 Johorion/magpie-astudio-full 与 magpie-providers-hub）：
// 网关按 clientVersion/studioVersion 决定下发哪些权益与模型，官方客户端身份头缺失容易被
// 判为非官方客户端（401 API_KEY_DISABLED / 风控 / 429）。
export const DEFAULT_STUDIO_VERSION = "3.7.3"
/** clientType 合法枚举为 21（非 macOS）/ 22（macOS），桌面端网关会校验。 */
export const DEFAULT_CLIENT_TYPE = "21"
export const OFFICIAL_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) AStudio/3.7.3 Chrome/140.0.0.0 Safari/537.36"

export const PANEL_COOKIE = "astudio_panel"
export const PANEL_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7
export const CSRF_HEADER = "x-astudio-csrf"

export const API_KEY_PREFIX = "sk-ast-"
export const API_KEY_PREFIX_DISPLAY_LENGTH = 14

export const REQUEST_BODY_LIMIT_MB = 32
export const CATALOG_MODEL_TOKEN_LIMIT = 16 * 1024 * 1024
export const WORKSPACE_RESPONSE_LIMIT = 4 * 1024 * 1024
export const PROBE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const PROBE_TIMEOUT_MS = 30_000
export const POINTS_CACHE_MS = 30_000
export const DEFAULT_CATALOG_REFRESH_MINUTES = 10
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 300
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 300
export const DEFAULT_MAX_CONCURRENCY = 8
export const DEFAULT_LOG_RETENTION_DAYS = 30
export const DEFAULT_LOG_MAX_ENTRIES = 5000
export const MAX_ACCOUNT_COOLDOWN_SECONDS = 300
export const FAILOVER_ATTEMPTS = 3

export const GATEWAY_REASONS = {
  noApiKey: "no_api_key_configured",
  invalidApiKey: "invalid_api_key",
  noAccount: "no_upstream_account",
  allCooling: "all_accounts_cooling",
  modelNotAllowed: "model_not_allowed",
  rateLimited: "rate_limited",
  overloaded: "gateway_overloaded",
  upstream: "upstream_error",
} as const
