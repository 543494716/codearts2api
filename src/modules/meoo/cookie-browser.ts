/**
 * Meoo 网页登录：拉起独立 profile 的浏览器，通过 CDP 自动抓取 meoo.com 的网页 Cookie。
 *
 * 为什么需要：
 * - Meoo 每日签到（每日登录奖励，登录即到账积分）只认网页登录态 Cookie；
 * - 设备码授权只发个人 AK，不返回 Cookie；
 * - 网页 Cookie 可能含 HttpOnly，页面 JS 读不到，只能从浏览器进程自己的 Cookie 库取。
 *
 * 流程（与 dumate / lingxi / codar 的浏览器登录一致）：
 *   1. 用独立临时 profile 启动 Chromium 内核浏览器并开远程调试端口；
 *   2. 窗口直接打开 https://meoo.com/，用户在窗口中正常登录；
 *   3. 通过 CDP `Network.getAllCookies` 读取全部 Cookie，筛出 meoo.com 域并拼成 Cookie 头；
 *   4. 用 Cookie 调用 `/api/v1/user/me` 校验登录态；成功后交给 hooks.save 落盘并立即尝试签到；
 *   5. 关闭浏览器并清理临时 profile。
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
import { MEOO_WEB_URL } from "./protocol.ts"

export const COOKIE_LOGIN_TTL_MS = 10 * 60_000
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

export interface MeooIdentity {
  userId: string
  username: string
  name: string
}

export interface CookieBrowserHooks {
  /** 校验 Cookie 并识别身份；未登录时抛错（下一次轮询继续重试）。 */
  verify(cookie: string): Promise<MeooIdentity>
  /** Cookie 可用后的落盘动作；返回账号 id 与提示文案。身份不匹配等终态错误直接抛错。 */
  save(cookie: string, identity: MeooIdentity, targetAccountId: string): Promise<{ accountId: string; message: string }>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 优先用宿主探测好的 ZCODE_CHROME_PATH（已按 Chrome→360→Edge 排序），否则退回通用查找。 */
function browserExecutable(): string | undefined {
  const override = (process.env["ZCODE_CHROME_PATH"] ?? "").trim()
  if (override !== "" && existsSync(override)) return override
  return findChromium()
}

/** 从 CDP Cookie 中筛出 meoo.com 域并拼成 Cookie 请求头（同名取最后出现的值）。 */
export function meooCookieHeader(cookies: readonly CdpCookie[]): string {
  const values = new Map<string, string>()
  for (const cookie of cookies) {
    const domain = String(cookie.domain ?? "")
      .replace(/^\./, "")
      .toLowerCase()
    if (domain !== "meoo.com" && !domain.endsWith(".meoo.com")) continue
    const name = String(cookie.name ?? "").trim()
    const value = String(cookie.value ?? "")
    if (name === "" || value === "") continue
    values.set(name, value)
  }
  return [...values.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `${name}=${value}`)
    .join("; ")
}

export class CookieBrowser {
  private child: ChildProcess | undefined
  private port = 0
  private profile = ""
  private running = false
  private targetAccountId = ""
  private exited = false
  private cleanupTimer: NodeJS.Timeout | undefined
  private state: CookieBrowserState = { status: "idle", error: "", browser: "", hint: "" }

  constructor(
    private readonly hooks: CookieBrowserHooks,
    private readonly ttlMs = COOKIE_LOGIN_TTL_MS,
  ) {}

  get active(): boolean {
    return this.running
  }

  async start(targetAccountId = ""): Promise<CookieBrowserState> {
    this.kill()
    const exe = browserExecutable()
    if (exe === undefined) {
      throw new Error("没有找到 Chrome 或 Edge；请安装其一，或手动粘贴 meoo.com Cookie")
    }
    const port = await freePort(9960, 9999)
    const profile = createTempProfile("c2a-meoo")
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
          MEOO_WEB_URL,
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
      hint: "浏览器已打开 meoo.com，请在窗口中登录；登录成功后会自动抓取 Cookie 并尝试领取每日登录积分（如 500 积分）",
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
    if (this.cleanupTimer !== undefined) {
      clearTimeout(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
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
        const cookies = await cdpPageCookies(this.port, /meoo\.com/i)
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
        const header = meooCookieHeader(cookies)
        if (header === "" || (header === lastTested && Date.now() - lastTestedAt < 5000)) {
          await sleep(POLL_MS)
          continue
        }
        lastTested = header
        lastTestedAt = Date.now()
        let identity: MeooIdentity
        try {
          identity = await this.hooks.verify(header)
        } catch {
          // 还没登录 / Cookie 不完整：继续等待用户在窗口里完成登录。
          await sleep(POLL_MS)
          continue
        }
        if (!this.running || this.profile !== profile) return
        const target = this.targetAccountId
        let saved: { accountId: string; message: string }
        try {
          saved = await this.hooks.save(header, identity, target)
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
