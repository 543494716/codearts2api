import {
  DEFAULT_CHECKIN_HOUR,
  DEFAULT_KEEPALIVE_MINUTES,
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  REQUEST_BODY_LIMIT_MB,
} from "../shared/constants.ts"
import type { Settings } from "../shared/types.ts"

export interface AppConfig {
  dataDir: string
  logLevel: string
  maxBodyMb: number
}

/** 首启动写入的默认设置。 */
export function defaultSettings(): Settings {
  return {
    autoCheckin: true,
    checkinHour: DEFAULT_CHECKIN_HOUR,
    keepaliveMinutes: DEFAULT_KEEPALIVE_MINUTES,
    requestTimeoutSeconds: DEFAULT_REQUEST_TIMEOUT_SECONDS,
  }
}

export function defaultConfig(dataDir: string, env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    dataDir,
    logLevel: env["DUMATE_LOG_LEVEL"] ?? "info",
    maxBodyMb: REQUEST_BODY_LIMIT_MB,
  }
}
