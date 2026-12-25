/** 平行渠道公共层统一出口。 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto"

export * from "./crypto.ts"
export * from "./store.ts"
export * from "./http.ts"
export * from "./browser.ts"
export * from "./types.ts"
export * from "./channel-router.ts"
export * from "./compaction.ts"
export * from "./model-check.ts"
export * from "./effort.ts"

export function randomId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 20)}`
}

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function stringField(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

export function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** 北京时间自然日（YYYY-MM-DD）。 */
export function beijingDay(time = Date.now()): string {
  return new Date(time + 8 * 3600_000).toISOString().slice(0, 10)
}

export function todayBeijing(): string {
  return beijingDay()
}

/* AES-128-CBC 的 wsg 加解密（夸克 KBot 用；与参考实现保持一致）。 */
export function wsgKeyIv(secret: string): Buffer {
  return Buffer.from(createHash("md5").update(secret).digest("hex").slice(0, 16), "ascii")
}

export function wsgEncrypt(plaintext: string, secret: string, secureNo = 0x3714): string {
  const keyIv = wsgKeyIv(secret)
  const cipher = createCipheriv("aes-128-cbc", keyIv, keyIv)
  const prefix = Buffer.alloc(2)
  prefix.writeUInt16BE(secureNo, 0)
  const body = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()])
  return Buffer.concat([prefix, body]).toString("base64")
}

export function wsgDecrypt(value: string, secret: string): string {
  const input = Buffer.from(String(value), "base64")
  if (input.length <= 2) throw new Error("wsg 密文长度不合法")
  const keyIv = wsgKeyIv(secret)
  const decipher = createDecipheriv("aes-128-cbc", keyIv, keyIv)
  return Buffer.concat([decipher.update(input.subarray(2)), decipher.final()]).toString("utf8")
}

export function hmacSha1Sign(secret: string, text: string, timestamp: number, prefix = "3714"): string {
  const digest = createHmac("sha1", secret).update(`${text}${timestamp}`, "utf8").digest("hex")
  return `${prefix}${digest}`
}

/* 标准随机串（PKCE / OAuth state）。 */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url")
}
