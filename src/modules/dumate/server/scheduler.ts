import type { AccountService } from "./accounts.ts"
import type { CheckinService } from "./checkin.ts"
import { logger } from "./logger.ts"
import type { StateStore } from "./store/state.ts"
import { localDayKey } from "./util.ts"

const TICK_MS = 5 * 60 * 1000

/**
 * 后台调度：保活 + 每日签到。
 *
 * 每 5 分钟看一次「该不该做」，而不是把定时器算到具体时刻 —— 容器休眠、系统
 * 时间跳变都不会让任务错过后不再补。三渠道统一 100 分钟一轮保活。
 */
export class Scheduler {
  private timer: NodeJS.Timeout | undefined
  private running = false

  constructor(
    private readonly store: StateStore,
    private readonly accounts: AccountService,
    private readonly checkin: CheckinService,
  ) {}

  start(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    this.timer.unref?.()
    void this.tick()
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /** 下一次保活的大致时刻（面板倒计时用）。 */
  nextKeepaliveAt(): number {
    const minutes = this.store.settings.keepaliveMinutes
    if (minutes <= 0) return 0
    const last = this.store.scheduler.lastKeepaliveAt ?? 0
    return last === 0 ? Date.now() : last + minutes * 60_000
  }

  private async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      await this.keepalive()
      await this.runCheckin()
    } catch (error) {
      logger.warn("调度轮次异常", error)
    } finally {
      this.running = false
    }
  }

  private async keepalive(): Promise<void> {
    const minutes = this.store.settings.keepaliveMinutes
    if (minutes <= 0) return
    const last = this.store.scheduler.lastKeepaliveAt ?? 0
    if (Date.now() - last < minutes * 60_000) return
    this.store.setScheduler({ lastKeepaliveAt: Date.now() })
    for (const account of this.store.accounts) {
      if (!account.enabled) continue
      // 保活 = 强制刷新三件套，不消耗积分，失败也不阻断其它账号。
      await this.accounts.refresh(account.id).catch(() => undefined)
    }
  }

  private async runCheckin(): Promise<void> {
    const settings = this.store.settings
    if (!settings.autoCheckin) return
    const day = localDayKey()
    if (this.store.scheduler.lastCheckinDay === day) return
    if (new Date().getHours() < settings.checkinHour) return

    this.store.setScheduler({ lastCheckinDay: day })
    logger.info("开始每日签到", { day, accounts: this.store.accounts.length })
    for (const account of this.store.accounts) {
      if (!account.enabled) continue
      if (this.store.checkinFor(account.id)?.day === day) continue
      const result = await this.checkin.claim(account.id, undefined, "auto")
      if (result.error === "") {
        logger.info("签到成功", { account: result.name, delta: result.pointsDelta, points: result.points })
      } else {
        logger.warn("签到失败", { account: result.name, error: result.error })
      }
    }
  }
}
