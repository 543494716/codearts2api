/** 百度搭子（Dumate）平行渠道的共享常量（服务端与前端共用）。 */

export const APP_NAME = "Dumate2API"
export const APP_VERSION = "0.1.0"

/** 渠道前缀：`/v1/chat/completions` 的 model 以此开头时由本模块处理。 */
export const DUMATE_PREFIX = "dumate/"

/** 网页站（签 token、查积分、签到的入口）。 */
export const DUMATE_WEB_BASE = "https://www.dumate.cn"

/**
 * 网页接口的容灾域。
 *
 * `www.dumate.cn` 对 `activity/growth-plan/*`（任务、抽奖）会固定回**网关层裸 403**
 * （`{"error":"forbidden"}`，没有业务 code/message），对 `points/quota_overview`
 * 还会回 `200 + content-length:0`；同一份 Cookie 换 `dumate.baidu.com` 就正常。
 * 两个域是同一套接口的两条入口，只在本 base 也属于生产域时才追加 —— 自建/测试
 * 环境不能把 Cookie 重放到生产域。
 */
export const DUMATE_WEB_FALLBACK = "https://dumate.baidu.com"

/** 视为「生产域」的 host：只有它们才允许回落到 `DUMATE_WEB_FALLBACK`。 */
export const DUMATE_PROD_WEB_HOSTS = ["www.dumate.cn", "dumate.cn"] as const

/**
 * 网页端请求必须带 `X-Dumate-Client-Type: web`。
 *
 * 上游把它当「来源是网页/内嵌 H5」的判据，缺了就回 `403 {"error":"forbidden"}`
 * —— 报错文案看着像 Cookie 失效，实际只是少了一个头。
 */
export const DUMATE_WEB_CLIENT_TYPE = "web"

/**
 * 签 token 的候选域，按顺序容灾。
 *
 * 两个域是**同一签发服务**的两条入口，token 与域无关（同一份 Cookie 拿到的
 * token 与 `expired_at` 完全相同），所以只是容灾，不改变凭证语义。
 */
export const DUMATE_TOKEN_HOSTS = ["https://www.dumate.cn", "https://console.bce.baidu.com"] as const

/** 用 Cookie 换 bearer token 的端点（拼在候选域之后）。 */
export const DUMATE_TOKEN_PATH = "/api/dumate/app/token/get"

/** 云端模型网关：OpenAI 兼容，`/gateway/apis/v1` + `/chat/completions`。 */
export const DUMATE_GATEWAY_BASE = "https://dumate-svc.baidu.com"
export const DUMATE_GATEWAY_PREFIX = "/gateway/apis/v1"

export const DUMATE_REFERER = `${DUMATE_WEB_BASE}/`

/**
 * 浏览器登录入口：百度统一登录页（SSO），不是 dumate.cn 首页。
 *
 * 直接打开 `www.dumate.cn` 只会渲染产品首页，登录按钮会跳到这个 SSO 域；
 * 而且登录态 Cookie（`BDUSS`）落在 `.baidu.com` 域，只有从这里进来才拿得到。
 */
export const DUMATE_LOGIN_URL = `https://login.bce.baidu.com/?redirect=${encodeURIComponent("https://console.bce.baidu.com/")}`

/**
 * 登录成功后必须真正落到这两个地址各一次。
 *
 * `bce-long-term-sessionid` 是**访问 console 域时由服务端种下**的会话 Cookie，
 * 只完成 passport 登录不会产生它，而调 `/api/dumate/*` 缺它一律 401。
 */
export const DUMATE_SETTLE_URLS = [
  "https://console.bce.baidu.com/",
  "https://console.bce.baidu.com/ai/#/app/dumate/overview",
] as const

/** 控制台会话 Cookie：没有它，`token/get` 必然 401。 */
export const DUMATE_SESSION_COOKIE = "bce-long-term-sessionid"

/** 网页端真实 UA。上游按 UA 判断「是不是浏览器」，改这里要跟着上游版本走。 */
export const DUMATE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36"

/** 与桌面客户端一致的两枚来源标记头（缺了网关会拒）。 */
export const DUMATE_CLIENT_TYPE = "web"
export const DUMATE_ACCOUNT_ID_HEADER = "global"

/**
 * 上行携带的鉴权 Cookie 白名单。
 *
 * 前 8 项是百度账号体系（passport）的登录态；最后两项是 **BCE console 域的会话**，
 * 由访问 console 服务时种下 —— 调 `/api/dumate/*` 缺了它一律 401，所以必须一起带上。
 * 其余域（统计、埋点、风控）的 Cookie 不参与鉴权，带上只会把 Cookie 头撑大。
 */
export const DUMATE_COOKIE_KEYS = [
  "BDUSS",
  "BDUSS_BFESS",
  "STOKEN",
  "STOKEN_BFESS",
  "PTOKEN",
  "PTOKEN_BFESS",
  "BAIDUID",
  "BAIDUID_BFESS",
  DUMATE_SESSION_COOKIE,
  `${DUMATE_SESSION_COOKIE}_BFESS`,
] as const

/** 签到与积分端点（拼在网页站之后，直接带 Cookie，不需要 token）。 */
export const DUMATE_ENDPOINTS = {
  loginBonus: "/api/dumate/points/loginBonus",
  loginBonusInfo: "/api/dumate/points/loginBonusInfo",
  /**
   * 积分总览。
   *
   * `clientType` 与 `timezone` 是网页端固定带的参数：少了它们，`www.dumate.cn`
   * 会回 `200 + content-length:0`（空体），界面上就成了「查不到积分」。
   */
  quotaOverview: "/api/dumate/points/quota_overview?clientType=desktop&timezone=Asia%2FShanghai",
  tasks: "/api/dumate/activity/growth-plan/tasks",
  taskComplete: "/api/dumate/activity/growth-plan/task/complete",
} as const

/** 一个模型的静态能力描述（`limit` 与能力位抄自上游目录快照）。 */
export interface DumateModelSeed {
  id: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
  supportsVideo?: boolean
  supportsToolCall: boolean
  efforts: string[]
}

/**
 * 上游模型目录（静态快照，2026-12-07 抄录）。
 *
 * 顺序即 `/v1/models` 的展示顺序，把常用模型放前面。
 */
export const DUMATE_MODELS: DumateModelSeed[] = [
  {
    id: "model-text",
    name: "搭子默认（model-text）",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "dm-auto-model/text.L1",
    name: "自动路由 L1",
    contextWindow: 1_048_576,
    maxOutputTokens: 1_048_576,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: ["low", "medium", "high"],
  },
  {
    id: "dm-auto-model/text.L2",
    name: "自动路由 L2",
    contextWindow: 983_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "dm-auto-model/text.L0",
    name: "自动路由 L0",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "dm-auto-model/mm.L2",
    name: "自动多模态 L2",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "dm-auto-model/mm.L1",
    name: "自动多模态 L1",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "dm-auto-model/mm.L0",
    name: "自动多模态 L0",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "deepseek-v41-flash",
    name: "DeepSeek v4.1 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek v4 Pro",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "deepseek-v4-flash-0731",
    name: "DeepSeek v4 Flash 0731",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "ernie-v55-flash-preview",
    name: "ERNIE v5.5 Flash",
    contextWindow: 1_024_000,
    maxOutputTokens: 1_024_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: ["low", "medium", "high"],
  },
  {
    id: "ernie-4.5-turbo-vl-32k",
    name: "ERNIE 4.5 Turbo VL",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "glm-54",
    name: "GLM 5.4",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: ["low", "medium", "high"],
  },
  {
    id: "glm-53",
    name: "GLM 5.3",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: ["low", "medium", "high"],
  },
  {
    id: "glm-53-flash",
    name: "GLM 5.3 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: ["low", "medium", "high"],
  },
  {
    id: "kimi-k31",
    name: "Kimi K3.1",
    contextWindow: 1_048_576,
    maxOutputTokens: 1_048_576,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: ["low", "medium", "high"],
  },
  {
    id: "kimi-k3",
    name: "Kimi K3",
    contextWindow: 1_048_576,
    maxOutputTokens: 1_048_576,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "qwen4-max",
    name: "Qwen 4 Max",
    contextWindow: 983_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "qwen3.8-max",
    name: "Qwen 3.8 Max",
    contextWindow: 983_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "qwen38-flash",
    name: "Qwen 3.8 Flash",
    contextWindow: 983_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "qwen3.5-397b-a17b",
    name: "Qwen 3.5 397B",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "qwen3.5-35b-a3b",
    name: "Qwen 3.5 35B A3B",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "qwen3.5-27b",
    name: "Qwen 3.5 27B",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "qwen2.5-vl-32b-instruct",
    name: "Qwen 2.5 VL 32B",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "minimax-m4",
    name: "MiniMax M4",
    contextWindow: 1_000_000,
    maxOutputTokens: 256_000,
    supportsImages: true,
    supportsVideo: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "doubao-seed-2-1-lite",
    name: "豆包 Seed 2.1 Lite",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "doubao-seed-2-0-pro",
    name: "豆包 Seed 2.0 Pro",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsImages: false,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "gpt-6-2-astra",
    name: "GPT 6.2 Astra",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "gpt-6-1-sol",
    name: "GPT 6.1 Sol",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "gpt-6-astra",
    name: "GPT 6 Astra",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "gpt-6-sol",
    name: "GPT 6 Sol",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "gpt-5-6-terra",
    name: "GPT 5.6 Terra",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
  {
    id: "gpt-5-6-sol",
    name: "GPT 5.6 Sol",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsToolCall: true,
    efforts: [],
  },
]

/** 未指定模型时的兜底。 */
export const DUMATE_DEFAULT_MODEL = "model-text"

/** 探活用模型（上游确认可用，且最便宜）。 */
export const DUMATE_PROBE_MODEL = "model-text"

/** token 提前刷新的提前量：到期前 5 分钟就换，避免临界失效。 */
export const DUMATE_TOKEN_REFRESH_AHEAD_MS = 5 * 60_000

/** token 有效期解析失败时的兜底（宁可早刷不要晚刷）。 */
export const DUMATE_TOKEN_FALLBACK_TTL_MS = 50 * 60_000

/** 状态文档版本。 */
export const SCHEMA_VERSION = 1

export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 300
/** 与其它渠道统一：100 分钟一轮保活。 */
export const DEFAULT_KEEPALIVE_MINUTES = 100
export const DEFAULT_CHECKIN_HOUR = 9
export const REQUEST_BODY_LIMIT_MB = 32

/** 备份子结构标识（与上游「备份与恢复」并列，互不干扰）。 */
export const DUMATE_BACKUP_FORMAT = "dumate/accounts"
export const DUMATE_BACKUP_VERSION = 1
