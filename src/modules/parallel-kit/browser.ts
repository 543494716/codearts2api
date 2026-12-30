/** 平行渠道共用的浏览器 CDP 辅助（登录抓凭据 / 夸克内核采集）。 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function freePort(start: number, end: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = (port: number) => {
      if (port > end) {
        reject(new Error(`没有可用端口（${start}-${end}）`))
        return
      }
      const server = createServer()
      server.once("error", () => attempt(port + 1))
      server.once("listening", () => server.close(() => resolve(port)))
      server.listen(port, "127.0.0.1")
    }
    attempt(start)
  })
}

/** 找一个可启动的 Chromium 系浏览器（Chrome / Edge）。 */
export function findChromium(): string | undefined {
  const env = process.env
  if (env["C2A_BROWSER_PATH"]) return env["C2A_BROWSER_PATH"]
  const roots = [env["LOCALAPPDATA"], env["PROGRAMFILES"], env["PROGRAMFILES(X86)"]].filter(
    (item): item is string => !!item,
  )
  const candidates: string[] = []
  for (const root of roots) {
    candidates.push(join(root, "Google", "Chrome", "Application", "chrome.exe"))
    candidates.push(join(root, "Microsoft", "Edge", "Application", "msedge.exe"))
  }
  return candidates.find((item) => existsSync(item))
}

export function createTempProfile(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `${prefix}-`))
}

export function removeProfile(dir: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      /* Windows 上浏览器刚退出时文件仍被占用，稍后重试。 */
    }
  }
}

export function killTree(child: ChildProcess | undefined): void {
  if (!child?.pid) return
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      })
    } catch {
      /* ignore */
    }
  }
  try {
    child.kill()
  } catch {
    /* ignore */
  }
}

/** 由服务端拉起的授权浏览器窗口句柄（用于 OAuth / 设备码登录）。 */
export interface AuthBrowserHandle {
  exe: string
  /** 关闭浏览器并清理临时 profile；可重复调用。 */
  stop(): void
}

/**
 * 用独立临时 profile 拉起 Chrome/Edge 打开授权页。
 *
 * 为什么不交给前端 `window.open`：桌面版跑在 WebView2 里，`window.open` 常被拦截
 * 或只在 WebView 内部打开，用户拿不到可完成第三方登录的正常浏览器窗口；旧平行渠道
 * 的浏览器登录也是由服务端拉起浏览器。这里不需要 CDP，只负责把页面打开并回收进程。
 */
export function openAuthBrowser(
  url: string,
  prefix = "c2a-auth",
  options: { proxy?: string } = {},
): AuthBrowserHandle | undefined {
  const exe = findChromium()
  if (!exe) return undefined
  const profile = createTempProfile(prefix)
  let child: ChildProcess | undefined
  try {
    const proxyArgs = options.proxy
      ? [`--proxy-server=${options.proxy}`, "--proxy-bypass-list=127.0.0.1;localhost"]
      : []
    child = spawn(
      exe,
      [
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-session-crashed-bubble",
        "--remote-allow-origins=*",
        "--window-size=1080,860",
        ...proxyArgs,
        url,
      ],
      { stdio: "ignore", windowsHide: false },
    )
  } catch {
    removeProfile(profile)
    return undefined
  }
  let stopped = false
  return {
    exe,
    stop() {
      if (stopped) return
      stopped = true
      killTree(child)
      child = undefined
      // Chrome 退出可能要一会儿才释放文件锁；延后清理，失败也不影响主流程。
      const timer = setTimeout(() => removeProfile(profile), 4000)
      timer.unref?.()
    },
  }
}

export interface LaunchOptions {
  exe: string
  args: string[]
  cdpPort: number
  timeoutMs?: number
  /** 需要用户在该窗口里操作的场景（如登录）必须为 true，否则 Windows 上窗口会被隐藏。 */
  visible?: boolean
}

export async function launchBrowser(options: LaunchOptions): Promise<ChildProcess> {
  const child = spawn(options.exe, options.args, { stdio: "ignore", windowsHide: options.visible !== true })
  const deadline = Date.now() + (options.timeoutMs ?? 30_000)
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${options.cdpPort}/json/version`, {
        signal: AbortSignal.timeout(1200),
      })
      if (response.ok) return child
    } catch {
      /* 继续等 */
    }
    await sleep(400)
  }
  killTree(child)
  throw new Error("浏览器没有打开调试端口")
}

/** 通过 CDP WebSocket 在页面里执行一段表达式并取回值。 */
function webSocketEvaluate(webSocketUrl: string, expression: string, timeoutMs: number): Promise<any> {
  return new Promise((resolve) => {
    const WS = (globalThis as any).WebSocket
    if (typeof WS !== "function") {
      resolve(undefined)
      return
    }
    let settled = false
    const finish = (value: any) => {
      if (settled) return
      settled = true
      try {
        ws?.close()
      } catch {
        /* ignore */
      }
      resolve(value)
    }
    const ws = new WS(webSocketUrl)
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      )
    })
    ws.addEventListener("message", (event: any) => {
      try {
        const message = JSON.parse(String(event.data))
        if (message.id !== 1) return
        clearTimeout(timer)
        const result = message.result?.result
        if (result?.subtype === "error" || message.result?.exceptionDetails) finish(undefined)
        else finish(result?.value)
      } catch {
        /* 忽略非 JSON 帧 */
      }
    })
    ws.addEventListener("error", () => finish(undefined))
    ws.addEventListener("close", () => finish(undefined))
  })
}

export interface CdpCookie {
  name: string
  value: string
  domain: string
  path?: string
  httpOnly?: boolean
  secure?: boolean
}

/** 通过 CDP 读取指定页面目标的全部 Cookie（含 HttpOnly）。 */
export function cdpCookies(webSocketUrl: string, timeoutMs = 8000): Promise<CdpCookie[]> {
  return new Promise((resolve) => {
    const WS = (globalThis as any).WebSocket
    if (typeof WS !== "function") {
      resolve([])
      return
    }
    let settled = false
    const finish = (value: CdpCookie[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {
        /* ignore */
      }
      resolve(value)
    }
    const ws = new WS(webSocketUrl)
    const timer = setTimeout(() => finish([]), timeoutMs)
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Network.getAllCookies" }))
    })
    ws.addEventListener("message", (event: any) => {
      try {
        const message = JSON.parse(String(event.data))
        if (message.id !== 1) return
        finish(Array.isArray(message.result?.cookies) ? (message.result.cookies as CdpCookie[]) : [])
      } catch {
        /* 忽略非 JSON 帧 */
      }
    })
    ws.addEventListener("error", () => finish([]))
    ws.addEventListener("close", () => finish([]))
  })
}

/** 读取当前调试端口下匹配页面的地址与全部 Cookie（一次调用，失败返回 undefined）。 */
export async function cdpPageSnapshot(
  port: number,
  urlPattern?: RegExp,
): Promise<{ url: string; cookies: CdpCookie[] } | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
    const targets = (await response.json()) as any[]
    const pages = targets.filter((item) => item?.type === "page" && item?.webSocketDebuggerUrl)
    const page = (urlPattern ? pages.find((item) => urlPattern.test(String(item.url ?? ""))) : undefined) ?? pages[0]
    if (!page) return undefined
    const cookies = await cdpCookies(String(page.webSocketDebuggerUrl))
    return { url: String(page.url ?? ""), cookies }
  } catch {
    return undefined
  }
}

/** 读取当前调试端口下匹配页面的全部 Cookie（一次调用，失败返回 undefined）。 */
export async function cdpPageCookies(port: number, urlPattern?: RegExp): Promise<CdpCookie[] | undefined> {
  const snapshot = await cdpPageSnapshot(port, urlPattern)
  return snapshot?.cookies
}

/** 反复轮询匹配页面上的 Cookie，直到 predicate 命中或超时。 */
export async function cdpWaitForCookie(
  port: number,
  predicate: (cookie: CdpCookie) => boolean,
  options: { urlPattern?: RegExp; timeoutMs?: number; intervalMs?: number } = {},
): Promise<CdpCookie | undefined> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000)
  const interval = options.intervalMs ?? 1000
  while (Date.now() < deadline) {
    const cookies = await cdpPageCookies(port, options.urlPattern)
    const hit = cookies?.find(predicate)
    if (hit) return hit
    await sleep(interval)
  }
  return undefined
}

/** 反复尝试在匹配的页面里执行表达式，直到返回非 undefined 或超时。 */
export async function cdpEvaluate(
  port: number,
  expression: string,
  options: { urlPattern?: RegExp; timeoutMs?: number; intervalMs?: number } = {},
): Promise<any> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000)
  const interval = options.intervalMs ?? 600
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
      const targets = (await response.json()) as any[]
      const pages = targets.filter((item) => item?.type === "page" && item?.webSocketDebuggerUrl)
      const page =
        (options.urlPattern ? pages.find((item) => options.urlPattern!.test(String(item.url ?? ""))) : undefined) ??
        pages[0]
      if (page) {
        const value = await webSocketEvaluate(String(page.webSocketDebuggerUrl), expression, 10_000)
        // 登录页在未完成登录时脚本会返回 null（例如 localStorage 里还没有令牌）；
        // null 代表「还没准备好」，必须继续轮询，否则第一次求值就会误判失败并关掉浏览器。
        if (value !== undefined && value !== null) return value
      }
    } catch {
      /* 继续重试 */
    }
    await sleep(interval)
  }
  return undefined
}
