/**
 * 浏览器登录弹窗：服务端拉起独立 profile 的 Chromium，前端轮询抓取结果。
 *
 * 为什么不让用户粘 Cookie：`BDUSS` 是 HttpOnly，手抄极易出错，而且上游只认
 * 8 项白名单 —— 由 CDP 统一抓取并过滤，比让用户手工拼更可靠。
 */
import { useEffect, useRef, useState } from "react"

import { dumateApi, type DumateBrowserLoginState } from "../../api/dumate"
import styles from "./index.module.less"

interface Props {
  open: boolean
  onClose: () => void
  onDone: () => void
}

const POLL_MS = 2500

export function DumateLogin({ open, onClose, onDone }: Props) {
  const [state, setState] = useState<DumateBrowserLoginState | null>(null)
  const [error, setError] = useState("")
  const [starting, setStarting] = useState(false)
  const doneRef = useRef(false)

  useEffect(() => {
    if (!open) return
    doneRef.current = false
    setError("")
    setState(null)
    setStarting(true)
    dumateApi
      .startBrowserLogin()
      .then((next) => setState(next))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setStarting(false))
  }, [open])

  useEffect(() => {
    if (!open) return
    const timer = setInterval(async () => {
      if (doneRef.current) return
      try {
        const next = await dumateApi.pollBrowserLogin()
        setState(next)
        if (next.status === "done") {
          doneRef.current = true
          onDone()
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [open, onDone])

  if (!open) return null

  const status = state?.status ?? "idle"
  const badgeClass =
    status === "done"
      ? styles.badgeOk
      : status === "need_login"
        ? styles.badge
        : status === "waiting"
          ? styles.badge
          : styles.badgeBad

  const cancel = async () => {
    await dumateApi.cancelBrowserLogin().catch(() => undefined)
    onClose()
  }

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="浏览器登录">
      <div className={styles.modal}>
        <div className={styles.modalHead}>
          <h2>浏览器登录</h2>
          <button type="button" className="c2a-btn c2a-btn--ghost" onClick={cancel}>
            关闭
          </button>
        </div>

        <div className={styles.copyRow}>
          <div className={styles.copyText}>
            <span className={styles.copyLabel}>当前状态</span>
            <span>
              <span className={badgeClass}>{labelOf(status)}</span>
            </span>
          </div>
        </div>

        <p className={styles.hint}>{starting ? "正在启动浏览器…" : (state?.hint ?? "等待浏览器就绪…")}</p>
        {state?.browser !== undefined && state.browser !== "" && (
          <p className={styles.hint}>
            已启动 <strong>{state.browser}</strong>（独立 profile，不会影响你日常使用的浏览器数据）。
          </p>
        )}
        {error !== "" && <div className={styles.errorBar}>{error}</div>}

        <p className={styles.hint}>
          在打开的窗口里扫码或账号登录，登录成功后弹窗会自动识别并关闭。全程约 10 秒； 超时（10
          分钟）会自动结束，重新点一次即可。
        </p>

        <div className={styles.toolbar} style={{ marginTop: 12 }}>
          {status === "done" ? (
            <button type="button" className="c2a-btn" onClick={onClose}>
              完成
            </button>
          ) : (
            <button type="button" className="c2a-btn c2a-btn--ghost" onClick={cancel}>
              取消登录
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function labelOf(status: string): string {
  switch (status) {
    case "waiting":
      return "等待浏览器就绪"
    case "need_login":
      return "等待登录"
    case "done":
      return "登录成功"
    case "timeout":
      return "已超时"
    case "closed":
      return "浏览器已关闭"
    case "error":
      return "启动失败"
    default:
      return "未开始"
  }
}
