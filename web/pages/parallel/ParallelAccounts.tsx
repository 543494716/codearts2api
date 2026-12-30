/** 新增平行渠道账号池：表格 + 行内操作，排版与 dumate / lingxi 保持一致。 */
import { useRef, useState } from "react"

import type { ParallelAccount } from "../../api/parallel"
import type { ParallelChannelUi } from "./channels"
import styles from "./ParallelPanel.module.less"

interface Props {
  channel: ParallelChannelUi
  accounts: ParallelAccount[]
  busy: string
  /** 当前生效账号 id；多账号轮换开启时为空。 */
  selectedId: string
  rotating?: boolean
  onSelect: (id: string) => void
  onLogin: () => void
  /** 补充 / 更新 Cookie（浏览器网页登录自动抓取 + 手动粘贴）。 */
  onCookie?: (account: ParallelAccount) => void
  onRefresh: (id: string) => void
  onTest: (id: string) => void
  onCheckin: (id: string) => void
  onCheckinAll: () => void
  onToggle: (id: string, enabled: boolean) => void
  onClearRestriction?: (id: string) => void
  onRemove: (id: string) => void
  onRename: (id: string, name: string) => void
  onExport: () => void
  onImportFile: (file: File, mode: "merge" | "replace") => void
}

function fmtTime(value: number): string {
  if (value <= 0) return "—"
  return new Date(value).toLocaleString("zh-CN", { hour12: false })
}

function asObj(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function fmtNum(value: unknown): string {
  const num = Number(value)
  return Number.isFinite(num) ? num.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—"
}

function todayKey(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
}

export function accountIdentity(account: ParallelAccount): string {
  const value =
    account.userId ??
    account.accessKey ??
    account.user_id ??
    account.uid ??
    account.utdId ??
    account.nickname ??
    account.accountId ??
    account.username ??
    account.account
  return typeof value === "string" && value !== "" ? value : "—"
}

export function formatBalance(account: ParallelAccount, channel: ParallelChannelUi): string {
  if (channel.balance === "balance") {
    const b = asObj(account.balance)
    if (b.granted !== undefined && b.granted !== null) return fmtNum(b.granted)
    if (b.remaining === undefined || b.remaining === null) return "—"
    const total = b.total !== undefined && b.total !== null ? ` / ${fmtNum(b.total)}` : ""
    return `${fmtNum(b.remaining)}${total}`
  }
  if (channel.balance === "credits") {
    const c = asObj(account.credits)
    if (c.total === undefined || c.total === null) return "—"
    return fmtNum(c.total)
  }
  if (channel.balance === "usage") {
    const u = asObj(account.usage)
    if (u.used_ratio !== undefined && u.used_ratio !== null) {
      const ratio = Number(u.used_ratio)
      return Number.isFinite(ratio) ? `已用 ${Math.round(ratio * 100)}%` : "—"
    }
    const keys = ["current_credits", "credits", "remain", "remaining", "total_credits", "total"]
    for (const key of keys) {
      if (u[key] !== undefined && u[key] !== null) {
        const extra =
          u.monthly_credits !== undefined && key === "current_credits" ? ` / ${fmtNum(u.monthly_credits)}` : ""
        return `${fmtNum(u[key])}${extra}`
      }
    }
    return "—"
  }
  return "—"
}

export function balanceTitle(account: ParallelAccount, channel: ParallelChannelUi): string {
  if (channel.balance === "balance") {
    const b = asObj(account.balance)
    const parts = [
      b.granted !== undefined && b.granted !== null ? `免费额度 ${fmtNum(b.granted)}` : "",
      b.remaining !== undefined && b.remaining !== null ? `余额 ${fmtNum(b.remaining)}` : "",
    ].filter(Boolean)
    return parts.join(" · ")
  }
  if (channel.balance === "credits") {
    const c = asObj(account.credits)
    const parts = [
      c.permanent !== undefined && c.permanent !== null ? `永久 ${fmtNum(c.permanent)}` : "",
      c.limited !== undefined && c.limited !== null ? `限时 ${fmtNum(c.limited)}` : "",
      c.subscription !== undefined && c.subscription !== null ? `订阅 ${fmtNum(c.subscription)}` : "",
      c.expiresAt ? `最近到期 ${fmtTime(Number(c.expiresAt))}` : "",
    ].filter(Boolean)
    return parts.join(" · ")
  }
  if (channel.balance === "usage") {
    const u = asObj(account.usage)
    if (u.used_ratio !== undefined && u.used_ratio !== null) {
      return [
        typeof u.resets_at === "number" && u.resets_at > 0 ? `重置 ${fmtTime(Number(u.resets_at))}` : "",
        u.messages !== undefined ? `消息 ${fmtNum(u.messages)}` : "",
        u.tokens !== undefined ? `Token ${fmtNum(u.tokens)}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    }
    return [
      u.five_hours !== undefined ? `5 小时 ${JSON.stringify(u.five_hours)}` : "",
      u.week !== undefined ? `7 天 ${JSON.stringify(u.week)}` : "",
    ]
      .filter(Boolean)
      .join(" · ")
  }
  return ""
}

function isTokenOnly(channel: ParallelChannelUi, account: ParallelAccount): boolean {
  if (account.checkinSupported === false) return true
  return channel.balance === "credits" && account.creditsAvailable === false
}

function checkinCell(
  account: ParallelAccount,
  channel: ParallelChannelUi,
): { ok: boolean; unavailable: boolean; text: string } {
  if (account.checkinSupported === false) {
    return { ok: false, unavailable: false, text: "仅 API Key 账号，无管理面会话，无法签到" }
  }
  if (isTokenOnly(channel, account)) return { ok: false, unavailable: false, text: "需网页登录后签到" }
  const rec = asObj(account[channel.checkinState])
  if (rec.day !== todayKey()) {
    return { ok: false, unavailable: false, text: rec.message ? `上次：${String(rec.message)}` : "未签到" }
  }
  const state = String(rec.state ?? "")
  if (state === "done") return { ok: true, unavailable: false, text: String(rec.message ?? "今日已签到") }
  if (state === "unavailable") {
    return { ok: false, unavailable: true, text: String(rec.message ?? "无签到活动") }
  }
  return { ok: false, unavailable: false, text: String(rec.message ?? state ?? "未签到") }
}

function loginButtonLabel(channel: ParallelChannelUi): string {
  if (channel.login === "oauth") return "浏览器登录"
  if (channel.login === "device") return "设备码登录"
  if (channel.login === "browser") return "网页登录"
  if (channel.login === "local") return "本机导入"
  if (channel.login === "credentials") return "账号密码登录"
  if (channel.login === "multi") return "登录 / 导入"
  if (channel.login === "paste") return "授权登录 / 导入"
  return "登录 / 导入"
}

export function ParallelAccounts(props: Props) {
  const { channel, accounts, busy } = props
  const [confirmId, setConfirmId] = useState("")
  const [renameId, setRenameId] = useState("")
  const [renameValue, setRenameValue] = useState("")
  const [importMode, setImportMode] = useState<"merge" | "replace">("merge")
  const fileRef = useRef<HTMLInputElement | null>(null)

  return (
    <section className={styles.tableCard}>
      <div className={styles.tableHead}>
        <h2 className={styles.cardTitle}>账号池</h2>
      </div>

      <div className={styles.toolbar}>
        <button type="button" className="c2a-btn" onClick={props.onLogin}>
          {loginButtonLabel(channel)}
        </button>
        {channel.checkin ? (
          <button
            type="button"
            className="c2a-btn c2a-btn--ghost"
            disabled={busy === "checkin-all"}
            onClick={props.onCheckinAll}
          >
            {busy === "checkin-all" ? "签到中…" : "全部签到"}
          </button>
        ) : null}
        <button type="button" className="c2a-btn c2a-btn--ghost" disabled={busy === "export"} onClick={props.onExport}>
          导出备份
        </button>
        <button
          type="button"
          className="c2a-btn c2a-btn--ghost"
          disabled={busy === "import-file"}
          onClick={() => fileRef.current?.click()}
        >
          {busy === "import-file" ? "导入中…" : "导入备份"}
        </button>
        <select
          className={styles.modeSelect}
          value={importMode}
          title="导入备份时的模式"
          onChange={(event) => setImportMode(event.target.value === "replace" ? "replace" : "merge")}
        >
          <option value="merge">合并</option>
          <option value="replace">整体替换</option>
        </select>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          style={{ display: "none" }}
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ""
            if (file) props.onImportFile(file, importMode)
          }}
        />
      </div>

      <p className={styles.hint}>{channel.accountHint}</p>
      {accounts.length > 0 ? (
        <p className={styles.hint}>
          {props.rotating
            ? "当前为多账号轮换模式；点击「设为当前」可固定使用某个账号并停止轮换。"
            : channel.settings?.includes("rotate")
              ? "未开启轮换，固定使用当前账号；可在「设置」里开启多账号轮换，或点击其它账号的「设为当前」切换。"
              : "多账号时固定使用当前账号；点击其它账号的「设为当前」可切换。"}
        </p>
      ) : null}

      {accounts.length === 0 ? (
        <div className={styles.empty}>还没有账号。点击「{loginButtonLabel(channel)}」完成登录或导入凭据。</div>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th>账号</th>
              <th>{channel.idLabel}</th>
              <th>状态</th>
              <th>{channel.balanceLabel}</th>
              <th>模型</th>
              {channel.checkin ? <th>今日签到</th> : null}
              <th>最近检查</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {accounts.map((account) => {
              const error = typeof account.error === "string" ? account.error : ""
              const restricted = account.restricted === true
              const models = Number(account.models ?? 0)
              const checkin = channel.checkin ? checkinCell(account, channel) : null
              const tokenOnly = isTokenOnly(channel, account)
              return (
                <tr key={account.id}>
                  <td>
                    {renameId === account.id ? (
                      <div className={styles.inlineEdit}>
                        <input
                          value={renameValue}
                          onChange={(event) => setRenameValue(event.target.value)}
                          aria-label="账号名称"
                        />
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          onClick={() => {
                            const next = renameValue.trim()
                            if (next !== "") {
                              props.onRename(account.id, next)
                            }
                            setRenameId("")
                          }}
                        >
                          保存
                        </button>
                        <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => setRenameId("")}>
                          取消
                        </button>
                      </div>
                    ) : (
                      <>
                        <div>{account.name}</div>
                        {props.selectedId === account.id && <span className={styles.badgeOk}>当前账号</span>}
                        {!account.enabled && <span className={styles.badge}>已停用</span>}
                        {restricted && <span className={styles.badgeBad}>账号受限</span>}
                        {tokenOnly && <span className={styles.badge}>仅模型令牌</span>}
                        {error !== "" && (
                          <div className={styles.hint} title={error}>
                            {error.length > 48 ? `${error.slice(0, 48)}…` : error}
                          </div>
                        )}
                      </>
                    )}
                  </td>
                  <td className={styles.mono}>{accountIdentity(account)}</td>
                  <td>
                    <span className={restricted || error !== "" ? styles.badgeBad : styles.badgeOk}>
                      {restricted ? "受限" : error === "" ? "就绪" : "异常"}
                    </span>
                    {typeof account.deviceId === "string" && account.deviceId !== "" ? (
                      <div className={styles.hint}>
                        {account.deviceOnline === true
                          ? `设备在线：${String(account.deviceName || account.deviceId)}`
                          : `设备离线：${String(account.deviceName || account.deviceId)}`}
                      </div>
                    ) : null}
                  </td>
                  <td className={styles.mono} title={balanceTitle(account, channel)}>
                    {formatBalance(account, channel)}
                  </td>
                  <td className={styles.mono}>{models}</td>
                  {channel.checkin && checkin ? (
                    <td>
                      <span className={checkin.ok ? styles.badgeOk : styles.badge}>
                        {checkin.ok ? "已签" : checkin.unavailable ? "无需签到" : "未签"}
                      </span>
                      <div className={styles.hint}>{checkin.text}</div>
                    </td>
                  ) : null}
                  <td className={styles.mono}>{fmtTime(Number(account.lastCheckedAt ?? 0))}</td>
                  <td>
                    <div className={styles.rowActions}>
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        disabled={busy === `refresh:${account.id}`}
                        onClick={() => props.onRefresh(account.id)}
                      >
                        刷新
                      </button>
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        disabled={busy === `test:${account.id}`}
                        onClick={() => props.onTest(account.id)}
                      >
                        探活
                      </button>
                      {restricted && props.onClearRestriction ? (
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          disabled={busy === `clear-restriction:${account.id}`}
                          title="解除本地受限标记；若上游仍限制该账号，调用会再次被标记"
                          onClick={() => props.onClearRestriction!(account.id)}
                        >
                          {busy === `clear-restriction:${account.id}` ? "解除中…" : "解除受限"}
                        </button>
                      ) : null}
                      {channel.cookieLogin && props.onCookie ? (
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          title="打开浏览器登录 meoo.com，自动抓取网页 Cookie 并领取每日登录积分；也可手动粘贴 Cookie"
                          onClick={() => props.onCookie!(account)}
                        >
                          {account.hasCookie ? "更新 Cookie" : "补充 Cookie"}
                        </button>
                      ) : null}
                      {props.selectedId !== account.id ? (
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          disabled={!account.enabled || busy === `select:${account.id}`}
                          title={!account.enabled ? "请先启用该账号" : "固定使用该账号并停止轮换"}
                          onClick={() => props.onSelect(account.id)}
                        >
                          {busy === `select:${account.id}` ? "切换中…" : "设为当前"}
                        </button>
                      ) : null}
                      {channel.checkin ? (
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          disabled={busy === `checkin:${account.id}` || tokenOnly || !account.enabled}
                          title={
                            tokenOnly
                              ? account.checkinSupported === false
                                ? "仅 API Key 账号无管理面会话，无法签到"
                                : "请先用网页登录 QuWork，模型令牌不支持签到"
                              : undefined
                          }
                          onClick={() => props.onCheckin(account.id)}
                        >
                          签到
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        onClick={() => {
                          setRenameId(account.id)
                          setRenameValue(account.name)
                        }}
                      >
                        改名
                      </button>
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        onClick={() => props.onToggle(account.id, !account.enabled)}
                      >
                        {account.enabled ? "停用" : "启用"}
                      </button>
                      {confirmId === account.id ? (
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          onClick={() => {
                            setConfirmId("")
                            props.onRemove(account.id)
                          }}
                        >
                          确认删除
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          onClick={() => setConfirmId(account.id)}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </section>
  )
}
