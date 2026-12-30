/**
 * Capy 网页登录：拉起独立 profile 的浏览器打开 capy.ai 登录页，通过 CDP 自动抓取 Clerk Cookie。
 *
 * 为什么需要：Capy 由 Clerk 托管登录（支持邮箱密码 / 邮箱验证码 / Google 等），网页端登录态
 * 保存在 Clerk 的 HttpOnly Cookie（`__client`、`__session`）里，页面 JS 读不到；用独立浏览器
 * 窗口完成登录后从浏览器进程自己的 Cookie 库取最稳妥，也支持任意网页端登录方式。
 *
 * 流程（与 Meoo / Codar 等平行渠道的浏览器登录一致）：
 *   1. 用独立临时 profile 启动 Chromium 内核浏览器（可选 `--proxy-server` 走渠道代理）并开远程调试端口；
 *   2. 窗口直接打开 https://capy.ai/sign-in，用户在窗口中正常登录；
 *   3. 通过 CDP `Network.getAllCookies` 读取全部 Cookie，筛出 capy.ai / clerk.capy.ai 域的 `__client` / `__session`；
 *   4. 解析出 client JWT / sessionId 并换取 session JWT、读取 /me 校验登录态；
 *   5. 成功后交给 hooks.save 落盘（自动签发 API Key、绑定并上线设备隧道、刷新免费模型目录）；
 *   6. 关闭浏览器并清理临时 profile。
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
import { CAPY_WEB_SIGN_IN_URL } from "./protocol.ts"

export const CAPY_COOKIE_LOGIN_TTL_MS = 10 * 60_000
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

/** 从浏览器 Cookie 里筛出的 Capy / Clerk 登录凭据。 */
export interface CapyWebCapture {
  /** Clerk `__client` Cookie（client token JWT）。 */
  clientJwt: string
  /** Clerk `__session` Cookie（会话 JWT，可能为空：Clerk 各版本/策略不同）。 */
  session: string
}

export interface CapyCookieIdentity {
  clientJwt: string
  sessionId: string
  userId: string
  email: string
  name: string
}

export interface CookieLoginHooks {
  /** 校验抓到 Cookie 是否已登录；未登录 / Cookie 不完整时抛错（下一次轮询继续重试）。 */
  verify(capture: CapyWebCapture): Promise<CapyCookieIdentity>
  /** 凭据可用后的落盘动作；返回账号 id 与提示文案。身份不匹配等终态错误直接抛错。 */
  save(identity: CapyCookieIdentity, targetAccountId: string): Promise<{ accountId: string; message: string }>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 优先用宿主探测好的 ZCODE_CHROME_PATH，否则退回通用查找。 */
function browserExecutable(): string | undefined {
  const override = (process.env["ZCODE_CHROME_PATH"] ?? "").trim()
  if (override !== "" && existsSync(override)) return override
  return findChromium()
}

function isCapyDomain(domain: string): boolean {
  const clean = String(domain ?? "")
    .replace(/^\./, "")
    .toLowerCase()
  return clean === "capy.ai" || clean.endsWith(".capy.ai")
}

/**
 * 从 CDP Cookie 中筛出 Capy / Clerk 登录凭据：
 * - `__client`（client token JWT）优先取 `clerk.capy.ai` 域上的那份；
 * - `__session`（会话 JWT）取 `capy.ai` 域上的那份。
 */
export function capyCookiesToCapture(cookies: readonly CdpCookie[]): CapyWebCapture {
  let clientJwt = ""
  let clientFromClerk = false
  let session = ""
  for (const cookie of cookies) {
    if (!isCapyDomain(String(cookie.domain ?? ""))) continue
    const name = String(cookie.name ?? "").trim()
    const value = String(cookie.value ?? "").trim()
    if (name === "" || value === "") continue
    const domain = String(cookie.domain ?? "").toLowerCase()
    if (name === "__client") {
      const isClerk = domain.includes("clerk.")
      if (clientJwt === "" || (isClerk && !clientFromClerk)) {
        clientJwt = value
        clientFromClerk = isClerk
      }
    } else if (name === "__session") {
      // 同名多域时取更“像 JWT”的那条
      if (session === "" || value.split(".").length === 3) session = value
    }
  }
  return { clientJwt, session }
}

export class CapyCookieBrowser {
  private child: ChildProcess | undefined
  private port = 0
  private profile = ""
  private running = false
  private targetAccountId = ""
  private exited = false
  private state: CookieBrowserState = { status: "idle", error: "", browser: "", hint: "" }

  constructor(
    private readonly hooks: CookieLoginHooks,
    private readonly ttlMs = CAPY_COOKIE_LOGIN_TTL_MS,
  ) {}

  get active(): boolean {
    return this.running
  }

  async start(targetAccountId = "", proxyServer = ""): Promise<CookieBrowserState> {
    this.kill()
    const exe = browserExecutable()
    if (exe === undefined) {
      throw new Error("没有找到 Chrome 或 Edge；请安装其一，或改用账号密码登录 / 手动粘贴凭据")
    }
    const port = await freePort(9960, 9999)
    const profile = createTempProfile("c2a-capy")
    const proxyArgs =
      proxyServer !== "" ? [`--proxy-server=${proxyServer}`, "--proxy-bypass-list=127.0.0.1;localhost"] : []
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
          CAPY_WEB_SIGN_IN_URL,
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
      hint: "浏览器已打开 Capy 登录页（capy.ai/sign-in），请在窗口中完成登录（邮箱密码 / 邮箱验证码 / Google 均可）；登录成功后会自动抓取 Clerk Cookie、换取会话并绑定在线设备",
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
        const cookies = await cdpPageCookies(this.port, /capy\.ai/i)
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
        const capture = capyCookiesToCapture(cookies)
        const signature = `${capture.clientJwt}|${capture.session}`
        if (capture.clientJwt === "" || (signature === lastTested && Date.now() - lastTestedAt < 5000)) {
          await sleep(POLL_MS)
          continue
        }
        lastTested = signature
        lastTestedAt = Date.now()
        let identity: CapyCookieIdentity
        try {
          identity = await this.hooks.verify(capture)
        } catch {
          // 还没登录 / Cookie 不完整 / 网页会话尚未就绪：继续等待用户在窗口里完成登录。
          await sleep(POLL_MS)
          continue
        }
        if (!this.running || this.profile !== profile) return
        const target = this.targetAccountId
        let saved: { accountId: string; message: string }
        try {
          saved = await this.hooks.save(identity, target)
        } catch (error) {
          // 终态错误（如 Cookie 属于其他账号、账号已被删除）：停止并把原因回给前端。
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
      // 浏览器刚退出时文件仍被占用，稍后再清理临时 profile；失败不影响主流程。
      const timer = setTimeout(() => removeProfile(profile), 3000)
      timer.unref?.()
    }
  }
}
