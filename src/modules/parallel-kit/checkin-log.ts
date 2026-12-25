/**
 * 平行渠道签到记录（手动 / 自动统一写入 `<home>/parallel-checkin-log.jsonl`）。
 *
 * 单个渠道的签到结果仍保留在各自 state 里；这里只追加不可变事件行，供总览
 * 「平行渠道签到记录」卡片聚合展示。写入失败不影响签到主流程。
 */
import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export type ParallelCheckinMode = "manual" | "auto"
export type ParallelCheckinState = "done" | "skipped" | "blocked" | "unknown" | "unavailable" | "error"

export interface ParallelCheckinRecord {
  id: string
  at: number
  day: string
  channel: string
  channelName: string
  accountId: string
  accountName: string
  mode: ParallelCheckinMode
  state: ParallelCheckinState
  message: string
  points: number | null
}

let configuredFile: string | null = null

/** 由服务端启动时调用，指向 `<home>/parallel-checkin-log.jsonl`。 */
export function configureCheckinLogFile(filePath: string): void {
  configuredFile = filePath
}

function currentLogFile(): string {
  return configuredFile ?? join(tmpdir(), "codearts2api-parallel-checkin-log.jsonl")
}

export function beijingDayKey(at = Date.now()): string {
  return new Date(at + 8 * 3600_000).toISOString().slice(0, 10)
}

export function appendParallelCheckin(
  input: Omit<ParallelCheckinRecord, "id" | "at" | "day"> & { at?: number; day?: string },
): ParallelCheckinRecord {
  const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now()
  const record: ParallelCheckinRecord = {
    id: `chk_${at.toString(36)}_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    at,
    day: input.day ?? beijingDayKey(at),
    channel: String(input.channel ?? ""),
    channelName: String(input.channelName ?? input.channel ?? ""),
    accountId: String(input.accountId ?? ""),
    accountName: String(input.accountName ?? ""),
    mode: input.mode === "auto" ? "auto" : "manual",
    state: input.state,
    message: String(input.message ?? "").slice(0, 500),
    points: typeof input.points === "number" && Number.isFinite(input.points) ? input.points : null,
  }
  try {
    const file = currentLogFile()
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 })
  } catch {
    /* 记录失败不影响签到主流程 */
  }
  return record
}

export function readParallelCheckins(limit = 100): ParallelCheckinRecord[] {
  try {
    const raw = readFileSync(currentLogFile(), "utf8")
    const out: { record: ParallelCheckinRecord; index: number }[] = []
    let index = 0
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === "") continue
      try {
        const item = JSON.parse(trimmed) as Partial<ParallelCheckinRecord>
        if (item && typeof item === "object" && typeof item.at === "number" && typeof item.channel === "string") {
          out.push({ record: item as ParallelCheckinRecord, index: index++ })
        }
      } catch {
        /* 忽略损坏行 */
      }
    }
    // 按时间倒序；同一毫秒内追加的多条记录，后写入的排在前面。
    out.sort((a, b) => b.record.at - a.record.at || b.index - a.index)
    const cap = Math.max(1, Math.min(Math.floor(Number(limit) || 100), 500))
    return out.slice(0, cap).map((item) => item.record)
  } catch {
    return []
  }
}
