import type { AccountService } from "./accounts.ts"
import type { CatalogService } from "./catalog.ts"
import type { StateStore } from "./store/state.ts"
import { localDayKey } from "./util.ts"
import { logger } from "./logger.ts"

const TICK_MS = 5 * 60 * 1000

/**
 * 后台调度：模型目录刷新、保活、每日签到。
 *
 * 每 5 分钟看一次「该不该做」，而不是把定时器算到具体时刻 —— 容器休眠/系统时间跳变
 * 都不会让任务错过后不再补。
 */
export class Scheduler {
  private timer: NodeJS.Timeout | undefined
  private running = false

  constructor(
    private readonly store: StateStore,
    private readonly accounts: AccountService,
    private readonly catalog: CatalogService,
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

  private async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      await this.syncCatalog()
      await this.keepalive()
      await this.checkin()
    } catch (error) {
      logger.warn("调度轮次异常", error)
    } finally {
      this.running = false
    }
  }

  private async syncCatalog(): Promise<void> {
    const minutes = this.store.settings.catalogRefreshMinutes
    if (minutes <= 0) return
    const last = this.store.scheduler.lastCatalogAt ?? 0
    if (this.catalog.current.models.length > 0 && Date.now() - last < minutes * 60_000) return
    await this.catalog.refresh()
  }

  private async keepalive(): Promise<void> {
    const minutes = this.store.settings.keepaliveMinutes
    if (minutes <= 0) return
    const last = this.store.scheduler.lastKeepaliveAt ?? 0
    if (Date.now() - last < minutes * 60_000) return
    this.store.setScheduler({ lastKeepaliveAt: Date.now() })
    for (const account of this.store.accounts) {
      if (!account.enabled) continue
      await this.accounts.refresh(account.id).catch(() => undefined)
    }
  }

  private async checkin(): Promise<void> {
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
      const result = await this.accounts.checkin(account.id, "auto")
      if (result.error === "") {
        logger.info("签到成功", { account: result.name, delta: result.creditsDelta, credits: result.credits })
      } else {
        logger.warn("签到失败", { account: result.name, error: result.error })
      }
    }
  }
}
