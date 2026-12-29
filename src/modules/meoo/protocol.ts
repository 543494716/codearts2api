/**
 * Meoo 平行渠道协议层：常量、类型、内置模型/别名、脱敏与业务错误解析。
 *
 * 上游契约参考 `meoo2api`：
 * - 设备码：POST {apiBase}/api/v1/cli/auth/session → GET .../session/{sid}
 * - 身份：Cookie → GET {apiBase}/api/v1/user/me；个人 AK → GET {apiBase}/open/v1/cli-compat/account/identity
 * - 个人 AK：POST {apiBase}/api/v1/user/api-keys（Cookie + Referer）
 * - 积分：GET {apiBase}/open/v1/cli-compat/account/points
 * - 项目：POST {apiBase}/open/v1/cli-compat/projects（个人 AK + X-Meoo-Client: cli）
 * - 签到：GET {apiBase}/api/mc/entitlement/init（Cookie + 网页 Referer/UA）
 * - 对话：POST {aiBase}/chat/completions（项目 AK）
 */

export const MEOO_SLUG = "meoo"
export const MEOO_PREFIX = "meoo"
export const MEOO_DISPLAY_NAME = "Meoo"

export const DEFAULT_API_BASE = "https://meoo.com"
export const DEFAULT_AI_BASE = "https://api.meoo.host/meoo-ai/compatible-mode/v1"

export const MEOO_LOGIN_PAGE = "https://meoo.com/cli/login?session_id="
export const MEOO_WEB_URL = "https://meoo.com/"
export const MEOO_WEB_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36"

/** 创建个人 AK 时申请的 13 个 scopes（与参考实现一致）。 */
export const MEOO_SCOPES = [
  "cli.compat",
  "project.read",
  "project.write",
  "cloud.read",
  "cloud.write",
  "cloud.credentials.read",
  "cloud.database.read",
  "cloud.function.read",
  "credit.read",
  "entitlement.read",
  "user.read",
  "release.read",
  "source.read",
] as const

export const MEOO_PERSONAL_AK_PREFIX = "meoo_ak_"
export const MEOO_PROJECT_AK_PREFIX = "meoo_project_"

export interface MeooCreds {
  cookie: string
  personalAK: string
  projectAK: string
  projectId: string
  userId: string
  username: string
  displayName: string
}

export interface MeooSettings {
  rotate: boolean
  autoCheckin: boolean
  checkinHour: number
  keepaliveEnabled: boolean
  keepaliveRefreshSec: number
  selectedAccountId: string
  requestTimeoutSeconds: number
  defaultMaxTokens: number
  cooldownSec: number
  hardCooldownSec: number
  aliases: Record<string, string>
}

export const DEFAULT_SETTINGS: MeooSettings = {
  rotate: false,
  autoCheckin: true,
  checkinHour: 9,
  keepaliveEnabled: false,
  keepaliveRefreshSec: 1800,
  selectedAccountId: "",
  requestTimeoutSeconds: 180,
  defaultMaxTokens: 0,
  cooldownSec: 60,
  hardCooldownSec: 900,
  aliases: {},
}

export function emptyCreds(partial: Partial<MeooCreds> = {}): MeooCreds {
  return {
    cookie: str(partial.cookie),
    personalAK: str(partial.personalAK),
    projectAK: str(partial.projectAK),
    projectId: str(partial.projectId),
    userId: str(partial.userId),
    username: str(partial.username),
    displayName: str(partial.displayName),
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/** 内置模型（上游同步失败时的回退目录）。 */
export const BUILTIN_MODELS = [
  "qwen3.8-flash",
  "qwen3.8-max",
  "qwen3.7-max",
  "qwen3.7-plus",
  "deepseek-v4.1-flash-1017",
  "deepseek-v4-pro-0813",
  "deepseek-v4-flash-0731",
  "glm-5.2-fast-preview",
  "glm-5.2",
] as const

/** 默认别名（与 meoo2api 的 DefaultAliases 一致；可按设置覆盖）。 */
export const DEFAULT_ALIASES: Record<string, string> = {
  "deepseek v4.1 flash": "deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash": "deepseek-v4.1-flash-1017",
  "deepseek-v4-1-flash": "deepseek-v4.1-flash-1017",
  "deepseek-flash": "deepseek-v4.1-flash-1017",
  "deepseek v4 flash": "deepseek-v4-flash-0731",
  "deepseek-v4-flash": "deepseek-v4-flash-0731",
  "deepseek v4 pro": "deepseek-v4-pro-0813",
  "deepseek-v4-pro": "deepseek-v4-pro-0813",
  qwen: "qwen3.8-flash",
  "qwen-max": "qwen3.8-max",
  glm: "glm-5.2",
}

export const DEFAULT_CONTEXT_WINDOW = 128000
export const DEFAULT_MAX_TOKENS = 128000

/** 上游返回的业务拒绝（HTTP 200 也可能带 success=false）。 */
export class MeooBusinessError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, code = "", status = 200) {
    super(message || code || "上游操作未成功")
    this.name = "MeooBusinessError"
    this.code = code
    this.status = status
  }
}

/** 确定性凭据拒绝（仅 401/403 或身份不一致时构造）。 */
export class MeooCredentialError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "MeooCredentialError"
    this.status = status
  }
}

/** 读取上游响应体中的 `error.errCode / error.message`。 */
export function parseBusinessError(payload: any): { code: string; message: string } | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null
  if (payload.success !== false) return null
  const err = payload.error && typeof payload.error === "object" ? payload.error : {}
  const code = typeof err.errCode === "string" ? err.errCode : typeof payload.errCode === "string" ? payload.errCode : ""
  const message =
    typeof err.message === "string"
      ? err.message
      : typeof payload.message === "string"
        ? payload.message
        : ""
  return { code, message }
}

/** 从任意对象里收集可脱敏的凭据：个人 AK、项目 AK。 */
export function secretsOf(creds: Partial<MeooCreds> | undefined): string[] {
  if (!creds) return []
  const out: string[] = []
  for (const value of [creds.personalAK, creds.projectAK]) {
    if (typeof value === "string" && value.length >= 8) out.push(value)
  }
  return out
}

/** 脱敏文本中的凭据（个人/项目 AK + Cookie 片段）。 */
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = String(text ?? "")
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join("[redacted]")
  }
  out = out.replace(/meoo_(?:project_)?[A-Za-z0-9_\-]{6,}/g, "[redacted]")
  // 任意形如 Cookie 头的长串也一并抹掉，避免上游回显。
  out = out.replace(/((?:cookie|set-cookie)\s*[:=]\s*)[^\r\n;]{8,}/gi, "$1[redacted]")
  return out
}

/** 解析并校验请求超时（秒）。 */
export function clampTimeoutSeconds(value: unknown, fallback = DEFAULT_SETTINGS.requestTimeoutSeconds): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(900, Math.max(5, Math.floor(n)))
}

export function asRecord(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : {}
}
