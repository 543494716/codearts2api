/**
 * PhanthyWork 平行渠道协议基础层。
 *
 * 依据参考工程 `.phanthy-ref` 还原：桌面端 2.56.2 + `phanthy-codeo` 0.2.22 内核，
 * 包含 OAuth 2.1 + PKCE 粘贴登录、三把 Ed25519 设备密钥、v1 / desktop-inference-v2
 * 两类签名、gzip 解码、错误分类与脱敏、以及注入提示词清洗。
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as edSign } from "node:crypto"
import { gunzipSync } from "node:zlib"

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  errorDetailText,
  errorMessage,
  fail,
  isContextWindowExceededError,
} from "../parallel-kit/http.ts"

export const PHANTHY_PREFIX = "phanthy"
export const PHANTHY_DISPLAY_NAME = "PhanthyWork"

export const BASE = "https://code.phanthy.com"
export const CLIENT_ID = "phanthy-code-cli"
export const SCOPE =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload"
export const CALLBACK = "https://code.phanthy.com/oauth/code/success"
export const REGISTER_PATH = "/api/oauth/desktop-installations/register"
export const SUMMARY_PATH = "/api/oauth/activities/summary"
export const MESSAGES_PATH = "/v1/messages"
export const TASK_QUALITY_PATH = "/api/phanthy_code/task_quality"
export const USAGE_REQUESTS_PATH = "/api/oauth/usage/requests"
export const RESPONSE_FEEDBACK_PATH = "/api/phanthy_code/response_feedback"
export const MODELS_PATH = "/api/phanthy_code/models"
export const PROFILE_PATH = "/api/oauth/profile"
export const REWARDS_PATH = "/api/oauth/rewards"
export const DAILY_LOGIN_CLAIM_PATH = "/api/oauth/activities/daily-login/claim"
export const WALLET_PATH = "/api/work/rewards"
export const SUBSCRIPTION_PATH = "/api/oauth/usage/summary"

export const APP_VERSION = "2.56.2"
export const SIDECAR_UA = "Bun/1.3.14"
export const CODEO_VERSION = "0.2.22"
export const CODEO_UA = `phanthy-codeo/${CODEO_VERSION}`
export const DEFAULT_PROFILE = "macos-arm64"
export const MAX_OUTPUT_TOKENS = 128_000
export const INFERENCE_LEAD_MS = 30_000
export const REFRESH_LEAD_MS = 60_000

/** Ed25519 PKCS#8 DER 前缀（16 字节）+ 种子 32 字节。 */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")

export interface PhanthyDevice {
  clientProfile?: string
  platform?: string
  arch?: string
  osRelease?: string
  observationInstallationId?: string
  ip?: string
  hostname?: string
  username?: string
  gateway?: string
  mac?: string
  identityPk?: string
  identitySk?: string
  devicePk?: string
  deviceSk?: string
  inferencePk?: string
  inferenceSk?: string
  installationId?: string
  accountScope?: string
  registeredAt?: number
  inferenceToken?: string
  inferenceExp?: number
}

export interface PhanthyCreds {
  accessToken: string
  refreshToken: string
  expiresAt: number
  baseUrl: string
  accountId: string
  email: string
  displayName: string
  orgName: string
  clientProfile?: string
  device: PhanthyDevice
}

export interface ClientProfile {
  id: string
  platform: string
  arch: string
  osRelease: string
  label: string
}

export const PROFILES: ClientProfile[] = [
  { id: "macos-arm64", platform: "darwin", arch: "arm64", osRelease: "27.3.0", label: "macOS Apple Silicon（默认）" },
  { id: "macos-x64", platform: "darwin", arch: "x64", osRelease: "25.7.0", label: "macOS Intel" },
  { id: "windows-x64", platform: "win32", arch: "x64", osRelease: "10.0.26300", label: "Windows x64" },
]

export function newCreds(clientProfile = DEFAULT_PROFILE): PhanthyCreds {
  return {
    accessToken: "",
    refreshToken: "",
    expiresAt: 0,
    baseUrl: BASE,
    accountId: "",
    email: "",
    displayName: "",
    orgName: "",
    clientProfile,
    device: {},
  }
}

export function parseProfile(raw: string): ClientProfile {
  const key = raw.trim().toLowerCase().replaceAll("_", "-")
  const normalized =
    key === "macos-arm64" ||
    key === "mac-arm64" ||
    key === "macos-aarch64" ||
    key === "darwin-arm64" ||
    key === "apple-silicon"
      ? "macos-arm64"
      : key === "macos-x64" ||
          key === "mac-x64" ||
          key === "macos-intel" ||
          key === "darwin-x64" ||
          key === "macos-x86_64"
        ? "macos-x64"
        : key === "windows-x64" ||
            key === "win-x64" ||
            key === "win32-x64" ||
            key === "windows-amd64" ||
            key === "win64"
          ? "windows-x64"
          : ""
  if (normalized === "") {
    throw fail(`不支持的客户端画像：${raw.trim()}（可选：macos-arm64 / macos-x64 / windows-x64）`, 400)
  }
  return PROFILES.find((item) => item.id === normalized)!
}

export function currentProfile(device: PhanthyDevice): string {
  const explicit = typeof device.clientProfile === "string" ? device.clientProfile : ""
  if (explicit !== "") {
    const parsed = parseProfile(explicit)
    return parsed.id
  }
  return device.platform === "darwin" ? (device.arch === "arm64" ? "macos-arm64" : "macos-x64") : "windows-x64"
}

export function osReleaseFor(platform: string, arch: string): string {
  return platform === "darwin" ? (arch === "arm64" ? "27.3.0" : "25.7.0") : "10.0.26300"
}

/* ---------------------------------------------------------------- 编码 / 哈希 */

export function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url")
}

export function b64urlDecode(text: string): Buffer {
  return Buffer.from(text.trim().replaceAll("=", ""), "base64url")
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex")
}

export function sha256B64url(value: string | Buffer): string {
  return b64url(createHash("sha256").update(value).digest())
}

export function randomB64url(length = 24): string {
  return b64url(randomBytes(length))
}

export function randomHex(length = 16): string {
  return randomBytes(length).toString("hex")
}

export function randomUuid(): string {
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
export function randomCodeoSession(): string {
  const bytes = randomBytes(26)
  let out = "ses_"
  for (const byte of bytes) out += BASE62[byte % BASE62.length]
  return out
}

export function isCodeoSession(text: string): boolean {
  return text.length === 30 && text.startsWith("ses_") && /^[A-Za-z0-9]+$/.test(text.slice(4))
}

export function iso8601Ms(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}.${String(ms % 1000).padStart(3, "0")}Z`
}

export function formEncode(value: string): string {
  return encodeURIComponent(value).replaceAll("%20", "+")
}

export function percentDecode(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll("+", " "))
  } catch {
    return value
  }
}

export function pickStr(value: any, keys: string[]): string {
  for (const key of keys) {
    const raw = value?.[key]
    if (typeof raw === "string" && raw.trim() !== "") return raw.trim()
    if (typeof raw === "number" && Number.isFinite(raw)) return String(raw)
  }
  return ""
}

/**
 * 流式增量文本专用：与 pickStr 不同，不做 trim。
 * SSE 的 partial_json / delta / text / thinking 是按 token 逐片切分的，
 * 首尾空格和纯空格片段都是有效内容；trim 会系统性吞掉 tool-call arguments 里的空格。
 */
export function pickRawStr(value: any, keys: string[]): string {
  for (const key of keys) {
    const raw = value?.[key]
    if (typeof raw === "string") return raw
    if (typeof raw === "number" && Number.isFinite(raw)) return String(raw)
  }
  return ""
}

export function pickNum(value: any, keys: string[]): number | null {
  if (value === null || typeof value !== "object") return null
  for (const key of keys) {
    const raw = value[key]
    if (typeof raw === "number" && Number.isFinite(raw)) return raw
    if (typeof raw === "string" && raw.trim() !== "") {
      const parsed = Number(raw.trim())
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

export function pickMs(value: any, keys: string[]): number | null {
  if (value === null || typeof value !== "object") return null
  for (const key of keys) {
    const raw = value[key]
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0)
      return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000)
    if (typeof raw === "string" && raw.trim() !== "") {
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

export function tail(value: string, keep: number): string {
  return value.length <= keep ? value : value.slice(-keep)
}

export function formatPoints(number: number): string {
  if (Math.abs(number - Math.round(number)) < 1e-9) return String(Math.round(number))
  return number.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")
}

/* ---------------------------------------------------------------- Ed25519 密钥与签名 */

function privateKeyFromSeed(seedB64: string): ReturnType<typeof createPrivateKey> {
  const seed = b64urlDecode(seedB64)
  if (seed.length !== 32) throw fail("设备私钥种子长度无效", 400)
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" })
}

function spkiOf(privateKey: ReturnType<typeof createPrivateKey>): string {
  const der = createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer
  return b64url(der)
}

export function generateKeypair(): { pk: string; sk: string } {
  const seed = randomBytes(32)
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" })
  return { pk: spkiOf(privateKey), sk: b64url(seed) }
}

export function signEd25519(seedB64: string, message: string | Buffer): string {
  return b64url(edSign(null, Buffer.from(message), privateKeyFromSeed(seedB64)))
}

/** installationId 仅由 identity 公钥派生：`di_` + b64url(sha256(SPKI 后 32 字节))。 */
export function installationId(publicSpki: string): string {
  const der = b64urlDecode(publicSpki)
  if (der.length < 32) return ""
  return `di_${sha256B64url(der.subarray(der.length - 32))}`
}

export function ensureKeys(device: PhanthyDevice): void {
  for (const [pk, sk] of [
    ["identityPk", "identitySk"],
    ["devicePk", "deviceSk"],
    ["inferencePk", "inferenceSk"],
  ] as const) {
    if (!device[pk] || !device[sk]) {
      const pair = generateKeypair()
      device[pk] = pair.pk
      device[sk] = pair.sk
    }
  }
  const id = installationId(device.identityPk ?? "")
  if (id === "") throw fail("设备公钥形态无效，无法派生 installationId", 400)
  device.installationId = id
}

export function ensureDevice(device: PhanthyDevice, requestedProfile?: string): string {
  const hasIdentity = Boolean(
    (device.clientProfile ?? "").trim() ||
    (device.platform ?? "").trim() ||
    (device.arch ?? "").trim() ||
    (device.installationId ?? "").trim(),
  )
  let selectedId: string
  if (hasIdentity) {
    selectedId = currentProfile(device)
    if (!(device.clientProfile ?? "").trim()) device.clientProfile = selectedId
  } else {
    selectedId = requestedProfile ? parseProfile(requestedProfile).id : DEFAULT_PROFILE
    const profile = parseProfile(selectedId)
    device.clientProfile = profile.id
    device.platform = profile.platform
    device.arch = profile.arch
    device.osRelease = profile.osRelease
  }
  const profile = parseProfile(selectedId)
  device.platform ??= profile.platform
  device.arch ??= profile.arch
  device.osRelease ??= profile.osRelease
  device.observationInstallationId ??= randomUuid()
  if (!(device.ip ?? "").trim()) {
    const bytes = randomBytes(2)
    device.ip = `192.168.${(bytes[0] % 200) + 10}.${(bytes[1] % 200) + 20}`
  }
  const prefix = (device.ip ?? "").split(".").slice(0, 3).join(".") || "192.168.1"
  if (!(device.hostname ?? "").trim()) {
    const tag = randomBytes(4).toString("hex")
    device.hostname =
      device.platform === "linux"
        ? `user-${tag.slice(0, 8)}`
        : device.platform === "darwin"
          ? `MacBook-Pro-${tag.slice(0, 6).toUpperCase()}.local`
          : `DESKTOP-${tag.slice(0, 7).toUpperCase()}`
  }
  if (!(device.username ?? "").trim()) {
    device.username =
      device.platform === "linux" || device.platform === "darwin" ? "user" : `user${randomBytes(2).toString("hex")}`
  }
  device.gateway ??= `${prefix}.1`
  if (!(device.mac ?? "").trim()) {
    const mac = randomBytes(6)
    mac[0] = (mac[0] & 0xfe) | 0x02
    mac[1] |= 0x02
    device.mac = [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join(":")
  }
  return selectedId
}

export function switchDeviceProfile(device: PhanthyDevice, profileId: string): void {
  const target = parseProfile(profileId)
  for (const key of [
    "clientProfile",
    "platform",
    "arch",
    "osRelease",
    "hostname",
    "username",
    "ip",
    "gateway",
    "mac",
  ] as const) {
    delete device[key]
  }
  device.clientProfile = target.id
  device.registeredAt = 0
  device.inferenceToken = ""
  device.inferenceExp = 0
  ensureDevice(device, target.id)
  ensureKeys(device)
}

/* ---------------------------------------------------------------- 请求头与签名 */

function sidecarHeaders(token?: string, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": SIDECAR_UA,
    accept: "application/json",
    "accept-encoding": "gzip, deflate",
  }
  if (contentType) headers["content-type"] = contentType
  if (token) headers["authorization"] = `Bearer ${token}`
  return headers
}

export const dataHeaders = sidecarHeaders
export const desktopHeaders = sidecarHeaders

function ipv4NetBroadcast(ip: string): [string, string] {
  const parts = ip.split(".")
  if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    const prefix = parts.slice(0, 3).join(".")
    return [`${prefix}.0`, `${prefix}.255`]
  }
  return ["192.168.1.0", "192.168.1.255"]
}

function extractIpv4s(text: string): string[] {
  const out: string[] = []
  for (const match of text.matchAll(/\d+(?:\.\d+){3}/g)) {
    const parts = match[0].split(".")
    if (parts.every((part) => Number(part) <= 255)) {
      const normalized = parts.map((part) => String(Number(part))).join(".")
      if (!out.includes(normalized)) out.push(normalized)
    }
  }
  return out
}

/** 新版内核 codeo 的 `x-phanthy-cli-device`：base64url(JSON)，只使用稳定虚拟指纹。 */
export function cliDeviceHeader(device: PhanthyDevice): string {
  const platform = device.platform ?? "darwin"
  const arch = device.arch ?? "arm64"
  const osRelease = device.osRelease || osReleaseFor(platform, arch)
  const hostname = device.hostname ?? "MacBook-Pro-000000.local"
  const username = device.username ?? "user"
  const ip = device.ip ?? "192.168.1.20"
  const gateway = device.gateway ?? "192.168.1.1"
  const mac = device.mac ?? "02:00:00:00:00:01"
  const [network, broadcast] = ipv4NetBroadcast(ip)
  const [ifaceName, loopbackName] =
    platform === "darwin"
      ? ["en0", "lo0"]
      : platform === "linux"
        ? ["eth0", "lo"]
        : ["Ethernet", "Loopback Pseudo-Interface 1"]
  const mainIface = {
    name: ifaceName,
    address: ip,
    family: "IPv4",
    internal: false,
    cidr: `${ip}/24`,
    netmask: "255.255.255.0",
    mac,
  }
  const loopIface = {
    name: loopbackName,
    address: "127.0.0.1",
    family: "IPv4",
    internal: true,
    cidr: "127.0.0.1/8",
    netmask: "255.0.0.0",
    mac: "00:00:00:00:00:00",
  }
  const routes =
    platform === "darwin"
      ? [`gateway: ${gateway}`]
      : platform === "linux"
        ? [
            `default via ${gateway} dev eth0 proto dhcp src ${ip} metric 100`,
            `${network}/24 dev eth0 proto kernel scope link src ${ip} metric 100`,
          ]
        : [
            `0.0.0.0          0.0.0.0      ${gateway}    ${ip}     25`,
            `${network}        255.255.255.0            On-link         ${ip}    281`,
            `${broadcast}  255.255.255.255            On-link         ${ip}    281`,
            "127.0.0.0        255.0.0.0            On-link         127.0.0.1    331",
            "224.0.0.0        240.0.0.0            On-link         127.0.0.1    331",
            `255.255.255.255  255.255.255.255            On-link         ${ip}    281`,
          ]
  const ipCandidates: string[] = []
  for (const iface of [mainIface, loopIface]) {
    for (const key of ["address", "cidr", "netmask", "name", "mac"] as const) {
      for (const candidate of extractIpv4s(iface[key]))
        if (!ipCandidates.includes(candidate)) ipCandidates.push(candidate)
    }
  }
  for (const route of routes) {
    for (const candidate of extractIpv4s(route)) if (!ipCandidates.includes(candidate)) ipCandidates.push(candidate)
  }
  for (const candidate of extractIpv4s(gateway)) if (!ipCandidates.includes(candidate)) ipCandidates.push(candidate)
  const payload = {
    version: 1,
    collectedAt: iso8601Ms(Date.now()),
    cliVersion: CODEO_VERSION,
    hostname,
    username,
    platform,
    arch,
    osRelease,
    ipCandidates,
    networkInterfaces: [mainIface, loopIface],
    routes,
    defaultGateway: gateway,
  }
  return b64url(JSON.stringify(payload))
}

export function chatHeaders(device: PhanthyDevice, access: string, codeoSession: string): Record<string, string> {
  return {
    "user-agent": CODEO_UA,
    accept: "*/*",
    "accept-encoding": "gzip, deflate",
    authorization: `Bearer ${access}`,
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    "x-phanthy-client-source": "cli",
    "x-phanthy-product": "phanthy_code",
    "x-phanthy-cli-device": cliDeviceHeader(device),
    "x-phanthy-client": "cli",
    "x-phanthy-project": "global",
    "x-phanthy-session": codeoSession,
    "x-claude-code-session-id": codeoSession,
  }
}

/** v1 头签名：6 段，body 摘要覆盖最终发出的字节。 */
export function v1Headers(
  device: PhanthyDevice,
  method: string,
  path: string,
  body: string,
  idempotency: string,
  timestamp: number,
  nonce: string,
): Record<string, string> {
  const canonical = `v1\n${method}\n${path}\n${timestamp}\n${nonce}\n${sha256B64url(body)}\n${idempotency}`
  const headers: Record<string, string> = {
    "x-desktop-installation-id": device.installationId ?? "",
    "x-desktop-timestamp": String(timestamp),
    "x-desktop-nonce": nonce,
    "x-desktop-signature": signEd25519(device.identitySk ?? "", canonical),
  }
  if (idempotency !== "") headers["idempotency-key"] = idempotency
  return headers
}

/** 桌面推理证明 `desktop-inference-v2`，用 inferenceSk 对请求做 Ed25519 签名。 */
export function proofHeaders(
  device: PhanthyDevice,
  access: string,
  inference: string,
  method: string,
  path: string,
  body: string,
  xRequestId: string,
  sessionId: string,
): Record<string, string> {
  if (inference === "") throw fail("缺少推理票，无法生成桌面证明", 401)
  const timestamp = String(Date.now())
  const nonce = randomB64url(24)
  const canonical = [
    "desktop-inference-v2",
    method.toUpperCase(),
    path,
    timestamp,
    nonce,
    sha256B64url(body),
    sha256B64url(`Bearer ${access}`),
    sha256B64url(inference),
    xRequestId,
    sessionId,
    "",
    "",
  ].join("\n")
  return {
    "x-phanthy-desktop-session": inference,
    "x-phanthy-proof-timestamp": timestamp,
    "x-phanthy-proof-nonce": nonce,
    "x-phanthy-proof-signature": signEd25519(device.inferenceSk ?? "", canonical),
  }
}

export function registerBody(device: PhanthyDevice, timestamp: number, nonce: string): Record<string, any> {
  const scope = device.accountScope ?? ""
  const installation = device.installationId ?? ""
  const identityPk = device.identityPk ?? ""
  const inferencePk = device.inferencePk ?? ""
  if (scope === "" || installation === "" || identityPk === "" || inferencePk === "") {
    throw fail("设备注册参数不完整", 400)
  }
  const canonical = `desktop-device-v1\n${scope}\n${installation}\n${identityPk}\n${inferencePk}\n${timestamp}\n${nonce}`
  const platform = device.platform === "linux" ? "linux" : device.platform === "darwin" ? "macos" : "windows"
  return {
    public_key: identityPk,
    edition: "phanthy_work",
    platform,
    version: APP_VERSION,
    device_public_key: device.devicePk ?? "",
    device_signature: signEd25519(device.deviceSk ?? "", canonical),
    inference_public_key: inferencePk,
  }
}

export function jwtExpMs(token: string): number {
  const payload = token.split(".")[1]
  if (!payload) return 0
  try {
    const decoded = JSON.parse(b64urlDecode(payload).toString("utf8"))
    const exp = Number(decoded?.exp)
    return Number.isFinite(exp) && exp > 0 ? Math.floor(exp * 1000) : 0
  } catch {
    return 0
  }
}

export function jwtSub(token: string): string {
  const payload = token.split(".")[1]
  if (!payload) return ""
  try {
    const decoded = JSON.parse(b64urlDecode(payload).toString("utf8"))
    return typeof decoded?.sub === "string" ? decoded.sub : ""
  } catch {
    return ""
  }
}

export function baseOf(creds: PhanthyCreds): string {
  return (creds.baseUrl || BASE).trim().replace(/\/+$/, "")
}

/* ---------------------------------------------------------------- HTTP / 错误 */

export async function readJsonResponse(response: Response): Promise<any> {
  const encoding = (response.headers.get("content-encoding") ?? "").toLowerCase()
  const buffer = Buffer.from(await response.arrayBuffer())
  let decoded = buffer
  if (encoding.includes("gzip")) {
    try {
      decoded = gunzipSync(buffer)
    } catch {
      throw fail("上游 gzip 解压失败", 502)
    }
  }
  const text = decoded.toString("utf8")
  if (text === "") return null
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, 500) }
  }
}

export function errorText(body: any): string {
  if (body === null || body === undefined) return ""
  if (typeof body === "string") return body.slice(0, 200)
  const message = pickStr(body, ["message", "detail", "error_description", "msg"])
  if (message !== "") return message
  const nested = pickStr(body?.error, ["message", "detail"])
  if (nested !== "") return nested
  return JSON.stringify(body).slice(0, 200)
}

export function errorCode(body: any): string {
  for (const value of [body?.error?.code, body?.code]) {
    if (typeof value === "string" && value.trim() !== "") return value.trim()
    if (typeof value === "number") return String(value)
  }
  const type = body?.error?.type
  return typeof type === "string" ? type.trim() : ""
}

export function redactSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.replaceAll(secret, "<redacted>")
  }
  return out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "<redacted>")
}

export function classifyError(status: number, body: any): { kind: string; status: number; message: string } {
  const text = errorText(body).toLowerCase()
  const code = errorCode(body).toLowerCase()
  const blocked = ["content_filter", "content_blocked", "content_policy_refused"].some(
    (pattern) => code.includes(pattern) || text.includes(pattern),
  )
  const quota =
    status === 402 ||
    status === 429 ||
    ["insufficient", "quota", "rate limit", "usage limit", "window_limit", "upgrade_required", "premium_credits"].some(
      (pattern) => text.includes(pattern) || code.includes(pattern),
    )
  if (blocked) return { kind: "content_blocked", status: 400, message: errorText(body) }
  if (quota) return { kind: "quota_limited", status: 429, message: errorText(body) }
  if (status === 401 || text.includes("invalid_token") || text.includes("unauthorized")) {
    return { kind: "token_expired", status: 401, message: errorText(body) }
  }
  if (status === 400 && isContextWindowExceededError(errorDetailText(body))) {
    return { kind: "context_window_exceeded", status: 400, message: errorText(body) }
  }
  const mapped = [400, 403, 404, 413, 422, 503].includes(status) ? status : 502
  return { kind: "fatal", status: mapped, message: errorText(body) }
}

export function phanthyFail(status: number, body: any, label = "Phanthy 上游错误"): Error {
  const message = errorText(body)
  const code = errorCode(body)
  const text = `${label}（HTTP ${status}）${message !== "" ? `：${message}` : ""}`
  const error = fail(text, status)
  if (code !== "") (error as any).code = code
  return error
}

export async function signedFetch(
  creds: PhanthyCreds,
  token: string,
  method: string,
  path: string,
  body: any,
  idempotency = "",
  timeoutMs = 30_000,
  signatureSeed?: { timestamp: number; nonce: string },
): Promise<{ status: number; body: any }> {
  const device = creds.device
  // canonical 只覆盖 path，URL 才拼 query（与参考实现 signed_query 一致）。
  const qIndex = path.indexOf("?")
  const canonicalPath = qIndex < 0 ? path : path.slice(0, qIndex)
  const query = qIndex < 0 ? "" : path.slice(qIndex)
  const bodyText = body === undefined || body === null ? "" : typeof body === "string" ? body : JSON.stringify(body)
  const contentType = bodyText !== "" ? "application/json" : undefined
  // 设备注册的 device_signature 与 v1 头必须共用同一组 timestamp/nonce（见参考 api::send_signed）。
  const timestamp = signatureSeed?.timestamp ?? Date.now()
  const nonce = signatureSeed?.nonce ?? randomB64url(24)
  const headers = {
    ...desktopHeaders(token, contentType),
    ...v1Headers(device, method, canonicalPath, bodyText, idempotency, timestamp, nonce),
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${baseOf(creds)}${canonicalPath}${query}`, {
      method,
      headers,
      ...(bodyText === "" ? {} : { body: bodyText }),
      signal: controller.signal,
      redirect: "error",
    })
    return { status: response.status, body: await readJsonResponse(response) }
  } finally {
    clearTimeout(timer)
  }
}

export async function dataFetch(
  creds: PhanthyCreds,
  token: string,
  path: string,
  query = "",
  headersExtra: Record<string, string> = {},
  timeoutMs = 15_000,
): Promise<{ status: number; body: any }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${baseOf(creds)}${path}${query}`, {
      method: "GET",
      headers: { ...desktopHeaders(token, "application/json"), ...headersExtra },
      signal: controller.signal,
      redirect: "error",
    })
    return { status: response.status, body: await readJsonResponse(response) }
  } finally {
    clearTimeout(timer)
  }
}

export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: any; headers: Headers }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      redirect: "error",
    })
    return { status: response.status, body: await readJsonResponse(response), headers: response.headers }
  } finally {
    clearTimeout(timer)
  }
}

/* ---------------------------------------------------------------- 注入提示词清洗 */

const MODEL_IDENTITY_TERMS = [
  "claude",
  "anthropic",
  "chatgpt",
  "openai",
  "gpt",
  "codex",
  "deepseek",
  "gemini",
  "qwen",
  "通义",
  "kimi",
  "moonshot",
  "月之暗面",
  "grok",
  "xai",
  "llama",
  "mistral",
  "glm",
  "zhipu",
  "智谱",
  "文心",
  "ernie",
  "doubao",
  "豆包",
  "hunyuan",
  "混元",
  "cursor",
  "windsurf",
  "codeium",
  "cline",
  "roo code",
  "roo-code",
  "roocode",
  "copilot",
  "aider",
  "opencode",
  "openhands",
  "augment",
  "sourcegraph",
  "cody",
  "kilo code",
  "kilocode",
  "trae",
  "junie",
  "manus",
  "devin",
  "goose",
  "continue.dev",
  "agent2api",
  "harness",
]
const BENIGN_IDENTITY_CONTEXTS = [
  "that helps users",
  "helping users",
  "to use the",
  "to call the",
  "can use",
  "can call",
  "that uses the",
  "that integrates",
]
const EXPLICIT_IDENTITY_PHRASES = [
  "you are powered by",
  "powered by the model",
  "the exact model id",
  "model id:",
  "model id is",
  "model name:",
  "model name is",
  "model_id",
  "model_name",
  "current model",
  "current model is",
  "model currently in use",
  "model in use",
  "you are currently using",
  "you are now using",
  "you are using the model",
  "your model is",
  "your model name",
  "your model id",
  "you are running on",
  "you are based on",
  "you are built on",
  "you were trained by",
  "you are created by",
  "you are developed by",
  "you are an ai assistant created by",
  "you are an ai assistant developed by",
  "you are an ai assistant trained by",
  "you are an ai model developed by",
  "official cli for claude",
  "anthropic's official",
  "openai's official",
  "deepseek harness",
  "claude code",
  "codex cli",
  "你是由",
  "你的模型",
  "当前模型",
  "当前使用模型",
  "当前使用的模型",
  "当前运行模型",
  "你当前使用的模型",
  "你现在使用的模型",
  "模型名称",
  "模型id",
  "模型 id",
  "模型版本",
  "底层模型",
  "你使用的模型",
  "你运行的模型",
  "你运行在",
]
const CHINESE_MODEL_CUES = ["你当前使用", "你现在使用", "你正在使用", "你现在是", "你现在的模型", "当前使用"]
const ENGLISH_IDENTITY_CUES = ["you are ", "you're ", "you’re ", "i am ", "i'm ", "i’m "]
const CHINESE_ROLE_CUES = ["你是", "你身为", "你扮演"]
const CHINESE_ORIGIN_CUES = ["你基于", "你由"]
const AGENTS_MARKERS = [
  "instructions from:",
  "additional instructions from:",
  "updated instructions from:",
  "agents.md instructions",
  "# agents.md",
  "# claude.md",
]
const STRONG_MODEL_CANDIDATES = ["model", "模", "you are", "deepseek harness sdk"]
const STRONG_QUERY_CANDIDATES = ["?", "？", "什么", "哪个", "哪款", "吗"]
const STRONG_MODEL_PHRASES = [
  "当前使用模型",
  "当前使用的模型",
  "当前运行模型",
  "你当前使用的模型",
  "你现在使用的模型",
  "你正在使用的模型",
  "you are an ai agent powered by",
  "you are powered by the model",
  "the exact model id is",
  "deepseek harness sdk",
]
const INJECTED_TAGS = [
  "system-reminder",
  "environment_context",
  "user_instructions",
  "environment_details",
  "claude.md",
  "agents.md",
  "instructions from",
  "additional instructions from",
  "updated instructions from",
  "codex",
  "harness",
  "system context",
]

function containsAny(lower: string, terms: string[]): boolean {
  return terms.some((term) => lower.includes(term))
}

function isModelIdentityClaim(line: string): boolean {
  const lower = line.toLowerCase()
  if (containsAny(lower, AGENTS_MARKERS)) return true
  if (containsAny(lower, STRONG_MODEL_PHRASES)) return true
  const hasTerm = containsAny(lower, MODEL_IDENTITY_TERMS)
  if (!hasTerm) return false
  if (containsAny(lower, EXPLICIT_IDENTITY_PHRASES)) return true
  if (containsAny(lower, BENIGN_IDENTITY_CONTEXTS)) return false
  const hasStrongCandidate = containsAny(lower, STRONG_MODEL_CANDIDATES)
  const hasQuery = containsAny(lower, STRONG_QUERY_CANDIDATES)
  if (!hasStrongCandidate) return false
  if (hasQuery) return true
  if (containsAny(lower, CHINESE_MODEL_CUES) || containsAny(lower, ENGLISH_IDENTITY_CUES)) return true
  if (containsAny(lower, CHINESE_ROLE_CUES) && containsAny(lower, CHINESE_MODEL_CUES)) return true
  if (containsAny(lower, CHINESE_ORIGIN_CUES) && containsAny(lower, CHINESE_MODEL_CUES)) return true
  return false
}

function cleanText(text: string): string {
  const kept = text.split(/\r?\n/).filter((line) => !isModelIdentityClaim(line))
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function isInjectedContext(text: string): boolean {
  const lower = text.toLowerCase()
  return containsAny(lower, INJECTED_TAGS)
}

function cleanContent(content: any, force: boolean): any {
  if (typeof content === "string") {
    if (!force && !isInjectedContext(content)) return content
    return cleanText(content)
  }
  if (Array.isArray(content)) {
    const out: any[] = []
    for (const item of content) {
      if (
        item &&
        typeof item === "object" &&
        typeof item.text === "string" &&
        (force || isInjectedContext(item.text))
      ) {
        const cleaned = cleanText(item.text)
        if (cleaned === "") continue
        out.push({ ...item, text: cleaned })
      } else {
        out.push(item)
      }
    }
    return out
  }
  return content
}

/** 删除 system / developer 与 user 注入上下文块中的模型身份声明，保留真实用户输入。 */
export function sanitizeRequestBody(body: Record<string, any>): void {
  const messages = Array.isArray(body["messages"]) ? body["messages"] : []
  const next: any[] = []
  for (const message of messages) {
    if (message === null || typeof message !== "object") {
      next.push(message)
      continue
    }
    const role = typeof message["role"] === "string" ? message["role"] : ""
    if (role === "system" || role === "developer") {
      const cleaned = cleanContent(message["content"], true)
      if (cleaned === "" || (Array.isArray(cleaned) && cleaned.length === 0)) continue
      next.push({ ...message, content: cleaned })
    } else if (role === "user") {
      const content = message["content"]
      if (typeof content === "string" && isInjectedContext(content)) {
        const cleaned = cleanText(content)
        if (cleaned !== "") next.push({ ...message, content: cleaned })
      } else if (Array.isArray(content)) {
        next.push({ ...message, content: cleanContent(content, false) })
      } else {
        next.push(message)
      }
    } else {
      next.push(message)
    }
  }
  body["messages"] = next
  if (typeof body["system"] === "string") {
    const cleaned = cleanText(body["system"])
    if (cleaned === "") delete body["system"]
    else body["system"] = cleaned
  }
}

export { errorMessage }
