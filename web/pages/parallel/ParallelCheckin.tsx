/** 签到页：按账号展示今日签到状态并支持逐个/全部签到与每日自动签到（对齐参考工程与旧渠道排版）。 */
import type { ParallelAccount } from "../../api/parallel"
import type { ParallelChannelUi } from "./channels"
import styles from "./ParallelPanel.module.less"

interface Props {
  channel: ParallelChannelUi
  accounts: ParallelAccount[]
  busy: string
  autoCheckin?: boolean
  onToggleAutoCheckin?: (value: boolean) => void
  checkinHour?: number
  onCheckin: (id: string) => void
  onCheckinAll: () => void
}

function todayKey(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
}

function asObj(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function fmtNum(value: unknown): string {
  const num = Number(value)
  return Number.isFinite(num) ? num.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—"
}

function fmtTime(value: unknown): string {
  const num = Number(value ?? 0)
  if (!Number.isFinite(num) || num <= 0) return "—"
  return new Date(num).toLocaleString("zh-CN", { hour12: false })
}

function checkinState(account: ParallelAccount, channel: ParallelChannelUi): { ok: boolean; text: string } {
  const rec = asObj(account[channel.checkinState])
  if (rec.day !== todayKey()) return { ok: false, text: rec.message ? `上次：${String(rec.message)}` : "今日未签到" }
  const state = String(rec.state ?? "")
  return { ok: state === "done", text: String(rec.message ?? (state === "done" ? "今日已签到" : state) ?? "未签到") }
}

/** 仅模型令牌（无 accessToken）的账号：查询积分/签到需要网页登录。 */
function isTokenOnly(channel: ParallelChannelUi, account: ParallelAccount): boolean {
  return channel.balance === "credits" && account.creditsAvailable === false
}

function creditsDetail(account: ParallelAccount): string {
  const credits = asObj(account.credits)
  const parts = [
    credits.permanent != null ? `永久 ${fmtNum(credits.permanent)}` : "",
    credits.limited != null ? `限时 ${fmtNum(credits.limited)}` : "",
    credits.subscription != null ? `订阅 ${fmtNum(credits.subscription)}` : "",
    credits.expiresAt ? `最近到期 ${fmtTime(credits.expiresAt)}` : "",
  ].filter(Boolean)
  return parts.join(" · ")
}

export function ParallelCheckin({
  channel,
  accounts,
  busy,
  autoCheckin,
  onToggleAutoCheckin,
  checkinHour = 9,
  onCheckin,
  onCheckinAll,
}: Props) {
  const eligible = accounts.filter((account) => !isTokenOnly(channel, account))
  const done = eligible.filter((account) => checkinState(account, channel).ok).length
  const reward = (account: ParallelAccount) => asObj(account[channel.checkinState])

  return (
    <div className={styles.grid}>
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>签到管理</h2>
        <div className={styles.statRow}>
          <span>账号总数</span>
          <strong>{accounts.length}</strong>
        </div>
        <div className={styles.statRow}>
          <span>可签到账号</span>
          <strong>{eligible.length}</strong>
        </div>
        <div className={styles.statRow}>
          <span>今日已签到</span>
          <strong>{done}</strong>
        </div>

        {onToggleAutoCheckin ? (
          <label className={styles.switchRow}>
            <input
              type="checkbox"
              checked={autoCheckin === true}
              onChange={(event) => onToggleAutoCheckin(event.target.checked)}
            />
            每日自动签到
          </label>
        ) : null}

        <div className={styles.toolbar} style={{ marginTop: 12, marginBottom: 0 }}>
          <button
            type="button"
            className="c2a-btn"
            disabled={busy === "checkin-all" || eligible.length === 0}
            onClick={onCheckinAll}
          >
            {busy === "checkin-all" ? "签到中…" : "全部账号签到"}
          </button>
        </div>
        <p className={styles.hint}>
          {channel.slug === "quwork2"
            ? `签到前先核对今日状态，只有明确可领时才提交；结果不明时不重复提交、当天仅核对状态。自动签到每天北京时间 ${checkinHour} 时后检查一次。`
            : `仅 KroWork 国内版支持每日积分签到；领取资格与金额以上游返回为准。自动签到每天北京时间 ${checkinHour} 时后检查一次。`}
        </p>
      </section>

      <section className={styles.tableCard}>
        <div className={styles.tableHead}>
          <h2 className={styles.cardTitle}>今日签到状态（北京时间 {todayKey()}）</h2>
        </div>
        {accounts.length === 0 ? (
          <div className={styles.empty}>还没有账号，请先登录或导入凭据。</div>
        ) : eligible.length === 0 ? (
          <div className={styles.empty}>请先用网页登录 QuWork，模型令牌不支持签到。</div>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>账号</th>
                {channel.balance === "credits" ? <th>积分明细</th> : null}
                <th>今日签到</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((account) => {
                const tokenOnly = isTokenOnly(channel, account)
                const state = checkinState(account, channel)
                const rec = reward(account)
                const canRetry = rec.day === todayKey() && rec.state === "unknown"
                return (
                  <tr key={account.id}>
                    <td>
                      {account.name}
                      {!account.enabled && <span className={styles.badge}>已停用</span>}
                      {tokenOnly && <span className={styles.badge}>仅模型令牌</span>}
                    </td>
                    {channel.balance === "credits" ? (
                      <td>
                        <span className={styles.mono}>{fmtNum(asObj(account.credits).total)}</span>
                        <div className={styles.hint}>{creditsDetail(account)}</div>
                      </td>
                    ) : null}
                    <td>
                      {tokenOnly ? (
                        <span className={styles.hint}>需网页登录后签到</span>
                      ) : (
                        <>
                          <span className={state.ok ? styles.badgeOk : styles.badge}>{state.ok ? "已签" : "未签"}</span>
                          <div className={styles.hint}>{state.text}</div>
                        </>
                      )}
                    </td>
                    <td>
                      {tokenOnly ? (
                        <span className={styles.hint}>—</span>
                      ) : state.ok ? (
                        <span className={styles.hint}>今日已完成</span>
                      ) : (
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          disabled={busy === `checkin:${account.id}` || !account.enabled}
                          onClick={() => onCheckin(account.id)}
                        >
                          {canRetry ? "核对签到" : rec.state === "failed" ? "重试" : "立即签到"}
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}
