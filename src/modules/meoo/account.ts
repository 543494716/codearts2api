/**
 * Meoo 上游账号业务：身份、个人 AK、积分、项目与云服务开通、项目 AK。
 *
 * 生命周期约定：
 * - Cookie 用于身份（/api/v1/user/me）、创建个人 AK、签到。
 * - 个人 AK 用于身份校验（/open/v1/cli-compat/account/identity）、积分、项目管理。
 * - 项目 AK 用于对话与模型目录。
 * - 仅 401/403（或身份不一致）视为凭据失效；超时、429、5xx、非法 JSON 不判失效。
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import {
  MEOO_PERSONAL_AK_PREFIX,
  MEOO_SCOPES,
  MeooBusinessError,
  MeooCredentialError,
  parseBusinessError,
  type MeooCreds,
} from "./protocol.ts"

export interface Identity {
  userId: string
  username: string
  name: string
}

export interface UpstreamOptions {
  apiBase: string
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number
  signal?: AbortSignal
}

const DEFAULT_TIMEOUT_MS = 20_000
const PROJECT_TIMEOUT_MS = 300_000
const CLOUD_ENV_RETRIES = 5
const CLOUD_ENV_RETRY_DELAY_MS = 2_000

function urlOf(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`
}

function timeoutOf(options: UpstreamOptions, fallback = DEFAULT_TIMEOUT_MS): number {
  const ms = options.timeoutMs
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : fallback
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { accept: "application/json", ...extra }
}

/** 发请求并解析 JSON；顶层 `success=false` 视为业务错并抛 MeooBusinessError。 */
export async function requestJson(
  options: UpstreamOptions,
  method: string,
  path: string,
  init: { body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ status: number; payload: any }> {
  const reqHeaders = headers(init.headers)
  let bodyText: string | undefined
  if (init.body !== undefined) {
    bodyText = JSON.stringify(init.body)
    reqHeaders["content-type"] = "application/json"
  }
  let response: Response
  try {
    response = await fetchWithTimeout(
      urlOf(options.apiBase, path),
      { method, headers: reqHeaders, body: bodyText, signal: options.signal, redirect: "error" },
      init.timeoutMs ?? timeoutOf(options),
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Meoo 上游请求失败：${message}`)
  }
  const text = await response.text().catch(() => "")
  let payload: any = null
  if (text !== "") {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }
  if (payload !== null && response.status !== 401 && response.status !== 403) {
    const business = parseBusinessError(payload)
    if (business !== null) {
      throw new MeooBusinessError(business.message, business.code, response.status)
    }
  }
  return { status: response.status, payload }
}

/**
 * 身份识别：优先 Cookie（/api/v1/user/me），否则个人 AK（/open/v1/cli-compat/account/identity）。
 * 401/403 抛 MeooCredentialError；其它异常（超时/429/5xx/坏 JSON）抛普通 Error。
 */
export async function identifyWithCookie(options: UpstreamOptions, cookie: string): Promise<Identity> {
  const { status, payload } = await requestJson(options, "GET", "/api/v1/user/me", {
    headers: { cookie, referer: "https://meoo.com/" },
  })
  if (status === 401 || status === 403) throw new MeooCredentialError(`身份验证失败 HTTP ${status}`, status)
  const data = payload?.data
  if (
    status !== 200 ||
    data === null ||
    typeof data !== "object" ||
    typeof data.user_id !== "string" ||
    data.user_id === ""
  ) {
    throw new Error(`识别失败 HTTP ${status}`)
  }
  return identityOf(data)
}

export async function identifyWithPersonalAK(options: UpstreamOptions, personalAK: string): Promise<Identity> {
  const { status, payload } = await requestJson(options, "GET", "/open/v1/cli-compat/account/identity", {
    headers: { authorization: `Bearer ${personalAK}`, "x-meoo-client": "cli" },
  })
  if (status === 401 || status === 403) throw new MeooCredentialError(`身份验证失败 HTTP ${status}`, status)
  const data = payload?.data
  if (
    status !== 200 ||
    data === null ||
    typeof data !== "object" ||
    typeof data.user_id !== "string" ||
    data.user_id === ""
  ) {
    throw new Error(`识别失败 HTTP ${status}`)
  }
  return identityOf(data)
}

function identityOf(data: any): Identity {
  const username = typeof data.username === "string" ? data.username.trim() : ""
  const name = typeof data.name === "string" && data.name.trim() !== "" ? data.name.trim() : username
  return { userId: String(data.user_id), username, name }
}

/** 用 Cookie 创建个人 AK（需要 Cookie 登录态）。 */
export async function createPersonalAK(options: UpstreamOptions, cookie: string): Promise<string> {
  const { status, payload } = await requestJson(options, "POST", "/api/v1/user/api-keys", {
    body: {
      name: "codearts2api-meoo",
      description: "created by codearts2api meoo channel",
      scopes: [...MEOO_SCOPES],
    },
    headers: { cookie, referer: "https://meoo.com/" },
    timeoutMs: Math.max(timeoutOf(options), 30_000),
  })
  if (status === 401 || status === 403) throw new MeooCredentialError(`创建个人 AK 失败 HTTP ${status}`, status)
  const apiKey = payload?.data?.apiKey
  if (status !== 200 || typeof apiKey !== "string" || apiKey === "") {
    throw new Error(`创建个人 AK 失败 HTTP ${status}`)
  }
  return apiKey
}

/**
 * 确保个人 AK 可用：
 * - 已有且 identity 校验通过 → 复用；
 * - 已有但 401/403（或身份不一致）→ 有 Cookie 时重建，无 Cookie 时报错；
 * - 没有 → 有 Cookie 时创建；
 * - 校验遇超时/429/5xx 等非凭据错误 → 直接抛出，不误判失效。
 */
export async function ensurePersonalAK(
  options: UpstreamOptions,
  creds: MeooCreds,
  expectedUserId = creds.userId,
): Promise<string> {
  if (creds.personalAK !== "") {
    try {
      const identity = await identifyWithPersonalAK(options, creds.personalAK)
      if (expectedUserId === "" || identity.userId === expectedUserId) return creds.personalAK
    } catch (error) {
      if (!(error instanceof MeooCredentialError)) throw error
    }
    // 明确失效或身份不一致：若没有 Cookie 无法重建。
    if (creds.cookie === "") throw new MeooCredentialError("个人 AK 已失效且没有 Cookie，无法重新创建", 401)
  } else if (creds.cookie === "") {
    throw new MeooCredentialError("缺少 Cookie 与个人 AK，无法开通账号", 401)
  }
  return createPersonalAK(options, creds.cookie)
}

/** 查询积分（个人 AK）。 */
export async function fetchPoints(options: UpstreamOptions, personalAK: string): Promise<number> {
  if (personalAK === "") throw new Error("该账号没有个人 AK")
  const { status, payload } = await requestJson(options, "GET", "/open/v1/cli-compat/account/points", {
    headers: { authorization: `Bearer ${personalAK}`, "x-meoo-client": "cli" },
  })
  const account = payload?.data?.account
  const available = account?.availableBalance
  if (status !== 200 || typeof available !== "number" || !Number.isFinite(available)) {
    throw new Error(`查询积分失败 HTTP ${status}`)
  }
  return available
}

interface ProjectListEntry {
  url_id?: string
  creator_user_id?: string
  custom_conf?: { service_access?: { enabled?: boolean; ak_status?: string } }
}

/**
 * 额度不足（QUOTA_EXCEEDED）时只读查找本人的已开通项目（一页，最多检查 10 个），
 * 不创建、不修改、不删除远端项目。
 */
async function findReusableProject(
  options: UpstreamOptions,
  personalAK: string,
  userId: string,
): Promise<{ projectId: string; projectAK: string } | null> {
  if (userId === "") return null
  let list: ProjectListEntry[] = []
  try {
    const { status, payload } = await requestJson(options, "GET", "/open/v1/cli-compat/projects?page=1&page_size=20", {
      headers: { authorization: `Bearer ${personalAK}`, "x-meoo-client": "cli" },
    })
    if (status === 200 && Array.isArray(payload?.data?.list)) list = payload.data.list as ProjectListEntry[]
  } catch {
    return null
  }
  let candidates = 0
  for (let index = 0; index < list.length && index < 20; index++) {
    if (candidates >= 10) break
    const item = list[index]
    if (item === null || typeof item !== "object") continue
    const urlId = typeof item.url_id === "string" ? item.url_id : ""
    const access = item.custom_conf?.service_access
    if (urlId === "" || item.creator_user_id !== userId || access?.enabled !== true || access?.ak_status !== "active") {
      continue
    }
    candidates++
    try {
      const { status, payload } = await requestJson(
        options,
        "GET",
        `/open/v1/cli-compat/projects/${encodeURIComponent(urlId)}/cloud/environment`,
        { headers: { authorization: `Bearer ${personalAK}`, "x-meoo-client": "cli" } },
      )
      const data = payload?.data
      if (
        status === 200 &&
        data?.enabled === true &&
        typeof data.meooProjectApiKey === "string" &&
        data.meooProjectApiKey !== ""
      ) {
        return { projectId: urlId, projectAK: data.meooProjectApiKey }
      }
    } catch {
      /* 继续查找下一个候选 */
    }
  }
  return null
}

interface ProjectProvisionResult {
  projectId: string
  projectAK: string
}

/**
 * 读取云环境项目 AK。非 200 的业务/临时错误最多重试 5 次（间隔 2s）。
 * 返回 `{ key }` 或抛出错误；`MEOO_CLOUD_DISABLED` 标记云服务未开通。
 */
async function readProjectEnvironment(
  options: UpstreamOptions,
  personalAK: string,
  projectId: string,
  signal?: AbortSignal,
): Promise<string> {
  let lastError: unknown = new Error("读取项目凭证失败")
  for (let attempt = 0; attempt <= CLOUD_ENV_RETRIES; attempt++) {
    try {
      const { status, payload } = await requestJson(
        options,
        "GET",
        `/open/v1/cli-compat/projects/${encodeURIComponent(projectId)}/cloud/environment`,
        { headers: { authorization: `Bearer ${personalAK}`, "x-meoo-client": "cli" } },
      )
      const data = payload?.data
      if (status !== 200) {
        lastError = new Error(`读取项目凭证失败 HTTP ${status}`)
      } else if (data?.enabled === false) {
        throw new MeooBusinessError("项目云服务尚未开通", "CLOUD_DISABLED", status)
      } else if (typeof data?.meooProjectApiKey === "string" && data.meooProjectApiKey !== "") {
        return data.meooProjectApiKey
      } else {
        lastError = new Error(`读取项目凭证失败 HTTP ${status}`)
      }
    } catch (error) {
      if (error instanceof MeooBusinessError) throw error
      lastError = error
    }
    if (attempt >= CLOUD_ENV_RETRIES) break
    await delay(CLOUD_ENV_RETRY_DELAY_MS, signal)
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error("请求已取消"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error("请求已取消"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    timer.unref?.()
  })
}

/**
 * 开通云服务：成功后返回空串（后续需调用 readProjectEnvironment）；
 * 额度不足时查找可复用项目并直接返回其项目 AK（同时改写 projectId）。
 */
async function provisionCloud(
  options: UpstreamOptions,
  personalAK: string,
  projectId: string,
  userId: string,
  description: string,
): Promise<{ projectId: string; projectAK: string }> {
  try {
    const { status } = await requestJson(
      options,
      "POST",
      `/open/v1/cli-compat/projects/${encodeURIComponent(projectId)}/cloud`,
      {
        body: { description },
        headers: { authorization: `Bearer ${personalAK}`, "x-meoo-client": "cli" },
        timeoutMs: timeoutOf(options, PROJECT_TIMEOUT_MS),
      },
    )
    if (status !== 200 && status !== 201 && status !== 409) {
      throw new Error(`开通云服务失败 HTTP ${status}`)
    }
    return { projectId, projectAK: "" }
  } catch (error) {
    if (error instanceof MeooBusinessError && error.code === "QUOTA_EXCEEDED") {
      const reusable = await findReusableProject(options, personalAK, userId)
      if (reusable !== null) return reusable
    }
    throw error
  }
}

export interface OnboardOptions {
  /** 项目创建后立刻回调（用于在开通云服务前持久化 projectId，失败可续接）。 */
  onProjectId?: (projectId: string) => Promise<void> | void
  signal?: AbortSignal
}

/**
 * 统一开通流程（设备码登录 / Cookie 导入共用）：
 * 1. 已有 projectId 与 projectAK → 直接复用；
 * 2. 确保个人 AK；
 * 3. 没有 projectId → 创建项目并持久化；
 * 4. 新项目：开通云服务（额度不足查找可复用项目）；
 * 5. 读取云环境项目 AK（失败重试 5 次）；已有项目读不到且云未开通时补开通。
 *
 * 返回更新后的凭据（不负责落盘，调用方负责保存）。
 */
export async function onboardProject(
  options: UpstreamOptions,
  creds: MeooCreds,
  onboard: OnboardOptions = {},
): Promise<MeooCreds> {
  const next: MeooCreds = { ...creds }
  if (next.projectId !== "" && next.projectAK !== "") return next

  next.personalAK = await ensurePersonalAK(options, next)
  const personalAK = next.personalAK
  const hdr = { authorization: `Bearer ${personalAK}`, "x-meoo-client": "cli" }

  let projectId = next.projectId
  const newProject = projectId === ""
  if (projectId === "") {
    const suffix = Math.random().toString(36).slice(2, 5)
    const name = `codearts2api-${suffix}`
    const { status, payload } = await requestJson(options, "POST", "/open/v1/cli-compat/projects", {
      body: { name, type: "create-desktop" },
      headers: hdr,
      timeoutMs: timeoutOf(options, PROJECT_TIMEOUT_MS),
    })
    const urlId = payload?.data?.url_id
    if (status !== 200 || typeof urlId !== "string" || urlId === "") {
      throw new Error(`建项目失败 HTTP ${status}`)
    }
    projectId = urlId
    next.projectId = projectId
    await onboard.onProjectId?.(projectId)
  }

  let projectAK = ""
  if (newProject) {
    const provisioned = await provisionCloud(options, personalAK, projectId, next.userId, "codearts2api cloud")
    if (provisioned.projectId !== projectId) {
      projectId = provisioned.projectId
      next.projectId = projectId
    }
    projectAK = provisioned.projectAK
  }
  if (projectAK === "") {
    try {
      projectAK = await readProjectEnvironment(options, personalAK, projectId, onboard.signal)
    } catch (error) {
      const cloudDisabled = error instanceof MeooBusinessError && error.code === "CLOUD_DISABLED"
      const envStatus = (error as { status?: number } | null)?.status
      const retryable =
        cloudDisabled ||
        error instanceof MeooBusinessError ||
        envStatus === 400 ||
        envStatus === 404 ||
        envStatus === 409
      if (newProject || !retryable) {
        throw error
      }
      const provisioned = await provisionCloud(options, personalAK, projectId, next.userId, "codearts2api cloud")
      if (provisioned.projectId !== projectId) {
        projectId = provisioned.projectId
        next.projectId = projectId
      }
      projectAK = provisioned.projectAK
      if (projectAK === "") {
        projectAK = await readProjectEnvironment(options, personalAK, projectId, onboard.signal)
      }
    }
  }
  next.projectId = projectId
  next.projectAK = projectAK
  return next
}

/** 判断字符串是否是 Meoo 个人 AK（导入时用于识别）。 */
export function looksLikePersonalAK(value: string): boolean {
  return value.trim().startsWith(MEOO_PERSONAL_AK_PREFIX)
}
