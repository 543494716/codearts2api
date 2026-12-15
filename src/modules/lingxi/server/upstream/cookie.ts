/**
 * 从用户粘贴的一行内容里解析 `wps_sid` 与 `uid`。
 *
 * 支持三种形态（与灵犀面板的粘贴口径一致）：
 *   1. 裸 wps_sid 值；
 *   2. `wps_sid=xxx; uid=yyy; wpsua=...` 整段 Cookie；
 *   3. `Cookie: wps_sid=xxx; ...`（带前缀）。
 */
export interface ParsedCookie {
  sid: string
  uid: string
  /** 整段 Cookie（含 wpsua/csrf 等）；只粘了裸 sid 时为空串。 */
  raw: string
}

function cookieValue(raw: string, name: string): string {
  const pattern = new RegExp(`(?:^|[;\\s])${name}=([^;\\s]+)`, "iu")
  const match = pattern.exec(raw)
  return match?.[1]?.trim() ?? ""
}

export function parseCookieLine(line: string): ParsedCookie {
  const text = line.trim().replace(/^cookie\s*:\s*/iu, "")
  if (text === "") return { sid: "", uid: "", raw: "" }

  const sid = cookieValue(text, "wps_sid")
  const uid = cookieValue(text, "uid")

  if (sid !== "") {
    const hasMore = /(?:wpsua|csrf)=/iu.test(text)
    return { sid, uid, raw: hasMore ? text : "" }
  }
  // 裸 sid：没有 `wps_sid=` 键，整行本身就是令牌。
  if (/[;=]/u.test(text)) return { sid: "", uid: "", raw: "" }
  return { sid: text, uid, raw: "" }
}

/** uid 缺失时的回落标识（与灵犀面板一致：sid-<末 8 位>）。 */
export function fallbackUid(sid: string): string {
  return `sid-${sid.length > 8 ? sid.slice(-8) : sid}`
}
