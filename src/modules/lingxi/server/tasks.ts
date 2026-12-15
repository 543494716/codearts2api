/**
 * 灵犀任务中心。
 *
 * 灵犀只有 4 个任务（每日签到 + 专家模式 / 群聊 / 客户端三个一次性体验任务），
 * 与 CodeBuddy 那套「接受 → 进度 → 领取」的成长任务链完全不同：
 *   - 没有 accept 步骤（领取前只要求「真的做过动作」，由上游判定 status）；
 *   - status 三态：incomplete（没做）/ claimable（做了没领）/ claimed（领过）；
 *   - 自动化不能靠「点一下」，必须产生真实行为（真实对话 + execution_status），
 *     群聊任务还要建群再解散。
 *
 * 因此这里提供看板（只读汇总）+ 两种动作：
 *   - claim：只领「已达标未领」的奖励；
 *   - auto：未完成的先跑真实动作，再回读领取。
 */
import { LX_DEFAULT_MODEL, LX_TASK_TEXT } from "../shared/constants.ts"
import type { StoredAccount } from "./store/schema.ts"
import type { StateStore } from "./store/state.ts"
import type { AccountService } from "./accounts.ts"
import { bareModel, LingxiError, type LingxiAuth, type LingxiClient, type LingxiTask } from "./upstream/client.ts"
import { truncate } from "./util.ts"

/** 可自动完成的任务键（顺序即看板顺序）。 */
const TASK_ORDER = ["daily_check_in", "try_expert_mode", "try_group_chat", "use_lingxi_client"] as const

/** 账号间并发上限：上游对同一 IP 的任务请求比较敏感，别开太大。 */
const ACCOUNT_CONCURRENCY = 3

export type TaskRunMode = "claim" | "auto"

export interface TaskBoardItem {
  code: string
  title: string
  description: string
  reward: number
  status: string
  claimable: boolean
  claimed: boolean
  /** 是否支持自动完成。 */
  auto: boolean
  /** 人工指引（不支持自动时给用户看）。 */
  hint: string
}

export interface TaskBoardAccount {
  id: string
  uid: string
  name: string
  credits: number
  tasks: TaskBoardItem[]
  error: string
}

export interface TaskBoardSummary {
  accounts: number
  incomplete: number
  claimable: number
  claimed: number
  pendingCredit: number
  claimedCredit: number
}

export interface TaskBoard {
  accounts: TaskBoardAccount[]
  summary: TaskBoardSummary
}

export interface TaskRunItem {
  code: string
  title: string
  status: "done" | "skipped" | "error"
  credit: number
  message: string
}

export interface TaskAccountResult {
  id: string
  name: string
  items: TaskRunItem[]
  error: string
}

export interface TaskRunResult {
  results: TaskAccountResult[]
  done: number
  failed: number
  claimedCredit: number
  mode: TaskRunMode
}

function hintOf(code: string): string {
  switch (code) {
    case "daily_check_in":
      return "每天可领一次，点「领取」或等定时签到"
    case "try_expert_mode":
    case "use_lingxi_client":
      return "需真实发起一次对话（勾选「执行待办」会代跑）"
    case "try_group_chat":
      return "需创建一个群聊（勾选「执行待办」会代建并解散）"
    default:
      return ""
  }
}

function rank(code: string): number {
  const index = TASK_ORDER.indexOf(code as (typeof TASK_ORDER)[number])
  return index < 0 ? TASK_ORDER.length : index
}

function messageOf(error: unknown): string {
  return truncate(error instanceof Error ? error.message : String(error), 200)
}

/** 简易并发闸门：账号间并发、账号内串行。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length })
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      out[index] = await fn(items[index] as T)
    }
  })
  await Promise.all(workers)
  return out
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export class TaskService {
  /** 正在执行任务动作的账号（同一账号的动作不并发）。 */
  private readonly busy = new Set<string>()

  constructor(
    private readonly store: StateStore,
    private readonly accounts: AccountService,
    private readonly client: LingxiClient,
  ) {}

  /** 全账号任务看板（只读，不触发任何动作）。 */
  async board(): Promise<TaskBoard> {
    const list = this.store.accounts.filter((account) => account.enabled)
    const rows = await mapLimit(list, ACCOUNT_CONCURRENCY, async (account) => this.boardOf(account))
    const summary: TaskBoardSummary = {
      accounts: rows.length,
      incomplete: 0,
      claimable: 0,
      claimed: 0,
      pendingCredit: 0,
      claimedCredit: 0,
    }
    for (const row of rows) {
      for (const task of row.tasks) {
        if (task.claimed) {
          summary.claimed += 1
          summary.claimedCredit += task.reward
        } else if (task.claimable) {
          summary.claimable += 1
          summary.pendingCredit += task.reward
        } else {
          summary.incomplete += 1
        }
      }
    }
    return { accounts: rows, summary }
  }

  /** 批量领取 / 批量执行待办。`ids` 为空表示全部启用账号。 */
  async run(ids: string[], mode: TaskRunMode): Promise<TaskRunResult> {
    const wanted = new Set(ids)
    const list = this.store.accounts.filter(
      (account) => account.enabled && (wanted.size === 0 || wanted.has(account.id)),
    )
    const results = await mapLimit(list, ACCOUNT_CONCURRENCY, async (account) => this.runAccount(account, mode))
    let done = 0
    let failed = 0
    let claimedCredit = 0
    for (const result of results) {
      for (const item of result.items) {
        if (item.status === "done") {
          done += 1
          claimedCredit += item.credit
        }
        if (item.status === "error") failed += 1
      }
      if (result.error !== "") failed += 1
    }
    return { results, done, failed, claimedCredit, mode }
  }

  /** 单账号：只领可领。 */
  async claimAccount(id: string): Promise<TaskAccountResult> {
    const account = this.accountOrThrow(id)
    return this.runAccount(account, "claim")
  }

  /** 单账号：未完成的先跑动作再领。 */
  async autoAccount(id: string): Promise<TaskAccountResult> {
    const account = this.accountOrThrow(id)
    return this.runAccount(account, "auto")
  }

  private accountOrThrow(id: string): StoredAccount {
    const account = this.store.account(id)
    if (account === undefined) throw new LingxiError("账号不存在", 404, "not_found")
    return account
  }

  private async boardOf(account: StoredAccount): Promise<TaskBoardAccount> {
    const base: TaskBoardAccount = {
      id: account.id,
      uid: account.uid,
      name: account.name,
      credits: account.credits,
      tasks: [],
      error: "",
    }
    let auth: LingxiAuth
    try {
      auth = this.accounts.authFor(account)
    } catch (error) {
      base.error = messageOf(error)
      return base
    }
    try {
      const board = await this.client.tasks(auth, AbortSignal.timeout(20_000))
      base.tasks = board.tasks
        .slice()
        .sort((a, b) => rank(a.key) - rank(b.key))
        .map((task) => this.itemOf(task))
    } catch (error) {
      base.error = messageOf(error)
    }
    return base
  }

  private itemOf(task: LingxiTask): TaskBoardItem {
    const supported = TASK_ORDER.includes(task.key as (typeof TASK_ORDER)[number])
    return {
      code: task.key,
      title: task.title,
      description: task.description,
      reward: task.reward,
      status: task.status,
      claimable: task.status === "claimable",
      claimed: task.status === "claimed",
      auto: supported && task.key !== "daily_check_in",
      hint: hintOf(task.key),
    }
  }

  private async runAccount(account: StoredAccount, mode: TaskRunMode): Promise<TaskAccountResult> {
    const result: TaskAccountResult = { id: account.id, name: account.name, items: [], error: "" }
    if (!account.enabled) {
      result.error = "账号已停用"
      return result
    }
    if (this.busy.has(account.id)) {
      result.error = "该账号正在执行其他任务，已跳过"
      return result
    }
    this.busy.add(account.id)
    try {
      const auth = this.accounts.authFor(account)
      const board = await this.client.tasks(auth, AbortSignal.timeout(20_000))
      const tasks = board.tasks.slice().sort((a, b) => rank(a.key) - rank(b.key))
      for (const task of tasks) {
        if (!TASK_ORDER.includes(task.key as (typeof TASK_ORDER)[number])) continue
        result.items.push(await this.runTask(account, auth, task, mode))
      }
      if (result.items.some((item) => item.status === "done" && item.credit > 0)) {
        // 领到智点后余额变了：只同步余额，不走 refresh（它会顺带改写 sessionOk，
        // 一次网络抖动就会把好账号标成「验活失败」，批量跑任务时尤其危险）。
        const credits = await this.client.balance(auth, AbortSignal.timeout(15_000)).catch(() => undefined)
        if (credits !== undefined) {
          this.store.updateAccount(account.id, { credits, creditsKnown: true })
        }
      }
      return result
    } catch (error) {
      result.error = messageOf(error)
      return result
    } finally {
      this.busy.delete(account.id)
    }
  }

  private async runTask(
    account: StoredAccount,
    auth: LingxiAuth,
    task: LingxiTask,
    mode: TaskRunMode,
  ): Promise<TaskRunItem> {
    const item: TaskRunItem = {
      code: task.key,
      title: task.title,
      status: "skipped",
      credit: 0,
      message: "",
    }
    if (task.status === "claimed") {
      item.message = "已完成（已领取）"
      return item
    }
    if (task.status === "claimable") {
      // 签到走账号服务的签到通道：它同时会写「最近签到」并同步余额，面板才一致。
      if (task.key === "daily_check_in") return this.claimCheckin(account, item)
      return this.claimInto(item, auth)
    }
    if (mode === "claim") {
      item.message = "未完成（需真实操作，勾选「执行待办」才会代跑）"
      return item
    }

    // 未完成：跑真实动作，等上游判定翻转后再回读领取。
    try {
      const message = await this.complete(auth, task.key)
      item.message = message
    } catch (error) {
      item.status = "error"
      item.message = messageOf(error)
      return item
    }
    await sleep(2000)
    const after = await this.client
      .tasks(auth, AbortSignal.timeout(20_000))
      .then((board) => board.tasks.find((row) => row.key === task.key))
      .catch(() => undefined)
    if (after?.status === "claimable") {
      const claimed = await this.claimInto(item, auth)
      if (claimed.status === "done") {
        claimed.message = `${item.message}；已自动领取 +${claimed.credit} 智点`
      }
      return claimed
    }
    item.status = "done"
    item.message = `${item.message}；上游暂未判定可领，稍后点「领取」`
    return item
  }

  /** 签到：交给 AccountService，顺带更新「最近签到」与余额。 */
  private async claimCheckin(account: StoredAccount, item: TaskRunItem): Promise<TaskRunItem> {
    const result = await this.accounts.checkin(account.id)
    if (result.error !== "") {
      item.status = "error"
      item.message = `签到失败：${result.error}`
      return item
    }
    item.status = "done"
    item.credit = result.creditsDelta > 0 ? result.creditsDelta : 0
    item.message = result.creditsDelta > 0 ? `签到成功 +${result.creditsDelta} 智点` : "签到成功"
    return item
  }

  private async claimInto(item: TaskRunItem, auth: LingxiAuth): Promise<TaskRunItem> {
    try {
      const credit = await this.client.claimTask(auth, item.code, AbortSignal.timeout(30_000))
      item.status = "done"
      item.credit = credit
      item.message = credit > 0 ? `已领取 +${credit} 智点` : "已领取（上游未返回智点，可能此前已领过）"
      return item
    } catch (error) {
      item.status = "error"
      item.message = `领取失败：${messageOf(error)}`
      return item
    }
  }

  /** 跑一次任务要求的真实动作。 */
  private async complete(auth: LingxiAuth, code: string): Promise<string> {
    switch (code) {
      case "try_expert_mode":
      case "use_lingxi_client":
        return this.completeByChat(auth)
      case "try_group_chat":
        return this.client.groupChannelTask(auth, LX_TASK_TEXT, AbortSignal.timeout(180_000))
      default:
        throw new LingxiError(`不支持自动完成的任务：${code}`, 400, "task_unsupported")
    }
  }

  /**
   * 专家模式 / 客户端任务：建独立会话 → 领 run → 上报 running → 真实对话 → 上报 completed。
   *
   * 会话不能复用网关缓存：任务会话的 execution_status 生命周期是独立的，
   * 混用会把网关正常请求的 run 状态改乱。
   */
  private async completeByChat(auth: LingxiAuth): Promise<string> {
    const model = await this.pickModel(auth)
    const sessionId = await this.client.createTaskSession(auth, "cowork_client", AbortSignal.timeout(20_000))
    const run = await this.client.newRun(auth, model, sessionId, LX_TASK_TEXT, AbortSignal.timeout(20_000))
    await this.client.reportStatus(auth, run, "running", undefined, true)
    const body = JSON.stringify({
      stream: true,
      model,
      messages: [{ role: "user", content: LX_TASK_TEXT }],
      base_llm_arguments: { max_tokens: 4096 },
    })
    const response = await this.client.chatOnce(auth, run, body, AbortSignal.timeout(180_000))
    // 必须把流读完：上游按「对话是否完成」判定任务，读一半就断开不算。
    if (response.body !== null) {
      const reader = response.body.getReader()
      let size = 0
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
        if (done) break
        size += value?.byteLength ?? 0
        if (size > 8 * 1024 * 1024) break // 兜底：任务对话不该有这么长
      }
      reader.cancel().catch(() => undefined)
    }
    await this.client.reportStatus(auth, run, "completed", "completed", true)
    return "已发起一次真实对话（cowork_client + execution_status 生命周期）"
  }

  private async pickModel(auth: LingxiAuth): Promise<string> {
    const models = await this.client.models(auth, AbortSignal.timeout(20_000)).catch(() => [])
    const first = models[0]
    return first === undefined ? LX_DEFAULT_MODEL : bareModel(first.slug)
  }
}
