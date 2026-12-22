/** 平行渠道共用的凭据加解密（AES-256-GCM，AAD 绑渠道、账号与字段）。 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface SecretBox {
  v: 1
  iv: string
  tag: string
  ct: string
}

const KEY_BYTES = 32
const IV_BYTES = 12

function parseKey(raw: string, source: string): Buffer {
  const key = Buffer.from(raw.trim(), "base64")
  if (key.length !== KEY_BYTES) throw new Error(`${source} 必须是 ${KEY_BYTES} 字节的 base64 密钥`)
  return key
}

/** 从环境变量或 `<dir>/secret.key` 读取主密钥；首次启动时生成并落盘（0600）。 */
export function loadOrCreateSecretKey(dir: string, envValue?: string, source = "PARALLEL_SECRET_KEY"): Buffer {
  if (typeof envValue === "string" && envValue.trim() !== "") return parseKey(envValue, source)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, "secret.key")
  if (existsSync(path)) return parseKey(readFileSync(path, "utf8"), path)
  const key = randomBytes(KEY_BYTES)
  writeFileSync(path, `${key.toString("base64")}\n`, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    /* 非 POSIX 文件系统可能不支持 chmod。 */
  }
  return key
}

export function seal(plaintext: string, aad: string, key: Buffer): SecretBox {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(Buffer.from(aad, "utf8"))
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return { v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ct: ct.toString("base64") }
}

export function open(box: SecretBox | undefined, aad: string, key: Buffer): string | undefined {
  if (box === undefined || box.v !== 1) return undefined
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"))
    decipher.setAAD(Buffer.from(aad, "utf8"))
    decipher.setAuthTag(Buffer.from(box.tag, "base64"))
    return Buffer.concat([decipher.update(Buffer.from(box.ct, "base64")), decipher.final()]).toString("utf8")
  } catch {
    return undefined
  }
}

/** 把 `credsEnc` 解密成对象；坏数据返回 undefined（不抛，别让单账号拖垮整页）。 */
export function openJson<T = Record<string, any>>(box: SecretBox | undefined, aad: string, key: Buffer): T | undefined {
  const raw = open(box, aad, key)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}
