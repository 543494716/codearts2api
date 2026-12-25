/**
 * 平行渠道代理配置：读取 / 校验 / 持久化归一化 / 连接测试。
 *
 * 传输复用 `raccoon-proxy/proxy-transport.ts` 的标准库实现（HTTP/HTTPS CONNECT 与
 * SOCKS5/SOCKS5H，含可选用户名密码认证），避免额外依赖。
 */
import { fetchViaProxy, maskProxyUrl, parseProxyUrl, type ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"
import { errorMessage } from "./http.ts"

export type ProxyType = "http" | "https" | "socks5" | "socks5h"

export interface ProxyConfig {
  enabled: boolean
  type: ProxyType
  host: string
  port: number
  username: string
  password: string
}

export const DEFAULT_PROXY_CONFIG: ProxyConfig = {
  enabled: false,
  type: "http",
  host: "",
  port: 7890,
  username: "",
  password: "",
}

const PROXY_TYPES: ProxyType[] = ["http", "https", "socks5", "socks5h"]
const DEFAULT_PROXY_PORT = 7890

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** 把任意已存值安全地读成完整代理配置（不抛错，供展示与加载用）。 */
export function readProxyConfig(value: unknown): ProxyConfig {
  const raw = asRecord(value)
  const type = PROXY_TYPES.includes(raw.type as ProxyType) ? (raw.type as ProxyType) : "http"
  const parsedPort = Number(raw.port)
  return {
    enabled: raw.enabled === true,
    type,
    host: typeof raw.host === "string" ? raw.host.trim() : "",
    port: Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : DEFAULT_PROXY_PORT,
    username: typeof raw.username === "string" ? raw.username : "",
    password: typeof raw.password === "string" ? raw.password : "",
  }
}

/**
 * 合并并校验代理配置（保存与测试共用）。
 * 只覆盖传入对象里出现的字段，方便与现有配置做局部更新。
 */
export function normalizeProxyConfig(input: unknown, current: ProxyConfig = DEFAULT_PROXY_CONFIG): ProxyConfig {
  const raw = asRecord(input)
  const next: ProxyConfig = { ...current }
  if (typeof raw.enabled === "boolean") next.enabled = raw.enabled
  if (raw.type !== undefined) {
    if (!PROXY_TYPES.includes(raw.type as ProxyType)) {
      throw new Error("代理类型仅支持 http / https / socks5 / socks5h")
    }
    next.type = raw.type as ProxyType
  }
  if (raw.host !== undefined) {
    next.host = String(raw.host).trim()
  }
  if (raw.port !== undefined) {
    const port = typeof raw.port === "number" ? raw.port : Number(String(raw.port).trim())
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("代理端口需为 1–65535 之间的整数")
    }
    next.port = port
  }
  if (raw.username !== undefined) next.username = String(raw.username).trim()
  if (raw.password !== undefined) next.password = String(raw.password)

  if (next.host !== "") {
    if (next.host.includes("://") || /[\s/?#@]/.test(next.host)) {
      throw new Error("代理主机只填主机名或 IP，协议、端口请分开填写")
    }
  }
  if (next.port < 1 || next.port > 65535) {
    throw new Error("代理端口需为 1–65535 之间的整数")
  }
  if (next.enabled && next.host === "") {
    throw new Error("启用代理前请填写代理主机")
  }
  return next
}

/** 拼出带认证信息的标准代理 URL（IPv6 自动加方括号）。 */
export function proxyUrlOf(config: ProxyConfig): string {
  if (config.host === "") throw new Error("代理主机不能为空")
  const host = config.host.includes(":") && !config.host.startsWith("[") ? `[${config.host}]` : config.host
  const hasAuth = config.username !== "" || config.password !== ""
  const auth = hasAuth
    ? `${encodeURIComponent(config.username)}${config.password !== "" ? `:${encodeURIComponent(config.password)}` : ""}@`
    : ""
  return `${config.type}://${auth}${host}:${config.port}`
}

/** 解析成传输层所需的代理描述；配置不完整或非法时抛出可读错误。 */
export function parseProxyConfig(config: ProxyConfig): ParsedProxyUrl {
  return parseProxyUrl(proxyUrlOf(config))
}

/** 给 Chromium `--proxy-server` 用的地址：不带认证信息，SOCKS5H 用 socks5。 */
export function browserProxyServer(config: ProxyConfig): string {
  if (config.host === "") return ""
  const protocol = config.type === "socks5h" ? "socks5" : config.type
  const host = config.host.includes(":") && !config.host.startsWith("[") ? `[${config.host}]` : config.host
  return `${protocol}://${host}:${config.port}`
}

/** 展示用摘要（不含密码）。 */
export function describeProxy(config: ProxyConfig): string {
  if (config.host === "") return "未填写代理地址"
  try {
    return maskProxyUrl(proxyUrlOf(config))
  } catch {
    return `${config.type}://${config.host}:${config.port}`
  }
}

export interface ProxyTestResult {
  ok: boolean
  status: number
  latencyMs: number
  message: string
}

/**
 * 通过配置好的代理发起一次轻量 GET，验证隧道、认证与目标可达性。
 * 任何来自目标站点的 HTTP 响应（含 401/404）都算代理链路成功；5xx/网络错误算失败。
 */
export async function testProxyConnection(
  config: ProxyConfig,
  targetUrl: string,
  timeoutMs = 12_000,
): Promise<ProxyTestResult> {
  let parsed: ParsedProxyUrl
  try {
    parsed = parseProxyConfig(config)
  } catch (error) {
    return { ok: false, status: 0, latencyMs: 0, message: `代理配置无效：${errorMessage(error)}` }
  }
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchViaProxy(
      targetUrl,
      { method: "GET", headers: { Accept: "application/json" }, redirect: "manual", signal: controller.signal },
      parsed,
      { connectTimeoutMs: timeoutMs },
    )
    const latencyMs = Date.now() - started
    try {
      await response.body?.cancel()
    } catch {
      /* 关闭响应流 */
    }
    if (response.status >= 500) {
      return {
        ok: false,
        status: response.status,
        latencyMs,
        message: `代理已连通，但目标返回 HTTP ${response.status}`,
      }
    }
    return {
      ok: true,
      status: response.status,
      latencyMs,
      message: `代理连接成功（HTTP ${response.status}，${latencyMs}ms）`,
    }
  } catch (error) {
    return { ok: false, status: 0, latencyMs: Date.now() - started, message: `代理连接失败：${errorMessage(error)}` }
  } finally {
    clearTimeout(timer)
  }
}
