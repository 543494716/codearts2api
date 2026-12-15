/** 灵犀平行渠道的共享常量（服务端与前端共用）。 */

export const APP_NAME = "Lingxi2API"
export const APP_VERSION = "0.1.0"

/** 渠道前缀：`/v1/chat/completions` 的 model 以此开头时由本模块处理。 */
export const LINGXI_PREFIX = "lingxi/"

/**
 * 灵犀桌面端两条部署域（客户端两个域都部署），请求按顺序回退。
 * 401/403/404 时换域重试。
 */
export const LX_BASES = ["https://lingxi.kdocs.cn", "https://lingxi.wps.cn"] as const

/** 上游端点。 */
export const LX_SESSIONS = "/api/aioffice/v1/cowork/sessions"
export const LX_RUNS = "/api/public/v1/credits/runs"
export const LX_CHAT = "/api/public/v1/agent-runtime/chat/completions"
export const LX_PLANS = "/api/aioffice/v1/sessions/plans"
export const LX_BALANCE = "/api/public/v1/credits/balance"
export const LX_TASKS = "/api/public/v1/tasks"

export const LX_CLIENT_TYPE = "lingxi_claw"
export const LX_CLIENT_LANG = "zh-CN"
export const LX_AGENT_VERSION = 2
export const LX_CONTAINER_VERSION = "1.3.36"
export const LX_APP_VERSION = "1.3.36"

/**
 * 桌面客户端真实 UA（实测在内嵌浏览器里读 navigator.userAgent）。
 * 主进程会把 Electron 默认 UA 的 "Chrome/" 段前面插入 "Lingxi Claw/<版本>"，
 * 完整形态如本常量 —— 服务端靠它判断「是不是桌面端」。
 */
export const LX_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Lingxi Claw/1.3.36 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36"

/** 签到任务 key（= 领取 daily_check_in）。 */
export const LX_CHECKIN_TASK = "daily_check_in"

/**
 * 任务中心「自动完成」支持的任务键，顺序即看板顺序。
 * 灵犀只有这 4 个任务：每日签到 + 三个一次性体验任务，没有「接受 → 进度 → 领取」的成长任务链。
 */
export const LX_TASK_KEYS = ["daily_check_in", "try_expert_mode", "try_group_chat", "use_lingxi_client"] as const

/** 任务动作的对话文案：裸词（"hi"）会被上游风控拒（AuditFailed），必须是自然语言。 */
export const LX_TASK_TEXT = "请用两三句话介绍一下你自己，包括你擅长的任务类型"

/** 群聊任务：建群 / 解散。 */
export const LX_IMCHAT_CHANNELS = "/api/imchat/v1/channels"

/** 未指定模型时的兜底。 */
export const LX_DEFAULT_MODEL = "deepseek-v4.1-flash"

/** 状态文档版本。v2 起「每日自动签到」默认开启；v3 起保活默认 100 分钟。 */
export const SCHEMA_VERSION = 3

export const DEFAULT_IDLE_TIMEOUT_SECONDS = 300
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 300
export const DEFAULT_CATALOG_REFRESH_MINUTES = 30
/** 三渠道统一 100 分钟自动保活（0 = 关闭）。 */
export const DEFAULT_KEEPALIVE_MINUTES = 100
export const DEFAULT_CHECKIN_HOUR = 9
export const REQUEST_BODY_LIMIT_MB = 32

/** 备份子结构标识（与上游「备份与恢复」并列，互不干扰）。 */
export const LINGXI_BACKUP_FORMAT = "lingxi/accounts"
export const LINGXI_BACKUP_VERSION = 1
