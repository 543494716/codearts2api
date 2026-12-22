/**
 * 插件市场的「代理连接」弹窗。
 *
 * 为什么这个弹窗长在市场页而不是「设置」里：插件市场是唯一需要**主动出网下载**
 * 的功能，用户在这页看到「拉取失败 / 安装超时」时才想起配代理。把它放在页头，
 * 故障与解法就在同一屏幕内。
 *
 * 交互上刻意做了三件事：
 * - **本机端口一键选**：打开就探测系统代理与 7897/7890/1080/10808 等常见端口，
 *   探到的直接列出来，用户不用去翻代理软件；
 * - **允许只填端口**：输入 `7897` 即等价于 `http://127.0.0.1:7897`（归一化在后端，
 *   前端只做提示），这是本地代理最常见的形态；
 * - **先测后存**：保存前可以「测试当前连接」，真的发一次请求，而不是只判断端口开着。
 */
import { useCallback, useEffect, useRef, useState } from "react"

import { pluginMarketApi, type ProxyCandidate, type ProxyTestResult, type ProxyView } from "../../api/plugin-market"
import styles from "./index.module.less"

/** 常用端口的展示顺序（与后端探测列表一致）。 */
const COMMON_PORTS = [7897, 7890, 1080, 10808, 8080, 10809]

export interface ProxySettingsProps {
  onClose: () => void
  /** 保存成功后通知外层（需要重新拉索引）。 */
  onSaved: (view: ProxyView) => void
}

/** 「只填端口」的输入按后端规则展示成完整地址，减少用户确认成本。 */
function previewInput(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === "") return ""
  if (/^\d{1,5}$/.test(trimmed)) return `http://127.0.0.1:${trimmed}`
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed
  return `http://${trimmed}`
}

function sourceLabel(from: ProxyView["effectiveFrom"]): string {
  if (from === "settings") return "来自本页设置"
  if (from === "env") return "来自环境变量 HTTPS_PROXY"
  return "当前直连"
}

export function ProxySettings({ onClose, onSaved }: ProxySettingsProps) {
  const [view, setView] = useState<ProxyView | null>(null)
  const [input, setInput] = useState("")
  const [candidates, setCandidates] = useState<ProxyCandidate[]>([])
  const [probing, setProbing] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [test, setTest] = useState<ProxyTestResult | null>(null)
  const [error, setError] = useState("")

  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  /** 打开即并行做两件事：读现有设置 + 探测本机可用代理。 */
  useEffect(() => {
    const load = async () => {
      try {
        const result = await pluginMarketApi.proxyCandidates()
        if (!alive.current) return
        setView(result.current)
        setCandidates(result.candidates)
        setInput(result.current.setting.input)
      } catch (err: unknown) {
        if (!alive.current) return
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (alive.current) setProbing(false)
      }
    }
    void load()
  }, [])

  const save = useCallback(async () => {
    setSaving(true)
    setError("")
    try {
      const saved = await pluginMarketApi.saveProxy(input)
      if (!alive.current) return
      setView(saved)
      onSaved(saved)
    } catch (err: unknown) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (alive.current) setSaving(false)
    }
  }, [input, onSaved])

  const runTest = useCallback(async () => {
    setTesting(true)
    setTest(null)
    setError("")
    try {
      const result = await pluginMarketApi.testProxy(input)
      if (alive.current) setTest(result)
    } catch (err: unknown) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (alive.current) setTesting(false)
    }
  }, [input])

  /** 清空设置：不是「直连」命令，只是回到「跟随环境变量」的默认行为。 */
  const clear = useCallback(async () => {
    setInput("")
    setTest(null)
    setSaving(true)
    setError("")
    try {
      const saved = await pluginMarketApi.saveProxy("")
      if (!alive.current) return
      setView(saved)
      onSaved(saved)
    } catch (err: unknown) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (alive.current) setSaving(false)
    }
  }, [onSaved])

  const busy = saving || testing
  const preview = previewInput(input)
  const unchanged = view !== null && view.setting.input === input

  return (
    <div
      className={styles.overlay}
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div className={styles.modal} role="dialog" aria-modal="true" aria-label="代理连接设置">
        <div className={styles.modalHead}>
          <h2 className={styles.modalTitle}>代理连接</h2>
          <span className={styles.modalSub}>插件市场的索引拉取与插件安装都走这里设置的代理，与渠道代理互不影响。</span>
        </div>

        <div className={styles.modalBody}>
          {error !== "" ? <div className={styles.errorBar}>{error}</div> : null}

          <div className={styles.proxySection}>
            <span className={styles.proxyLabel}>常用端口</span>
            <div className={styles.proxyPortRow}>
              {COMMON_PORTS.map((port) => {
                const url = `http://127.0.0.1:${port}`
                const detected = candidates.some((item) => item.url === url)
                const active = previewInput(input) === url
                return (
                  <button
                    key={port}
                    type="button"
                    className={`${styles.proxyPort} ${active ? styles.proxyPortActive : ""}`}
                    onClick={() => {
                      setInput(String(port))
                      setTest(null)
                    }}
                    title={detected ? "检测到本机该端口已开启" : "未检测到监听，但可能需要手动开启代理后才有"}
                  >
                    {port}
                    {detected ? <span className={styles.proxyPortDot} aria-label="已检测到" /> : null}
                  </button>
                )
              })}
            </div>
            <span className={styles.proxyHint}>
              {probing ? "正在探测本机代理…" : "带圆点的端口检测到本机正在监听，点一下即可填入。"}
            </span>
          </div>

          {candidates.length > 0 ? (
            <div className={styles.proxySection}>
              <span className={styles.proxyLabel}>检测到的代理</span>
              <div className={styles.proxyCandidateList}>
                {candidates.map((item) => (
                  <button
                    key={item.url}
                    type="button"
                    className={`${styles.proxyCandidate} ${previewInput(input) === item.url ? styles.proxyCandidateActive : ""}`}
                    onClick={() => {
                      setInput(item.url)
                      setTest(null)
                    }}
                  >
                    <span className={styles.proxyCandidateUrl}>{item.url}</span>
                    <span className={styles.proxyCandidateTag}>
                      {item.origin === "system" ? "系统代理" : "本地端口"}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className={styles.proxySection}>
            <label className={styles.proxyLabel} htmlFor="c2a-proxy-input">
              代理地址
            </label>
            <input
              id="c2a-proxy-input"
              className={styles.input}
              value={input}
              spellCheck={false}
              autoComplete="off"
              placeholder="例如 7897，或 http://127.0.0.1:7897"
              onChange={(event) => {
                setInput(event.target.value)
                setTest(null)
              }}
            />
            <span className={styles.proxyHint}>
              {preview === "" ? "留空即不使用代理（有 HTTPS_PROXY 环境变量时会跟随它）。" : `将使用：${preview}`}
            </span>
          </div>

          {view !== null ? (
            <div className={styles.proxyCurrent}>
              <span>
                当前生效：<strong>{view.effective === "" ? "直连" : view.effective}</strong>（
                {sourceLabel(view.effectiveFrom)}）
              </span>
              {view.envProxy !== "" && view.effectiveFrom !== "env" ? (
                <span className={styles.proxyEnvNote}>
                  环境变量里还有一个代理：{view.envProxy}，保存后会被本页设置覆盖。
                </span>
              ) : null}
            </div>
          ) : null}

          {test !== null ? (
            <div className={test.ok ? styles.proxyTestOk : styles.errorBar} role="status">
              {test.message}
            </div>
          ) : null}
        </div>

        <div className={styles.modalFoot}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnGhost}`}
            disabled={busy}
            onClick={() => void runTest()}
          >
            {testing ? "测试中…" : "测试当前连接"}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnGhost}`}
            disabled={busy || (view !== null && view.setting.input === "")}
            onClick={() => void clear()}
          >
            清除设置
          </button>
          <span className={styles.cardFootSpacer} />
          <button type="button" className={styles.btn} disabled={saving} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy || unchanged}
            onClick={() => void save()}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>
  )
}
