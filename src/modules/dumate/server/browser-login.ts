/**
 * 浏览器登录：拉起独立 profile 的 Chrome/Edge，用 CDP 读百度域下的 HttpOnly Cookie。
 *
 * 为什么必须这么绕：`BDUSS` 是 HttpOnly，页面 JS 读不到，面板也跨不了域，只能从
 * 浏览器进程自己的 Cookie 库里取。流程：
 *
 *   1. 用**独立 profile**（不碰用户日常浏览器数据）启动 Chromium，并开远程调试端口；
 *   2. 窗口直接打开**百度 SSO 登录页**（`DUMATE_LOGIN_URL`），用户在其中登录；
 *   3. 通过 CDP 的 `Network.getAllCookies` 读全部 Cookie，按白名单拼出 Cookie 头；
 *   4. 只有 `BDUSS` 时还需访问一次 console 域，把 `bce-long-term-sessionid` 种下来；
 *   5. 交给调用方落盘（验活由 AccountService 统一负责），然后关掉浏览器。
 *
 * 注意：**不能**把 CDP 拿到的全部 Cookie 原样拼出去 —— 上游会因此判「未登录」。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { closeSync, existsSync, openSync } from "node:fs"
import { mkdir, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { join, resolve } from "node:path"

import { DUMATE_LOGIN_URL, DUMATE_SETTLE_URLS } from "../shared/constants.ts"
import { DumateError } from "./upstream/client.ts"
import { fromBrowserCookies, hasAuthCookie, hasConsoleSession } from "./upstream/cookie.ts"

const LOGIN_TTL_MS = 10 * 60_000
/** 登录相关页面：百度 SSO、console（种会话 Cookie 的地方）、搭子本体。 */
const PAGE_HINT = /login\.bce\.baidu\.com|console\.bce\.baidu\.com|passport\.baidu\.com|dumate\.cn|dumate\.baidu\.com/iu

export type BrowserLoginStatus = "idle" | "waiting" | "need_login" | "done" | "timeout" | "closed" | "error"

export interface BrowserLoginState {
  ok: boolean
  status: BrowserLoginStatus
  hint: string
}

export interface BrowserLoginStart extends BrowserLoginState {
  browser?: string
  profile?: string
  port?: number
}

export interface BrowserLoginPoll extends BrowserLoginState {
  uk?: string
  account?: unknown
}

export interface BrowserLoginOptions {
  /** 登录专用 profile 目录。 */
  profileDir: string
  /** 抓到可用 Cookie 后的落盘动作（通常是 `AccountService.add`）。 */
  onCaptured: (cookie: string) => Promise<unknown>
  /** 浏览器路径覆盖；默认读 `DUMATE_BROWSER`。 */
  browserPath?: string
  ttlMs?: number
}

interface CdpTarget {
  type: string
  url: string
  webSocketDebuggerUrl: string
}

interface CdpCookie {
  name: string
  value: string
  domain: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class BrowserLogin {
  private child: ChildProcess | undefined
  private port = 0
  private browserName = ""
  private profile = ""
  private startedAt = 0
  /** 启动进程已退出（Windows 上 Chrome 可能 fork 后父进程立即退出，不能据此判失败）。 */
  private procDone = false
  private miss = 0
  private running = false
  /** 已尝试过「导航到 console 域种会话 Cookie」的次数（失败不无限重试）。 */
  private settleTries = 0
  private readonly ttlMs: number

  constructor(private readonly options: BrowserLoginOptions) {
    this.ttlMs = options.ttlMs ?? LOGIN_TTL_MS
  }

  get active(): boolean {
    return this.running
  }

  async start(): Promise<BrowserLoginStart> {
    const browser = findBrowser(this.options.browserPath)
    const port = await freePort()
    // **每次登录都用全新 profile**：复用固定目录会残留上一次的登录态，于是窗口
    // 一打开就已登录、立刻判定成功，用户既来不及换账号，新号也会被旧 Cookie 覆盖。
    const profile = resolve(this.options.profileDir, `run-${Date.now()}`)
    await mkdir(profile, { recursive: true })

    this.kill()

    const args = [
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-features=Translate",
      DUMATE_LOGIN_URL,
    ]
    // 启动日志留档：浏览器拒绝启动时（profile 被占用、策略禁用调试端口）全在 stderr 里。
    const logFd = openSync(join(profile, "launch.log"), "a")
    let child: ChildProcess
    try {
      child = spawn(browser.path, args, { stdio: ["ignore", logFd, logFd] })
    } finally {
      closeSync(logFd)
    }
    if (child.pid === undefined) throw new DumateError(`启动浏览器失败：${browser.path}`, 500, "browser_failed")

    this.child = child
    child.on("exit", () => {
      if (this.child === child) this.procDone = true
    })
    child.on("error", () => {
      if (this.child === child) this.procDone = true
    })

    this.port = port
    this.browserName = browser.name
    this.profile = profile
    this.startedAt = Date.now()
    this.procDone = false
    this.miss = 0
    this.settleTries = 0
    this.running = true

    return {
      ok: true,
      status: "waiting",
      hint: "浏览器已打开百度登录页，请完成登录；成功后这里会自动识别",
      browser: browser.name,
      profile,
      port,
    }
  }

  async poll(): Promise<BrowserLoginPoll> {
    if (!this.running) return { ok: false, status: "idle", hint: "没有进行中的浏览器登录" }
    if (Date.now() - this.startedAt > this.ttlMs) {
      this.kill()
      return { ok: false, status: "timeout", hint: "等待超时（10 分钟），已关闭浏览器，请重试" }
    }

    let targets: CdpTarget[]
    try {
      targets = await cdpTargets(this.port)
    } catch {
      this.miss += 1
      if (this.procDone && this.miss >= 3) {
        this.child = undefined
        this.running = false
        const log = this.profile === "" ? "launch.log" : join(this.profile, "launch.log")
        return { ok: false, status: "closed", hint: `浏览器启动失败或已被关闭，详情见 ${log}` }
      }
      return { ok: true, status: "waiting", hint: "浏览器还没就绪…" }
    }
    this.miss = 0

    // 登录期间页面会一路跳（SSO → console → 搭子），任何一跳都可能不在 PAGE_HINT
    // 里；读 Cookie 走的是浏览器级接口，只要能拿到任意一个页面连接就行，所以兜底。
    const page =
      targets.find((item) => item.type === "page" && PAGE_HINT.test(item.url)) ??
      targets.find((item) => item.type === "page" && /^https?:/iu.test(item.url)) ??
      targets.find((item) => item.type === "page")
    if (page === undefined) return { ok: true, status: "waiting", hint: "等待打开登录页…" }

    let cookies: CdpCookie[]
    try {
      cookies = await cdpCookies(page.webSocketDebuggerUrl)
    } catch (error) {
      return { ok: true, status: "waiting", hint: `读取登录态失败，重试中：${messageOf(error)}` }
    }

    const cookie = fromBrowserCookies(cookies)
    if (!hasAuthCookie(cookie)) {
      return {
        ok: true,
        status: "need_login",
        hint: "还没检测到登录状态，请在浏览器窗口里完成登录（登录后再等 2 秒）",
      }
    }

    // 有 BDUSS 只说明 passport 登录完成；调 `/api/dumate/*` 还需要 console 域的
    // 会话 Cookie（`bce-long-term-sessionid`），它只在访问 console 时种下。
    if (!hasConsoleSession(cookie)) {
      if (this.settleTries < 2) {
        this.settleTries += 1
        await this.settle(page.webSocketDebuggerUrl)
      }
      return { ok: true, status: "waiting", hint: "已登录，正在建立控制台会话…" }
    }

    // 先验活再落盘：profile 长期保留，里面可能还留着上一次已过期的 Cookie。
    let account: unknown
    try {
      account = await this.options.onCaptured(cookie)
    } catch (error) {
      return {
        ok: true,
        status: "need_login",
        hint: `抓到的登录态已失效（${messageOf(error)}），请在该浏览器窗口里重新登录`,
      }
    }

    this.kill()
    const pub = account as { uk?: string; name?: string } | undefined
    const label = pub?.name !== undefined && pub.name !== "" ? pub.name : (pub?.uk ?? "")
    return { ok: true, status: "done", hint: `已添加账号 ${label}`.trim(), uk: pub?.uk, account }
  }

  cancel(): { ok: boolean } {
    this.kill()
    return { ok: true }
  }

  dispose(): void {
    this.kill()
  }

  /**
   * 把当前标签页依次导航到 console 域，让服务端种下会话 Cookie。
   * 失败只是「这一次没种上」，交给下一次轮询重试，不打断等待。
   */
  private async settle(wsUrl: string): Promise<void> {
    for (const url of DUMATE_SETTLE_URLS) {
      try {
        await cdpCall(wsUrl, "Page.navigate", { url })
      } catch {
        // 页面可能在跳转中，忽略。
      }
      await new Promise((done) => setTimeout(done, 600))
    }
  }

  private kill(): void {
    const child = this.child
    const profile = this.profile
    this.child = undefined
    this.running = false
    this.port = 0
    this.profile = ""
    if (profile !== "") dropProfile(profile)
    if (child?.pid === undefined) return
    if (process.platform === "win32") {
      // 浏览器会派生一堆渲染进程，必须连树一起结束。
      spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true })
      return
    }
    try {
      child.kill("SIGKILL")
    } catch {
      // 已经退出了，忽略。
    }
  }
}

/** 找本机可用的 Chromium 系浏览器。 */
export function findBrowser(override?: string): { path: string; name: string } {
  const custom = (override ?? process.env["DUMATE_BROWSER"] ?? "").trim()
  if (custom !== "") {
    if (!existsSync(custom)) throw new DumateError(`DUMATE_BROWSER 指向的浏览器不存在：${custom}`, 400, "bad_request")
    return { path: custom, name: "自定义浏览器" }
  }

  const candidates: { path: string; name: string }[] = []
  if (process.platform === "win32") {
    const local = process.env["LOCALAPPDATA"] ?? ""
    const pf = process.env["ProgramFiles"] ?? ""
    const pf86 = process.env["ProgramFiles(x86)"] ?? ""
    for (const base of [local, pf, pf86]) {
      if (base === "") continue
      candidates.push({ path: join(base, "Google", "Chrome", "Application", "chrome.exe"), name: "Chrome" })
      candidates.push({ path: join(base, "Microsoft", "Edge", "Application", "msedge.exe"), name: "Edge" })
    }
    if (local !== "") {
      candidates.push({
        path: join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        name: "Brave",
      })
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      { path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", name: "Chrome" },
      { path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", name: "Edge" },
      { path: "/Applications/Chromium.app/Contents/MacOS/Chromium", name: "Chromium" },
    )
  } else {
    candidates.push(
      { path: "/usr/bin/google-chrome", name: "Chrome" },
      { path: "/usr/bin/google-chrome-stable", name: "Chrome" },
      { path: "/usr/bin/chromium", name: "Chromium" },
      { path: "/usr/bin/chromium-browser", name: "Chromium" },
      { path: "/usr/bin/microsoft-edge", name: "Edge" },
    )
  }

  for (const candidate of candidates) {
    if (candidate.path !== "" && existsSync(candidate.path)) return candidate
  }
  throw new DumateError("没有找到 Chrome / Edge，请先安装其一，或用 DUMATE_BROWSER 指定浏览器路径", 400, "no_browser")
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolvePort(port)
        else reject(new DumateError("没有可用端口", 500, "no_port"))
      })
    })
  })
}

async function cdpTargets(port: number): Promise<CdpTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })
  if (!response.ok) throw new Error(`调试端口返回 HTTP ${response.status}`)
  return (await response.json()) as CdpTarget[]
}

/** 通过 CDP 读浏览器全部 Cookie（HttpOnly 的 BDUSS 只能走这条路）。 */
async function cdpCookies(wsUrl: string): Promise<CdpCookie[]> {
  const result = await cdpCall<{ cookies?: CdpCookie[] }>(wsUrl, "Network.getAllCookies")
  return result.cookies ?? []
}

/** 发一条 CDP 命令并等它的响应（每次独立连接，用完即关）。 */
async function cdpCall<T>(wsUrl: string, method: string, params?: Record<string, unknown>): Promise<T> {
  const socket = new WebSocket(wsUrl)
  const close = (): void => {
    try {
      socket.close()
    } catch {
      // 已关闭。
    }
  }
  try {
    await new Promise<void>((resolveOpen, reject) => {
      const timer = setTimeout(() => reject(new Error("连接调试端口超时")), 8000)
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer)
          resolveOpen()
        },
        { once: true },
      )
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer)
          reject(new Error("无法连接调试端口"))
        },
        { once: true },
      )
    })

    return await new Promise<T>((resolveResult, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP 命令超时")), 10_000)
      socket.addEventListener("message", (event) => {
        const text =
          typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
        let envelope: { id?: number; result?: T; error?: { message?: string } }
        try {
          envelope = JSON.parse(text) as typeof envelope
        } catch {
          return // 非 JSON 帧，跳过。
        }
        if (envelope.id !== 1) return // 事件帧，跳过。
        clearTimeout(timer)
        if (envelope.error !== undefined) {
          reject(new Error(envelope.error.message ?? "CDP 返回错误"))
          return
        }
        resolveResult((envelope.result ?? {}) as T)
      })
      socket.send(JSON.stringify({ id: 1, method, params }))
    })
  } finally {
    close()
  }
}

/**
 * 删掉一次登录用的临时 profile。
 *
 * 浏览器刚退出时 `Cookies` 等文件可能还被系统短暂占用，删不掉时延迟重试，不做补偿
 * —— 删不掉的只是几 MB 垃圾，不影响下次登录（下次用的是新目录）。
 */
function dropProfile(dir: string): void {
  const attempt = (left: number): void => {
    void rm(dir, { recursive: true, force: true }).catch(() => {
      if (left > 0) setTimeout(() => attempt(left - 1), 1500)
    })
  }
  attempt(2)
}
