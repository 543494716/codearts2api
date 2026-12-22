/**
 * 插件市场的出网代理设置。
 *
 * 为什么市场要自己一份代理设置，而不是只读 `HTTPS_PROXY`：
 * 插件市场的两类网络动作（拉索引、pnpm 装包）都由**本进程**发起，而用户机器上
 * 常见的情况是「代理软件开着，但没写进系统环境变量」—— 表现为「浏览器能开
 * GitHub，插件市场一直超时」。所以这里提供一条界面上可见、可持久化的设置：
 *
 * - 设置过 → 索引拉取与 pnpm 安装**全部**走它（覆盖环境变量）；
 * - 没设置 → 回退到 `HTTPS_PROXY`/`HTTP_PROXY`（行为与以前一致）；
 * - 清空 → 直连。
 *
 * 输入归一化刻意支持「只填端口」：本地代理客户端（Clash / v2rayN）几乎都是
 * `127.0.0.1:<端口>`，让用户只敲 `7897` 比让他记 `http://` 前缀更不容易出错。
 */
import { execFile } from "node:child_process"
import * as net from "node:net"

import { fetchViaProxy, maskProxyUrl, parseProxyUrl, type ParsedProxyUrl } from "../../raccoon-proxy/proxy-transport.ts"
import type { ProxyCandidate, ProxyOrigin, ProxySetting, ProxyView } from "../shared/types.ts"

/** 本机代理客户端常见端口（Clash / Clash Verge / v2rayN / Mihomo / Shadowsocks）。 */
export const COMMON_PROXY_PORTS = [7897, 7890, 1080, 10808, 8080, 10809] as const

/** 端口探测超时：本地回环，给 300ms 足够，探测 6 个端口也不至于卡界面。 */
const PROBE_TIMEOUT_MS = 300

/** 连通性测试用的目标：registry 的 ping（与安装走同一条出网路径）。 */
const TEST_URL = "https://registry.npmjs.org/-/ping"
const TEST_TIMEOUT_MS = 10_000

export const EMPTY_PROXY_SETTING: ProxySetting = { url: "", input: "", updatedAt: 0 }

const SUPPORTED_SCHEMES = ["http", "https", "socks5", "socks5h"]

export type NormalizeResult = { ok: true; url: string } | { ok: false; reason: string }

/**
 * 归一化用户输入的代理地址。
 *
 * 接受四种写法：
 * - 纯端口 `7897` → `http://127.0.0.1:7897`（本地代理客户端最常见）；
 * - 裸 `host:port` / `user:pass@host:port` → 补 `http://`；
 * - 完整 URL（`http://` / `https://` / `socks5://` / `socks5h://`）；
 * - 空串 → `{ ok: false }`，由调用方当作「直连」处理。
 */
export function normalizeProxyInput(raw: string): NormalizeResult {
  const trimmed = raw.trim()
  if (trimmed === "") return { ok: false, reason: "代理地址为空（如需直连请选择「直连」）" }

  // 纯端口：本地代理客户端。
  if (/^\d{1,5}$/.test(trimmed)) {
    const port = Number.parseInt(trimmed, 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: "端口必须在 1–65535 之间" }
    }
    return { ok: true, url: `http://127.0.0.1:${port}` }
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
  const candidate = hasScheme ? trimmed : `http://${trimmed}`

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return { ok: false, reason: "代理地址格式无效，例如 7897 或 http://127.0.0.1:7897" }
  }
  const scheme = parsed.protocol.replace(":", "")
  if (!SUPPORTED_SCHEMES.includes(scheme)) {
    return { ok: false, reason: `不支持的代理协议 ${scheme}，仅支持 http / https / socks5 / socks5h` }
  }
  if (parsed.hostname === "") return { ok: false, reason: "缺少主机名" }
  // 用户没写端口时，只有 socks 有合理默认（1080）；http/https 补默认端口通常
  // 不是用户想要的（本地代理几乎都在自定义端口上），明确让他填。
  if (parsed.port === "" && !scheme.startsWith("socks")) {
    return { ok: false, reason: "缺少端口，例如 7897 或 http://127.0.0.1:7897" }
  }
  try {
    return { ok: true, url: formatProxyUrl(parseProxyUrl(candidate)) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** 把解析结果重新拼成规范字符串（去尾斜杠、IPv6 带方括号、保留认证信息）。 */
function formatProxyUrl(proxy: ParsedProxyUrl): string {
  const auth =
    proxy.username === undefined
      ? ""
      : `${encodeURIComponent(proxy.username)}${
          proxy.password === undefined ? "" : `:${encodeURIComponent(proxy.password)}`
        }@`
  const host = proxy.host.includes(":") ? `[${proxy.host}]` : proxy.host
  return `${proxy.protocol}://${auth}${host}:${proxy.port}`
}

/** 探一个回环端口是否有进程在听（本地代理客户端开着的判据）。 */
export function probeLocalPort(port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    let settled = false
    const finish = (alive: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(alive)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
    try {
      socket.connect(port, "127.0.0.1")
    } catch {
      finish(false)
    }
  })
}

/**
 * 读 Windows 系统代理（`Internet Settings\ProxyServer`）。
 *
 * 只做「锦上添花」：非 Windows、reg 不可用、解析失败都静默返回空 ——
 * 这条路径失败不该让设置弹窗打不开。
 */
export function readSystemProxy(timeoutMs = 2000): Promise<string> {
  if (process.platform !== "win32") return Promise.resolve("")
  return new Promise((resolve) => {
    execFile(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve("")
          return
        }
        if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout)) {
          resolve("")
          return
        }
        // ProxyServer 形如 `127.0.0.1:7897` 或 `http=...;https=...`。
        const match = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(stdout)
        if (match === null) {
          resolve("")
          return
        }
        const raw = match[1].trim()
        const httpsPart = /https=([^;]+)/i.exec(raw)?.[1]
        const normalized = normalizeProxyInput((httpsPart ?? raw).trim())
        resolve(normalized.ok ? normalized.url : "")
      },
    )
  })
}

/** 探测系统代理 + 本地常见端口，供弹窗「一键选择」。 */
export async function detectProxyCandidates(): Promise<ProxyCandidate[]> {
  const [system, ...alive] = await Promise.all([
    readSystemProxy(),
    ...COMMON_PROXY_PORTS.map((port) => probeLocalPort(port)),
  ])

  const candidates: ProxyCandidate[] = []
  if (system !== "") {
    candidates.push({ url: system, port: portOf(system), origin: "system", alive: true })
  }
  COMMON_PROXY_PORTS.forEach((port, index) => {
    if (alive[index] !== true) return
    const url = `http://127.0.0.1:${port}`
    // 与系统代理同一个地址时不重复列出。
    if (candidates.some((item) => item.url === url)) return
    candidates.push({ url, port, origin: "port", alive: true })
  })
  return candidates
}

function portOf(url: string): number {
  try {
    const parsed = new URL(url)
    return parsed.port === "" ? 0 : Number.parseInt(parsed.port, 10)
  } catch {
    return 0
  }
}

/** 从环境变量取代理（大小写都认），非法值当作没设。 */
export function envProxyUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env["HTTPS_PROXY"] ?? env["https_proxy"] ?? env["HTTP_PROXY"] ?? env["http_proxy"] ?? ""
  const trimmed = raw.trim()
  if (trimmed === "") return ""
  const normalized = normalizeProxyInput(trimmed)
  return normalized.ok ? normalized.url : ""
}

/**
 * 组装「当前生效」的代理视图。
 *
 * 优先级：设置 > 环境变量 > 直连。界面上要能看出「我设的」和「环境变量的」
 * 是两回事 —— 用户以为清空设置就断网了，实际还在走环境变量，那是另一种困惑。
 */
export function resolveProxyView(setting: ProxySetting, env: NodeJS.ProcessEnv = process.env): ProxyView {
  const fromEnv = envProxyUrl(env)
  if (setting.url !== "") {
    return { setting, effective: setting.url, effectiveFrom: "settings", envProxy: fromEnv }
  }
  if (fromEnv !== "") {
    return { setting, effective: fromEnv, effectiveFrom: "env", envProxy: fromEnv }
  }
  return { setting, effective: "", effectiveFrom: "direct", envProxy: "" }
}

/** 把生效的代理字符串解析成传输层结构（非法则 undefined，调用方按直连处理）。 */
export function parseEffectiveProxy(url: string): ParsedProxyUrl | undefined {
  if (url.trim() === "") return undefined
  try {
    return parseProxyUrl(url)
  } catch {
    return undefined
  }
}

export interface ProxyTestResult {
  ok: boolean
  /** 可读结果（成功是耗时，失败是原因）。 */
  message: string
  /** 实际使用的代理（已掩码，空串=直连）。 */
  via: string
  elapsedMs: number
}

/**
 * 连通性测试：通过目标代理真实访问一次 registry。
 *
 * 特意不测「代理端口能否连上」—— 端口开着但上游不通（订阅过期、规则拦了）
 * 才是最常见的故障，只有真的发一次请求才能发现。
 */
export async function testProxy(url: string, timeoutMs = TEST_TIMEOUT_MS): Promise<ProxyTestResult> {
  const started = Date.now()
  const proxy = parseEffectiveProxy(url)
  const init: RequestInit = {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  }
  const via = proxy === undefined ? "" : maskProxyUrl(url)
  try {
    const response =
      proxy === undefined
        ? await fetch(TEST_URL, init)
        : await fetchViaProxy(TEST_URL, init, proxy, { connectTimeoutMs: Math.min(timeoutMs, 15_000) })
    const elapsedMs = Date.now() - started
    if (!response.ok) {
      return { ok: false, message: `代理可连通，但 registry 返回 HTTP ${response.status}`, via, elapsedMs }
    }
    return {
      ok: true,
      message: proxy === undefined ? `直连正常（${elapsedMs} ms）` : `代理可用（${elapsedMs} ms）：${via}`,
      via,
      elapsedMs,
    }
  } catch (error) {
    const elapsedMs = Date.now() - started
    const reason = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      message: proxy === undefined ? `直连失败：${reason}` : `代理不可用：${reason}（检查代理是否开启、端口是否正确）`,
      via,
      elapsedMs,
    }
  }
}

/** 输入是否像「只有端口」，界面据此提示会补成 127.0.0.1。 */
export function looksLikePort(raw: string): boolean {
  return /^\d{1,5}$/.test(raw.trim())
}

/** 候选来源标签（界面直接显示）。 */
export function originLabel(origin: ProxyOrigin): string {
  if (origin === "system") return "系统代理"
  if (origin === "port") return "本地端口"
  if (origin === "manual") return "手动输入"
  return "未设置"
}
