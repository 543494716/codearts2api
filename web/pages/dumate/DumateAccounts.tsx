/** 账号池：每个账号一张表格行，行内动作全部即时反馈。 */
import { useState } from "react"

import type { DumateAccount } from "../../api/dumate"
import styles from "./index.module.less"

interface Props {
  accounts: DumateAccount[]
  busy: string
  onLogin: () => void
  onRefresh: (id: string) => Promise<void>
  onTest: (id: string) => Promise<void>
  onCheckin: (id: string) => Promise<void>
  onToggle: (id: string, enabled: boolean) => Promise<void>
  onRemove: (id: string) => Promise<void>
}

function fmtTime(value: number): string {
  if (value <= 0) return "—"
  return new Date(value).toLocaleString("zh-CN", { hour12: false })
}

export function DumateAccounts({ accounts, busy, onLogin, onRefresh, onTest, onCheckin, onToggle, onRemove }: Props) {
  const [confirmId, setConfirmId] = useState("")

  return (
    <section className={styles.tableCard}>
      <div className={styles.tableHead}>
        <h2 className={styles.cardTitle}>账号池</h2>
        <button type="button" className="c2a-btn" onClick={onLogin}>
          浏览器登录
        </button>
      </div>
      <p className={styles.hint}>
        只有「浏览器登录」一种录入方式：BDUSS 等登录态是 HttpOnly，必须在浏览器里扫码后由服务端抓取。 登录窗口使用独立
        profile，不会影响你日常浏览器的登录状态。
      </p>

      {accounts.length === 0 ? (
        <div className={styles.empty}>还没有账号。点击右上角「浏览器登录」，在弹出窗口里登录百度搭子。</div>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th>账号</th>
              <th>uk</th>
              <th>状态</th>
              <th>可领积分</th>
              <th>成功 / 失败</th>
              <th>最近检查</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {accounts.map((account) => (
              <tr key={account.id}>
                <td>
                  <div>{account.name}</div>
                  {!account.enabled && <span className={styles.badge}>已停用</span>}{" "}
                  {account.credentials.cookie ? null : <span className={styles.badgeBad}>缺凭据</span>}
                  {account.lastError !== "" && (
                    <div className={styles.hint} title={account.lastError}>
                      {account.lastError.length > 42 ? `${account.lastError.slice(0, 42)}…` : account.lastError}
                    </div>
                  )}
                </td>
                <td className={styles.mono}>{account.uk === "" ? "—" : account.uk}</td>
                <td>
                  <span className={account.sessionOk ? styles.badgeOk : styles.badgeBad}>
                    {account.sessionOk ? "正常" : "异常"}
                  </span>{" "}
                  <div className={styles.hint}>{account.statusNote}</div>
                </td>
                <td className={styles.mono}>{account.pointsKnown ? Math.max(0, account.points) : "—"}</td>
                <td>
                  <span className={styles.ok}>{account.successes}</span> /{" "}
                  <span className={styles.warn}>{account.failures}</span>
                </td>
                <td className={styles.mono}>{fmtTime(account.lastCheckedAt)}</td>
                <td>
                  <div className={styles.rowActions}>
                    <button
                      type="button"
                      className="c2a-btn c2a-btn--ghost"
                      disabled={busy === `refresh:${account.id}`}
                      onClick={() => void onRefresh(account.id)}
                    >
                      刷新
                    </button>
                    <button
                      type="button"
                      className="c2a-btn c2a-btn--ghost"
                      disabled={busy === `test:${account.id}`}
                      onClick={() => void onTest(account.id)}
                    >
                      探活
                    </button>
                    <button
                      type="button"
                      className="c2a-btn c2a-btn--ghost"
                      disabled={busy === `checkin:${account.id}`}
                      onClick={() => void onCheckin(account.id)}
                    >
                      签到
                    </button>
                    <button
                      type="button"
                      className="c2a-btn c2a-btn--ghost"
                      onClick={() => void onToggle(account.id, !account.enabled)}
                    >
                      {account.enabled ? "停用" : "启用"}
                    </button>
                    {confirmId === account.id ? (
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        onClick={() => {
                          setConfirmId("")
                          void onRemove(account.id)
                        }}
                      >
                        确认删除
                      </button>
                    ) : (
                      <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => setConfirmId(account.id)}>
                        删除
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
