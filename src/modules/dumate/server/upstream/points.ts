/**
 * 积分口径解析。
 *
 * 上游 `points/quota_overview` 的真实字段是 `totalPoints` / `usedPoints`
 * （可用余额 = 两者之差），**没有** `balance`；早期实现按 `balance/total/score`
 * 找，于是永远解析出 0，界面上就表现为「刷新也看不到积分」。
 *
 * 字段缺失一律返回 `null`，不回填 0：0 会被读成「额度用完了」，与「查不到」
 * 显示成同一件事，属于静默故障。
 */
import { isRecord } from "../util.ts"
import { unwrap } from "./client.ts"

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** 从积分总览 / 签到面板里取出可用积分；解析不到返回 null。 */
export function pointsOf(payload: Record<string, unknown>): number | null {
  const body = unwrap(payload)
  if (!isRecord(body)) return null

  const total = num(body["totalPoints"] ?? body["total_points"])
  if (total !== null) {
    const used = num(body["usedPoints"] ?? body["used_points"]) ?? 0
    return Math.max(0, total - used)
  }

  // 签到面板（loginBonusInfo）只给累计值；再兜底几种常见命名。
  for (const key of ["totalPoint", "points", "point", "balance", "remain", "score", "quota"]) {
    const value = num(body[key])
    if (value !== null) return value
  }
  return null
}
