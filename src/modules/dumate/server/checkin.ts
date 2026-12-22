import { DUMATE_ENDPOINTS } from "../shared/constants.ts"
import { appendParallelCheckin } from "../../parallel-kit/checkin-log.ts"
import type { CheckinBoard, CheckinResult, CheckinTask } from "../shared/types.ts"
import type { AccountService } from "./accounts.ts"
import type { Logger } from "./logger.ts"
import type { StateStore } from "./store/state.ts"
import { unwrap, type DumateClient } from "./upstream/client.ts"
import { pointsOf } from "./upstream/points.ts"
import { isRecord, localDayKey, numberField, stringField } from "./util.ts"

export interface CheckinDeps {
  store: StateStore
  client: DumateClient
  accounts: AccountService
  log: Logger
}

/** 上游用 `errno`/`errmsg` 报错，0 或缺省都算成功。 */
function failedOf(payload: Record<string, unknown>): string {
  const body = unwrap(payload)
  const errno = numberField(payload["errno"] ?? body["errno"] ?? payload["code"] ?? body["code"])
  if (errno !== 0) return stringField(payload["errmsg"] ?? body["errmsg"] ?? payload["message"]) || `errno=${errno}`
  if (payload["success"] === false || body["success"] === false) {
    return stringField(payload["message"] ?? body["message"]) || "上游返回 success=false"
  }
  return ""
}

/**
 * 签到 + 任务领取。
 *
 * 与酷酷那种「任务面板 → 一键领取」不同，搭子是「每日签到 + 成长计划任务」两段，
 * 任务必须先查出 `task_id` 才能提交，所以 `claim` 里是「签到 → 查任务 → 逐个提交」。
 */
export class CheckinService {
  constructor(private readonly deps: CheckinDeps) {}

  /** 拉某个账号的签到与任务面板。 */
  async board(accountId: string, signal?: AbortSignal): Promise<CheckinBoard> {
    const account = this.deps.accounts.require(accountId)
    const auth = this.deps.accounts.authOf(account)
    try {
      const [bonus, tasks, overview] = await Promise.all([
        this.deps.client.webJson(DUMATE_ENDPOINTS.loginBonusInfo, auth, signal),
        this.deps.client.webJson(DUMATE_ENDPOINTS.tasks, auth, signal),
        // 积分总览与签到面板是两个端点：余额只在前者里（`totalPoints - usedPoints`）。
        this.deps.client.webJson(DUMATE_ENDPOINTS.quotaOverview, auth, signal).catch(() => ({})),
      ])
      const failed = failedOf(tasks) || failedOf(bonus)
      if (failed !== "") throw new Error(`任务面板返回 ${failed}`)
      const list = this.parseTasks(tasks)
      const claimable = list.reduce((sum, task) => sum + (task.claimed ? 0 : task.claimable), 0)
      // 解析不到就保持「未知」，不能拿 0 覆盖已有余额。
      const points = pointsOf(overview) ?? pointsOf(bonus)
      if (points !== null) this.deps.store.updateAccount(account.id, { points, pointsKnown: true })
      return { accountId: account.id, accountName: account.name, tasks: list, claimable, error: "" }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { accountId: account.id, accountName: account.name, tasks: [], claimable: 0, error: message }
    }
  }

  /**
   * 签到并领取所有未完成任务。
   *
   * 幂等：重复调用时上游对已完成的签到/任务返回业务错误，这里只把它记成备注，
   * 不会虚报积分。
   */
  async claim(accountId: string, signal?: AbortSignal, mode: "manual" | "auto" = "manual"): Promise<CheckinResult> {
    const account = this.deps.accounts.require(accountId)
    const result: CheckinResult = {
      accountId: account.id,
      name: account.name,
      points: 0,
      pointsDelta: 0,
      claimed: [],
      error: "",
    }
    let auth
    try {
      auth = this.deps.accounts.authOf(account)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      appendParallelCheckin({
        channel: "dumate",
        channelName: "百度搭子",
        accountId: account.id,
        accountName: account.name,
        mode,
        state: "error",
        message,
        points: 0,
      })
      throw error
    }
    const notes: string[] = []

    // 1) 每日签到
    try {
      // 空 POST：网页端点签到时不带请求体（见 `DumateClient.webPost`）。
      const payload = await this.deps.client.webPost(DUMATE_ENDPOINTS.loginBonus, undefined, auth, signal)
      const failed = failedOf(payload)
      if (failed === "") {
        result.claimed.push("每日签到")
        result.pointsDelta += pointsOf(payload) ?? 0
      } else {
        notes.push(`签到: ${failed}`)
      }
    } catch (error) {
      notes.push(`签到: ${error instanceof Error ? error.message : String(error)}`)
    }

    // 2) 成长计划任务：先查列表，再逐个提交
    try {
      const payload = await this.deps.client.webJson(DUMATE_ENDPOINTS.tasks, auth, signal)
      const failed = failedOf(payload)
      if (failed !== "") {
        notes.push(`任务列表: ${failed}`)
      } else {
        for (const task of this.parseTasks(payload)) {
          if (task.claimed) continue
          try {
            const submitted = await this.deps.client.webPost(
              DUMATE_ENDPOINTS.taskComplete,
              { task_id: task.key },
              auth,
              signal,
            )
            const reason = failedOf(submitted)
            if (reason === "") {
              result.claimed.push(task.name)
              result.pointsDelta += Math.max(task.claimable, pointsOf(submitted) ?? 0)
            } else {
              notes.push(`${task.name}: ${reason}`)
            }
          } catch (error) {
            notes.push(`${task.name}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    } catch (error) {
      notes.push(`任务列表: ${error instanceof Error ? error.message : String(error)}`)
    }

    // 3) 收尾再读一次积分，尽量给出真实余额（解析不到就沿用旧值，不写 0）
    try {
      const overview = await this.deps.client.webJson(DUMATE_ENDPOINTS.quotaOverview, auth, signal)
      const points = pointsOf(overview)
      if (points !== null) {
        result.points = points
        this.deps.store.updateAccount(account.id, { points, pointsKnown: true })
      }
    } catch {
      // 积分查不到不影响签到结论。
    }

    const day = localDayKey()
    const summary =
      result.claimed.length > 0
        ? `+${result.pointsDelta} 积分（${result.claimed.length} 项）`
        : (notes[0] ?? "今天已领过")
    this.deps.store.recordCheckin(account.id, { day, result: summary, delta: result.pointsDelta, at: Date.now() })
    this.deps.store.updateAccount(account.id, { lastClaimAt: Date.now(), statusNote: summary })
    const failed = notes.some((note) => /失败|异常|超时|timeout|network|fetch|errno=|HTTP [45]\d\d/i.test(note))
    appendParallelCheckin({
      channel: "dumate",
      channelName: "百度搭子",
      accountId: account.id,
      accountName: account.name,
      mode,
      state: result.claimed.length > 0 ? "done" : failed ? "error" : "skipped",
      message: summary,
      points: result.pointsDelta,
    })
    this.deps.log.info("签到完成", { account: account.name, delta: result.pointsDelta, claimed: result.claimed })
    return result
  }

  /** 对全部启用账号执行签到。 */
  async claimAll(signal?: AbortSignal): Promise<CheckinResult[]> {
    const results: CheckinResult[] = []
    for (const account of this.deps.store.accounts) {
      if (!account.enabled) continue
      results.push(await this.claim(account.id, signal))
    }
    return results
  }

  private parseTasks(payload: Record<string, unknown>): CheckinTask[] {
    const body = unwrap(payload)
    const list = Array.isArray(body["tasks"]) ? body["tasks"] : Array.isArray(payload["tasks"]) ? payload["tasks"] : []
    const tasks: CheckinTask[] = []
    for (const task of list) {
      if (!isRecord(task)) continue
      const key = stringField(task["task_id"] ?? task["taskId"] ?? task["id"])
      if (key === "") continue
      const status = stringField(task["status"] ?? task["task_status"])
      const finished =
        task["finished"] === true || task["completed"] === true || /FINISH|DONE|COMPLETE|CLAIM/iu.test(status)
      tasks.push({
        key,
        name: stringField(task["title"] ?? task["name"] ?? task["task_name"]) || key,
        status,
        claimable: Math.max(0, numberField(task["point"] ?? task["points"] ?? task["reward"])),
        claimed: finished,
        actionable: !finished,
      })
    }
    return tasks
  }
}
