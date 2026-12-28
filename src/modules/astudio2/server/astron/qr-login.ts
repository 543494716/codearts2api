/**
 * WeChat QR sign-in against AStudio's SSO, without the AStudio desktop app.
 *
 * 协议移植自 Cwentor/dsh-astudio-connect v0.2.x 的 qr-login.ts：
 * 1. `GET sso.xfyun.cn/SSOService/wx/scanlogin/qrcode?fd=<ticket>` 领取登录票据，
 *    返回一个 `mp.weixin.qq.com` 的二维码图片地址；
 * 2. `GET .../SSOService/wx/scanlogin/uids?fd=<ticket>` 在扫码前回 `code: -1`，
 *    扫码后回 `data.infoList[]`（每项含 uid、ssoSessionId）；
 * 3. 用该账号的 Cookie 调 `bot/models/configs` 取模型 `api_key`，它等价于
 *    桌面端存的 `experimental_bearer_token`，于是扫码即可得到完整凭据。
 */
import { randomBytes } from "node:crypto"

import { WORKSPACE_BASE } from "../../shared/constants.ts"

/** Production SSO origin. */
export const ASTRO_WECHAT_SSO_BASE = "https://sso.xfyun.cn/"
const SSO_ORIGIN = new URL(ASTRO_WECHAT_SSO_BASE).origin

/** QR ticket path; `fd` is the only parameter. */
export const ASTRO_WECHAT_QR_PATH = "SSOService/wx/scanlogin/qrcode"
/** Scan-status path, polled with the same `fd`. */
export const ASTRO_WECHAT_UIDS_PATH = "SSOService/wx/scanlogin/uids"
/** How long a minted ticket is worth polling. */
export const ASTRO_WECHAT_QR_TTL_MS = 60_000
/** Model-configurations endpoint used to exchange the session for the model key. */
export const ASTRO_MODEL_CONFIGS_URL = `${WORKSPACE_BASE.replace(/\/+$/u, "")}/bot/models/configs`

const FD_PATTERN = /^[A-Za-z0-9]{8}$/u
const FD_ALPHABET = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678"
const CODE_PENDING = -1
const CODE_SESSION_INVALID = 80000
const MAX_IMAGE_BYTES = 512 * 1024
const DEFAULT_TIMEOUT_MS = 10_000

/** One account bound to the scanning WeChat identity. */
export interface WechatQrAccount {
  accountId: string
  username?: string
}

interface ScannedAccount extends WechatQrAccount {
  ssoSessionId: string
}

interface WechatScan {
  accounts: ScannedAccount[]
  avatar?: string
}

/** Credentials returned by a completed scan; the caller decides how to persist. */
export interface WechatQrCredentials {
  accountId: string
  ssoSessionId: string
  modelBearerToken: string
  nickname?: string
  avatar?: string
}

export type WechatQrStart =
  | { status: "ok"; fd: string; image: string; expiresAtMs: number }
  | { status: "unavailable" }

export type WechatQrPoll =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "unbound" }
  | { status: "select-account"; accounts: WechatQrAccount[]; avatar?: string }
  | { status: "authenticated"; credentials: WechatQrCredentials }
  | { status: "no-credential" }
  | { status: "unavailable" }

export interface WechatQrLoginOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
  /** Override the model-configurations URL (tests). */
  modelConfigsUrl?: string
}

export interface WechatQrLogin {
  start(): Promise<WechatQrStart>
  poll(input: { fd: string; accountId?: string }): Promise<WechatQrPoll>
}

/** Mint a ticket handle from the app's alphabet. */
export function createWechatFd(): string {
  const bytes = randomBytes(8)
  return Array.from(bytes, (byte) => FD_ALPHABET[byte % FD_ALPHABET.length]).join("")
}

function ssoUrl(pathname: string, fd: string): string {
  const url = new URL(pathname, ASTRO_WECHAT_SSO_BASE)
  url.searchParams.set("fd", fd)
  return url.toString()
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

interface SsoEnvelope {
  code: number
  data?: unknown
}

async function readJson(
  url: string,
  init: RequestInit,
  options: { fetchImpl: typeof fetch; timeoutMs: number },
): Promise<unknown> {
  try {
    const response = await options.fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(options.timeoutMs),
    })
    if (!response.ok) return undefined
    return await response.json()
  } catch {
    return undefined
  }
}

function envelopeOf(value: unknown): SsoEnvelope | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const code = (value as Record<string, unknown>)["code"]
  if (typeof code === "number") return { code, data: (value as Record<string, unknown>)["data"] }
  if (typeof code === "string" && code.trim() !== "" && Number.isFinite(Number(code))) {
    return { code: Number(code), data: (value as Record<string, unknown>)["data"] }
  }
  return undefined
}

/**
 * Parse the scan answer into the accounts bound to that WeChat identity.
 *
 * An entry may carry `uid`/`ssoSessionId` directly or a `ssoUrl` pointing at
 * `/login/setcookies` with both as query parameters — the app accepts either.
 */
export function parseWechatScan(data: unknown): WechatScan {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return { accounts: [] }
  const record = data as Record<string, unknown>
  const avatar = text(record["headimgurl"])
  const raw = Array.isArray(record["infoList"]) ? record["infoList"] : []
  const accounts: ScannedAccount[] = []
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue
    const row = entry as Record<string, unknown>
    let accountId = text(row["uid"]) ?? ""
    let ssoSessionId = text(row["ssoSessionId"]) ?? ""
    const ssoUrl = text(row["ssoUrl"])
    if ((accountId === "" || ssoSessionId === "") && ssoUrl !== undefined) {
      try {
        const parsed = new URL(ssoUrl)
        if (parsed.origin === SSO_ORIGIN && parsed.pathname.replace(/\/+$/u, "") === "/login/setcookies") {
          accountId = accountId || (parsed.searchParams.get("account_id")?.trim() ?? "")
          ssoSessionId = ssoSessionId || (parsed.searchParams.get("ssoSessionId")?.trim() ?? "")
        }
      } catch {
        // A malformed URL is an unusable entry, not a reason to fail the scan.
      }
    }
    if (accountId === "" || ssoSessionId === "") continue
    const username = text(row["username"])
    accounts.push({
      accountId,
      ssoSessionId,
      ...(username === undefined ? {} : { username }),
    })
  }
  return { accounts, ...(avatar === undefined ? {} : { avatar }) }
}

function accountCookie(accountId: string, ssoSessionId: string): string {
  return [
    `ssoSessionId=${ssoSessionId}`,
    `sso_sessionid=${ssoSessionId}`,
    `account_id=${accountId}`,
    `token=${ssoSessionId}`,
  ].join("; ")
}

/**
 * Pick the model key out of the account's model rows.
 *
 * Same order the app uses — current, then default, then first.
 */
export function pickModelKey(rows: readonly unknown[]): string | undefined {
  const usable = rows.filter(
    (row): row is Record<string, unknown> => typeof row === "object" && row !== null && !Array.isArray(row),
  )
  const current = usable.find((row) => row["is_current"] === true)
  const fallback = usable.find((row) => row["is_default"] === true)
  for (const row of [current, fallback, usable[0]]) {
    const key = text(row?.["api_key"])
    if (key !== undefined) return key
  }
  return undefined
}

/** Create the QR sign-in client. Scan results are cached per ticket for account selection. */
export function createWechatQrLogin(options: WechatQrLoginOptions = {}): WechatQrLogin {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const modelConfigsUrl = options.modelConfigsUrl ?? ASTRO_MODEL_CONFIGS_URL

  const expiry = new Map<string, number>()
  const scans = new Map<string, WechatScan>()

  function forget(fd: string): void {
    expiry.delete(fd)
    scans.delete(fd)
  }

  async function authenticate(account: ScannedAccount, avatar: string | undefined): Promise<WechatQrPoll> {
    const payload = await readJson(
      modelConfigsUrl,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Cookie: accountCookie(account.accountId, account.ssoSessionId),
        },
      },
      { fetchImpl, timeoutMs },
    )
    if (payload === undefined) return { status: "unavailable" }

    const envelope = envelopeOf(payload)
    if (envelope === undefined) return { status: "unavailable" }
    if (envelope.code === CODE_SESSION_INVALID) return { status: "expired" }
    if (envelope.code !== 0) return { status: "unavailable" }

    const rows = Array.isArray(envelope.data) ? envelope.data : []
    const modelBearerToken = pickModelKey(rows)
    if (modelBearerToken === undefined) return { status: "no-credential" }

    return {
      status: "authenticated",
      credentials: {
        accountId: account.accountId,
        ssoSessionId: account.ssoSessionId,
        modelBearerToken,
        ...(account.username === undefined ? {} : { nickname: account.username }),
        ...(avatar === undefined ? {} : { avatar }),
      },
    }
  }

  return {
    async start(): Promise<WechatQrStart> {
      const nowMs = now()
      for (const [staleFd, expiresAtMs] of expiry) {
        if (nowMs >= expiresAtMs) forget(staleFd)
      }

      const fd = createWechatFd()
      const answer = envelopeOf(
        await readJson(
          ssoUrl(ASTRO_WECHAT_QR_PATH, fd),
          { method: "GET", headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" } },
          { fetchImpl, timeoutMs },
        ),
      )
      if (answer === undefined || answer.code !== 0) return { status: "unavailable" }

      const imageUrl = text(answer.data)
      if (imageUrl === undefined) return { status: "unavailable" }
      try {
        const parsed = new URL(imageUrl)
        if (parsed.protocol !== "https:" || parsed.hostname !== "mp.weixin.qq.com") {
          return { status: "unavailable" }
        }
      } catch {
        return { status: "unavailable" }
      }

      let image: string
      try {
        const response = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(timeoutMs) })
        if (!response.ok) return { status: "unavailable" }
        const bytes = Buffer.from(await response.arrayBuffer())
        if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return { status: "unavailable" }
        const type = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg"
        if (!type.startsWith("image/")) return { status: "unavailable" }
        image = `data:${type};base64,${bytes.toString("base64")}`
      } catch {
        return { status: "unavailable" }
      }

      const expiresAtMs = now() + ASTRO_WECHAT_QR_TTL_MS
      expiry.set(fd, expiresAtMs)
      return { status: "ok", fd, image, expiresAtMs }
    },

    async poll(input): Promise<WechatQrPoll> {
      const { fd } = input
      if (!FD_PATTERN.test(fd)) return { status: "expired" }

      const expiresAtMs = expiry.get(fd)
      if (expiresAtMs === undefined || now() >= expiresAtMs) {
        forget(fd)
        return { status: "expired" }
      }

      const selectedAccountId = input.accountId?.trim()
      const cached = selectedAccountId === undefined ? undefined : scans.get(fd)
      if (cached !== undefined && selectedAccountId !== undefined) {
        const chosen = cached.accounts.find((entry) => entry.accountId === selectedAccountId)
        if (chosen !== undefined) {
          const result = await authenticate(chosen, cached.avatar)
          if (result.status === "authenticated") forget(fd)
          return result
        }
      }

      const payload = envelopeOf(
        await readJson(
          ssoUrl(ASTRO_WECHAT_UIDS_PATH, fd),
          { method: "GET", headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" } },
          { fetchImpl, timeoutMs },
        ),
      )
      if (payload === undefined) return { status: "unavailable" }
      if (payload.code === CODE_PENDING) return { status: "pending" }
      if (payload.code !== 0) return { status: "unavailable" }

      const scan = parseWechatScan(payload.data)
      if (scan.accounts.length === 0) return { status: "unbound" }
      if (scan.accounts.length > 1) scans.set(fd, scan)

      const chosen =
        selectedAccountId === undefined
          ? scan.accounts.length === 1
            ? scan.accounts[0]
            : undefined
          : scan.accounts.find((entry) => entry.accountId === selectedAccountId)
      if (chosen === undefined) {
        return {
          status: "select-account",
          accounts: scan.accounts.map((account) => ({
            accountId: account.accountId,
            ...(account.username === undefined ? {} : { username: account.username }),
          })),
          ...(scan.avatar === undefined ? {} : { avatar: scan.avatar }),
        }
      }

      const result = await authenticate(chosen, scan.avatar)
      if (result.status === "authenticated") forget(fd)
      return result
    },
  }
}
