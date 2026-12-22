/**
 * 百度 Cookie 处理。
 *
 * 两种来源分开处理：
 *
 * - **粘贴 / 备份导入**：走 `normalizeCookie` 白名单（`DUMATE_COOKIE_KEYS`），把用户
 *   从开发者工具里复制的整行裁到鉴权项，避免埋点/风控 Cookie 混进来。
 * - **浏览器 CDP 抓取**：走 `fromBrowserCookies`，保留**全部非空 Cookie**（同名取
 *   domain 更具体者）。上游除 passport 的 `BDUSS` 外还依赖 console 域会话
 *   （`bce-long-term-sessionid`）等若干项，白名单裁太干净会稳定 401。
 */
import { createHash } from "node:crypto"

import { DUMATE_COOKIE_KEYS, DUMATE_SESSION_COOKIE } from "../../shared/constants.ts"

/** 同名不同域时后者覆盖：CDP 返回顺序里靠后的那个才是有效值。 */
export interface RawCookie {
  name: string
  value: string
  domain?: string
}

/** 从整段 Cookie 头里挑出鉴权项，按白名单顺序拼回。 */
export function normalizeCookie(raw: string): string {
  const text = raw.trim().replace(/^cookie\s*:\s*/iu, "")
  if (text === "") return ""
  const picked = new Map<string, string>()
  for (const part of text.split(";")) {
    const index = part.indexOf("=")
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (value === "") continue
    const canonical = DUMATE_COOKIE_KEYS.find((key) => key.toLowerCase() === name.toLowerCase())
    if (canonical === undefined) continue
    picked.set(canonical, value)
  }
  return DUMATE_COOKIE_KEYS.filter((key) => picked.has(key))
    .map((key) => `${key}=${picked.get(key)}`)
    .join("; ")
}

/** CDP 抓到的 Cookie 列表 → 白名单 Cookie 头。 */
export function fromRawCookies(cookies: RawCookie[]): string {
  const picked = new Map<string, string>()
  for (const cookie of cookies) {
    const name = (cookie.name ?? "").trim()
    const value = (cookie.value ?? "").trim()
    if (name === "" || value === "") continue
    const canonical = DUMATE_COOKIE_KEYS.find((key) => key.toLowerCase() === name.toLowerCase())
    if (canonical === undefined) continue
    // 覆盖写入：同一 name 在多个 domain 下值不同，后者（CDP 顺序更靠后）才有效。
    picked.set(canonical, value)
  }
  return DUMATE_COOKIE_KEYS.filter((key) => picked.has(key))
    .map((key) => `${key}=${picked.get(key)}`)
    .join("; ")
}

/**
 * CDP 抓到的 Cookie 列表 → **全量**去重 Cookie 头（浏览器登录专用）。
 *
 * 与 `fromRawCookies` 的区别：不过白名单。上游 console 侧除 `BDUSS` 外还要会话
 * Cookie 等若干项，实测裁到白名单会 401；这里只做两件事——丢掉空值、同名取
 * domain 更具体的那个（`.console.bce.baidu.com` 胜过 `.baidu.com`）。
 */
export function fromBrowserCookies(cookies: RawCookie[]): string {
  const picked = new Map<string, RawCookie>()
  for (const cookie of cookies) {
    const name = (cookie.name ?? "").trim()
    const value = (cookie.value ?? "").trim()
    if (name === "" || value === "") continue
    const prev = picked.get(name)
    if (prev === undefined || (cookie.domain ?? "").length > (prev.domain ?? "").length) {
      picked.set(name, { name, value, domain: cookie.domain })
    }
  }
  return [...picked.values()].map((cookie) => `${cookie.name}=${cookie.value}`).join("; ")
}

/** `BDUSS` 的稳定摘要：同一份登录态永远同值，换账号则不同（账号去重用）。 */
export function ukFromCookie(cookie: string): string {
  const seed = cookieValue(cookie, "BDUSS") || cookieValue(cookie, "BDUSS_BFESS") || cookie
  return createHash("sha1").update(seed).digest("hex").slice(0, 16)
}

export function cookieValue(cookie: string, name: string): string {
  const pattern = new RegExp(`(?:^|[;\\s])${name}=([^;\\s]+)`, "u")
  return pattern.exec(cookie)?.[1]?.trim() ?? ""
}

/** 是否具备最小鉴权集：BDUSS（或 _BFESS 变体）必须有。 */
export function hasAuthCookie(cookie: string): boolean {
  return cookieValue(cookie, "BDUSS") !== "" || cookieValue(cookie, "BDUSS_BFESS") !== ""
}

/**
 * 是否已经拿到 BCE console 域会话。
 *
 * 浏览器登录必须等这一项：只有 `BDUSS` 说明 passport 登录完成了，但还没访问过
 * console 域，此时调 `/api/dumate/*` 一律 401（缺会话 Cookie）。
 */
export function hasConsoleSession(cookie: string): boolean {
  return (
    cookieValue(cookie, DUMATE_SESSION_COOKIE) !== "" || cookieValue(cookie, `${DUMATE_SESSION_COOKIE}_BFESS`) !== ""
  )
}

/** 拼好的 Cookie 头里实际带了几项（面板展示用，不泄露值）。 */
export function cookieCount(cookie: string): number {
  return cookie === "" ? 0 : cookie.split(";").filter((part) => part.includes("=")).length
}
