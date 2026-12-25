/**
 * TeleAgent（天翼星辰）账号密码登录 → operationToken（JWT）。
 *
 * 移植自 teleagent-ctyun-main/lib/login.js（社区逆向 teleagent-keepalive v1.3.0）：
 *   1. GET  /upms/public/auth/getRsaPublicKey     取 RSA 公钥 + keyId
 *   2. POST /upms/public/captcha/get               blockPuzzle 滑块图（本地解码识别缺口）
 *   3. POST /upms/public/auth/accountNameLogin     密码装在 AES-128-GCM 密文里（密钥经 RSA-OAEP 封装）
 *   4. GET  登录返回的 redirectUri（带 code）       → Set-Cookie: operationToken
 */
import { createCipheriv, createPublicKey, publicEncrypt, randomBytes, randomUUID, constants } from "node:crypto"
import { inflateSync } from "node:zlib"

import {
  UPMS_API,
  MGR_BASE,
  SUPER_CLIENT_ID,
  SUPER_REDIRECT,
  LOGIN_UA,
  LOGIN_REFERER,
  b64Encode,
  briefUrl,
  cookieTrace,
  issuedValue,
  jarValue,
  mergeSetCookies,
  cleanToken,
  normalizeToken,
  type CookieEntry,
} from "./protocol.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface LoginLog {
  info(tag: string, message: string): void
  warn(tag: string, message: string): void
  error(tag: string, message: string): void
}

export interface LoginResult {
  operationToken: string
  expiresAt: number
  refreshToken: string
}

interface PngImage {
  width: number
  height: number
  ch: number
  data: Buffer
}

interface Blob {
  n: number
  x: number
  y: number
  w: number
  h: number
}

export class TeleagentLogin {
  constructor(private readonly log?: LoginLog) {}

  private async req(
    url: string,
    opts: {
      method?: string
      body?: Record<string, any>
      headers?: Record<string, string>
      redirect?: "follow" | "manual" | "error"
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "User-Agent": LOGIN_UA,
      Origin: "https://www.teleai.com.cn",
      Referer: LOGIN_REFERER,
      ...(opts.headers ?? {}),
    }
    if (opts.body !== undefined) headers["Content-Type"] = "application/json"
    try {
      return await fetch(url, {
        method: opts.method ?? "POST",
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        redirect: opts.redirect ?? "follow",
        signal: AbortSignal.timeout(20_000),
      })
    } catch (error: any) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new Error(`请求超时（20s）：${new URL(url).host}，部署机到该域名网络不通或过慢`)
      }
      if (error?.cause?.code) throw new Error(`网络错误 ${error.cause.code}: ${new URL(url).host}`)
      throw error
    }
  }

  private async postJson(path: string, body: Record<string, any>): Promise<any> {
    const res = await this.req(`${UPMS_API}${path}`, { body })
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`${path} 响应非 JSON（HTTP ${res.status}）`)
    }
  }

  /** 极简 PNG 解码（8bit 非隔行 RGB/RGBA，够用于滑块图）。 */
  decodePng(buf: Buffer): PngImage {
    if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("不是 PNG")
    let off = 8
    let width = 0
    let height = 0
    let bitDepth = 0
    let colorType = 0
    const idat: Buffer[] = []
    while (off < buf.length) {
      const len = buf.readUInt32BE(off)
      const type = buf.toString("ascii", off + 4, off + 8)
      const data = buf.subarray(off + 8, off + 8 + len)
      if (type === "IHDR") {
        width = data.readUInt32BE(0)
        height = data.readUInt32BE(4)
        bitDepth = data[8]
        colorType = data[9]
        if (data[12] !== 0) throw new Error("不支持隔行 PNG")
      } else if (type === "IDAT") idat.push(data)
      else if (type === "IEND") break
      off += 12 + len
    }
    if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error("不支持的 PNG 格式")
    const ch = colorType === 6 ? 4 : 3
    const raw = inflateSync(Buffer.concat(idat))
    const stride = width * ch
    const out = Buffer.alloc(height * stride)
    let pos = 0
    for (let y = 0; y < height; y++) {
      const filter = raw[pos++]
      const line = raw.subarray(pos, pos + stride)
      pos += stride
      const cur = out.subarray(y * stride, (y + 1) * stride)
      const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride)
      for (let x = 0; x < stride; x++) {
        const a = x >= ch ? cur[x - ch] : 0
        const b = prev[x]
        const c = x >= ch ? prev[x - ch] : 0
        let v = line[x]
        if (filter === 1) v += a
        else if (filter === 2) v += b
        else if (filter === 3) v += (a + b) >> 1
        else if (filter === 4) {
          const p = a + b - c
          const pa = Math.abs(p - a)
          const pb = Math.abs(p - b)
          const pc = Math.abs(p - c)
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
        }
        cur[x] = v & 0xff
      }
    }
    return { width, height, ch, data: out }
  }

  /** 找原图里所有白色描边连通块。 */
  whiteBlobs(img: PngImage): Blob[] {
    const { width, height, ch, data } = img
    const isWhite = (x: number, y: number) => {
      const i = (y * width + x) * ch
      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]
      return Math.min(r, g, b) > 225 && Math.max(r, g, b) - Math.min(r, g, b) < 18
    }
    const seen = new Uint8Array(width * height)
    const out: Blob[] = []
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (seen[y * width + x] || !isWhite(x, y)) continue
        const stack: [number, number][] = [[x, y]]
        seen[y * width + x] = 1
        let n = 0
        let minX = x
        let maxX = x
        let minY = y
        let maxY = y
        while (stack.length > 0) {
          const [cx, cy] = stack.pop()!
          n++
          if (cx < minX) minX = cx
          if (cx > maxX) maxX = cx
          if (cy < minY) minY = cy
          if (cy > maxY) maxY = cy
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = cx + dx
              const ny = cy + dy
              if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
              if (seen[ny * width + nx] || !isWhite(nx, ny)) continue
              seen[ny * width + nx] = 1
              stack.push([nx, ny])
            }
          }
        }
        out.push({ n, x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 })
      }
    }
    return out.sort((a, b) => b.n - a.n)
  }

  /** 缺口定位（主算法）：拿 jigsaw 拼图块去原图里做像素匹配（SAD）。 */
  solveOffsetByTemplate(origPng: Buffer, jigsawPng: Buffer): number | null {
    const orig = this.decodePng(origPng)
    const jig = this.decodePng(jigsawPng)
    if (jig.ch !== 4) return null
    const pts: [number, number, number, number, number][] = []
    let bx = Infinity
    let by = Infinity
    let bxx = -1
    let byy = -1
    for (let y = 0; y < jig.height; y++) {
      for (let x = 0; x < jig.width; x++) {
        const i = (y * jig.width + x) * jig.ch
        if (jig.data[i + 3] < 128) continue
        pts.push([x, y, jig.data[i], jig.data[i + 1], jig.data[i + 2]])
        if (x < bx) bx = x
        if (x > bxx) bxx = x
        if (y < by) by = y
        if (y > byy) byy = y
      }
    }
    if (pts.length < 200) return null
    const jw = bxx - bx + 1
    const jh = byy - by + 1
    const sadAt = (dx: number, dy: number) => {
      let sum = 0
      for (const p of pts) {
        const ox = dx + p[0]
        const oy = dy + p[1]
        if (ox < 0 || oy < 0 || ox >= orig.width || oy >= orig.height) return Infinity
        const oi = (oy * orig.width + ox) * orig.ch
        sum += Math.abs(orig.data[oi] - p[2]) + Math.abs(orig.data[oi + 1] - p[3]) + Math.abs(orig.data[oi + 2] - p[4])
      }
      return sum / pts.length
    }
    const cands = this.whiteBlobs(orig).filter(
      (b) => b.n > 100 && Math.abs(b.w - jw) <= 4 && Math.abs(b.h - jh) <= 4 && Math.abs(b.y - by) <= 5,
    )
    let best: { x: number; sad: number } | null = null
    for (const b of cands) {
      const dx0 = b.x - bx
      const dy0 = b.y - by
      for (let dy = dy0 - 2; dy <= dy0 + 2; dy++) {
        for (let dx = dx0 - 2; dx <= dx0 + 2; dx++) {
          const s = sadAt(dx, dy)
          if (!best || s < best.sad) best = { x: dx + bx, sad: s }
        }
      }
    }
    return best && best.sad < 260 ? Math.max(0, best.x) : null
  }

  /** 兜底：只看白块（没有 jigsaw 图时用）。 */
  solveOffset(origPng: Buffer): number {
    const blobs = this.whiteBlobs(this.decodePng(origPng)).filter((b) => b.n > 60)
    if (blobs.length === 0) throw new Error("滑块图未识别到缺口")
    return Math.max(0, blobs[0].x - 2)
  }

  aesEcbBase64(key: string, plain: string): string {
    const c = createCipheriv("aes-128-ecb", Buffer.from(key, "utf8"), null)
    return b64Encode(Buffer.concat([c.update(plain, "utf8"), c.final()]))
  }

  /** 滑块（最多 6 轮；间隔 2s 避免触发风控）。 */
  async solveCaptcha(): Promise<{ captchaVerification: string }> {
    for (let i = 0; i < 6; i++) {
      if (i > 0) await sleep(2000)
      const r = await this.postJson("/upms/public/captcha/get", { captchaType: "blockPuzzle" })
      const d = r?.repData
      if (!d?.originalImageBase64) throw new Error("验证码图获取失败")
      const origBuf = Buffer.from(d.originalImageBase64, "base64")
      let x: number | null = null
      if (d.jigsawImageBase64) {
        try {
          x = this.solveOffsetByTemplate(origBuf, Buffer.from(d.jigsawImageBase64, "base64"))
        } catch {
          /* 模板法异常就走兜底 */
        }
      }
      if (x === null) {
        try {
          x = this.solveOffset(origBuf)
        } catch (error: any) {
          this.log?.warn("Login", `滑块图识别失败（第 ${i + 1} 次）：${error.message}，换一张`)
          continue
        }
      }
      const pointJson = JSON.stringify({ x, y: 5 })
      const check = await this.postJson("/upms/public/captcha/check", {
        captchaType: "blockPuzzle",
        pointJson: this.aesEcbBase64(d.secretKey, pointJson),
        token: d.token,
      })
      if (check?.repCode === "0000") {
        return { captchaVerification: this.aesEcbBase64(d.secretKey, `${d.token}---${pointJson}`) }
      }
      this.log?.warn("Login", `滑块校验未通过（x=${x}），换一张重试（第 ${i + 1} 次）`)
    }
    throw new Error("滑块连续 6 次未通过")
  }

  /** 轻量校验：拿到的 token 是否真能用（instance/list 200）。 */
  async verifyToken(token: string): Promise<boolean | null> {
    try {
      const r = await fetch(`${MGR_BASE}/instance/list`, {
        headers: { "User-Agent": LOGIN_UA, Cookie: `operationToken=${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
      if (r.status === 200) return true
      const body = await r.text().catch(() => "")
      this.log?.warn("Login", `operationToken 校验异常：HTTP ${r.status} ${String(body).slice(0, 120)}`)
      return false
    } catch (error: any) {
      this.log?.warn("Login", `operationToken 校验请求失败：${error.message}`)
      return null
    }
  }

  /** 跟随跳转链 → operationToken（回跳未直接 Set-Cookie 时的兜底）。 */
  private async followRedirectForToken(startUrl: string, trace: string[] = []): Promise<string> {
    let current = startUrl
    try {
      current = new URL(startUrl, SUPER_REDIRECT).toString()
    } catch {
      /* 保持原样 */
    }
    const jar: CookieEntry[] = []
    for (let hop = 0; hop < 10 && current; hop++) {
      let res: Response
      let hopHost = ""
      try {
        hopHost = new URL(current).hostname
      } catch {
        /* 空 */
      }
      try {
        res = await fetch(current, {
          method: "GET",
          headers: { "User-Agent": LOGIN_UA, Cookie: this.jarHeader(jar, current) },
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
        })
      } catch (error: any) {
        throw new Error(`跳转链请求失败（${new URL(current).host}）: ${error.message}`)
      }
      const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []
      mergeSetCookies(jar, cookies, hopHost)
      const loc = res.headers.get("location")
      let next = ""
      if (loc) {
        try {
          next = briefUrl(new URL(loc, current).toString())
        } catch {
          next = loc.slice(0, 80)
        }
      }
      trace.push(
        `#${hop + 1} ${briefUrl(current)} ${res.status}${next ? ` -> ${next}` : ""} cookie:[${cookieTrace(cookies, hopHost)}]`,
      )
      const hopToken = jarValue(jar, "operationToken") || issuedValue(cookies, "operationToken", hopHost)
      if (hopToken) return hopToken
      if (res.status >= 300 && res.status < 400 && loc) {
        current = new URL(loc, current).toString()
        continue
      }
      const html = await res.text()
      const tk = html.match(/operationToken["'\s:=]+([A-Za-z0-9._~-]{20,})/)
      if (tk) return tk[1]
      const m =
        html.match(/window\.location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/) ||
        html.match(/location\.replace\(\s*['"]([^'"]+)['"]\s*\)/)
      if (m) {
        current = new URL(m[1], current).toString()
        continue
      }
      const hint = (html.match(/"(?:code|message|msg)"\s*:\s*"([^"]{1,80})"/g) || []).slice(0, 3).join("; ")
      if (hint) trace.push(`页面提示 ${hint}`)
      break
    }
    this.log?.warn("Login", `跳转链轨迹：${trace.join(" | ")}`)
    throw new Error(`跳转链未拿到 operationToken｜${trace.join(" | ")}`.slice(0, 800))
  }

  private jarHeader(jar: CookieEntry[], url = ""): string {
    let host = ""
    let pathname = "/"
    try {
      const u = new URL(url)
      host = u.hostname
      pathname = u.pathname
    } catch {
      /* 无 url 时全发 */
    }
    const best = new Map<string, CookieEntry>()
    for (const c of jar) {
      if (!c.value) continue
      const h = host.toLowerCase().replace(/^\./, "")
      const hostOk = !c.domain || h === c.domain || h.endsWith(`.${c.domain}`)
      const pathOk = !c.path || pathname === c.path || pathname.startsWith(c.path.endsWith("/") ? c.path : `${c.path}/`)
      if (host !== "" && !(hostOk && pathOk)) continue
      const prev = best.get(c.name)
      if (!prev || c.path.length > prev.path.length) best.set(c.name, c)
    }
    return [...best.values()].map((c) => `${c.name}=${c.value}`).join("; ")
  }

  /** 账号密码登录 → operationToken。 */
  async loginByPassword(account: string, password: string): Promise<LoginResult> {
    if (!account || !password) throw new Error("账号或密码为空")
    account = String(account).trim().toLowerCase() // AAD 绑定：服务端按小写账号解密

    const keyRes: any = await this.req(`${UPMS_API}/upms/public/auth/getRsaPublicKey`, { method: "GET" }).then((r) =>
      r.json(),
    )
    if (!keyRes || keyRes.code !== "10980001") throw new Error(`获取公钥失败: ${keyRes?.message ?? ""}`)
    const { publicKey, keyId } = keyRes.data

    const captcha = await this.solveCaptcha()

    const aesKey = randomBytes(16)
    const iv = randomBytes(12)
    const timestamp = Date.now()
    const requestId = randomUUID()
    const aad = `loginName=${account}&keyId=${keyId}&timestamp=${timestamp}&requestId=${requestId}&clientId=${SUPER_CLIENT_ID}`

    const gcm = createCipheriv("aes-128-gcm", aesKey, iv)
    gcm.setAAD(Buffer.from(aad, "utf8"))
    const ct = Buffer.concat([gcm.update(password, "utf8"), gcm.final()])
    const tag = gcm.getAuthTag()
    const pub = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" })
    const encryptedKeyIv = publicEncrypt(
      { key: pub, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      Buffer.concat([aesKey, iv]),
    )

    const body = {
      loginName: account,
      keyId,
      timestamp,
      requestId,
      redirectUri: SUPER_REDIRECT,
      clientId: SUPER_CLIENT_ID,
      encryptedKeyIv: b64Encode(encryptedKeyIv),
      ciphertext: b64Encode(ct),
      tag: b64Encode(tag),
      invitationCode: "",
      captchaCheckResult: captcha,
      publicKey,
    }
    const loginRes = await this.req(`${UPMS_API}/upms/public/auth/accountNameLogin`, {
      method: "POST",
      body,
      headers: { Origin: "https://www.teleai.com.cn", Referer: LOGIN_REFERER },
    })
    const login: any = await loginRes.json().catch(() => null)
    if (!login || login.code !== "10980001") {
      const msg = login?.message || "登录失败"
      throw new Error(login?.code ? `${msg}（code=${login.code}）` : msg)
    }
    const data = login.data || {}
    this.log?.info("Login", `密码校验通过，账号 ${account.slice(0, 3)}****${account.slice(-2)}`)

    // 回跳 superCowork 入口 + ?code=xxx → Set-Cookie: operationToken
    const redirect = String(data.redirectUri || SUPER_REDIRECT)
    if (!redirect.includes("agent.teleai.com.cn")) {
      throw new Error(`服务端返回的回跳地址不是 agent 域（${redirect.slice(0, 60)}），superCowork 通道可能已变更`)
    }
    const cbRes = await this.req(redirect, { method: "GET", redirect: "manual" })
    const cookies = typeof cbRes.headers.getSetCookie === "function" ? cbRes.headers.getSetCookie() : []
    const cbHost = (() => {
      try {
        return new URL(redirect).hostname
      } catch {
        return "agent.teleai.com.cn"
      }
    })()
    const jar = mergeSetCookies([], cookies, cbHost)
    const hopTrace = [`回跳 ${cbRes.status} ${briefUrl(redirect)} cookie:[${cookieTrace(cookies, cbHost)}]`]
    let token = jarValue(jar, "operationToken")
    if (!token) {
      const issued = issuedValue(cookies, "operationToken", cbHost)
      if (issued) token = issued
    }
    if (!token) {
      const loc = cbRes.headers.get("location")
      if (cbRes.status >= 300 && cbRes.status < 400 && loc) {
        token = await this.followRedirectForToken(loc, hopTrace)
      } else {
        throw new Error(`回跳未拿到 operationToken（状态 ${cbRes.status}，无跳转头）｜${hopTrace.join(" | ")}`)
      }
    }
    this.log?.info("Login", "已换取 operationToken（agent 域回跳）")
    await this.verifyToken(token)
    return {
      operationToken: token,
      expiresAt: Number(data.expiresAt) || 0,
      refreshToken: String(data.refreshToken || ""),
    }
  }

  /** 从任意文本（Cookie 串、JSON、页面文本）中找出 TeleAgent 登录 JWT。 */
  findTokenInText(raw: string): string | undefined {
    const NAMES = [
      "operationToken",
      "operation_token",
      "operToken",
      "oper_token",
      "accessToken",
      "access_token",
      "sso_token",
      "console_token",
      "x-token",
      "x_token",
      "xToken",
      "token",
    ]
    const lower = String(raw ?? "").toLowerCase()
    const bytes = lower.split("").map((c) => c.charCodeAt(0))
    for (const name of NAMES) {
      const needle = name.toLowerCase()
      let from = 0
      while (true) {
        const rel = lower.indexOf(needle, from)
        if (rel < 0) break
        const idx = from + rel
        from = idx + needle.length
        if (
          idx > 0 &&
          ((bytes[idx - 1] >= 48 && bytes[idx - 1] <= 57) ||
            (bytes[idx - 1] >= 97 && bytes[idx - 1] <= 122) ||
            bytes[idx - 1] === 95)
        ) {
          continue
        }
        let cursor = from
        while (/[ \t\r\n"']/.test(lower[cursor] ?? "")) cursor++
        const sep = lower[cursor]
        if (sep !== "=" && sep !== ":") continue
        cursor++
        while (/[ \t"']/.test(lower[cursor] ?? "")) cursor++
        const start = cursor
        while (cursor < raw.length && /[A-Za-z0-9_.:%-]/.test(raw[cursor])) cursor++
        if (cursor <= start) continue
        let value = raw
          .slice(start, cursor)
          .trim()
          .replace(/[.:]+$/, "")
        if (value.includes("%")) {
          try {
            value = decodeURIComponent(value)
          } catch {
            /* 忽略 */
          }
        }
        const normalized = normalizeToken(value)
        if (cleanToken(normalized)) return normalized
      }
    }
    const rawBytes = Buffer.from(String(raw ?? ""), "utf8")
    let i = 0
    while (i + 3 <= rawBytes.length) {
      if (rawBytes.subarray(i, i + 3).toString() !== "eyJ") {
        i++
        continue
      }
      let start = i
      while (start > 0) {
        const prev = rawBytes[start - 1]
        if (
          (prev >= 48 && prev <= 57) ||
          (prev >= 65 && prev <= 90) ||
          (prev >= 97 && prev <= 122) ||
          prev === 95 ||
          prev === 45 ||
          prev === 58
        )
          start--
        else break
      }
      let end = i + 3
      while (end < rawBytes.length) {
        const b = rawBytes[end]
        if (
          (b >= 48 && b <= 57) ||
          (b >= 65 && b <= 90) ||
          (b >= 97 && b <= 122) ||
          b === 45 ||
          b === 95 ||
          b === 46 ||
          b === 58
        )
          end++
        else break
      }
      const normalized = normalizeToken(raw.slice(start, end).replace(/[.:]+$/, ""))
      if (cleanToken(normalized)) return normalized
      i = Math.max(end, i + 3)
    }
    return undefined
  }
}
