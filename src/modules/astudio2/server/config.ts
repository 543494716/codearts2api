import { resolve } from "node:path"
import {
  DEFAULT_CATALOG_REFRESH_MINUTES,
  DEFAULT_CLIENT_TYPE,
  DEFAULT_HOST,
  DEFAULT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_LOG_MAX_ENTRIES,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_PORT,
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  DEFAULT_STUDIO_VERSION,
  MODELS_BASE,
  REQUEST_BODY_LIMIT_MB,
  UPSTREAM_BASE,
  WORKSPACE_BASE,
} from "../shared/constants.ts"
import type { Settings } from "../shared/types.ts"

export interface AppConfig {
  host: string
  port: number
  dataDir: string
  secretKey?: string
  adminPassword?: string
  logLevel: string
  maxBodyMb: number
  maxConcurrency: number
  trustProxy: boolean
  upstreamBase: string
  modelsBase: string
  workspaceBase: string
  studioVersion: string
  clientType: string
}

function readArg(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  return argv[index + 1]
}

function numberArg(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/** Load runtime configuration from CLI flags and environment variables. */
export function loadConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): AppConfig {
  const lan = argv.includes("--lan")
  const host = readArg(argv, "--host") ?? env["HOST"] ?? (lan ? "0.0.0.0" : DEFAULT_HOST)
  const port = numberArg(readArg(argv, "--port") ?? env["PORT"], DEFAULT_PORT)
  const dataDir = resolve(readArg(argv, "--data-dir") ?? env["ASTUDIO_DATA_DIR"] ?? "./data")

  return {
    host,
    port,
    dataDir,
    ...(env["ASTUDIO_SECRET_KEY"] === undefined ? {} : { secretKey: env["ASTUDIO_SECRET_KEY"] }),
    ...(env["ASTUDIO_ADMIN_PASSWORD"] === undefined ? {} : { adminPassword: env["ASTUDIO_ADMIN_PASSWORD"] }),
    logLevel: env["ASTUDIO_LOG_LEVEL"] ?? "info",
    maxBodyMb: numberArg(env["ASTUDIO_MAX_BODY_MB"], REQUEST_BODY_LIMIT_MB),
    maxConcurrency: numberArg(env["ASTUDIO_MAX_CONCURRENCY"], DEFAULT_MAX_CONCURRENCY),
    trustProxy: env["ASTUDIO_TRUST_PROXY"] === "true" || env["ASTUDIO_TRUST_PROXY"] === "1",
    upstreamBase: env["ASTUDIO_UPSTREAM_BASE"] ?? UPSTREAM_BASE,
    modelsBase: env["ASTUDIO_MODELS_BASE"] ?? MODELS_BASE,
    workspaceBase: env["ASTUDIO_WORKSPACE_BASE"] ?? WORKSPACE_BASE,
    studioVersion: env["ASTUDIO_STUDIO_VERSION"] ?? DEFAULT_STUDIO_VERSION,
    clientType: env["ASTUDIO_CLIENT_TYPE"] ?? DEFAULT_CLIENT_TYPE,
  }
}

/** Default persisted settings; upstream overrides come from AppConfig at first boot. */
export function defaultSettings(config: AppConfig): Settings {
  return {
    upstreamBase: config.upstreamBase,
    modelsBase: config.modelsBase,
    workspaceBase: config.workspaceBase,
    studioVersion: config.studioVersion,
    clientType: config.clientType,
    requestTimeoutSeconds: DEFAULT_REQUEST_TIMEOUT_SECONDS,
    idleTimeoutSeconds: DEFAULT_IDLE_TIMEOUT_SECONDS,
    maxConcurrency: config.maxConcurrency,
    maxBodyMb: config.maxBodyMb,
    logRetentionDays: DEFAULT_LOG_RETENTION_DAYS,
    logMaxEntries: DEFAULT_LOG_MAX_ENTRIES,
    catalogRefreshMinutes: DEFAULT_CATALOG_REFRESH_MINUTES,
    corsOrigins: [],
    balanceAwareRotation: true,
    autoCheckin: true,
    checkinHour: 9,
    keepaliveMinutes: 100,
    checkinCompletePopups: true,
    checkinClaimDownload: true,
    checkinClaimBeta: true,
  }
}
