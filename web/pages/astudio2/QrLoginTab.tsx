/** AStudio 微信扫码登录：获取二维码 → 轮询扫码状态 → 成功后自动建账号。 */
import { useCallback, useEffect, useRef, useState } from "react"

import { pollQrLogin, startQrLogin, type AstudioQrAccount, type AstudioQrPoll } from "../../api/astudio2"
import styles from "./index.module.less"

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

type Phase = "loading" | "qrcode" | "expired" | "blocked"

export default function QrLoginTab({ onDone }: { onDone: () => void }) {
  const [phase, setPhase] = useState<Phase>("loading")
  const [image, setImage] = useState("")
  const [fd, setFd] = useState("")
  const [hint, setHint] = useState("正在获取二维码…")
  const [accounts, setAccounts] = useState<AstudioQrAccount[] | null>(null)
  const [busy, setBusy] = useState(false)
  const onDoneRef = useRef(onDone)
  onDoneRef.current = onDone

  const start = useCallback(async () => {
    setPhase("loading")
    setImage("")
    setFd("")
    setAccounts(null)
    setHint("正在获取二维码…")
    try {
      const result = await startQrLogin()
      if (result.status !== "ok") {
        setPhase("blocked")
        setHint("二维码服务暂时不可用，请点「重新获取二维码」重试")
        return
      }
      setImage(result.image)
      setFd(result.fd)
      setPhase("qrcode")
      setHint("请用微信扫一扫，并在手机上确认登录")
    } catch (e) {
      setPhase("blocked")
      setHint(errText(e))
    }
  }, [])

  useEffect(() => {
    void start()
  }, [start])

  const handlePoll = useCallback((result: AstudioQrPoll) => {
    switch (result.status) {
      case "pending":
        return
      case "expired":
        setPhase("expired")
        setHint("二维码已过期，请点「重新获取二维码」")
        return
      case "unbound":
        setHint("该微信未绑定 AStudio 账号，请换一个微信扫码")
        return
      case "select-account":
        setAccounts(result.accounts)
        setHint("同一个微信绑定了多个 AStudio 账号，请选择要登录的账号")
        return
      case "authenticated":
        setPhase("blocked")
        setHint("登录成功，已添加账号")
        onDoneRef.current()
        return
      case "no-credential":
        setPhase("blocked")
        setHint("已完成扫码，但该账号没有可用的模型凭据")
        return
      case "unavailable":
        setHint("扫码状态查询失败，稍后会自动重试…")
        return
    }
  }, [])

  useEffect(() => {
    if (phase !== "qrcode" || fd === "" || accounts !== null) return
    let active = true
    let inflight = false
    const timer = window.setInterval(() => {
      if (inflight || !active) return
      inflight = true
      void pollQrLogin(fd)
        .then((result) => {
          if (active) handlePoll(result)
        })
        .catch(() => undefined)
        .finally(() => {
          inflight = false
        })
    }, 2000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [phase, fd, accounts, handlePoll])

  const choose = async (accountId: string) => {
    if (busy) return
    setBusy(true)
    setHint("正在确认登录…")
    try {
      const result = await pollQrLogin(fd, accountId)
      if (result.status === "select-account" || result.status === "pending") {
        setAccounts(result.status === "select-account" ? result.accounts : null)
        setHint(result.status === "select-account" ? "请选择要登录的账号" : "请用微信扫一扫，并在手机上确认登录")
        return
      }
      handlePoll(result)
    } catch (e) {
      setHint(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.form}>
      <div className={styles.qrBox}>
        {phase === "qrcode" && image !== "" ? (
          <img className={styles.qrImage} src={image} alt="微信扫码登录二维码" />
        ) : null}
        {phase === "loading" ? <div className={styles.qrPlaceholder}>正在获取二维码…</div> : null}
        {phase === "expired" ? <div className={styles.qrPlaceholder}>二维码已过期</div> : null}
        {phase === "blocked" ? <div className={styles.qrPlaceholder}>暂时无法获取二维码</div> : null}
      </div>
      <div className={styles.hint}>{hint}</div>
      {accounts !== null ? (
        <div className={styles.qrAccounts}>
          {accounts.map((item) => (
            <button
              key={item.accountId}
              type="button"
              className="c2a-btn"
              onClick={() => void choose(item.accountId)}
              disabled={busy}
            >
              {item.username || `账号 ${item.accountId.slice(0, 8)}`}
            </button>
          ))}
        </div>
      ) : null}
      <button
        type="button"
        className="c2a-btn"
        onClick={() => void start()}
        disabled={busy || phase === "loading"}
      >
        {phase === "qrcode" ? "刷新二维码" : "重新获取二维码"}
      </button>
    </div>
  )
}
