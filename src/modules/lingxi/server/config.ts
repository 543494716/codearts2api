import {
  DEFAULT_CATALOG_REFRESH_MINUTES,
  DEFAULT_CHECKIN_HOUR,
  DEFAULT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_KEEPALIVE_MINUTES,
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  REQUEST_BODY_LIMIT_MB,
} from "../shared/constants.ts"
import type { Settings } from "../shared/types.ts"

export interface AppConfig {
  dataDir: string
  /** 出站设备 ID 覆盖值；空则按账号派生。 */
  deviceId: string
  logLevel: string
  maxBodyMb: number
}

/** 首启动写入的默认设置。 */
export function defaultSettings(config: AppConfig): Settings {
  return {
    autoCheckin: true,
    checkinHour: DEFAULT_CHECKIN_HOUR,
    catalogRefreshMinutes: DEFAULT_CATALOG_REFRESH_MINUTES,
    keepaliveMinutes: DEFAULT_KEEPALIVE_MINUTES,
    idleTimeoutSeconds: DEFAULT_IDLE_TIMEOUT_SECONDS,
    requestTimeoutSeconds: DEFAULT_REQUEST_TIMEOUT_SECONDS,
    reportLifecycle: false,
    includeUsage: false,
  }
}

export function defaultConfig(dataDir: string, env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    dataDir,
    deviceId: (env["LINGXI_DEVICE_ID"] ?? "").trim(),
    logLevel: env["LINGXI_LOG_LEVEL"] ?? "info",
    maxBodyMb: REQUEST_BODY_LIMIT_MB,
  }
}
