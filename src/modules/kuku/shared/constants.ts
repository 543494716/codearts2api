/** 酷酷（百度 GenFlow Pro 网页版）平行渠道的共享常量（服务端与前端共用）。 */

export const APP_NAME = "Kuku2API"
export const APP_VERSION = "0.1.0"

/** 渠道前缀：`/v1/chat/completions` 的 model 以此开头时由本模块处理。 */
export const KUKU_PREFIX = "kuku/"

export const KUKU_BASE = "https://kuku.baidu.com"

/** 网页端 suite id，上游按它判定来源渠道。 */
export const KUKU_APP_ID = 123971023
export const KUKU_CHANNEL = "kuku_web_genflowpro_v1"

/** 所有请求共用的查询串（鉴权参数在本串之后追加）。 */
export const KUKU_QUERY_BASE = `clienttype=400&app_id=${KUKU_APP_ID}&web=1&channel=chunlei&version=1.4.4`

export const KUKU_REFERER = `${KUKU_BASE}/genflowpro`
export const KUKU_LOGIN_URL = KUKU_REFERER

/**
 * 网页端真实 UA。上游按 UA 判断「是不是浏览器」，改这里要跟着上游版本走。
 */
export const KUKU_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36"

/** 思考档位：3 = 上游网页端默认档。 */
export const KUKU_THINK_MODE = 3

/** 上游端点（拼在 `KUKU_BASE` 之后）。 */
export const KUKU_USERREPORT = "/api/genflowpro/common/userreport"
export const KUKU_SENDMSG = "/wenchain/genflowpro/sendmsg"
export const KUKU_ALLOCATE = "/wenchain/genflow/idallochstr"
export const KUKU_SESSIONSWITCH = "/api/genflowpro/workspace/sessionswitch"
export const KUKU_SSE = "/wenchain/genflowpro/sse/getchatcontent"
export const KUKU_FREEPOINT = "/api/genflowpro/freepoint"

/**
 * 上行只接受的鉴权 Cookie 白名单。
 *
 * 实测：把浏览器里所有域名的 Cookie 原样拼进去会被判「未登录」(`errno=-6`)，
 * 只有这 8 个（及其 `_BFESS` 变体）有效。见 `upstream/cookie.ts`。
 */
export const KUKU_COOKIE_KEYS = [
  "BDUSS",
  "BAIDUID",
  "STOKEN",
  "PTOKEN",
  "BDUSS_BFESS",
  "BAIDUID_BFESS",
  "STOKEN_BFESS",
  "PTOKEN_BFESS",
] as const

/** 上游模型目录（静态快照，2026-09-13 从 `model_list` 抄录）。 */
export const KUKU_MODEL_IDS = [
  "auto",
  "gateway-deepseek-v4.1-flash-tencent",
  "gateway-deepseek-v4-pro-tencent",
  "gateway-deepseek-v4-flash-tencent",
  "gateway-glm-5.3-flash",
  "glm-5.3",
  "gateway-glm-5.2",
  "gateway-glm-5.1-kuaishou",
  "ernie-5.1",
  "ms-kimi-k3",
  "gateway-kimi-k2.7-code-tencent",
  "gateway-kimi-k2.6",
  "ali-minimax/minimax-m3",
] as const

/** 展示名（前端表格与 `/v1/models` 的 `name` 用）。 */
export const KUKU_MODEL_LABELS: Record<string, string> = {
  auto: "自动路由",
  "gateway-deepseek-v4.1-flash-tencent": "DeepSeek v4.1 Flash",
  "gateway-deepseek-v4-pro-tencent": "DeepSeek v4 Pro",
  "gateway-deepseek-v4-flash-tencent": "DeepSeek v4 Flash",
  "gateway-glm-5.3-flash": "GLM 5.3 Flash",
  "glm-5.3": "GLM 5.3",
  "gateway-glm-5.2": "GLM 5.2",
  "gateway-glm-5.1-kuaishou": "GLM 5.1",
  "ernie-5.1": "ERNIE 5.1",
  "ms-kimi-k3": "Kimi K3",
  "gateway-kimi-k2.7-code-tencent": "Kimi K2.7 Code",
  "gateway-kimi-k2.6": "Kimi K2.6",
  "ali-minimax/minimax-m3": "MiniMax M3",
}

/** 未指定模型时的兜底。 */
export const KUKU_DEFAULT_MODEL = "auto"

/** 上游把会话建好了，但「完成一次对话」任务要一条真实用户发言才算。 */
export const KUKU_TASK_TEXT = "你好，请用一句话介绍一下你自己"

/** 任务类型 → 展示名。 */
export const KUKU_TASK_LABELS: Record<string, string> = {
  LOGIN: "每日登录",
  CHAT: "完成一次对话",
  INVITE_VISIT: "邀请访问",
  INVITE_DOWNLOAD: "邀请下载",
}

/** 签到只领这两个：其余任务需要邀请好友，无法自动完成。 */
export const KUKU_CLAIM_TASKS = ["LOGIN", "CHAT"] as const

/** 三件套（bdstoken/uinfo/uk）缓存时长。 */
export const KUKU_TOKEN_TTL_SECONDS = 600

/** 状态文档版本。 */
export const SCHEMA_VERSION = 1

export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 300
/** 三渠道统一：100 分钟一轮保活。 */
export const DEFAULT_KEEPALIVE_MINUTES = 100
export const DEFAULT_CHECKIN_HOUR = 9
export const REQUEST_BODY_LIMIT_MB = 32

/** 备份子结构标识（与上游「备份与恢复」并列，互不干扰）。 */
export const KUKU_BACKUP_FORMAT = "kuku/accounts"
export const KUKU_BACKUP_VERSION = 1
