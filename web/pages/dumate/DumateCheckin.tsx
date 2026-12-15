/** 积分任务：面板展示 + 领取。上游只有「领取」，没有接受/进度。 */
import { useCallback, useEffect, useState } from "react"

import { dumateApi, type DumateAccount, type DumateBoard } from "../../api/dumate"
import styles from "./index.module.less"

interface Props {
  accounts: DumateAccount[]
  busy: string
  onClaim: (id: string) => Promise<void>
  onClaimAll: () => Promise<void>
  onSelect: (id: string) => void
  selectedId: string
}

export function DumateCheckin({ accounts, busy, onClaim, onClaimAll, onSelect, selectedId }: Props) {
  const [board, setBoard] = useState<DumateBoard | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  const load = useCallback(async (id: string) => {
    if (id === "") {
      setBoard(null)
      return
    }
    setLoading(true)
    setError("")
    try {
      setBoard(await dumateApi.board(id))
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(selectedId)
  }, [selectedId, load])

  return (
    <div className={styles.grid}>
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>积分任务</h2>
        <label className={styles.field}>
          账号
          <select
            value={selectedId}
            onChange={(event) => onSelect(event.target.value)}
            style={{ padding: "7px 10px", fontSize: 13 }}
          >
            <option value="">选择账号</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </label>

        <div className={styles.statRow}>
          <span>当前可领</span>
          <strong>{board === null ? "—" : board.claimable}</strong>
        </div>

        <div className={styles.toolbar} style={{ marginTop: 12 }}>
          <button
            type="button"
            className="c2a-btn"
            disabled={selectedId === "" || busy === "board"}
            onClick={() => void load(selectedId)}
          >
            {loading ? "刷新中…" : "刷新面板"}
          </button>
          <button
            type="button"
            className="c2a-btn c2a-btn--ghost"
            disabled={selectedId === "" || busy === `checkin:${selectedId}`}
            onClick={() => void onClaim(selectedId)}
          >
            立即领取
          </button>
          <button
            type="button"
            className="c2a-btn c2a-btn--ghost"
            disabled={busy === "checkin:all"}
            onClick={() => void onClaimAll()}
          >
            全部账号领取
          </button>
        </div>

        {error !== "" && <div className={styles.errorBar}>{error}</div>}
        {board?.error !== undefined && board?.error !== "" && <div className={styles.errorBar}>{board.error}</div>}

        {board !== null && board.tasks.length > 0 ? (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>任务</th>
                <th>状态</th>
                <th>可领</th>
              </tr>
            </thead>
            <tbody>
              {board.tasks.map((task) => (
                <tr key={task.key}>
                  <td>{task.name}</td>
                  <td>
                    <span className={task.claimed ? styles.badgeOk : styles.badge}>
                      {task.claimed ? "已完成" : task.status || "未完成"}
                    </span>
                  </td>
                  <td className={styles.mono}>{task.claimable}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className={styles.empty}>
            选择账号后可见任务面板。任务里只有「每日登录」与「完成一次对话」能自动领取。
          </div>
        )}

        <p className={styles.hint}>
          「完成一次对话」需要在当天真实聊过一次；自动签到只领 `LOGIN` 与 `CHAT`，
          邀请类任务（需好友点击）无法自动完成。
        </p>
      </section>
    </div>
  )
}
