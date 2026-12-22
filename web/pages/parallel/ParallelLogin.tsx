/** 新增平行渠道的登录 / 凭据导入弹窗（自动登录 + 手动 JSON 导入）。 */
import { useEffect, useRef, useState } from "react"

import { createParallelApi, type ParallelLoginState } from "../../api/parallel"
import type { ParallelChannelUi } from "./channels"
import styles from "./ParallelPanel.module.less"

interface Props {
  open: boolean
  channel: ParallelChannelUi
  onClose: () => void
  onDone: () => void
}

const POLL_MS = 2000

function labelOf(status: string): string {
  switch (status) {
    case "waiting":
      return "等待授权"
    case "choosing":
      return "等待选择委托"
    case "done":
      return "登录成功"
    case "error":
      return "登录失败"
    case "cancelled":
      return "已取消"
    case "idle":
      return "未开始"
    default:
      return status || "未开始"
  }
}

function autoLabel(channel: ParallelChannelUi): string {
  if (channel.login === "oauth") return "浏览器授权"
  if (channel.login === "device") return "设备码登录"
  if (channel.login === "browser") return "网页登录"
  if (channel.login === "local") return "本机导入"
  return "自动登录"
}

export function ParallelLogin({ open, channel, onClose, onDone }: Props) {
  const [api] = useState(() => createParallelApi(channel.slug))
  const [tab, setTab] = useState<"auto" | "manual">("auto")
  const [state, setState] = useState<ParallelLoginState | null>(null)
  const [startUrl, setStartUrl] = useState("")
  const [manual, setManual] = useState("")
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const doneRef = useRef(false)
  const autoRef = useRef(false)

  useEffect(() => {
    if (!open) {
      autoRef.current = false
      doneRef.current = false
      setState(null)
      setError("")
      setBusy("")
      setManual("")
      setStartUrl("")
      setTab("auto")
      return
    }
    // oauth / browser 打开弹窗即自动发起；device 需要先填门户地址，local 需要点击按钮。
    if (tab === "auto" && !autoRef.current && (channel.login === "oauth" || channel.login === "browser")) {
      autoRef.current = true
      void startAuto()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab])

  const startAuto = async () => {
    setBusy("start")
    setError("")
    try {
      const next = await api.loginStart({})
      // 后端启动成功后不总是带 status（KroWork / CodeArts 返回的是 { url }），
      // 必须归一成 waiting，否则下面的轮询 effect 不会启动。
      setState({ ...next, status: typeof next.status === "string" ? next.status : "waiting" })
      // 服务端已拉起浏览器窗口时不再 window.open（WebView2 里会被拦截）。
      if (!next.browser && typeof next.url === "string" && next.url !== "") {
        window.open(next.url, "_blank", "noopener,noreferrer")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const startDevice = async () => {
    if (startUrl.trim() === "") {
      setError("请先填写华为云 IAM 身份中心的 HTTPS 用户门户地址")
      return
    }
    setBusy("start")
    setError("")
    try {
      const next = await api.loginStart({ startUrl: startUrl.trim() })
      setState({ ...next, status: typeof next.status === "string" ? next.status : "waiting" })
      if (!next.browser && typeof next.url === "string" && next.url !== "") {
        window.open(next.url, "_blank", "noopener,noreferrer")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const startLocal = async () => {
    setBusy("local")
    setError("")
    try {
      await api.importLocal({})
      onDone()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  useEffect(() => {
    if (!open) return
    const status = state?.status
    if (status !== "waiting" && status !== "choosing") return
    const timer = setInterval(async () => {
      if (doneRef.current) return
      try {
        const next = await api.loginPoll()
        setState((prev) => ({
          ...prev,
          ...next,
          // 后端 poll 只回状态/结果；轮询时保留开始阶段拿到的授权地址、验证码与浏览器信息，
          // 否则第一轮轮询后界面上的链接和验证码会凭空消失。
          url: typeof next.url === "string" && next.url !== "" ? next.url : prev?.url,
          code: typeof next.code === "string" && next.code !== "" ? next.code : prev?.code,
          browser: typeof next.browser === "string" && next.browser !== "" ? next.browser : prev?.browser,
          choices:
            next.status === "choosing"
              ? (Array.isArray(next.choices) ? next.choices : prev?.choices)
              : undefined,
        }))
        if (next.status === "done") {
          doneRef.current = true
          onDone()
        } else if (next.status === "error" && typeof next.error === "string" && next.error !== "") {
          setError(next.error)
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [open, state?.status, api, onDone])

  if (!open) return null

  const choose = async (index: number) => {
    setBusy("choice")
    setError("")
    try {
      const next = await api.loginChoice({ index })
      setState(next)
      if (next.status === "done") {
        doneRef.current = true
        onDone()
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const submitManual = async () => {
    if (manual.trim() === "") {
      setError("请填写凭据 JSON")
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(manual.trim())
    } catch {
      setError("凭据不是有效的 JSON")
      return
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("凭据必须是 JSON 对象")
      return
    }
    setBusy("manual")
    setError("")
    try {
      await api.importAccount(parsed as Record<string, any>)
      onDone()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const close = async () => {
    if (state?.status === "waiting" || state?.status === "choosing") {
      await api.loginCancel().catch(() => undefined)
    }
    onClose()
  }

  const status = state?.status ?? "idle"
  const badgeClass = status === "done" ? styles.badgeOk : status === "error" ? styles.badgeBad : styles.badge
  const active = status === "waiting" || status === "choosing"

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label={`${channel.title} 登录`}>
      <div className={styles.modal}>
        <div className={styles.modalHead}>
          <h2>{channel.title} · 登录 / 导入</h2>
          <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => void close()}>
            关闭
          </button>
        </div>

        <nav className={styles.tabs}>
          <button type="button" className={tab === "auto" ? styles.on : undefined} onClick={() => setTab("auto")}>
            {autoLabel(channel)}
          </button>
          <button type="button" className={tab === "manual" ? styles.on : undefined} onClick={() => setTab("manual")}>
            手动导入
          </button>
        </nav>

        {error !== "" && <div className={styles.errorBar}>{error}</div>}

        {tab === "auto" ? (
          <div className={styles.form}>
            <p className={styles.hint}>{channel.loginHint}</p>

            {channel.login === "device" ? (
              <label className={styles.field}>
                华为云 IAM 身份中心用户门户地址（HTTPS）
                <input
                  type="url"
                  value={startUrl}
                  placeholder="https://xxx.huaweicloud.com/..."
                  onChange={(event) => setStartUrl(event.target.value)}
                />
              </label>
            ) : null}

            {channel.login === "local" ? (
              <div className={styles.toolbar}>
                <button type="button" className="c2a-btn" disabled={busy === "local"} onClick={() => void startLocal()}>
                  {busy === "local" ? "读取中…" : "从本机夸克导入"}
                </button>
              </div>
            ) : null}

            {channel.login === "device" ? (
              <div className={styles.toolbar}>
                <button type="button" className="c2a-btn" disabled={busy === "start"} onClick={() => void startDevice()}>
                  {busy === "start" ? "发起中…" : "发起设备码登录"}
                </button>
              </div>
            ) : null}

            {channel.login === "oauth" || channel.login === "browser" ? (
              <div className={styles.toolbar}>
                <button type="button" className="c2a-btn" disabled={busy === "start"} onClick={() => void startAuto()}>
                  {busy === "start" ? "发起中…" : active ? "重新打开授权页" : `开始${autoLabel(channel)}`}
                </button>
              </div>
            ) : null}

            {channel.login !== "local" && state !== null ? (
              <div className={styles.loginBox}>
                <div>
                  当前状态：<span className={badgeClass}>{labelOf(status)}</span>
                </div>
                {typeof state.code === "string" && state.code !== "" ? (
                  <div>
                    验证码：<strong>{state.code}</strong>
                  </div>
                ) : null}
                {typeof state.url === "string" && state.url !== "" ? (
                  <div>
                    授权地址：{" "}
                    <a href={state.url} target="_blank" rel="noreferrer">
                      {state.url}
                    </a>
                  </div>
                ) : null}
                {typeof state.browser === "string" && state.browser !== "" ? (
                  <div>
                    已启动浏览器：<strong>{state.browser}</strong>（独立 profile，不影响日常浏览器）
                  </div>
                ) : null}
                {Array.isArray(state.choices) && state.choices.length > 0 ? (
                  <div className={styles.choices}>
                    {state.choices.map((choice, index) => (
                      <button
                        key={`${index}-${choice}`}
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        disabled={busy === "choice"}
                        onClick={() => void choose(index)}
                      >
                        {choice}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {status === "error" && typeof state?.error === "string" && state.error !== "" ? (
              <p className={styles.hint}>{state.error}</p>
            ) : null}

            {active ? (
              <p className={styles.hint}>保持弹窗打开，服务会轮询登录状态；完成后自动关闭并刷新账号列表。</p>
            ) : (
              <p className={styles.hint}>每次登录会新增或更新对应账号；再次打开本弹窗可继续添加其它账号。</p>
            )}
          </div>
        ) : (
          <div className={styles.form}>
            <label className={styles.field}>
              凭据 JSON
              <textarea
                value={manual}
                rows={6}
                placeholder={channel.manualHint}
                onChange={(event) => setManual(event.target.value)}
              />
            </label>
            <p className={styles.hint}>示例：{channel.manualHint}</p>
            <div className={styles.toolbar}>
              <button type="button" className="c2a-btn" disabled={busy === "manual"} onClick={() => void submitManual()}>
                {busy === "manual" ? "导入中…" : "导入凭据"}
              </button>
            </div>
          </div>
        )}

        <div className={styles.toolbar} style={{ marginBottom: 0 }}>
          {active ? (
            <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => void close()}>
              取消登录
            </button>
          ) : (
            <button type="button" className="c2a-btn c2a-btn--ghost" onClick={onClose}>
              关闭
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
