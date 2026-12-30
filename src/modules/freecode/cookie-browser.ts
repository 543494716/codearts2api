/**
 * Freecode 网页登录：拉起独立临时 profile 的浏览器打开 freecode.sh，
 * 用户在窗口里正常登录后，通过 CDP 自动抓取 `__Secure-freecode.session_token` Cookie。
 *
 * 流程：
 *   1. 独立临时 profile 启动 Chromium（可选 `--proxy-server` 走渠道代理），开远程调试端口；
 *   2. 窗口打开 freecode.sh 登录页，用户自行完成登录；
 *   3. 轮询 CDP `Network.getAllCookies`，筛出 freecode.sh 域的会话 Cookie；
 *   4. verify 校验登录态，save 落盘（新建账号或更新已有账号 Cookie）；
 *   5. 关闭浏览器并清理临时 profile；取消/超时/用户关闭浏览器都会结束并回状态。
 */
import type { ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"

import {
  cdpPageCookies,
  createTempProfile,
  findChromium,
  freePort,
  killTree,
  launchBrowser,
  removeProfile,
  sleep,
  type CdpCookie,
} from "../parallel-kit/browser.ts"
import { buildCookieHeader, extractSessionToken, FREECODE_COOKIE_NAME, normalizeFreecodeCookie } from "./protocol.ts"

export const FREECODE_COOKIE_LOGIN_TTL_MS = 10 * 60_000
const POLL_MS = 1500

export type CookieBrowserStatus = "idle" | "waiting" | "done" | "timeout" | "closed" | "error" | "cancelled"

export interface CookieBrowserState {
  status: CookieBrowserStatus
  error: string
  browser: string
  hint: string
  /** 正在补充 Cookie 的目标账号 id。 */
  targetId?: string
  accountId?: string
}

export interface FreecodeWebCapture {
  cookie: string
}

export interface FreecodeCookieIdentity {
  cookie: string
  userId: string
  email: string
}

export interface CookieLoginHooks {
  /** 校验抓到的 Cookie 是否已登录；未登录 / 不完整时抛错（下一次轮询继续等待）。 */
  verify(capture: FreecodeWebCapture): Promise<FreecodeCookieIdentity>
  /** 凭据可用后的落盘动作；返回账号 id 与提示文案。终态错误直接抛错。 */
  save(identity: FreecodeCookieIdentity, targetAccountId: string): Promise<{ accountId: string; message: string }>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function browserExecutable(): string | undefined {
  const override = (process.env["ZCODE_CHROME_PATH"] ?? "").trim()
  if (override !== "" && existsSync(override)) return override
  return findChromium()
}

function isFreecodeDomain(domain: string): boolean {
  const clean = String(domain ?? "")
    .replace(/^\./, "")
    .toLowerCase()
  return clean === "freecode.sh" || clean.endsWith(".freecode.sh")
}

/**
 * 从 CDP Cookie 中筛出 freecode.sh 域的全部 Cookie，并构造 Cookie 头。
 * 必须包含会话令牌；同名 Cookie 取非空值（优先 domain 更具体的）。
 */
export function freecodeCookiesToCapture(cookies: readonly CdpCookie[]): FreecodeWebCapture {
  const picked = new Map<string, string>()
  let token = ""
  for (const cookie of cookies) {
    if (!isFreecodeDomain(String(cookie.domain ?? ""))) continue
    const name = String(cookie.name ?? "").trim()
    const value = String(cookie.value ?? "").trim()
    if (name === "" || value === "") continue
    picked.set(name, value)
    if (name.toLowerCase() === FREECODE_COOKIE_NAME.toLowerCase()) token = value
  }
  if (token === "") return { cookie: "" }
  const header = buildCookieHeader([...picked.entries()])
  return { cookie: normalizeFreecodeCookie(header) }
}

export class FreecodeCookieBrowser {
  private child: ChildProcess | undefined
  private port = 0
  private profile = ""
  private running = false
  private targetAccountId = ""
  private exited = false
  private state: CookieBrowserState = { status: "idle", error: "", browser: "", hint: "" }

  constructor(
    private readonly hooks: CookieLoginHooks,
    private readonly ttlMs = FREECODE_COOKIE_LOGIN_TTL_MS,
  ) {}

  get active(): boolean {
    return this.running
  }

  async start(
    targetAccountId = "",
    options: { proxyServer?: string; origin?: string } = {},
  ): Promise<CookieBrowserState> {
    this.kill()
    const exe = browserExecutable()
    if (exe === undefined) {
      throw new Error("没有找到 Chrome 或 Edge；请安装其一，或改用「粘贴导入」填入 Cookie / cURL")
    }
    const port = await freePort(9960, 9999)
    const profile = createTempProfile("c2a-freecode")
    const proxyArgs =
      options.proxyServer !== undefined && options.proxyServer !== ""
        ? [`--proxy-server=${options.proxyServer}`, "--proxy-bypass-list=127.0.0.1;localhost"]
        : []
    const origin = options.origin ?? "https://freecode.sh"
    let child: ChildProcess
    try {
      child = await launchBrowser({
        exe,
        args: [
          `--remote-debugging-port=${port}`,
          `--user-data-dir=${profile}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-blink-features=AutomationControlled",
          "--exclude-switches=enable-automation",
          "--remote-allow-origins=*",
          "--window-size=1080,860",
          ...proxyArgs,
          `${origin}/`,
        ],
        cdpPort: port,
        visible: true,
      })
    } catch (error) {
      removeProfile(profile)
      throw new Error(`拉起浏览器失败：${messageOf(error)}`)
    }
    this.child = child
    this.port = port
    this.profile = profile
    this.targetAccountId = targetAccountId
    this.running = true
    this.exited = false
    this.state = {
      status: "waiting",
      error: "",
      browser: exe,
      hint: "浏览器已打开 freecode.sh；请在窗口中完成登录，登录成功后会自动抓取会话 Cookie 并保存",
      ...(targetAccountId !== "" ? { targetId: targetAccountId } : {}),
    }
    child.on("exit", () => {
      if (this.child === child) this.exited = true
    })
    void this.capture(profile)
    return { ...this.state }
  }

  poll(targetAccountId = ""): CookieBrowserState {
    if (targetAccountId !== "" && this.running && this.targetAccountId !== targetAccountId) {
      return { status: "idle", error: "", browser: "", hint: "没有进行中的浏览器登录" }
    }
    if (
      targetAccountId !== "" &&
      !this.running &&
      this.state.targetId !== undefined &&
      this.state.targetId !== targetAccountId
    ) {
      return { status: "idle", error: "", browser: "", hint: "没有进行中的浏览器登录" }
    }
    return { ...this.state }
  }

  cancel(targetAccountId = ""): { ok: boolean } {
    if (this.running && (targetAccountId === "" || targetAccountId === this.targetAccountId)) {
      const target = this.targetAccountId
      this.kill()
      this.state = { status: "cancelled", error: "", browser: "", hint: "已取消浏览器登录", targetId: target }
    }
    return { ok: true }
  }

  dispose(): void {
    this.kill()
  }

  private async capture(profile: string): Promise<void> {
    const startedAt = Date.now()
    let lastTested = ""
    let lastTestedAt = 0
    let missing = 0
    try {
      while (this.running && this.profile === profile) {
        if (Date.now() - startedAt > this.ttlMs) {
          this.finish("timeout", "等待登录超时（10 分钟），已关闭浏览器，请重试")
          return
        }
        const cookies = await cdpPageCookies(this.port, /freecode\.sh/i)
        if (cookies === undefined || cookies.length === 0) {
          missing += 1
          if (this.exited && missing >= 3) {
            this.finish("closed", "浏览器已关闭，未获取到登录 Cookie")
            return
          }
          await sleep(POLL_MS)
          continue
        }
        missing = 0
        const capture = freecodeCookiesToCapture(cookies)
        const token = extractSessionToken(capture.cookie)
        if (token === "") {
          await sleep(POLL_MS)
          continue
        }
        if (capture.cookie === lastTested && Date.now() - lastTestedAt < 3000) {
          await sleep(POLL_MS)
          continue
        }
        lastTested = capture.cookie
        lastTestedAt = Date.now()
        let identity: FreecodeCookieIdentity
        try {
          identity = await this.hooks.verify(capture)
        } catch {
          // 会话还没生效 / 仍在登录流程中：继续等
          await sleep(POLL_MS)
          continue
        }
        if (!this.running || this.profile !== profile) return
        const target = this.targetAccountId
        let saved: { accountId: string; message: string }
        try {
          saved = await this.hooks.save(identity, target)
        } catch (error) {
          this.finish("error", messageOf(error))
          return
        }
        this.kill()
        this.state = {
          status: "done",
          error: "",
          browser: "",
          hint: saved.message,
          targetId: target,
          accountId: saved.accountId,
        }
        return
      }
    } catch (error) {
      if (this.running && this.profile === profile) this.finish("error", messageOf(error))
    }
  }

  private finish(status: CookieBrowserStatus, message: string): void {
    const target = this.targetAccountId
    this.kill()
    this.state = {
      status,
      error: message,
      browser: "",
      hint: message,
      ...(target !== "" ? { targetId: target } : {}),
    }
  }

  private kill(): void {
    this.running = false
    const child = this.child
    const profile = this.profile
    this.child = undefined
    this.port = 0
    this.profile = ""
    this.exited = false
    killTree(child)
    if (profile !== "") {
      const timer = setTimeout(() => removeProfile(profile), 3000)
      timer.unref?.()
    }
  }
}
