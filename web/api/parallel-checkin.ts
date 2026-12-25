/** 总览「平行渠道签到」数据接口（`/admin/api/parallel-checkin`）。 */
export interface ParallelCheckinRecord {
  id: string
  at: number
  day: string
  channel: string
  channelName: string
  accountId: string
  accountName: string
  mode: "manual" | "auto"
  state: "done" | "skipped" | "blocked" | "unknown" | "unavailable" | "error"
  message: string
  points: number | null
}

export interface ParallelCheckinSummary {
  total: number
  todayTotal: number
  todayManual: number
  todayAuto: number
  todayDone: number
  todayError: number
  todaySkipped: number
  channels: string[]
}

export interface ParallelCheckinResponse {
  generatedAt: string
  today: string
  summary: ParallelCheckinSummary
  records: ParallelCheckinRecord[]
}

export async function fetchParallelCheckins(limit = 100): Promise<ParallelCheckinResponse> {
  const response = await fetch(`/admin/api/parallel-checkin?limit=${encodeURIComponent(String(limit))}`, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  })
  if (!response.ok) {
    let message = `签到记录接口返回 HTTP ${response.status}`
    try {
      const payload = (await response.json()) as { error?: string }
      if (typeof payload?.error === "string" && payload.error !== "") message = payload.error
    } catch {
      /* 忽略非 JSON 错误体 */
    }
    throw new Error(message)
  }
  return (await response.json()) as ParallelCheckinResponse
}
