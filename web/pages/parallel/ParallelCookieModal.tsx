/** 补充 / 更新 Cookie 弹窗：浏览器网页登录自动抓取 Cookie（主要入口）+ 手动粘贴 Cookie。 */
import { useEffect, useRef, useState } from "react"

import { createParallelApi, type ParallelAccount, type ParallelLoginState } from "../../api/parallel"
import type { ParallelChannelUi } from "./channels"
import styles from "./ParallelPanel.module.less"

interface Props {
  open: boolean
  channel: ParallelChannelUi
  account: ParallelAccount | null
  onClose: () => void
  onDone: (message: string) => void
}

const POLL_MS = 2000

function statusText(status: string): string {
  switch (status) {
    case "waiting":
      return "等待浏览器登录"
    case "done":
      return "已获取 Cookie"
    case "timeout":
      return "等待超时"
    case "closed":
      return "浏览器已关闭"
    case "cancelled":
      return "已取消"
    case "error":
      return "失败"
    case "idle":
      return "未开始"
    default:
      return status || "未开始"
  }
}

export function ParallelCookieModal({ open, channel, account, onClose, onDone }: Props) {
  const [api] = useState(() => createParallelApi(channel.slug))
  const [cookie, setCookie] = useState("")
  const [busy, setBusy] = useState<"" | "browser" | "save" | "cancel">("")
  const [state, setState] = useState<ParallelLoginState | null>(null)
  const [error, setError] = useState("")
  const [savingMsg, setSavingMsg] = useState("")
  const accountId = account?.id ?? ""
  const openRef = useRef(open)
  const doneRef = useRef(false)
  const autoRef = useRef(false)
  openRef.current = open

  // 打开弹窗：立即拉起浏览器网页登录并自动抓取 Cookie（与登录弹窗的自动发起一致）。
  useEffect(() => {
    if (!open) {
      autoRef.current = false
      doneRef.current = false
      setCookie("")
      setBusy("")
      setState(null)
      setError("")
      setSavingMsg("")
      return
    }
    if (accountId !== "" && !autoRef.current) {
      autoRef.current = true
      void startBrowser()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, accountId])

  // 轮询浏览器登录/抓取结果。
  useEffect(() => {
    if (!open || accountId === "") return
    const status = state?.status
    if (status !== "waiting") return
    const timer = setInterval(async () => {
      if (doneRef.current) return
      try {
        const next = await api.cookieLoginPoll(accountId)
        if (!openRef.current) return
        setState((prev) => ({ ...prev, ...next }))
        if (next.status === "done") {
          doneRef.current = true
          onDone(typeof next.hint === "string" && next.hint !== "" ? next.hint : "已自动抓取并保存登录 Cookie")
        } else if (next.status === "error" || next.status === "timeout" || next.status === "closed") {
          const detail = typeof next.error === "string" && next.error !== "" ? next.error : next.hint
          setError(typeof detail === "string" && detail !== "" ? detail : "浏览器登录失败")
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [open, accountId, state?.status, api, onDone])

  // 关闭弹窗时若仍在等待，取消浏览器任务。
  useEffect(() => {
    if (open || accountId === "") return
    void api.cookieLoginCancel(accountId).catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const startBrowser = async () => {
    if (accountId === "") return
    setBusy("browser")
    setError("")
    setSavingMsg("")
    try {
      const next = await api.cookieLoginStart(accountId)
      setState({ ...next, status: typeof next.status === "string" ? next.status : "waiting" })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const cancelBrowser = async () => {
    if (accountId === "") return
    setBusy("cancel")
    try {
      await api.cookieLoginCancel(accountId)
      setState({ status: "cancelled" })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const saveManual = async () => {
    if (accountId === "") return
    const value = cookie.trim()
    if (value === "" || value.length > 16384 || /[\r\n\0]/.test(value)) {
      setError("请粘贴完整 Cookie（单行，最多 16384 字符）")
      return
    }
    setBusy("save")
    setError("")
    setSavingMsg("正在验证账号并保存…")
    try {
      await api.updateAccount(accountId, { cookie: value })
      setCookie("")
      onDone("Cookie 已验证并保存")
    } catch (err: unknown) {
      setSavingMsg("")
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const close = () => {
    if (accountId !== "") void api.cookieLoginCancel(accountId).catch(() => undefined)
    onClose()
  }

  if (!open || account === null) return null

  const status = String(state?.status ?? "idle")
  const waiting = status === "waiting"
  const hint =
    typeof state?.hint === "string" && state.hint !== ""
      ? state.hint
      : "点击「浏览器登录」后会在独立窗口打开 meoo.com，完成登录后自动抓取网页 Cookie 并领取每日登录积分（如 500 积分）。"

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="补充 Cookie">
      <div className={styles.modal}>
        <div className={styles.modalHead}>
          <h2>{account.hasCookie ? "更新 Cookie" : "补充 Cookie"}</h2>
          <button type="button" className="c2a-btn c2a-btn--ghost" onClick={close}>
            关闭
          </button>
        </div>

        <div className={styles.form}>
          <div className={styles.hint}>
            账号：<strong>{account.name}</strong>
            {typeof account.userId === "string" && account.userId !== "" ? ` · ${account.userId}` : ""}
          </div>
          <p className={styles.hint}>
            浏览器登录会自动抓取该账号在 meoo.com 的完整网页 Cookie（含 HttpOnly），只更新登录态，不新建账号、项目或
            Key；登录即到账每日登录积分（如 500 积分），保存后自动尝试签到。Cookie 属于其他账号或已失效时不会覆盖现有登录态。
          </p>

          {error !== "" && <div className={styles.errorBar}>{error}</div>}

          <div className={styles.loginBox}>
            <div>
              浏览器状态：
              <span className={status === "done" ? styles.badgeOk : waiting ? styles.badge : styles.badgeBad}>
                {statusText(status)}
              </span>
            </div>
            {typeof state?.browser === "string" && state.browser !== "" ? (
              <div>
                已启动浏览器：<strong>{state.browser}</strong>（独立 profile，不影响日常浏览器）
              </div>
            ) : null}
            <div className={styles.hint}>{hint}</div>
          </div>

          <div className={styles.toolbar}>
            <button
              type="button"
              className="c2a-btn"
              disabled={busy === "browser"}
              onClick={() => void startBrowser()}
            >
              {busy === "browser" ? "启动浏览器中…" : waiting ? "重新打开浏览器登录" : "浏览器登录（自动抓取 Cookie）"}
            </button>
            {waiting ? (
              <button
                type="button"
                className="c2a-btn c2a-btn--ghost"
                disabled={busy === "cancel"}
                onClick={() => void cancelBrowser()}
              >
                {busy === "cancel" ? "取消中…" : "取消"}
              </button>
            ) : null}
          </div>

          <label className={styles.field}>
            或手动粘贴 meoo.com Cookie（单行）
            <textarea
              value={cookie}
              rows={4}
              maxLength={16384}
              placeholder="name=value; name2=value2"
              onChange={(event) => setCookie(event.target.value)}
            />
          </label>
          <div className={styles.toolbar} style={{ marginBottom: 0 }}>
            <button
              type="button"
              className="c2a-btn"
              disabled={busy === "save"}
              onClick={() => void saveManual()}
            >
              {busy === "save" ? "验证中…" : "验证并保存"}
            </button>
            <button type="button" className="c2a-btn c2a-btn--ghost" onClick={close}>
              关闭
            </button>
          </div>
          {savingMsg !== "" && <div className={styles.hint}>{savingMsg}</div>}
        </div>
      </div>
    </div>
  )
}
