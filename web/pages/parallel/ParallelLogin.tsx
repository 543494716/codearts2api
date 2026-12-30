/** 新增平行渠道的登录 / 凭据导入弹窗（自动登录 + 手动 JSON 导入）。 */
import { useEffect, useRef, useState } from "react"

import { createParallelApi, type ParallelLoginState } from "../../api/parallel"
import type { ParallelChannelUi } from "./channels"
import styles from "./ParallelPanel.module.less"

/** 多方式登录（`login: "multi"`）的三种入口。 */
type MultiMode = "password" | "sms" | "key"

const SMS_COOLDOWN_S = 60

interface Props {
  open: boolean
  channel: ParallelChannelUi
  onClose: () => void
  onDone: () => void
  /** 网页登录（自动抓 Cookie）完成单个账号后刷新列表，但不关闭弹窗（便于连续登录多个账号）。 */
  onUpdated?: () => void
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
  if (channel.cookieLogin === true) {
    if (channel.slug === "freecode") return "网页登录 / 粘贴 Cookie"
    return channel.slug === "capy" ? "网页登录 / 账号密码" : "网页登录 / 设备码"
  }
  if (channel.login === "oauth") return "浏览器授权"
  if (channel.login === "device") return "设备码登录"
  if (channel.login === "browser") return "网页登录"
  if (channel.login === "local") return "本机导入"
  if (channel.login === "credentials") return "账号密码登录"
  if (channel.login === "multi") return "多方式登录"
  if (channel.login === "paste") return "网页授权登录"
  if (channel.login === "inkstone") return "API Key / 官方登录页 / 粘贴"
  if (channel.login === "token") return "网页登录 / JWT 令牌"
  return "自动登录"
}

export function ParallelLogin({ open, channel, onClose, onDone, onUpdated }: Props) {
  const [api] = useState(() => createParallelApi(channel.slug))
  const [tab, setTab] = useState<"auto" | "manual">("auto")
  const [state, setState] = useState<ParallelLoginState | null>(null)
  // 网页登录（浏览器自动抓 Cookie，可连续登录多个账号，如 Meoo）。
  const [cookieState, setCookieState] = useState<ParallelLoginState | null>(null)
  const [startUrl, setStartUrl] = useState("")
  const [loginAccount, setLoginAccount] = useState("")
  const [loginPassword, setLoginPassword] = useState("")
  const [remember, setRemember] = useState(true)
  const [manual, setManual] = useState("")
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  // 多方式登录（SCNet）：密码 / 短信 / API Key
  const [mode, setMode] = useState<MultiMode>("password")
  // 书生·端砚登录：key=API Key，oauth=官方登录页（内含手机验证码 / 账号密码 / 扫码）
  const [inkMode, setInkMode] = useState<"key" | "oauth">("key")
  const [smsPhone, setSmsPhone] = useState("")
  const [smsCode, setSmsCode] = useState("")
  const [smsId, setSmsId] = useState("")
  const [cooldown, setCooldown] = useState(0)
  const [apiKey, setApiKey] = useState("")
  // 授权码粘贴登录（PhanthyWork）：粘贴回跳网址或 code#state
  const [pasteCode, setPasteCode] = useState("")
  const [pasteName, setPasteName] = useState("")
  const fileRef = useRef<HTMLInputElement | null>(null)
  const doneRef = useRef(false)
  const autoRef = useRef(false)

  useEffect(() => {
    if (!open) {
      autoRef.current = false
      doneRef.current = false
      setState(null)
      setCookieState(null)
      setError("")
      setBusy("")
      setManual("")
      setStartUrl("")
      setLoginAccount("")
      setLoginPassword("")
      setRemember(true)
      setTab("auto")
      setMode("password")
      setInkMode("key")
      setSmsPhone("")
      setSmsCode("")
      setCooldown(0)
      setApiKey("")
      setPasteCode("")
      setPasteName("")
      return
    }
    // oauth / browser / paste 打开弹窗即自动发起；device 需要先填门户地址，local 需要点击按钮。
    // 例外：device 且 devicePortal=false（如 Meoo 设备码授权）无需填门户地址，打开即自动发起。
    if (
      tab === "auto" &&
      !autoRef.current &&
      (channel.cookieLogin === true ||
        channel.login === "oauth" ||
        channel.login === "browser" ||
        channel.login === "paste" ||
        (channel.login === "device" && channel.devicePortal !== true))
    ) {
      autoRef.current = true
      if (channel.cookieLogin === true) {
        void startCookieLogin()
      } else {
        void startAuto()
      }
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

  /** 网页登录（自动抓 Cookie）：拉起浏览器打开 meoo.com，登录后自动保存账号并领取每日积分。 */
  const startCookieLogin = async () => {
    setBusy("cookie")
    setError("")
    try {
      const next = await api.cookieLoginStart("new")
      setCookieState({ ...next, status: typeof next.status === "string" ? next.status : "waiting" })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const cancelCookieLogin = async () => {
    setBusy("cookie-cancel")
    try {
      await api.cookieLoginCancel("new")
      setCookieState({ status: "cancelled", error: "" })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  // 轮询网页登录（自动抓 Cookie）结果；每次成功后刷新账号列表但不关闭弹窗，可连续登录多个账号。
  useEffect(() => {
    if (!open || channel.cookieLogin !== true) return
    const status = cookieState?.status
    if (status !== "waiting") return
    const timer = setInterval(async () => {
      try {
        const next = await api.cookieLoginPoll("new")
        setCookieState((prev) => ({ ...prev, ...next }))
        if (next.status === "done") {
          onUpdated?.()
        } else if (next.status === "error" || next.status === "timeout" || next.status === "closed") {
          const detail = typeof next.error === "string" && next.error !== "" ? next.error : next.hint
          if (typeof detail === "string" && detail !== "") setError(detail)
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [open, channel.cookieLogin, cookieState?.status, api, onUpdated])

  // 关闭弹窗时若仍在等待，取消浏览器任务。
  useEffect(() => {
    if (open || channel.cookieLogin !== true) return
    void api.cookieLoginCancel("new").catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const startDevice = async () => {
    if (channel.devicePortal === true && startUrl.trim() === "") {
      setError("请先填写华为云 IAM 身份中心的 HTTPS 用户门户地址")
      return
    }
    setBusy("start")
    setError("")
    try {
      const body = channel.devicePortal === true ? { startUrl: startUrl.trim() } : {}
      const next = await api.loginStart(body)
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

  const startCredentials = async () => {
    if (loginAccount.trim() === "" || loginPassword === "") {
      setError("请填写账号和密码")
      return
    }
    setBusy("start")
    setError("")
    try {
      const next = await api.loginStart({ account: loginAccount.trim(), password: loginPassword, remember })
      if (next.status === "done") {
        setState({ ...next, status: "done" })
        onDone()
      } else {
        setState({ ...next, status: "error" })
        setError(typeof next.error === "string" ? next.error : "登录失败")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  /** 授权码粘贴登录（PhanthyWork）：把完成页地址或 code#state 提交换票。 */
  const submitPaste = async () => {
    if (pasteCode.trim() === "") {
      setError("请粘贴完成页地址或登录代码")
      return
    }
    setBusy("paste")
    setError("")
    try {
      const next = await api.loginChoice({ code: pasteCode.trim(), name: pasteName.trim() })
      if (next.status === "done") {
        setState({ ...next, status: "done" })
        onDone()
      } else {
        setError(typeof next.error === "string" ? next.error : "登录失败")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  /** JWT 令牌登录（Codar）：粘贴 JWT 并校验身份。 */
  const submitToken = async () => {
    if (pasteCode.trim() === "") {
      setError("请粘贴 Codar JWT 令牌（eyJ 开头）")
      return
    }
    setBusy("token")
    setError("")
    try {
      const next = await api.loginStart({ token: pasteCode.trim(), name: pasteName.trim() })
      if (next.status === "done") {
        setState({ ...next, status: "done" })
        onDone()
      } else {
        setError(typeof next.error === "string" ? next.error : "登录失败")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown((prev) => prev - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  /** 多方式登录（SCNet）：发送短信验证码。 */
  const sendSms = async () => {
    if (!/^\d{11}$/.test(smsPhone.trim())) {
      setError("请填写 11 位手机号")
      return
    }
    setBusy("sms-send")
    setError("")
    try {
      const next = await api.loginSmsSend({ phone: smsPhone.trim() })
      setSmsId(next.smsId)
      setCooldown(SMS_COOLDOWN_S)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  /** 多方式登录（SCNet）：短信验证码校验。 */
  const verifySms = async () => {
    if (smsCode.trim() === "") {
      setError("请填写短信验证码")
      return
    }
    setBusy("sms-verify")
    setError("")
    try {
      const next = await api.loginSmsVerify({ smsId, phone: smsPhone.trim(), code: smsCode.trim() })
      if (next.status === "done") {
        setState({ ...next, status: "done" })
        onDone()
      } else {
        setError(typeof next.error === "string" ? next.error : "登录失败")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  /** 多方式登录（SCNet）：API Key 登录（先探活再落库）。 */
  const submitKey = async () => {
    if (apiKey.trim() === "") {
      setError("请填写 sk- 开头的 API Key")
      return
    }
    setBusy("key")
    setError("")
    try {
      const next = await api.loginStart({ kind: "key", apiKey: apiKey.trim() })
      if (next.status === "done") {
        setState({ ...next, status: "done" })
        onDone()
      } else {
        setError(typeof next.error === "string" ? next.error : "登录失败")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  /** 多方式登录（SCNet）：密码登录（后端 RSA 加密提交）。 */
  const submitPassword = async () => {
    if (loginAccount.trim() === "" || loginPassword === "") {
      setError("请填写账号和密码")
      return
    }
    setBusy("password")
    setError("")
    try {
      const next = await api.loginStart({
        kind: "password",
        username: loginAccount.trim(),
        password: loginPassword,
        remember,
      })
      if (next.status === "done") {
        setState({ ...next, status: "done" })
        onDone()
      } else {
        setError(typeof next.error === "string" ? next.error : "登录失败")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  /** 多方式登录（SCNet）：从文件读取凭据文本逐个导入。 */
  const importFiles = async (files: FileList | null) => {
    if (files === null || files.length === 0) return
    setBusy("file")
    setError("")
    const errors: string[] = []
    let imported = 0
    for (const file of Array.from(files)) {
      try {
        const text = await file.text()
        const result = await api.importAccount({ raw: text, fileName: file.name, remember })
        imported += Number(result.imported ?? 0)
        if (Array.isArray(result.errors) && result.errors.length > 0) errors.push(...result.errors)
      } catch (err: unknown) {
        errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    setBusy("")
    if (imported > 0) {
      if (errors.length > 0) setError(`已导入 ${imported} 个账号；部分失败：${errors.join("；")}`)
      onDone()
      return
    }
    setError(errors.length > 0 ? errors.join("；") : "没有可导入的凭据")
  }

  useEffect(() => {
    if (!open || channel.login === "paste") return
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
            next.status === "choosing" ? (Array.isArray(next.choices) ? next.choices : prev?.choices) : undefined,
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

  /** 书生·端砚：API Key 登录。 */
  const submitInkKey = async () => {
    if (apiKey.trim() === "") {
      setError("请填写 sk- 开头的 API Key")
      return
    }
    setBusy("key")
    setError("")
    try {
      const next = await api.loginStart({ kind: "key", apiKey: apiKey.trim(), name: pasteName.trim() })
      if (next.status === "done") {
        setState({ ...next, status: "done" })
        onDone()
      } else {
        setError(typeof next.error === "string" ? next.error : "登录失败")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }
  /** 书生·端砚：官方登录页 code 换票。 */
  const submitInkCode = async () => {
    if (pasteCode.trim() === "") {
      setError("请粘贴登录完成页地址或 code")
      return
    }
    setBusy("paste")
    setError("")
    try {
      const next = await api.loginChoice({ code: pasteCode.trim(), name: pasteName.trim() })
      if (next.status === "done") {
        setState({ ...next, status: "done" })
        onDone()
      } else {
        setError(typeof next.error === "string" ? next.error : "登录失败")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }
  /** 书生·端砚：打开官方登录页（服务端拉起独立浏览器，CDP 自动捕获 ?code= 回调）。 */
  const openInkLogin = async () => {
    setBusy("start")
    setError("")
    try {
      const next = await api.loginStart({ kind: "oauth" })
      setState({ ...next, status: typeof next.status === "string" ? next.status : "waiting" })
      // 服务端已拉起浏览器窗口时不再 window.open（桌面版 WebView2 会拦截）。
      if (!next.browser && typeof next.url === "string" && next.url !== "") {
        window.open(next.url, "_blank", "noopener,noreferrer")
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }
  const submitManual = async () => {
    if (manual.trim() === "") {
      setError("请填写凭据内容")
      return
    }
    setBusy("manual")
    setError("")
    // multi（SCNet）/ paste（PhanthyWork）/ token（Codar）/ device 非门户（Meoo）/ freecode 接受纯文本，由后端识别凭据类型。
    if (
      channel.login === "multi" ||
      channel.login === "paste" ||
      channel.login === "inkstone" ||
      channel.login === "token" ||
      (channel.login === "device" && channel.devicePortal !== true) ||
      channel.slug === "freecode"
    ) {
      try {
        await api.importAccount({ raw: manual.trim(), fileName: "手动粘贴", remember })
        onDone()
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy("")
      }
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(manual.trim())
    } catch {
      setError("凭据不是有效的 JSON")
      setBusy("")
      return
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("凭据必须是 JSON 对象")
      setBusy("")
      return
    }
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

            {channel.cookieLogin === true ? (
              <>
                <div className={styles.toolbar}>
                  <button
                    type="button"
                    className="c2a-btn"
                    disabled={busy === "cookie"}
                    onClick={() => void startCookieLogin()}
                  >
                    {busy === "cookie"
                      ? "启动浏览器中…"
                      : cookieState?.status === "waiting"
                        ? "重新打开浏览器登录"
                        : "网页登录（打开浏览器，自动抓取 Cookie）"}
                  </button>
                  {cookieState?.status === "waiting" ? (
                    <button
                      type="button"
                      className="c2a-btn c2a-btn--ghost"
                      disabled={busy === "cookie-cancel"}
                      onClick={() => void cancelCookieLogin()}
                    >
                      {busy === "cookie-cancel" ? "取消中…" : "取消"}
                    </button>
                  ) : null}
                </div>
                {cookieState !== null ? (
                  <div className={styles.loginBox}>
                    <div>
                      浏览器状态：
                      <span
                        className={
                          cookieState.status === "done"
                            ? styles.badgeOk
                            : cookieState.status === "waiting"
                              ? styles.badge
                              : styles.badgeBad
                        }
                      >
                        {labelOf(cookieState.status)}
                      </span>
                    </div>
                    {typeof cookieState.browser === "string" && cookieState.browser !== "" ? (
                      <div>
                        已启动浏览器：<strong>{cookieState.browser}</strong>（独立 profile，不影响日常浏览器）
                      </div>
                    ) : null}
                    {typeof cookieState.hint === "string" && cookieState.hint !== "" ? (
                      <div className={styles.hint}>{cookieState.hint}</div>
                    ) : null}
                  </div>
                ) : null}
                <p className={styles.hint}>
                  {channel.slug === "capy"
                    ? "在弹出的独立浏览器窗口打开 capy.ai 登录页（支持邮箱密码 / 邮箱验证码 / Google 等方式，已按渠道代理配置自动挂代理）；登录成功后自动抓取 Clerk Cookie、换取会话、签发 API Key 并绑定并上线设备隧道，窗口自动关闭。弹窗保持打开可继续登录其它账号（同一用户则更新凭据）；也可用下方邮箱密码登录，或在「手动导入」粘贴聚据。"
                    : "在独立浏览器窗口登录 meoo.com（可登录任意账号，登录后自动抓取完整网页 Cookie 并保存账号，同时领取每日登录积分）。登录成功后弹窗保持打开，可以继续点击「网页登录」登录其它账号，每次登录会新增账号（同一用户则更新凭据）；也可在「手动导入」粘贴 Cookie 或个人 AK。"}
                </p>
              </>
            ) : null}

            {channel.login === "device" && channel.devicePortal === true ? (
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
                <button
                  type="button"
                  className="c2a-btn"
                  disabled={busy === "start"}
                  onClick={() => void startDevice()}
                >
                  {busy === "start" ? "发起中…" : "发起设备码登录"}
                </button>
              </div>
            ) : null}

            {channel.login === "credentials" ? (
              <>
                <label className={styles.field}>
                  {channel.slug === "capy" ? "邮箱" : channel.slug === "teleagent" ? "账户" : "账号（手机号）"}
                  <input
                    type="text"
                    value={loginAccount}
                    placeholder={
                      channel.slug === "capy"
                        ? "Capy 注册邮箱"
                        : channel.slug === "teleagent"
                          ? "TeleAgent 账户"
                          : "TeleAgent 手机号"
                    }
                    autoComplete="username"
                    onChange={(event) => setLoginAccount(event.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  密码
                  <input
                    type="password"
                    value={loginPassword}
                    placeholder="登录密码"
                    autoComplete="current-password"
                    onChange={(event) => setLoginPassword(event.target.value)}
                  />
                </label>
                {channel.slug === "capy" ? (
                  <p className={styles.hint}>密码只用于本次 Clerk 登录，不会写入磁盘或日志。</p>
                ) : (
                  <label className={styles.switchRow}>
                    <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
                    记住密码（会话失效时自动重登）
                  </label>
                )}
                <div className={styles.toolbar}>
                  <button
                    type="button"
                    className="c2a-btn"
                    disabled={busy === "start"}
                    onClick={() => void startCredentials()}
                  >
                    {busy === "start" ? "登录中（自动过滑块，约数秒）…" : "登录"}
                  </button>
                </div>
              </>
            ) : null}

            {channel.login === "multi" ? (
              <>
                <nav className={styles.tabs}>
                  <button
                    type="button"
                    className={mode === "password" ? styles.on : undefined}
                    onClick={() => setMode("password")}
                  >
                    账号密码
                  </button>
                  <button
                    type="button"
                    className={mode === "sms" ? styles.on : undefined}
                    onClick={() => setMode("sms")}
                  >
                    手机验证码
                  </button>
                  <button
                    type="button"
                    className={mode === "key" ? styles.on : undefined}
                    onClick={() => setMode("key")}
                  >
                    API Key
                  </button>
                </nav>

                {mode === "password" ? (
                  <>
                    <label className={styles.field}>
                      账号
                      <input
                        type="text"
                        value={loginAccount}
                        placeholder="SCNet 用户名或手机号"
                        autoComplete="username"
                        onChange={(event) => setLoginAccount(event.target.value)}
                      />
                    </label>
                    <label className={styles.field}>
                      密码
                      <input
                        type="password"
                        value={loginPassword}
                        placeholder="密码（≤53 字节，RSA-512 加密提交）"
                        autoComplete="current-password"
                        onChange={(event) => setLoginPassword(event.target.value)}
                      />
                    </label>
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={remember}
                        onChange={(event) => setRemember(event.target.checked)}
                      />
                      记住密码（会话失效时自动重登）
                    </label>
                    <div className={styles.toolbar}>
                      <button
                        type="button"
                        className="c2a-btn"
                        disabled={busy === "password"}
                        onClick={() => void submitPassword()}
                      >
                        {busy === "password" ? "登录中（同步账号信息，约数秒）…" : "登录"}
                      </button>
                    </div>
                  </>
                ) : null}

                {mode === "sms" ? (
                  <>
                    <label className={styles.field}>
                      手机号
                      <input
                        type="tel"
                        value={smsPhone}
                        placeholder="11 位中国大陆手机号（账号绑定手机）"
                        autoComplete="tel"
                        onChange={(event) => setSmsPhone(event.target.value)}
                      />
                    </label>
                    <div className={styles.toolbar}>
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        disabled={busy === "sms-send" || cooldown > 0}
                        onClick={() => void sendSms()}
                      >
                        {busy === "sms-send" ? "发送中…" : cooldown > 0 ? `${cooldown}s 后重发` : "发送验证码"}
                      </button>
                    </div>
                    <label className={styles.field}>
                      验证码
                      <input
                        type="text"
                        value={smsCode}
                        placeholder="短信中的验证码"
                        autoComplete="one-time-code"
                        onChange={(event) => setSmsCode(event.target.value)}
                      />
                    </label>
                    <div className={styles.toolbar}>
                      <button
                        type="button"
                        className="c2a-btn"
                        disabled={busy === "sms-verify" || smsId === ""}
                        onClick={() => void verifySms()}
                      >
                        {busy === "sms-verify" ? "校验中…" : "登录"}
                      </button>
                    </div>
                    {smsId === "" ? <p className={styles.hint}>先发送验证码；验证码 10 分钟内有效。</p> : null}
                  </>
                ) : null}

                {mode === "key" ? (
                  <>
                    <label className={styles.field}>
                      API Key
                      <input
                        type="password"
                        value={apiKey}
                        placeholder="sk-…"
                        autoComplete="off"
                        onChange={(event) => setApiKey(event.target.value)}
                      />
                    </label>
                    <div className={styles.toolbar}>
                      <button
                        type="button"
                        className="c2a-btn"
                        disabled={busy === "key"}
                        onClick={() => void submitKey()}
                      >
                        {busy === "key" ? "校验中…" : "用 API Key 登录"}
                      </button>
                    </div>
                    <p className={styles.hint}>
                      API Key 账号仅支持对话与模型目录，没有管理面会话（额度与签到请在超算互联网控制台操作）。
                    </p>
                  </>
                ) : null}

                <div className={styles.toolbar}>
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".json,.txt,.yaml,.yml,application/json,text/plain"
                    multiple
                    hidden
                    onChange={(event) => void importFiles(event.target.files)}
                  />
                  <button
                    type="button"
                    className="c2a-btn c2a-btn--ghost"
                    disabled={busy === "file"}
                    onClick={() => fileRef.current?.click()}
                  >
                    {busy === "file" ? "导入中…" : "从文件导入凭据"}
                  </button>
                </div>
                <p className={styles.hint}>
                  支持导出文件 / 纯文本：sk- 开头 API Key、`token: eyJ…` 登录令牌、两行「账号 /
                  密码」。桌面端加密会话文件不可导入。
                </p>
              </>
            ) : null}

            {channel.login === "inkstone" ? (
              <>
                <nav className={styles.tabs}>
                  <button
                    type="button"
                    className={inkMode === "key" ? styles.on : undefined}
                    onClick={() => setInkMode("key")}
                  >
                    API Key
                  </button>
                  <button
                    type="button"
                    className={inkMode === "oauth" ? styles.on : undefined}
                    onClick={() => setInkMode("oauth")}
                  >
                    官方登录页
                  </button>
                </nav>
                {inkMode === "key" ? (
                  <>
                    <label className={styles.field}>
                      API Key（sk-…）
                      <input
                        type="password"
                        value={apiKey}
                        placeholder="sk-…"
                        autoComplete="off"
                        onChange={(event) => setApiKey(event.target.value)}
                      />
                    </label>
                    <div className={styles.toolbar}>
                      <button
                        type="button"
                        className="c2a-btn"
                        disabled={busy === "key"}
                        onClick={() => void submitInkKey()}
                      >
                        {busy === "key" ? "校验中…" : "用 API Key 登录"}
                      </button>
                    </div>
                    <p className={styles.hint}>
                      仅 API Key 账号支持对话与模型目录，没有管理面会话（墨点额度与每月免费墨点在控制台操作）。
                    </p>
                  </>
                ) : null}
                {inkMode === "oauth" ? (
                  <>
                    <div className={styles.toolbar}>
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        disabled={busy === "start"}
                        onClick={() => void openInkLogin()}
                      >
                        {busy === "start" ? "发起中…" : active ? "重新打开官方登录页" : "打开官方登录页"}
                      </button>
                    </div>
                    <label className={styles.field}>
                      登录完成页地址或 code（可选：自动捕获失败时手动粘贴）
                      <textarea
                        value={pasteCode}
                        rows={3}
                        placeholder="https://discovery.intern-ai.org.cn/api/...?...&code=…"
                        onChange={(event) => setPasteCode(event.target.value)}
                      />
                    </label>
                    <label className={styles.field}>
                      账号备注名（可选）
                      <input
                        value={pasteName}
                        placeholder="例如：工作号 / 个人号"
                        onChange={(event) => setPasteName(event.target.value)}
                      />
                    </label>
                    <p className={styles.hint}>
                      点击「打开官方登录页」后，服务端会拉起一个独立临时 profile
                      的浏览器窗口（不影响日常浏览器）；在该窗口完成登录（手机验证码 / 账号密码 /
                      扫码均可，页面自带人机验证）后，服务端会自动从地址栏捕获 ?code= 并换取 uaa-token
                      保存账号，弹窗自动关闭。若自动捕获失败，可把停在 JSON 文本页的整条地址粘贴到上方手动提交。
                    </p>
                    <div className={styles.toolbar}>
                      <button
                        type="button"
                        className="c2a-btn"
                        disabled={busy === "paste"}
                        onClick={() => void submitInkCode()}
                      >
                        {busy === "paste" ? "登录中（换取 uaa-token，约数秒）…" : "完成登录"}
                      </button>
                    </div>
                  </>
                ) : null}
                <div className={styles.toolbar}>
                  <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => setTab("manual")}>
                    粘贴 uaa-token / Cookie / 账号 JSON
                  </button>
                </div>
              </>
            ) : null}

            {channel.login === "token" ? (
              <>
                <label className={styles.field}>
                  Codar JWT 令牌
                  <textarea
                    value={pasteCode}
                    rows={4}
                    placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9…"
                    onChange={(event) => setPasteCode(event.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  账号备注名（可选，多账号时便于区分）
                  <input
                    value={pasteName}
                    placeholder="例如：工作号 / 个人号"
                    onChange={(event) => setPasteName(event.target.value)}
                  />
                </label>
                <div className={styles.toolbar}>
                  <button
                    type="button"
                    className="c2a-btn"
                    disabled={busy === "start"}
                    onClick={() => void startAuto()}
                  >
                    {busy === "start" ? "启动浏览器中…" : active ? "重新打开登录页" : "网页登录（打开浏览器）"}
                  </button>
                  <button
                    type="button"
                    className="c2a-btn"
                    disabled={busy === "token"}
                    onClick={() => void submitToken()}
                  >
                    {busy === "token" ? "校验中（/api/user/self）…" : "用 JWT 令牌登录"}
                  </button>
                  <button
                    type="button"
                    className="c2a-btn c2a-btn--ghost"
                    disabled={busy === "local"}
                    onClick={() => void startLocal()}
                  >
                    {busy === "local" ? "读取中…" : "从本机 Codar 客户端导入"}
                  </button>
                </div>
                <p className={styles.hint}>
                  「网页登录」会拉起独立浏览器窗口打开 Codar 网页端（支持微信扫码 / 手机号登录），登录后自动抓取 JWT
                  并保存账号；令牌也可手动粘贴，或从本机 Codar 客户端的 ~/.codar/config.json
                  （provider_profiles[].speedai.token）导入全部令牌。每次登录会新增或更新对应账号。
                </p>
              </>
            ) : null}

            {channel.login === "paste" ? (
              <>
                <div className={styles.toolbar}>
                  <button
                    type="button"
                    className="c2a-btn c2a-btn--ghost"
                    disabled={busy === "start"}
                    onClick={() => void startAuto()}
                  >
                    {busy === "start" ? "发起中…" : "重新打开授权页"}
                  </button>
                </div>
                <label className={styles.field}>
                  完成页地址或登录代码（code#state）
                  <textarea
                    value={pasteCode}
                    rows={3}
                    placeholder="https://code.phanthy.com/oauth/code/success?code=… 或 code#state"
                    onChange={(event) => setPasteCode(event.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  账号备注名（可选，多账号时便于区分）
                  <input
                    value={pasteName}
                    placeholder="例如：工作号 / 个人号"
                    onChange={(event) => setPasteName(event.target.value)}
                  />
                </label>
                <p className={styles.hint}>
                  每次点击「重新打开授权页」都会用独立临时 profile 新开浏览器窗口（不复用日常浏览器登录态），
                  因此可以在同一个管理页连续登录多个不同账号；旧窗口里的授权码仍可用，按内容里的 state 自动匹配。
                </p>
                <div className={styles.toolbar}>
                  <button
                    type="button"
                    className="c2a-btn"
                    disabled={busy === "paste"}
                    onClick={() => void submitPaste()}
                  >
                    {busy === "paste" ? "登录中（换票与注册设备，约数秒）…" : "完成登录"}
                  </button>
                </div>
              </>
            ) : null}

            {(channel.login === "oauth" || channel.login === "browser") && channel.cookieLogin !== true ? (
              <div className={styles.toolbar}>
                <button type="button" className="c2a-btn" disabled={busy === "start"} onClick={() => void startAuto()}>
                  {busy === "start" ? "发起中…" : active ? "重新打开授权页" : `开始${autoLabel(channel)}`}
                </button>
              </div>
            ) : null}

            {channel.login !== "local" && channel.login !== "multi" && state !== null ? (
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

            {channel.login === "paste" ? (
              <p className={styles.hint}>
                在授权页完成登录后，复制完成页地址或登录代码粘贴到上方并提交；完成后会自动刷新账号列表。
              </p>
            ) : active ? (
              <p className={styles.hint}>保持弹窗打开，服务会轮询登录状态；完成后自动关闭并刷新账号列表。</p>
            ) : (
              <p className={styles.hint}>每次登录会新增或更新对应账号；再次打开本弹窗可继续添加其它账号。</p>
            )}
          </div>
        ) : (
          <div className={styles.form}>
            <label className={styles.field}>
              {channel.login === "multi" || channel.login === "token" ? "凭据内容（JSON 或纯文本）" : "凭据 JSON"}
              <textarea
                value={manual}
                rows={6}
                placeholder={channel.manualHint}
                onChange={(event) => setManual(event.target.value)}
              />
            </label>
            <p className={styles.hint}>示例：{channel.manualHint}</p>
            <div className={styles.toolbar}>
              <button
                type="button"
                className="c2a-btn"
                disabled={busy === "manual"}
                onClick={() => void submitManual()}
              >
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
