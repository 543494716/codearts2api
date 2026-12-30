/**
 * AtomCode 客户端版本跟踪。
 *
 * 版本号同时用于 `User-Agent`、`X-AtomCode-Ver` 与签名盐，三处必须一致；
 * `createVersionSource` 是唯一取值点：12h TTL、失败后 5min 静默重试、
 * 永不抛错，`ATOMCODE_CLIENT_VERSION` 可覆盖。
 */
import { fetchWithTimeout } from "../parallel-kit/http.ts"
import { readCappedResponseText } from "./protocol.ts"

/** 官方仓库 workspace 声明（Atom2Api ua.go 同款 URL）。 */
export const ATOMCODE_CARGO_URL = "https://raw.atomgit.com/atomgit_atomcode/atomcode/raw/main/Cargo.toml"
/** 成功抓取后的信任时长。 */
export const VERSION_TTL_MS = 12 * 3600_000
/** 失败后的静默窗口。 */
export const VERSION_FAIL_TTL_MS = 5 * 60_000
/** 单次 manifest 抓取超时。 */
export const VERSION_TIMEOUT_MS = 10_000

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/
const MAX_MANIFEST_BYTES = 1 << 20

/** 仅解析 `[workspace.package]` 段里的语义化版本，忽略 `[package]` 段。 */
export function extractVersionFromManifest(text: unknown): string | null {
  if (typeof text !== "string") return null
  let inSection = false
  for (const line of text.split(/\r?\n/)) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/)
    if (section) {
      inSection = section[1] === "workspace.package"
      continue
    }
    if (!inSection) continue
    const m = line.match(/^\s*version\s*=\s*"([^"]+)"/)
    if (m) {
      const version = m[1].trim()
      return SEMVER.test(version) ? version : null
    }
  }
  return null
}

export async function fetchAtomCodeVersion({
  url = ATOMCODE_CARGO_URL,
  timeoutMs = VERSION_TIMEOUT_MS,
}: { url?: string; timeoutMs?: number } = {}): Promise<string> {
  const res = await fetchWithTimeout(
    url,
    { method: "GET", redirect: "error", headers: { accept: "text/plain" } },
    timeoutMs,
  )
  if (!res.ok) throw new Error(`AtomCode manifest returned ${res.status}`)
  const text = await readCappedResponseText(res, { maxBytes: MAX_MANIFEST_BYTES, label: "AtomCode manifest" })
  const version = extractVersionFromManifest(text)
  if (!version) throw new Error("AtomCode manifest has no valid workspace.package.version")
  return version
}

export interface VersionSource {
  /** 当前最优版本：同步、永不抛错。 */
  get(): string
  /** 缓存是否仍在 TTL 内。 */
  isLive(): boolean
  /** 尽力刷新但不等待网络，立即返回当前版本。 */
  ensure(): Promise<string>
  /** 启动时触发一次后台刷新，永不抛错。 */
  poke(): void
}

export interface VersionSourceOptions {
  fallback?: string
  url?: string
  timeoutMs?: number
  ttlMs?: number
  failTtlMs?: number
  onError?: (error: unknown) => void
}

export function createVersionSource({
  fallback,
  url,
  timeoutMs,
  ttlMs = VERSION_TTL_MS,
  failTtlMs = VERSION_FAIL_TTL_MS,
  onError,
}: VersionSourceOptions = {}): VersionSource {
  const envVersion = String(process.env["ATOMCODE_CLIENT_VERSION"] ?? "").trim()
  const envOverride = SEMVER.test(envVersion) ? envVersion : ""
  const seeded = envOverride || fallback || "0.0.0"
  // 环境变量覆盖时视为始终新鲜，不再抓取 manifest；否则 at=0 过期，首次 ensure()/poke() 触发抓取。
  const cache = { at: envOverride ? Number.MAX_SAFE_INTEGER : 0, version: seeded }
  let failedAt = 0
  let inflight: Promise<string | undefined> | null = null

  async function refresh(): Promise<string | undefined> {
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const version = await fetchAtomCodeVersion({ url, timeoutMs })
        cache.at = Date.now()
        cache.version = version
        failedAt = 0
        return version
      } catch (error) {
        failedAt = Date.now()
        try {
          onError?.(error)
        } catch {
          /* 日志尽力而为 */
        }
        return undefined
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  const fresh = () => cache.at > 0 && Date.now() - cache.at < ttlMs
  const quiet = () => failedAt > 0 && Date.now() - failedAt < failTtlMs

  return {
    get() {
      return cache.version
    },
    isLive() {
      return fresh()
    },
    async ensure() {
      if (fresh() || quiet()) return cache.version
      if (!inflight) refresh().catch(() => undefined)
      return cache.version
    },
    poke() {
      if (fresh() || quiet() || inflight) return
      refresh().catch(() => undefined)
    },
  }
}
