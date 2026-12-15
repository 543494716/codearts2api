/**
 * 百度 Cookie 处理。
 *
 * 上游只认 8 个鉴权 Cookie（见 `KUKU_COOKIE_KEYS`）。实测把浏览器里所有域名的
 * Cookie 原样拼进去会被判「未登录」(`errno=-6`) —— 所以任何入口（CDP 抓取、
 * 备份导入）都必须先过一遍白名单。
 */
import { KUKU_COOKIE_KEYS } from "../../shared/constants.ts"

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
    const canonical = KUKU_COOKIE_KEYS.find((key) => key.toLowerCase() === name.toLowerCase())
    if (canonical === undefined) continue
    picked.set(canonical, value)
  }
  return KUKU_COOKIE_KEYS.filter((key) => picked.has(key))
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
    const canonical = KUKU_COOKIE_KEYS.find((key) => key.toLowerCase() === name.toLowerCase())
    if (canonical === undefined) continue
    // 覆盖写入：同一 name 在多个 domain 下值不同，后者（CDP 顺序更靠后）才有效。
    picked.set(canonical, value)
  }
  return KUKU_COOKIE_KEYS.filter((key) => picked.has(key))
    .map((key) => `${key}=${picked.get(key)}`)
    .join("; ")
}

export function cookieValue(cookie: string, name: string): string {
  const pattern = new RegExp(`(?:^|[;\\s])${name}=([^;\\s]+)`, "u")
  return pattern.exec(cookie)?.[1]?.trim() ?? ""
}

/** 是否具备最小鉴权集：BDUSS（或 _BFESS 变体）必须有。 */
export function hasAuthCookie(cookie: string): boolean {
  return cookieValue(cookie, "BDUSS") !== "" || cookieValue(cookie, "BDUSS_BFESS") !== ""
}

/** 拼好的 Cookie 头里实际带了几项（面板展示用，不泄露值）。 */
export function cookieCount(cookie: string): number {
  return cookie === "" ? 0 : cookie.split(";").filter((part) => part.includes("=")).length
}
