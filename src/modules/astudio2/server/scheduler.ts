import { logger as rootLogger } from "./logger.ts"
import { localDayKey } from "./util.ts"
import type { Services } from "./services.ts"

const TICK_MS = 60_000

/** Daily check-in, keepalive and catalog refresh, all driven by persisted settings. */
export class Scheduler {
  private readonly log = rootLogger.child({ module: "scheduler" })
  private timer: NodeJS.Timeout | undefined
  private running = false
  private checkingIn = false
  private keepingAlive = false
  private cataloging = false

  constructor(private readonly services: Services) {}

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

  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const settings = this.services.store.settings
      const now = Date.now()
      const catalogAge = now - this.services.catalog.current.fetchedAt
      if (this.services.catalog.current.fetchedAt === 0 || catalogAge >= settings.catalogRefreshMinutes * 60_000) {
        if (!this.cataloging) {
          this.cataloging = true
          void this.services.catalog
            .refresh()
            .catch((error) => this.log.warn("catalog refresh failed", error))
            .finally(() => {
              this.cataloging = false
            })
        }
      }
      if (settings.keepaliveMinutes > 0) {
        const last = this.services.store.scheduler.lastKeepaliveAt ?? 0
        if (now - last >= settings.keepaliveMinutes * 60_000 && !this.keepingAlive) {
          this.keepingAlive = true
          void this.keepaliveAll()
            .catch((error) => this.log.warn("keepalive failed", error))
            .finally(() => {
              this.keepingAlive = false
            })
        }
      }
      if (settings.autoCheckin && !this.checkingIn) {
        const day = localDayKey(now)
        const hour = new Date(now).getHours()
        if (hour >= settings.checkinHour && this.services.store.scheduler.lastCheckinDay !== day) {
          this.checkingIn = true
          void this.checkinAll("auto")
            .catch((error) => this.log.warn("check-in failed", error))
            .finally(() => {
              this.checkingIn = false
              this.services.store.setScheduler({ lastCheckinDay: day })
            })
        }
      }
    } finally {
      this.running = false
    }
  }

  async checkinAll(mode: "manual" | "auto" = "manual"): Promise<void> {
    const accounts = this.services.store.accounts.filter(
      (account) => account.enabled && (account.tokenEnc !== undefined || account.ssoSessionEnc !== undefined),
    )
    for (const account of accounts) {
      try {
        const result = await this.services.accounts.checkin(account.id, mode)
        this.log.info("check-in finished", { account: account.name, delta: result.pointsDelta, error: result.error })
      } catch (error: unknown) {
        this.log.warn("check-in failed", error)
      }
    }
  }

  async keepaliveAll(): Promise<void> {
    const accounts = this.services.store.accounts.filter((account) => account.enabled)
    for (const account of accounts) {
      try {
        await this.services.accounts.keepalive(account.id)
      } catch (error: unknown) {
        this.log.warn("keepalive failed", {
          account: account.name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    this.services.store.setScheduler({ lastKeepaliveAt: Date.now() })
  }
}
