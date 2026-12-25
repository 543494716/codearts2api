/**
 * `atomcode-signing-v1` 请求签名：AtomGit LLM 网关要求的 5 个 `X-AtomCode-*` 头。
 *
 * 两个不能漂移的事实：
 *   - salt = `uid || 0x01 || le64(hour-bucket) || sha256(oauth_token) || sha256(client_version)`，
 *     HKDF info 为裸字符串 `"atomcode-signing-v1"`，输出 32 字节；
 *   - canonical = `v1\nMETHOD\nPATH\nTS\nNONCE-hex\nsha256(body)-hex`，
 *     其中 PATH 为带 `/v1` 前缀的完整请求路径。
 *
 * 签名覆盖实际发送的字节：先改写 body，再对同一份字符串签名。
 */
import { createHash, createHmac, hkdfSync, randomBytes } from "node:crypto"

import { MASTER_KEY_HEX } from "./protocol.ts"

/** HKDF info label，与上游拼写完全一致（无尾随 0x01）。 */
export const SIGNING_INFO = "atomcode-signing-v1"

export interface SignAtomCodeParams {
  method: string
  /** 带 `/v1` 前缀的完整请求路径（不含 query）。 */
  path: string
  /** 实际发送的 body；缺省为空串。 */
  body?: string | Buffer | ArrayBufferView | ArrayBuffer
  oauthToken: string
  userId: string
  clientVersion: string
  /** unix 秒；缺省取当前时间。 */
  timestamp?: number
  /** 16 字节 nonce；缺省随机生成。 */
  nonce?: Buffer
  /** 64 位十六进制 master key；缺省取 ATOMCODE_MASTER_KEY 或内置常量。 */
  masterKeyHex?: string
}

/** 每次生成新的 16 字节 nonce（十六进制 32 字符）。 */
export function newNonce(): Buffer {
  return randomBytes(16)
}

/** master key 单一来源：环境变量优先于内置常量。 */
export function resolveMasterKeyHex(override?: string): string {
  for (const candidate of [override, process.env["ATOMCODE_MASTER_KEY"], MASTER_KEY_HEX]) {
    const value = typeof candidate === "string" ? candidate.trim() : ""
    if (/^[0-9a-fA-F]{64}$/.test(value)) return value.toLowerCase()
  }
  return MASTER_KEY_HEX
}

function toHashInput(body: SignAtomCodeParams["body"]): string | Buffer | Uint8Array {
  if (body === undefined || body === null || body === "") return ""
  if (typeof body === "string") return body
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return body
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  }
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  throw new Error("unsupported request body type for signing")
}

/**
 * 计算一次请求的 5 个 `X-AtomCode-*` 头。
 *
 * 不重新序列化 body：调用方必须把将要发送的同一份 body 字符串传进来。
 */
export function signAtomCodeRequest({
  method,
  path,
  body = "",
  oauthToken,
  userId,
  clientVersion,
  timestamp = Math.floor(Date.now() / 1000),
  nonce = newNonce(),
  masterKeyHex,
}: SignAtomCodeParams): Record<string, string> {
  if (typeof method !== "string" || !method) throw new Error("signing requires a method")
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new Error("signing requires an absolute request path (starting with /)")
  }
  if (!oauthToken) throw new Error("signing requires an oauth token")
  if (userId === undefined || userId === null || userId === "") {
    throw new Error("signing requires the account's user id")
  }
  if (!clientVersion) throw new Error("signing requires a client version")

  const masterKey = Buffer.from(resolveMasterKeyHex(masterKeyHex), "hex")
  const timeBucket = Buffer.alloc(8)
  timeBucket.writeBigUInt64LE(BigInt(Math.floor(timestamp / 3600)))
  const salt = Buffer.concat([
    Buffer.from(String(userId), "utf8"),
    Buffer.from([1]),
    timeBucket,
    createHash("sha256").update(oauthToken).digest(),
    createHash("sha256").update(String(clientVersion)).digest(),
  ])
  const signingKey = Buffer.from(hkdfSync("sha256", masterKey, salt, Buffer.from(SIGNING_INFO), 32))

  const bodyHash = createHash("sha256").update(toHashInput(body)).digest("hex")
  const nonceHex = Buffer.isBuffer(nonce) ? nonce.toString("hex") : String(nonce)
  const canonical = ["v1", method.toUpperCase(), path, String(timestamp), nonceHex, bodyHash].join("\n")

  const sig = createHmac("sha256", signingKey).update(canonical).digest("hex")
  return {
    "X-AtomCode-Sig": `v1:${sig}`,
    "X-AtomCode-Ts": String(timestamp),
    "X-AtomCode-Nonce": nonceHex,
    "X-AtomCode-Alg": "1",
    "X-AtomCode-Ver": String(clientVersion),
  }
}
