import { KUKU_CLAIM_TASKS, KUKU_FREEPOINT, KUKU_TASK_LABELS } from "../shared/constants.ts"
import { appendParallelCheckin } from "../../parallel-kit/checkin-log.ts"
import type { CheckinBoard, CheckinResult, CheckinTask } from "../shared/types.ts"
import type { AccountService } from "./accounts.ts"
import type { Logger } from "./logger.ts"
import type { StateStore } from "./store/state.ts"
import { KukuError, type KukuClient } from "./upstream/client.ts"
import { isRecord, localDayKey, numberField, stringField } from "./util.ts"

export interface CheckinDeps {
  store: StateStore
  client: KukuClient
  accounts: AccountService
  log: Logger
}

const CLAIMABLE_KEYS = new Set<string>(KUKU_CLAIM_TASKS)

function claimedFrom(status: string, claimable: number): boolean {
  if (claimable > 0) return false
  return /FINISH|DONE|CLAIM|RECEIV|COMPLETE/iu.test(status)
}

/** 积分任务：面板查询 + 领取。上游任务只有「领取」，没有接受/进度这类概念。 */
export class CheckinService {
  constructor(private readonly deps: CheckinDeps) {}

  /** 拉某个账号的任务面板。 */
  async board(accountId: string, signal?: AbortSignal): Promise<CheckinBoard> {
    const account = this.deps.accounts.require(accountId)
    const auth = this.deps.accounts.authOf(account)
    try {
      const payload = await this.deps.client.getJson(`${KUKU_FREEPOINT}/homenew`, auth, signal)
      const errno = numberField(payload["errno"])
      if (errno !== 0) throw new KukuError(`积分面板返回 errno=${errno}`, 502, "upstream_error")
      const tasks = this.parseTasks(payload)
      const claimable = tasks.reduce((sum, task) => sum + task.claimable, 0)
      this.deps.store.updateAccount(account.id, { points: claimable, pointsKnown: true })
      return { accountId: account.id, accountName: account.name, tasks, claimable, error: "" }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.accounts.markFailure(account.id, message)
      return { accountId: account.id, accountName: account.name, tasks: [], claimable: 0, error: message }
    }
  }

  /**
   * 领取奖励（`LOGIN` 是签到，`CHAT` 需要当天有过一次对话）。
   *
   * 幂等：已领过的任务上游返回 `BADGE_ALREADY_RECEIVED` 或 `reward_point=0`，
   * 这里只在 `SUCCESS && reward_point > 0` 时累加，重复调用不会虚报积分。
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
      // 领取前强制刷新三件套：定时任务可能已经跑了一整天，旧 token 会被拒。
      await this.deps.client.ensureToken(auth, signal, true)
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error)
      this.deps.accounts.markFailure(account.id, result.error, {
        invalid: error instanceof KukuError && error.code === "auth_invalid",
      })
      appendParallelCheckin({
        channel: "kuku",
        channelName: "酷酷",
        accountId: account.id,
        accountName: account.name,
        mode,
        state: "error",
        message: result.error,
        points: 0,
      })
      return result
    }

    const notes: string[] = []
    for (const taskType of KUKU_CLAIM_TASKS) {
      try {
        const payload = await this.deps.client.postForm(
          `${KUKU_FREEPOINT}/taskComplete`,
          { task_type: taskType },
          auth,
          signal,
        )
        const errno = numberField(payload["errno"])
        if (errno !== 0) {
          notes.push(`${KUKU_TASK_LABELS[taskType] ?? taskType}: errno=${errno}`)
          continue
        }
        const data = isRecord(payload["data"]) ? payload["data"] : {}
        const status = stringField(data["complete_status"]).toUpperCase()
        const gained = Math.max(0, numberField(data["reward_point"]))
        if (status === "SUCCESS" && gained > 0) {
          result.pointsDelta += gained
          result.claimed.push(taskType)
        } else if (status !== "" && status !== "SUCCESS") {
          notes.push(`${KUKU_TASK_LABELS[taskType] ?? taskType}: ${status}`)
        }
      } catch (error) {
        notes.push(
          `${KUKU_TASK_LABELS[taskType] ?? taskType}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    // 领完再看一眼面板：剩余可领积分更接近真实余额，也顺手把状态刷进面板。
    try {
      const panel = await this.board(account.id, signal)
      result.points = panel.claimable
    } catch {
      result.points = 0
    }

    const day = localDayKey()
    const summary = result.claimed.length > 0 ? `+${result.pointsDelta} 积分` : (notes[0] ?? "今天已领过")
    this.deps.store.recordCheckin(account.id, { day, result: summary, delta: result.pointsDelta, at: Date.now() })
    this.deps.store.updateAccount(account.id, { lastClaimAt: Date.now(), statusNote: summary })
    const failed = notes.some((note) => /errno=|失败|异常|超时|timeout|network|fetch/i.test(note))
    appendParallelCheckin({
      channel: "kuku",
      channelName: "酷酷",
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
    const data = isRecord(payload["data"]) ? payload["data"] : {}
    const activities = Array.isArray(data["activities"]) ? data["activities"] : []
    const tasks: CheckinTask[] = []
    for (const activity of activities) {
      if (!isRecord(activity)) continue
      const tabs = Array.isArray(activity["tabs"]) ? activity["tabs"] : []
      for (const tab of tabs) {
        if (!isRecord(tab)) continue
        const list = Array.isArray(tab["tasks"]) ? tab["tasks"] : []
        for (const task of list) {
          if (!isRecord(task)) continue
          const key = stringField(task["task_type"])
          if (key === "") continue
          const status = stringField(task["task_status"])
          const claimable = Math.max(0, numberField(task["claimable_point"]))
          tasks.push({
            key,
            name: stringField(task["task_name"]) || KUKU_TASK_LABELS[key] || key,
            status,
            claimable,
            claimed: claimedFrom(status, claimable),
            actionable: CLAIMABLE_KEYS.has(key),
          })
        }
      }
    }
    return tasks
  }
}
