/**
 * 浏览器登录：拉起独立 profile 的 Chrome/Edge，用 CDP 读 HttpOnly 的 `wps_sid`。
 *
 * 为什么必须这么绕：`wps_sid` 是 HttpOnly，页面 JS 读不到，面板也跨不了域，
 * 只能从浏览器进程自己的 Cookie 库里取。流程（与灵犀面板的实现一致）：
 *
 *   1. 用**独立 profile**（不碰用户日常浏览器数据）启动 Chromium，并开远程调试端口；
 *   2. 用户在这个窗口里正常登录灵犀；
 *   3. 通过 CDP 的 `Network.getAllCookies` 读 `wps_sid` / `wpsua` / `csrf`；
 *   4. 交给调用方落盘（验活规则由 AccountService 统一负责），然后关掉浏览器。
 *
 * Chrome 136+ 只允许「非默认 user-data-dir + --remote-debugging-port」，独立 profile
 * 正好满足；`--remote-allow-origins=*` 用于放行本地 CDP 的 WebSocket 握手。
 *
 * 每次登录都用全新的一次性 profile（参考 codar）：复用固定目录会残留上一次账号的
 * 登录 Cookie，窗口一打开就已经登录，会立刻抓到旧账号并关闭，导致无法继续添加其它账号。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { closeSync, existsSync, openSync } from "node:fs"
import { mkdir, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { join, resolve } from "node:path"

import { LingxiError } from "./upstream/client.ts"
import { parseCookieLine } from "./upstream/cookie.ts"

/** 单次登录的等待上限。 */
const LOGIN_TTL_MS = 10 * 60_000
const LOGIN_URL = "https://lingxi.kdocs.cn/"

/** 需要带回的 Cookie 键：wps_sid 是身份，wpsua / csrf 影响接口放行，uid 便于日志定位。 */
const COOKIE_KEEP = new Set(["wps_sid", "wpsua", "csrf", "uid"])
const COOKIE_DOMAINS = ["kdocs.cn", "wps.cn", "wps.com"]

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
  uid?: string
  credits?: number
  /** 落盘后的账号（AccountPublic）。 */
  account?: unknown
}

export interface BrowserLoginOptions {
  /** 登录专用 profile 目录。 */
  profileDir: string
  /** 抓到 wps_sid 后的落盘动作（通常是 `AccountService.importLine`）。 */
  onCaptured: (cookieLine: string) => Promise<unknown>
  /** 浏览器路径覆盖；默认读 `LINGXI_BROWSER`。 */
  browserPath?: string
  /** 等待上限覆盖（测试用）。 */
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

/** 浏览器登录会话：同一时刻只允许一个。 */
export class BrowserLogin {
  private child: ChildProcess | undefined
  private port = 0
  private browserName = ""
  private profile = ""
  private startedAt = 0
  /** 启动进程已退出（Windows 上 Chrome 可能 fork 后父进程立即退出，不能据此判失败）。 */
  private procDone = false
  /** 连续探测不到 CDP 的次数。 */
  private miss = 0
  private running = false
  private readonly ttlMs: number

  constructor(private readonly options: BrowserLoginOptions) {
    this.ttlMs = options.ttlMs ?? LOGIN_TTL_MS
  }

  get active(): boolean {
    return this.running
  }

  /** 拉起浏览器并返回会话信息。 */
  async start(): Promise<BrowserLoginStart> {
    const browser = findBrowser(this.options.browserPath)
    const port = await freePort()
    // **每次登录都用全新 profile**：复用固定目录会残留上一次的登录态，于是窗口
    // 一打开就已登录、立刻判定成功，用户既来不及换账号，新号也会被旧 Cookie 覆盖。
    const profile = resolve(this.options.profileDir, `run-${Date.now()}`)
    await mkdir(profile, { recursive: true })

    // 已经有一个在跑：先收掉，避免两个实例同时运行。
    this.kill()

    const args = [
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-features=Translate",
      LOGIN_URL,
    ]
    // 启动日志留档：浏览器拒绝启动时（profile 被占用、策略禁用调试端口）全在 stderr 里。
    const logFd = openSync(join(profile, "launch.log"), "a")
    let child: ChildProcess
    try {
      child = spawn(browser.path, args, { stdio: ["ignore", logFd, logFd] })
    } finally {
      closeSync(logFd)
    }
    if (child.pid === undefined) {
      throw new LingxiError(`启动浏览器失败：${browser.path}`, 500, "browser_failed")
    }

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
    this.running = true

    return {
      ok: true,
      status: "waiting",
      hint: "浏览器已打开，请在窗口里登录灵犀；登录成功后这里会自动识别",
      browser: browser.name,
      profile,
      port,
    }
  }

  /** 轮询抓取 Cookie：抓到即落盘并关闭浏览器。 */
  async poll(): Promise<BrowserLoginPoll> {
    if (!this.running) {
      return { ok: false, status: "idle", hint: "没有进行中的浏览器登录" }
    }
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

    const page = targets.find((item) => item.type === "page" && /lingxi|kdocs|wps\.cn/iu.test(item.url))
    if (page === undefined) {
      return { ok: true, status: "waiting", hint: "等待打开灵犀页面…" }
    }

    let cookies: CdpCookie[]
    try {
      cookies = await cdpCookies(page.webSocketDebuggerUrl)
    } catch (error) {
      return { ok: true, status: "waiting", hint: `读取登录态失败，重试中：${messageOf(error)}` }
    }

    const cookieLine = buildCookieHeader(cookies)
    const parsed = parseCookieLine(cookieLine)
    if (parsed.sid === "") {
      return { ok: true, status: "need_login", hint: "还没检测到登录状态，请在浏览器窗口里完成登录（登录后再等 2 秒）" }
    }

    // 先验活再落盘：抓到的 sid 可能因登录未完成或上游风控而验活失败，
    // 这种情况不能把废号写进池子，而是让用户在同一个窗口重新登录。
    let account: unknown
    try {
      account = await this.options.onCaptured(cookieLine)
    } catch (error) {
      return {
        ok: true,
        status: "need_login",
        hint: `抓到的登录态已失效（${messageOf(error)}），请在该浏览器窗口里重新登录`,
      }
    }

    this.kill()
    const pub = account as { uid?: string; name?: string; credits?: number; creditsKnown?: boolean } | undefined
    const label = pub?.name !== undefined && pub.name !== "" ? pub.name : (pub?.uid ?? "")
    const creditText = pub?.creditsKnown === true && pub.credits !== undefined ? `，余额 ${pub.credits}` : ""
    return {
      ok: true,
      status: "done",
      hint: `已添加账号 ${label}${creditText}`.trim(),
      uid: pub?.uid,
      credits: pub?.credits,
      account,
    }
  }

  /** 取消进行中的登录并关掉浏览器。 */
  cancel(): { ok: boolean } {
    this.kill()
    return { ok: true }
  }

  /** 进程退出时收尾（服务关闭时调用）。 */
  dispose(): void {
    this.kill()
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

/** 找本机可用的 Chromium 系浏览器。 */
export function findBrowser(override?: string): { path: string; name: string } {
  const custom = (override ?? process.env["LINGXI_BROWSER"] ?? "").trim()
  if (custom !== "") {
    if (!existsSync(custom)) {
      throw new LingxiError(`LINGXI_BROWSER 指向的浏览器不存在：${custom}`, 400, "bad_request")
    }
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
  throw new LingxiError("没有找到 Chrome / Edge，请先安装其一，或用 LINGXI_BROWSER 指定浏览器路径", 400, "no_browser")
}

/** 让系统分配一个空闲端口。 */
function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolvePort(port)
        else reject(new LingxiError("没有可用端口", 500, "no_port"))
      })
    })
  })
}

async function cdpTargets(port: number): Promise<CdpTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })
  if (!response.ok) throw new Error(`调试端口返回 HTTP ${response.status}`)
  return (await response.json()) as CdpTarget[]
}

/** 通过 CDP 读浏览器全部 Cookie（HttpOnly 的 wps_sid 只能走这条路）。 */
async function cdpCookies(wsUrl: string): Promise<CdpCookie[]> {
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

    return await new Promise<CdpCookie[]>((resolveList, reject) => {
      const timer = setTimeout(() => reject(new Error("读取 Cookie 超时")), 10_000)
      socket.addEventListener("message", (event) => {
        const text =
          typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
        let envelope: { id?: number; result?: { cookies?: CdpCookie[] }; error?: { message?: string } }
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
        resolveList(envelope.result?.cookies ?? [])
      })
      socket.send(JSON.stringify({ id: 1, method: "Network.getAllCookies" }))
    })
  } finally {
    close()
  }
}

/** 把 CDP Cookie 拼回 Cookie 头（只取灵犀/金山域，减少出站体积）。 */
function buildCookieHeader(cookies: CdpCookie[]): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const cookie of cookies) {
    if (!COOKIE_KEEP.has(cookie.name) || cookie.value === "") continue
    if (!COOKIE_DOMAINS.some((domain) => cookie.domain.includes(domain))) continue
    if (seen.has(cookie.name)) continue
    seen.add(cookie.name)
    parts.push(`${cookie.name}=${cookie.value}`)
  }
  return parts.join("; ")
}
