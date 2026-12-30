/** 新增 5 个平行渠道统一管理面板：按旧平行渠道（dumate / lingxi）的分页与卡片/表格排版。 */
import { useCallback, useEffect, useState } from "react"

import {
  createParallelApi,
  type ParallelAccount,
  type ParallelEndpoint,
  type ParallelModel,
  type ParallelSystem,
} from "../../api/parallel"
import { PARALLEL_CHANNELS } from "./channels"
import { ParallelAccounts, formatBalance } from "./ParallelAccounts"
import { ParallelCheckin } from "./ParallelCheckin"
import { ParallelCookieModal } from "./ParallelCookieModal"
import { ParallelLogin } from "./ParallelLogin"
import { ParallelModels } from "./ParallelModels"
import styles from "./ParallelPanel.module.less"

type Tab = "overview" | "accounts" | "models" | "checkin" | "settings"

function asObj(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function fmtTime(value: number): string {
  if (value <= 0) return "—"
  return new Date(value).toLocaleString("zh-CN", { hour12: false })
}

function fmtNum(value: unknown): string {
  const num = Number(value)
  return Number.isFinite(num) ? num.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—"
}

interface ProxyFormState {
  enabled: boolean
  type: string
  host: string
  port: number
  username: string
  password: string
}

function asProxyForm(value: unknown): ProxyFormState {
  const raw = asObj(value)
  const port = Number(raw.port)
  return {
    enabled: raw.enabled === true,
    type: typeof raw.type === "string" && raw.type !== "" ? raw.type : "http",
    host: typeof raw.host === "string" ? raw.host : "",
    port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 7890,
    username: typeof raw.username === "string" ? raw.username : "",
    password: typeof raw.password === "string" ? raw.password : "",
  }
}

function proxySummaryOf(proxy: ProxyFormState): string {
  if (proxy.host.trim() === "") return "未填写代理地址"
  return `${proxy.type}://${proxy.host.trim()}:${proxy.port}`
}

function aliasesToText(value: unknown): string {
  return Object.entries(asObj(value))
    .map(([alias, target]) => `${alias}=${String(target ?? "")}`)
    .join("\n")
}

function textToAliases(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const eq = trimmed.indexOf("=")
    if (eq <= 0) continue
    const alias = trimmed.slice(0, eq).trim().toLowerCase()
    const target = trimmed.slice(eq + 1).trim()
    if (alias !== "" && target !== "") out[alias] = target
  }
  return out
}

const LONG_PROMPT_MODE_LABELS: Record<string, string> = {
  chunk: "自动分片投喂",
  truncate: "截断保留首尾",
  reject: "直接拒绝 (400)",
}

export function ParallelPanel({ channel }: { channel: string }) {
  const ui = PARALLEL_CHANNELS[channel]
  const [api] = useState(() => createParallelApi(ui.slug))
  const tabs: { key: Tab; label: string }[] = [
    { key: "overview", label: "概览" },
    { key: "accounts", label: "账号" },
    { key: "models", label: "模型" },
    ...(ui.checkin ? [{ key: "checkin" as Tab, label: "签到" }] : []),
    { key: "settings", label: "设置" },
  ]

  const [tab, setTab] = useState<Tab>("overview")
  const [system, setSystem] = useState<ParallelSystem | null>(null)
  const aliasPrefixes = Array.isArray(system?.aliases) && system.aliases.length > 0 ? system.aliases : ["teleagnet"]
  const [endpoint, setEndpoint] = useState<ParallelEndpoint | null>(null)
  const [accounts, setAccounts] = useState<ParallelAccount[]>([])
  const [selectedId, setSelectedId] = useState("")
  const [models, setModels] = useState<ParallelModel[]>([])
  const [settings, setSettings] = useState<Record<string, any>>({})
  const [draft, setDraft] = useState<Record<string, any> | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState("")
  const [loginOpen, setLoginOpen] = useState(false)
  const [cookieAccount, setCookieAccount] = useState<ParallelAccount | null>(null)
  const [loading, setLoading] = useState(true)
  const [proxyTest, setProxyTest] = useState<{ ok: boolean; message: string } | null>(null)
  const [connectionTest, setConnectionTest] = useState<{ ok: boolean; message: string } | null>(null)
  const [aliasText, setAliasText] = useState("")

  const load = useCallback(async () => {
    try {
      const [nextSystem, nextEndpoint, nextAccounts, nextModels, nextSettings] = await Promise.all([
        api.system(),
        api.endpoint(),
        api.accounts(),
        api.models(),
        api.settings(),
      ])
      setSystem(nextSystem)
      setEndpoint(nextEndpoint)
      setAccounts(nextAccounts.accounts)
      setSelectedId(nextAccounts.selectedId ?? "")
      setModels(nextModels.models)
      setSettings(nextSettings ?? {})
      // 指定账号/切换账号会同步改动轮换开关，重新加载时一并以服务端设置为准。
      setDraft(nextSettings ?? {})
      setAliasText(aliasesToText(nextSettings?.modelAliases))
      setError("")
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  const run = async (key: string, action: () => Promise<string | void>) => {
    setBusy(key)
    setError("")
    setNotice("")
    try {
      const message = await action()
      if (typeof message === "string" && message !== "") setNotice(message)
      await load()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setNotice("已复制到剪贴板")
    } catch {
      setError("复制失败，请手动选中复制")
    }
  }

  const doExport = async () => {
    const res = await fetch(`/admin/api/${ui.slug}/export`, { credentials: "same-origin" })
    if (!res.ok) throw new Error(`导出失败（HTTP ${res.status}）`)
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = `${ui.slug}-accounts-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  }

  const saveSettings = async () => {
    if (draft === null) return
    await run("settings", async () => {
      const next = await api.saveSettings(draft)
      setSettings(next)
      setDraft(next)
      return "设置已保存"
    })
  }

  const patchDraft = (patch: Record<string, any>) => {
    setDraft((current) => ({ ...(current ?? settings), ...patch }))
  }

  if (loading) {
    return (
      <div className={styles.panel}>
        <div className={styles.page}>
          <div className={styles.empty}>正在读取 {ui.title} 渠道信息…</div>
        </div>
      </div>
    )
  }

  const form = draft ?? settings
  const availableModels = models.filter((model) => model.available).length
  const healthyAccounts = accounts.filter((account) => account.enabled && !account.error).length
  const rotatingNow = ui.settings?.includes("rotate") === true && form.rotate === true
  const selectedAccount = accounts.find((account) => account.id === selectedId)
  const proxyForm = asProxyForm(form.proxy)
  const proxyConfigured = proxyForm.host.trim() !== ""
  const proxySummary = proxySummaryOf(proxyForm)
  const settingsSummary: string[] = []
  if (ui.proxy === true) {
    settingsSummary.push(
      `代理：${proxyForm.enabled ? `已启用（${proxySummary}）` : proxyConfigured ? `未启用（${proxySummary}）` : "未启用（直连）"}`,
    )
  }
  if (ui.settings?.includes("rotate")) settingsSummary.push(form.rotate === true ? "多账号轮换：开" : "多账号轮换：关")
  if (ui.settings?.includes("autoCheckin"))
    settingsSummary.push(form.autoCheckin === true ? "每日自动签到：开" : "每日自动签到：关")
  if (ui.settings?.includes("checkinHour")) {
    const hour = Number.isFinite(Number(form.checkinHour)) ? Number(form.checkinHour) : 9
    settingsSummary.push(`签到时刻：${hour} 时`)
  }
  if (ui.settings?.includes("strategy")) {
    const strategy = String(form.strategy ?? "round-robin")
    const label = strategy === "balance" ? "余额优先" : strategy === "expiry" ? "到期优先" : "顺序轮换"
    settingsSummary.push(`轮换策略：${label}`)
  }
  if (ui.settings?.includes("autoRefreshMinutes")) {
    const minutes = Number(form.autoRefreshMinutes)
    settingsSummary.push(`自动刷新：${Number.isFinite(minutes) && minutes > 0 ? `每 ${minutes} 分钟` : "关闭"}`)
  }
  if (ui.settings?.includes("requestTimeoutSeconds")) {
    const seconds = Number(form.requestTimeoutSeconds)
    settingsSummary.push(`请求超时：${Number.isFinite(seconds) && seconds > 0 ? `${seconds} 秒` : "120 秒"}`)
  }
  if (ui.settings?.includes("userDataDir")) {
    const dir = String(form.userDataDir ?? "").trim()
    settingsSummary.push(`夸克数据目录：${dir !== "" ? dir : "默认（%LOCALAPPDATA%\\Quark\\User Data）"}`)
  }
  if (ui.settings?.includes("baseUrl")) {
    const baseUrl = String(form.baseUrl ?? "").trim()
    settingsSummary.push(`Agent2API 地址：${baseUrl !== "" ? baseUrl : "默认 http://127.0.0.1:3065"}`)
  }
  if (ui.settings?.includes("apiKey")) {
    const apiKey = String(form.apiKey ?? "").trim()
    settingsSummary.push(`Agent2API API Key：${apiKey !== "" ? "已配置" : "未配置"}`)
  }
  if (ui.settings?.includes("keepaliveEnabled")) {
    settingsSummary.push(`实例保活：${form.keepaliveEnabled === true ? "开" : "关"}`)
  }
  if (ui.settings?.includes("keepaliveRefreshSec")) {
    const sec = Number(form.keepaliveRefreshSec)
    settingsSummary.push(`保活间隔：${Number.isFinite(sec) && sec > 0 ? `${Math.round(sec)} 秒` : "30 分钟"}`)
  }
  if (ui.settings?.includes("capyToolsMode")) {
    settingsSummary.push(`工具桥接：${String(form.toolsMode ?? "envelope") === "native" ? "native" : "envelope"}`)
  }
  if (ui.settings?.includes("capyRealtimeEnabled")) {
    settingsSummary.push(`realtime 早期流式：${form.realtimeEnabled !== false ? "开" : "关"}`)
  }
  if (ui.settings?.includes("capyAllowBash")) {
    settingsSummary.push(`本地 bash：${form.allowBash === true ? "开" : "关"}`)
  }
  if (ui.settings?.includes("capyTurnBehavior")) {
    settingsSummary.push(
      `续轮发送：${String(form.sendVia ?? "app")} · system 变化：${String(form.systemChangeAction ?? "rebuild")}`,
    )
  }
  if (ui.settings?.includes("capyStall")) {
    const sec = Number(form.firstTokenTimeoutSeconds)
    const polls = Number(form.pollStallLimit)
    settingsSummary.push(
      `首 token/失速：${Number.isFinite(sec) && sec > 0 ? Math.round(sec) : 45} 秒 · 轮询上限：${Number.isFinite(polls) && polls > 0 ? Math.round(polls) : 24}`,
    )
  }
  if (ui.settings?.includes("capyCompact")) {
    const warn = Number(form.compactWarnTokens)
    const rotate = Number(form.compactRotateTokens)
    settingsSummary.push(
      `compact 告警/轮转：${Number.isFinite(warn) && warn > 0 ? Math.round(warn) : 300000}/${Number.isFinite(rotate) && rotate > 0 ? Math.round(rotate) : 0}`,
    )
  }
  if (ui.settings?.includes("capyPrewarm")) {
    const count = Number(form.prewarmJams)
    settingsSummary.push(`预热 jam：${Number.isFinite(count) && count > 0 ? Math.round(count) : 0}`)
  }
  if (ui.settings?.includes("capySession")) {
    settingsSummary.push(
      `会话持久化：${form.sessionPersistEnabled !== false ? "开" : "关"} · 最大切换：${Number(form.maxRotate) > 0 ? Math.round(Number(form.maxRotate)) : 3}`,
    )
  }
  if (ui.settings?.includes("autoRelogin")) {
    settingsSummary.push(`会话失效自动重登：${form.autoRelogin === true ? "开" : "关"}`)
  }
  if (ui.settings?.includes("gatewayRelayKey")) {
    settingsSummary.push(`网关 Relay Key：${String(form.gatewayRelayKey ?? "").trim() !== "" ? "已配置" : "官方内置"}`)
  }
  if (ui.settings?.includes("longPromptMode")) {
    const mode = String(form.longPromptMode ?? "chunk")
    settingsSummary.push(`长文本模式：${LONG_PROMPT_MODE_LABELS[mode] ?? mode}`)
  }
  if (ui.settings?.includes("pluginsMode")) {
    settingsSummary.push(`云端插件：${form.pluginsMode === "default" ? "default" : "empty（关闭）"}`)
  }
  if (ui.settings?.includes("useScratchProject")) {
    settingsSummary.push(
      `项目/对话：${form.useScratchProject !== false ? "scratch 项目" : "普通项目"} · ${
        form.resetChatPerRequest !== false ? "每请求新对话" : "复用暖对话"
      }`,
    )
  }
  if (ui.settings?.includes("maxPromptChars")) {
    settingsSummary.push(
      `长文本分片上限：${Number.isFinite(Number(form.maxPromptChars)) ? Math.round(Number(form.maxPromptChars)) : 15500} 字符 / ${
        Number.isFinite(Number(form.maxPromptChunks)) ? Math.round(Number(form.maxPromptChunks)) : 24
      } 片`,
    )
  }
  if (ui.settings?.includes("modelAliases")) {
    const aliases = asObj(form.modelAliases)
    const count = Object.keys(aliases).length
    settingsSummary.push(`模型别名：${count > 0 ? `${count} 条` : "未配置"}`)
  }

  const toggleAutoCheckin = async (value: boolean) => {
    setError("")
    try {
      const next = await api.saveSettings({ autoCheckin: value })
      setSettings(next)
      setDraft(next)
      setNotice(value ? "已开启每日自动签到" : "已关闭每日自动签到")
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const patchProxy = (patch: Partial<ProxyFormState>) => {
    setDraft((current) => ({
      ...(current ?? settings),
      proxy: { ...asProxyForm((current ?? settings).proxy), ...patch },
    }))
  }

  const testConnection = async () => {
    setBusy("connection-test")
    setError("")
    setNotice("")
    setConnectionTest(null)
    try {
      const result = await api.testConnection({
        baseUrl: String((draft ?? settings).baseUrl ?? ""),
        apiKey: String((draft ?? settings).apiKey ?? ""),
      })
      const ok = result.ok === true
      const message = String(result.message ?? (ok ? "连接成功" : "连接失败"))
      setConnectionTest({ ok, message })
      if (ok) setNotice(message)
      else setError(message)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      setConnectionTest({ ok: false, message })
      setError(message)
    } finally {
      setBusy("")
    }
  }

  const testProxy = async () => {
    setBusy("proxy-test")
    setError("")
    setNotice("")
    setProxyTest(null)
    try {
      const result = await api.testProxy({ ...proxyForm })
      const ok = result.ok === true
      const message = String(result.message ?? (ok ? "代理连接成功" : "代理连接失败"))
      setProxyTest({ ok, message })
      if (ok) setNotice(message)
      else setError(message)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      setProxyTest({ ok: false, message })
      setError(message)
    } finally {
      setBusy("")
    }
  }

  const quotaAccount = accounts.find((account) => account.enabled) ?? accounts[0]
  const quotaUsage = asObj(quotaAccount?.usage)
  const credits = asObj(quotaAccount?.credits)

  return (
    <div className={styles.panel}>
      <div className={styles.page}>
        <header className={styles.pageHead}>
          <div>
            <h1>
              {ui.title} <code>{ui.prefix}/</code> 平行渠道
            </h1>
            <p>{ui.description}</p>
          </div>
          <div className={styles.toolbar} style={{ margin: 0 }}>
            {ui.bridge ? null : (
              <button type="button" className="c2a-btn" onClick={() => setLoginOpen(true)}>
                登录 / 导入
              </button>
            )}
            <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => void load()}>
              刷新
            </button>
          </div>
        </header>

        {error !== "" && <div className={styles.errorBar}>{error}</div>}
        {notice !== "" && (
          <div className={styles.noticeBar} onClick={() => setNotice("")}>
            {notice}
          </div>
        )}

        <nav className={styles.tabs}>
          {tabs.map((item) => (
            <button
              key={item.key}
              type="button"
              className={tab === item.key ? styles.on : undefined}
              onClick={() => setTab(item.key)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        {tab === "overview" && (
          <>
            <div className={styles.grid}>
              <section className={styles.card}>
                <h2 className={styles.cardTitle}>概览</h2>
                {ui.bridge ? (
                  <>
                    <div className={styles.statRow}>
                      <span>Agent2API 连接</span>
                      <strong>
                        <span className={system?.connected === true ? styles.badgeOk : styles.badgeBad}>
                          {system?.connected === true ? "已连接" : "未连接"}
                        </span>
                      </strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>Agent2API 地址</span>
                      <strong className={styles.mono}>{String(system?.baseUrl ?? form.baseUrl ?? "—")}</strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>API Key</span>
                      <strong>{system?.apiKeyConfigured === true ? "已配置" : "未配置"}</strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>可下发模型</span>
                      <strong>
                        {system?.models ?? availableModels} / {models.length}
                      </strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>模型前缀</span>
                      <strong>
                        <code>{ui.prefix}/</code>
                      </strong>
                    </div>
                    {typeof system?.error === "string" && system.error !== "" ? (
                      <p className={styles.hint}>{system.error}</p>
                    ) : null}
                    {system?.connected !== true ? (
                      <p className={styles.hint}>
                        请先启动 Agent2API 并确认已安装并启用 teleagent-agent2api 插件，然后在「设置」中填写地址与 API
                        Key。
                      </p>
                    ) : null}
                  </>
                ) : (
                  <>
                    <div className={styles.statRow}>
                      <span>账号</span>
                      <strong>
                        {healthyAccounts} / {accounts.length}
                      </strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>当前账号</span>
                      <strong>
                        {accounts.length === 0 ? "—" : rotatingNow ? "多账号轮换中" : (selectedAccount?.name ?? "—")}
                      </strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>可下发模型</span>
                      <strong>
                        {system?.models ?? availableModels} / {models.length}
                      </strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>{ui.balanceLabel}汇总</span>
                      <strong>
                        {accounts.length === 0
                          ? "—"
                          : ui.balance === "usage"
                            ? formatBalance(accounts[0], ui)
                            : (() => {
                                let sum = 0
                                let known = false
                                for (const account of accounts) {
                                  const value =
                                    ui.balance === "balance"
                                      ? Number(asObj(account.balance).remaining)
                                      : Number(asObj(account.credits).total)
                                  if (Number.isFinite(value)) {
                                    sum += value
                                    known = true
                                  }
                                }
                                return known ? sum.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—"
                              })()}
                      </strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>模型前缀</span>
                      <strong>
                        <code>{ui.prefix}/</code>
                      </strong>
                    </div>
                    <div className={styles.statRow}>
                      <span>最近检查</span>
                      <strong>
                        {accounts.length > 0
                          ? fmtTime(Math.max(...accounts.map((account) => Number(account.lastCheckedAt ?? 0))))
                          : "—"}
                      </strong>
                    </div>
                  </>
                )}
              </section>

              {ui.balance === "usage" ? (
                <section className={styles.card}>
                  <h2 className={styles.cardTitle}>额度</h2>
                  {quotaAccount === undefined ? (
                    <p className={styles.hint}>
                      {ui.slug === "freecode"
                        ? "还没有账号，请先网页登录 Freecode 并刷新额度。"
                        : "还没有账号，请先登录或导入 KBot 凭据后刷新额度。"}
                    </p>
                  ) : ui.slug === "freecode" ? (
                    <>
                      <div className={styles.statRow}>
                        <span>今日已用额度</span>
                        <strong>
                          {quotaUsage.used_ratio != null ? `${Math.round(Number(quotaUsage.used_ratio) * 100)}%` : "—"}
                        </strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>额度重置时间</span>
                        <strong>{quotaUsage.resets_at ? fmtTime(Number(quotaUsage.resets_at)) : "—"}</strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>累计消息 / Token</span>
                        <strong>
                          {quotaUsage.messages != null ? fmtNum(quotaUsage.messages) : "—"} /{" "}
                          {quotaUsage.tokens != null ? fmtNum(quotaUsage.tokens) : "—"}
                        </strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>云项目每日时长</span>
                        <strong>
                          {quotaUsage.cloud_used_ms != null
                            ? `${Math.round(Number(quotaUsage.cloud_used_ms) / 60000)} 分钟`
                            : "—"}
                          {quotaUsage.cloud_limit_ms != null
                            ? ` / ${Math.round(Number(quotaUsage.cloud_limit_ms) / 60000)} 分钟`
                            : ""}
                        </strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>存储占用</span>
                        <strong>
                          {quotaAccount.storageFill != null
                            ? `${Math.round(Number(quotaAccount.storageFill) * 100)}%`
                            : "—"}
                        </strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>会话到期</span>
                        <strong>
                          {quotaAccount.sessionExpiresAt ? fmtTime(Number(quotaAccount.sessionExpiresAt)) : "—"}
                        </strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>最近刷新</span>
                        <strong>{fmtTime(Number(quotaAccount.lastCheckedAt ?? 0))}</strong>
                      </div>
                      <div className={styles.toolbar} style={{ marginTop: 10, marginBottom: 0 }}>
                        <button
                          type="button"
                          className="c2a-btn"
                          disabled={busy === "refresh-quota"}
                          onClick={() =>
                            void run("refresh-quota", async () => {
                              await api.refreshAccount(quotaAccount.id)
                              return "额度与模型已刷新"
                            })
                          }
                        >
                          {busy === "refresh-quota" ? "刷新中…" : "刷新额度"}
                        </button>
                      </div>
                      <p className={styles.hint}>
                        Freecode 没有签到活动；额度来自 /api/workspace/usage?view=today 与
                        cloud-time，存储占用超过阈值会自动清理 API 自有云项目。
                      </p>
                    </>
                  ) : (
                    <>
                      <div className={styles.statRow}>
                        <span>当前可用额度</span>
                        <strong>
                          {quotaUsage.current_credits != null ? fmtNum(quotaUsage.current_credits) : "—"}
                          {quotaUsage.monthly_credits != null ? ` / ${fmtNum(quotaUsage.monthly_credits)}` : ""}
                        </strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>5 小时剩余额度</span>
                        <strong>
                          {asObj(quotaUsage.five_hours).remaining != null
                            ? fmtNum(asObj(quotaUsage.five_hours).remaining)
                            : "—"}
                          {asObj(quotaUsage.five_hours).limit != null
                            ? ` / ${fmtNum(asObj(quotaUsage.five_hours).limit)}`
                            : ""}
                        </strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>7 天剩余额度</span>
                        <strong>
                          {asObj(quotaUsage.week).remaining != null ? fmtNum(asObj(quotaUsage.week).remaining) : "—"}
                          {asObj(quotaUsage.week).limit != null ? ` / ${fmtNum(asObj(quotaUsage.week).limit)}` : ""}
                        </strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>最近刷新</span>
                        <strong>{fmtTime(Number(quotaAccount.lastCheckedAt ?? 0))}</strong>
                      </div>
                      <div className={styles.toolbar} style={{ marginTop: 10, marginBottom: 0 }}>
                        <button
                          type="button"
                          className="c2a-btn"
                          disabled={busy === "refresh-quota"}
                          onClick={() =>
                            void run("refresh-quota", async () => {
                              await api.refreshAccount(quotaAccount.id)
                              return "额度与模型已刷新"
                            })
                          }
                        >
                          {busy === "refresh-quota" ? "刷新中…" : "刷新额度"}
                        </button>
                      </div>
                      <p className={styles.hint}>
                        夸克 KBot 上游未提供签到接口，仅支持当前、5 小时与 7 天额度查询；未提供的数值显示为「—」。
                      </p>
                    </>
                  )}
                </section>
              ) : null}

              {ui.balance === "credits" ? (
                <section className={styles.card}>
                  <h2 className={styles.cardTitle}>积分概览</h2>
                  {quotaAccount === undefined ? (
                    <p className={styles.hint}>还没有账号，请先网页登录 QuWork 并刷新积分。</p>
                  ) : (
                    <>
                      <div className={styles.statRow}>
                        <span>剩余积分</span>
                        <strong>{credits.total != null ? fmtNum(credits.total) : "—"}</strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>永久积分</span>
                        <strong>{credits.permanent != null ? fmtNum(credits.permanent) : "—"}</strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>限时积分</span>
                        <strong>{credits.limited != null ? fmtNum(credits.limited) : "—"}</strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>订阅积分</span>
                        <strong>{credits.subscription != null ? fmtNum(credits.subscription) : "—"}</strong>
                      </div>
                      <div className={styles.statRow}>
                        <span>最近到期</span>
                        <strong>{credits.expiresAt ? fmtTime(Number(credits.expiresAt)) : "—"}</strong>
                      </div>
                      <p className={styles.hint}>
                        {quotaAccount.creditsAvailable === false
                          ? "当前账号仅导入了模型令牌，查询积分与签到需要网页登录（含 accessToken）。"
                          : "积分数据来自 QuWork /api/user/self；限时/订阅积分到期时间以上游返回为准。"}
                      </p>
                    </>
                  )}
                </section>
              ) : null}

              <section className={styles.card}>
                <h2 className={styles.cardTitle}>{ui.bridge ? "连接配置" : "自动任务"}</h2>
                {settingsSummary.length > 0 ? (
                  settingsSummary.map((line) => (
                    <div className={styles.statRow} key={line}>
                      <span>{line.split("：")[0]}</span>
                      <strong>{line.split("：")[1]}</strong>
                    </div>
                  ))
                ) : (
                  <p className={styles.hint}>
                    {ui.bridge ? "尚未配置 Agent2API 连接。" : "当前渠道没有可配置的自动任务。"}
                  </p>
                )}
                {ui.loginHint !== "" ? <p className={styles.hint}>{ui.loginHint}</p> : null}
              </section>

              <section className={styles.card}>
                <h2 className={styles.cardTitle}>接入信息</h2>
                <div className={styles.copyRow}>
                  <div className={styles.copyText}>
                    <span className={styles.copyLabel}>Base URL</span>
                    <code className={styles.mono}>{endpoint?.baseUrl ?? "/v1"}</code>
                  </div>
                  <button
                    type="button"
                    className="c2a-btn c2a-btn--ghost"
                    onClick={() => void copy(endpoint?.baseUrl ?? "/v1")}
                  >
                    复制
                  </button>
                </div>
                {(endpoint?.baseUrls ?? []).map((url) => (
                  <div className={styles.copyRow} key={url}>
                    <div className={styles.copyText}>
                      <span className={styles.copyLabel}>局域网 Base URL</span>
                      <code className={styles.mono}>{url}</code>
                    </div>
                    <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => void copy(url)}>
                      复制
                    </button>
                  </div>
                ))}
                <div className={styles.copyRow}>
                  <div className={styles.copyText}>
                    <span className={styles.copyLabel}>API Key</span>
                    <code className={styles.mono}>
                      {endpoint?.apiKey === undefined || endpoint.apiKey === "" ? "（与网关同一把）" : endpoint.apiKey}
                    </code>
                  </div>
                  <button
                    type="button"
                    className="c2a-btn c2a-btn--ghost"
                    disabled={endpoint?.apiKey === undefined || endpoint.apiKey === ""}
                    onClick={() => void copy(endpoint?.apiKey ?? "")}
                  >
                    复制
                  </button>
                </div>
                <div className={styles.copyRow}>
                  <div className={styles.copyText}>
                    <span className={styles.copyLabel}>模型</span>
                    <code className={styles.mono}>
                      {ui.prefix}/&lt;模型名&gt;，走 /v1/chat/completions 与 /v1/models
                    </code>
                  </div>
                </div>
              </section>
            </div>

            {ui.bridge ? (
              <section className={styles.tableCard}>
                <div className={styles.tableHead}>
                  <h2 className={styles.cardTitle}>Agent2API</h2>
                  <a
                    className="c2a-btn c2a-btn--ghost"
                    href={String(system?.baseUrl ?? form.baseUrl ?? "http://127.0.0.1:3065")}
                    target="_blank"
                    rel="noreferrer"
                  >
                    打开 Agent2API
                  </a>
                </div>
                <p className={styles.hint}>
                  TeleAgent 的账号登录、插件启用与模型配置都在本机已有 Agent2API 中完成；本渠道不会额外启动新的
                  Agent2API 实例，也不经过上游网关。
                </p>
                <div className={styles.statRow}>
                  <span>模型前缀 / 兼容前缀</span>
                  <strong className={styles.mono}>
                    {ui.prefix}/ · {aliasPrefixes.map((alias) => `${alias}/`).join(" / ")}
                  </strong>
                </div>
                <div className={styles.statRow}>
                  <span>模型目录来源</span>
                  <strong className={styles.mono}>Agent2API /v1/models</strong>
                </div>
                <div className={styles.statRow}>
                  <span>对话转发目标</span>
                  <strong className={styles.mono}>Agent2API /v1/chat/completions（直连，不经过上游网关）</strong>
                </div>
                <div className={styles.statRow}>
                  <span>独立入口启动</span>
                  <strong className={styles.mono}>pnpm run start:teleagent</strong>
                </div>
                <div className={styles.statRow}>
                  <span>独立监听 / 数据目录</span>
                  <strong className={styles.mono}>http://127.0.0.1:8090 · &lt;home&gt;/teleagent</strong>
                </div>
                <p className={styles.hint}>
                  独立入口读取 TELEAGENT_HOST / TELEAGENT_PORT /
                  TELEAGENT_DATA_DIR，自带客户端密钥（&lt;dataDir&gt;/client-key）与 管理接口鉴权；只接受 {ui.prefix}/
                  或 {aliasPrefixes.map((alias) => `${alias}/`).join(" / ")} 前缀的模型，其他模型直接返回
                  400，不回落上游网关。
                </p>
              </section>
            ) : (
              <section className={styles.tableCard}>
                <div className={styles.tableHead}>
                  <h2 className={styles.cardTitle}>账号状态</h2>
                  <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => setTab("accounts")}>
                    管理账号
                  </button>
                </div>
                {accounts.length === 0 ? (
                  <div className={styles.empty}>还没有账号。点击右上角「登录 / 导入」添加第一个账号。</div>
                ) : (
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>账号</th>
                        <th>状态</th>
                        <th>{ui.balanceLabel}</th>
                        <th>模型</th>
                        <th>最近检查</th>
                      </tr>
                    </thead>
                    <tbody>
                      {accounts.slice(0, 8).map((account) => {
                        const err = typeof account.error === "string" ? account.error : ""
                        return (
                          <tr key={account.id}>
                            <td>
                              {account.name}
                              {!account.enabled && <span className={styles.badge}>已停用</span>}
                            </td>
                            <td>
                              <span className={err === "" ? styles.badgeOk : styles.badgeBad}>
                                {err === "" ? "就绪" : "异常"}
                              </span>
                              {err !== "" && <div className={styles.hint}>{err}</div>}
                            </td>
                            <td className={styles.mono}>{formatBalance(account, ui)}</td>
                            <td className={styles.mono}>{Number(account.models ?? 0)}</td>
                            <td className={styles.mono}>{fmtTime(Number(account.lastCheckedAt ?? 0))}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              </section>
            )}
          </>
        )}

        {tab === "accounts" &&
          (ui.bridge ? (
            <section className={styles.tableCard}>
              <div className={styles.tableHead}>
                <h2 className={styles.cardTitle}>账号</h2>
                <a
                  className="c2a-btn c2a-btn--ghost"
                  href={String(system?.baseUrl ?? form.baseUrl ?? "http://127.0.0.1:3065")}
                  target="_blank"
                  rel="noreferrer"
                >
                  打开 Agent2API
                </a>
              </div>
              <p className={styles.hint}>
                TeleAgent 的账号登录、插件启用与模型配置都在本机已有 Agent2API 中完成，本渠道不维护独立账号池。 在
                Agent2API 完成账号登录后，模型目录会自动出现在「模型」页。
              </p>
              <div className={styles.toolbar} style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="c2a-btn"
                  disabled={busy === "connection-test"}
                  onClick={() => void testConnection()}
                >
                  {busy === "connection-test" ? "测试中…" : "测试连接"}
                </button>
                <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => void load()}>
                  刷新
                </button>
              </div>
              {connectionTest !== null ? (
                <div className={styles.loginBox} style={{ marginTop: 10 }}>
                  <div>
                    连接测试{" "}
                    <span className={connectionTest.ok ? styles.badgeOk : styles.badgeBad}>
                      {connectionTest.ok ? "连接成功" : "连接失败"}
                    </span>
                  </div>
                  <span className={styles.hint}>{connectionTest.message}</span>
                </div>
              ) : null}
            </section>
          ) : (
            <ParallelAccounts
              channel={ui}
              accounts={accounts}
              busy={busy}
              selectedId={selectedId}
              rotating={rotatingNow}
              onSelect={(id) =>
                void run(`select:${id}`, async () => {
                  const result = await api.selectAccount(id)
                  return result.selectedId ? "已将该账号设为当前（已停止轮换）" : "已更新当前账号"
                })
              }
              onLogin={() => setLoginOpen(true)}
              onCookie={ui.cookieLogin === true ? (account) => setCookieAccount(account) : undefined}
              onRefresh={(id) =>
                void run(`refresh:${id}`, async () => {
                  await api.refreshAccount(id)
                  return "已刷新账号"
                })
              }
              onTest={(id) =>
                void run(`test:${id}`, async () => {
                  const result = await api.testAccount(id)
                  return result.ok
                    ? `探活通过（${result.latencyMs ?? 0}ms）${result.reply ? `：${String(result.reply)}` : ""}`
                    : "探活失败"
                })
              }
              onCheckin={(id) =>
                void run(`checkin:${id}`, async () => {
                  const result = await api.checkinAccount(id)
                  return String(result.message ?? "签到操作完成")
                })
              }
              onCheckinAll={() =>
                void run("checkin-all", async () => {
                  const { results } = await api.checkinAll()
                  const done = results.filter((item) => item?.state === "done").length
                  const rest = results.length - done
                  return `全部签到完成：成功 ${done} 个${rest > 0 ? `，未完成 ${rest} 个` : ""}`
                })
              }
              onToggle={(id, enabled) =>
                void run(`toggle:${id}`, async () => {
                  await api.updateAccount(id, { enabled })
                  return enabled ? "账号已启用" : "账号已停用"
                })
              }
              onClearRestriction={(id) =>
                void run(`clear-restriction:${id}`, async () => {
                  await api.updateAccount(id, { clearRestriction: true })
                  return "已解除本地受限标记"
                })
              }
              onRemove={(id) =>
                void run(`remove:${id}`, async () => {
                  await api.removeAccount(id)
                  return "账号已删除"
                })
              }
              onRename={(id, name) =>
                void run(`rename:${id}`, async () => {
                  await api.updateAccount(id, { name })
                  return "账号已改名"
                })
              }
              onExport={() => void run("export", async () => void (await doExport()))}
              onImportFile={(file, mode) =>
                void run("import-file", async () => {
                  const text = await file.text()
                  const bundle = JSON.parse(text)
                  const result = await api.importBundle(bundle, mode)
                  return `备份导入完成：导入 ${Number(result.imported ?? 0)} 个，跳过 ${Number(result.skipped ?? 0)} 个`
                })
              }
            />
          ))}

        {tab === "models" && (
          <ParallelModels
            channel={ui}
            models={models}
            endpoint={endpoint}
            busy={busy}
            onRefresh={() =>
              void run("refresh-models", async () => {
                await api.refreshModels()
                return "模型目录已刷新"
              })
            }
            onToggle={(slug, hidden) =>
              void run(`model:${slug}`, async () => {
                await api.setVisibility(slug, hidden)
                return hidden ? `${slug} 已从 /v1/models 隐藏` : `${slug} 已恢复下发`
              })
            }
            onCopy={(text) => void copy(text)}
          />
        )}

        {tab === "checkin" && ui.checkin && (
          <ParallelCheckin
            channel={ui}
            accounts={accounts}
            busy={busy}
            autoCheckin={form.autoCheckin === true}
            onToggleAutoCheckin={(value) => void toggleAutoCheckin(value)}
            checkinHour={Number.isFinite(Number(form.checkinHour)) ? Number(form.checkinHour) : 9}
            onCheckin={(id) =>
              void run(`checkin:${id}`, async () => {
                const result = await api.checkinAccount(id)
                return String(result.message ?? "签到操作完成")
              })
            }
            onCheckinAll={() =>
              void run("checkin-all", async () => {
                const { results } = await api.checkinAll()
                const done = results.filter((item) => item?.state === "done").length
                const rest = results.length - done
                return `全部签到完成：成功 ${done} 个${rest > 0 ? `，未完成 ${rest} 个` : ""}`
              })
            }
          />
        )}

        {tab === "settings" && (
          <div className={styles.grid}>
            <section className={styles.card}>
              <h2 className={styles.cardTitle}>设置</h2>
              {!ui.settings || ui.settings.length === 0 ? (
                <p className={styles.hint}>当前渠道没有可配置项。</p>
              ) : (
                <>
                  {ui.settings.includes("rotate") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.rotate === true}
                        onChange={(event) => patchDraft({ rotate: event.target.checked })}
                      />
                      多账号轮换
                    </label>
                  ) : null}
                  {ui.settings.includes("autoCheckin") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.autoCheckin === true}
                        onChange={(event) => patchDraft({ autoCheckin: event.target.checked })}
                      />
                      每日自动签到
                    </label>
                  ) : null}
                  {ui.settings.includes("checkinHour") ? (
                    <label className={styles.field}>
                      签到时刻（0–23 时）
                      <input
                        type="number"
                        min={0}
                        max={23}
                        value={Number.isFinite(Number(form.checkinHour)) ? Number(form.checkinHour) : 9}
                        onChange={(event) => patchDraft({ checkinHour: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("strategy") ? (
                    <label className={styles.field}>
                      轮换策略
                      <select
                        value={String(form.strategy ?? "round-robin")}
                        onChange={(event) => patchDraft({ strategy: event.target.value })}
                      >
                        <option value="round-robin">顺序轮换</option>
                        <option value="balance">余额优先</option>
                        <option value="expiry">到期优先</option>
                      </select>
                    </label>
                  ) : null}
                  {ui.settings.includes("userDataDir") ? (
                    <label className={styles.field}>
                      夸克浏览器数据目录（留空使用默认 `%LOCALAPPDATA%\Quark\User Data`）
                      <input
                        type="text"
                        value={String(form.userDataDir ?? "")}
                        placeholder="%LOCALAPPDATA%\\Quark\\User Data"
                        onChange={(event) => patchDraft({ userDataDir: event.target.value })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("keepaliveEnabled") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.keepaliveEnabled === true}
                        onChange={(event) => patchDraft({ keepaliveEnabled: event.target.checked })}
                      />
                      云电脑实例保活（刷新活动信号 + 换票 +
                      关机自动拉起；默认关闭，仅维持在线时长/积分时开启，高频调用可能触发上游风控）
                    </label>
                  ) : null}
                  {ui.settings.includes("keepaliveRefreshSec") ? (
                    <label className={styles.field}>
                      保活间隔（秒，120–{ui.slug === "freecode" ? 86400 : 7200}）
                      <input
                        type="number"
                        min={120}
                        max={ui.slug === "freecode" ? 86400 : 7200}
                        value={
                          Number.isFinite(Number(form.keepaliveRefreshSec))
                            ? Number(form.keepaliveRefreshSec)
                            : ui.slug === "freecode"
                              ? 21600
                              : 1800
                        }
                        onChange={(event) => patchDraft({ keepaliveRefreshSec: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("capyToolsMode") ? (
                    <>
                      <label className={styles.field}>
                        Capy 工具桥接模式
                        <select
                          value={String(form.toolsMode ?? "envelope")}
                          onChange={(event) => patchDraft({ toolsMode: event.target.value })}
                        >
                          <option value="envelope">envelope（提示词级 JSON envelope，默认）</option>
                          <option value="native">native（原生 tool_use，推荐用于客户端工具调用）</option>
                        </select>
                      </label>
                    </>
                  ) : null}
                  {ui.settings.includes("capyRealtimeEnabled") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.realtimeEnabled !== false}
                        onChange={(event) => patchDraft({ realtimeEnabled: event.target.checked })}
                      />
                      realtime 早期流式（WebSocket 实时增量；失败自动回退公开 SSE / 轮询，默认开启）
                    </label>
                  ) : null}
                  {ui.settings.includes("capyAllowBash") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.allowBash === true}
                        onChange={(event) => patchDraft({ allowBash: event.target.checked })}
                      />
                      允许 Capy agent 通过设备隧道在本机执行 bash（本地工具；默认关闭，仅可信环境开启）
                    </label>
                  ) : null}
                  {ui.settings.includes("capyBashTimeoutSeconds") ? (
                    <label className={styles.field}>
                      bash 单条命令超时（秒，1–600）
                      <input
                        type="number"
                        min={1}
                        max={600}
                        value={Number.isFinite(Number(form.bashTimeoutSeconds)) ? Number(form.bashTimeoutSeconds) : 120}
                        onChange={(event) => patchDraft({ bashTimeoutSeconds: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("capyTurnBehavior") ? (
                    <>
                      <label className={styles.field}>
                        暖会话续轮发送通道（send_via）
                        <select
                          value={String(form.sendVia ?? "app")}
                          onChange={(event) => patchDraft({ sendVia: event.target.value })}
                        >
                          <option value="app">app（业务 API 发送，默认）</option>
                          <option value="auto">auto（优先公开 API，被拒时回退 app）</option>
                          <option value="public">public（仅公开 API）</option>
                        </select>
                      </label>
                      <label className={styles.field}>
                        system 提示词变化处理（system_change_action）
                        <select
                          value={String(form.systemChangeAction ?? "rebuild")}
                          onChange={(event) => patchDraft({ systemChangeAction: event.target.value })}
                        >
                          <option value="rebuild">rebuild（新开 jam，默认）</option>
                          <option value="append">append（把新 system 追加到旧 jam）</option>
                          <option value="ignore">ignore（沿用旧 jam 忽略变化）</option>
                        </select>
                      </label>
                    </>
                  ) : null}
                  {ui.settings.includes("capyStall") ? (
                    <>
                      <label className={styles.field}>
                        首 token / 失速超时（秒，5–600）
                        <input
                          type="number"
                          min={5}
                          max={600}
                          value={
                            Number.isFinite(Number(form.firstTokenTimeoutSeconds))
                              ? Number(form.firstTokenTimeoutSeconds)
                              : 45
                          }
                          onChange={(event) => patchDraft({ firstTokenTimeoutSeconds: Number(event.target.value) })}
                        />
                      </label>
                      <label className={styles.field}>
                        连续无新事件轮询上限（3–500）
                        <input
                          type="number"
                          min={3}
                          max={500}
                          value={Number.isFinite(Number(form.pollStallLimit)) ? Number(form.pollStallLimit) : 24}
                          onChange={(event) => patchDraft({ pollStallLimit: Number(event.target.value) })}
                        />
                      </label>
                    </>
                  ) : null}
                  {ui.settings.includes("capyCompact") ? (
                    <>
                      <label className={styles.field}>
                        compact 告警阈值（token，0 关闭）
                        <input
                          type="number"
                          min={0}
                          value={
                            Number.isFinite(Number(form.compactWarnTokens)) ? Number(form.compactWarnTokens) : 300000
                          }
                          onChange={(event) => patchDraft({ compactWarnTokens: Number(event.target.value) })}
                        />
                      </label>
                      <label className={styles.field}>
                        compact 自动轮转阈值（token，0 关闭）
                        <input
                          type="number"
                          min={0}
                          value={
                            Number.isFinite(Number(form.compactRotateTokens)) ? Number(form.compactRotateTokens) : 0
                          }
                          onChange={(event) => patchDraft({ compactRotateTokens: Number(event.target.value) })}
                        />
                      </label>
                    </>
                  ) : null}
                  {ui.settings.includes("capyPrewarm") ? (
                    <>
                      <label className={styles.field}>
                        预热空白 jam 数量（0–32，0 关闭）
                        <input
                          type="number"
                          min={0}
                          max={32}
                          value={Number.isFinite(Number(form.prewarmJams)) ? Number(form.prewarmJams) : 0}
                          onChange={(event) => patchDraft({ prewarmJams: Number(event.target.value) })}
                        />
                      </label>
                      <label className={styles.field}>
                        预热模型（留空使用请求模型）
                        <input
                          type="text"
                          value={String(form.prewarmModel ?? "")}
                          placeholder="例如 deepseek/deepseek-v4.1-flash-ads"
                          onChange={(event) => patchDraft({ prewarmModel: event.target.value })}
                        />
                      </label>
                    </>
                  ) : null}
                  {ui.settings.includes("capySession") ? (
                    <>
                      <label className={styles.switchRow}>
                        <input
                          type="checkbox"
                          checked={form.sessionPersistEnabled !== false}
                          onChange={(event) => patchDraft({ sessionPersistEnabled: event.target.checked })}
                        />
                        暖会话持久化到 sessions.json（重启后仍可复用 jam，默认开启）
                      </label>
                      <label className={styles.field}>
                        同一轮最大账号切换次数（max_rotate，1–20）
                        <input
                          type="number"
                          min={1}
                          max={20}
                          value={Number.isFinite(Number(form.maxRotate)) ? Number(form.maxRotate) : 3}
                          onChange={(event) => patchDraft({ maxRotate: Number(event.target.value) })}
                        />
                      </label>
                      <label className={styles.field}>
                        terminalOnly 模型前缀（逗号分隔；仅流式下发终态 message_user）
                        <input
                          type="text"
                          value={
                            Array.isArray(form.terminalOnlyModels)
                              ? form.terminalOnlyModels.join(", ")
                              : String(form.terminalOnlyModels ?? "deepseek/")
                          }
                          placeholder="deepseek/"
                          onChange={(event) =>
                            patchDraft({
                              terminalOnlyModels: event.target.value
                                .split(/[,\n]/)
                                .map((item) => item.trim())
                                .filter((item) => item !== ""),
                            })
                          }
                        />
                      </label>
                    </>
                  ) : null}
                  {ui.settings.includes("dshIdentityRewrite") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.dshIdentityRewrite !== false}
                        onChange={(event) => patchDraft({ dshIdentityRewrite: event.target.checked })}
                      />
                      替换 DSH 身份提示词并补充 Codar 运行时身份（默认开启）
                    </label>
                  ) : null}
                  {ui.settings.includes("identityFirstLineFill") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.identityFirstLineFill !== false}
                        onChange={(event) => patchDraft({ identityFirstLineFill: event.target.checked })}
                      />
                      系统/开发者提示词首行随机字母填充（默认开启）
                    </label>
                  ) : null}
                  {ui.settings.includes("restrictedRequestBlock") ? (
                    <>
                      <label className={styles.switchRow}>
                        <input
                          type="checkbox"
                          checked={form.restrictedRequestBlock === true}
                          onChange={(event) => patchDraft({ restrictedRequestBlock: event.target.checked })}
                        />
                        403 账号受限时拉黑相同请求内容（默认关闭；开启后不再发给其他账号）
                      </label>
                      <div className={styles.toolbar} style={{ marginBottom: 0 }}>
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          disabled={busy === "clear-blocklist"}
                          onClick={() =>
                            void run("clear-blocklist", async () => {
                              const result = await api.clearRequestBlocklist()
                              return `已清空 ${result.cleared ?? 0} 条受限请求黑名单`
                            })
                          }
                        >
                          {busy === "clear-blocklist" ? "清空中…" : "清空受限请求黑名单"}
                        </button>
                      </div>
                    </>
                  ) : null}
                  {ui.sessionBinding === true ? (
                    <>
                      <p className={styles.hint}>
                        会话-账号强制绑定：每个会话首次请求时按轮换/指定规则分配账号并写入绑定表，后续同一会话固定使用该账号；若同一会话尝试使用其它账号（含绑定账号不可用），立即返回
                        409 且不会向上游发送任何消息。新会话仍按轮换顺序分配到下一个账号。
                      </p>
                      <div className={styles.toolbar} style={{ marginBottom: 0 }}>
                        <button
                          type="button"
                          className="c2a-btn c2a-btn--ghost"
                          disabled={busy === "clear-session-bindings"}
                          onClick={() =>
                            void run("clear-session-bindings", async () => {
                              const result = await api.clearSessionBindings()
                              return `已清空 ${result.cleared ?? 0} 条会话绑定`
                            })
                          }
                        >
                          {busy === "clear-session-bindings" ? "清空中…" : "清空会话绑定"}
                        </button>
                      </div>
                    </>
                  ) : null}
                  {ui.settings.includes("autoRelogin") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.autoRelogin === true}
                        onChange={(event) => patchDraft({ autoRelogin: event.target.checked })}
                      />
                      会话失效自动重登（需登录时勾选「记住密码」）
                    </label>
                  ) : null}
                  {ui.settings.includes("gatewayRelayKey") ? (
                    <label className={styles.field}>
                      网关 Relay Key（留空使用官方内置值）
                      <input
                        type="password"
                        value={String(form.gatewayRelayKey ?? "")}
                        autoComplete="new-password"
                        placeholder="可选：自定义 new-api 网关 key"
                        onChange={(event) => patchDraft({ gatewayRelayKey: event.target.value })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("autoRefreshMinutes") ? (
                    <label className={styles.field}>
                      自动刷新额度与模型间隔（分钟，0 = 关闭）
                      <input
                        type="number"
                        min={0}
                        max={1440}
                        value={Number.isFinite(Number(form.autoRefreshMinutes)) ? Number(form.autoRefreshMinutes) : 0}
                        onChange={(event) => patchDraft({ autoRefreshMinutes: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("requestTimeoutSeconds") ? (
                    <label className={styles.field}>
                      单次请求超时（秒）
                      <input
                        type="number"
                        min={30}
                        max={600}
                        value={
                          Number.isFinite(Number(form.requestTimeoutSeconds)) ? Number(form.requestTimeoutSeconds) : 120
                        }
                        onChange={(event) => patchDraft({ requestTimeoutSeconds: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("baseUrl") ? (
                    <label className={styles.field}>
                      Agent2API 地址
                      <input
                        type="text"
                        value={String(form.baseUrl ?? "")}
                        placeholder="http://127.0.0.1:3065"
                        onChange={(event) => {
                          setConnectionTest(null)
                          patchDraft({ baseUrl: event.target.value })
                        }}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("apiKey") ? (
                    <label className={styles.field}>
                      Agent2API API Key
                      <input
                        type="password"
                        value={String(form.apiKey ?? "")}
                        autoComplete="new-password"
                        placeholder="在 Agent2API 中创建的 API Key"
                        onChange={(event) => {
                          setConnectionTest(null)
                          patchDraft({ apiKey: event.target.value })
                        }}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("longPromptMode") ? (
                    <label className={styles.field}>
                      长文本模式（超过 16,000 字符时）
                      <select
                        value={String(form.longPromptMode ?? "chunk")}
                        onChange={(event) => patchDraft({ longPromptMode: event.target.value })}
                      >
                        <option value="chunk">chunk（按段落分片投喂，默认）</option>
                        <option value="truncate">truncate（保留头 55% + 尾 45%）</option>
                        <option value="reject">reject（直接返回 400）</option>
                      </select>
                    </label>
                  ) : null}
                  {ui.settings.includes("generationTimeoutSeconds") ? (
                    <label className={styles.field}>
                      单次生成超时（秒，60–1200）
                      <input
                        type="number"
                        min={60}
                        max={1200}
                        value={
                          Number.isFinite(Number(form.generationTimeoutSeconds))
                            ? Number(form.generationTimeoutSeconds)
                            : 420
                        }
                        onChange={(event) => patchDraft({ generationTimeoutSeconds: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("maxPromptChars") ? (
                    <label className={styles.field}>
                      单分片字符上限（1000–16000；同时作为长文本分片阈值）
                      <input
                        type="number"
                        min={1000}
                        max={16000}
                        value={Number.isFinite(Number(form.maxPromptChars)) ? Number(form.maxPromptChars) : 15500}
                        onChange={(event) => patchDraft({ maxPromptChars: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("maxPromptChunks") ? (
                    <label className={styles.field}>
                      最大分片数（1–48）
                      <input
                        type="number"
                        min={1}
                        max={48}
                        value={Number.isFinite(Number(form.maxPromptChunks)) ? Number(form.maxPromptChunks) : 24}
                        onChange={(event) => patchDraft({ maxPromptChunks: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("pluginsMode") ? (
                    <label className={styles.field}>
                      云端插件模式
                      <select
                        value={String(form.pluginsMode ?? "empty")}
                        onChange={(event) => patchDraft({ pluginsMode: event.target.value })}
                      >
                        <option value="empty">empty（禁用插件，默认，与参考实现一致）</option>
                        <option value="default">default（启用 chrome / debugging / react）</option>
                      </select>
                    </label>
                  ) : null}
                  {ui.settings.includes("useScratchProject") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.useScratchProject !== false}
                        onChange={(event) => patchDraft({ useScratchProject: event.target.checked })}
                      />
                      使用 scratch 临时项目（默认开启；上游拒绝时自动回退普通项目）
                    </label>
                  ) : null}
                  {ui.settings.includes("resetChatPerRequest") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.resetChatPerRequest !== false}
                        onChange={(event) => patchDraft({ resetChatPerRequest: event.target.checked })}
                      />
                      每次请求新建子对话（默认开启，避免上下文串话与忙碌冲突）
                    </label>
                  ) : null}
                  {ui.settings.includes("autoCleanStoragePercent") ? (
                    <label className={styles.field}>
                      存储自动清理阈值（百分比，0=关闭，50–99 常用）
                      <input
                        type="number"
                        min={0}
                        max={99}
                        value={
                          Number.isFinite(Number(form.autoCleanStoragePercent))
                            ? Number(form.autoCleanStoragePercent)
                            : 90
                        }
                        onChange={(event) => patchDraft({ autoCleanStoragePercent: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("maxAccountRetries") ? (
                    <label className={styles.field}>
                      失败切换账号次数（0–5）
                      <input
                        type="number"
                        min={0}
                        max={5}
                        value={Number.isFinite(Number(form.maxAccountRetries)) ? Number(form.maxAccountRetries) : 2}
                        onChange={(event) => patchDraft({ maxAccountRetries: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("queueWaitSeconds") ? (
                    <label className={styles.field}>
                      单账号排队等待超时（秒，10–600）
                      <input
                        type="number"
                        min={10}
                        max={600}
                        value={Number.isFinite(Number(form.queueWaitSeconds)) ? Number(form.queueWaitSeconds) : 120}
                        onChange={(event) => patchDraft({ queueWaitSeconds: Number(event.target.value) })}
                      />
                    </label>
                  ) : null}
                  {ui.settings.includes("serializePerAccount") ? (
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={form.serializePerAccount !== false}
                        onChange={(event) => patchDraft({ serializePerAccount: event.target.checked })}
                      />
                      同账号请求串行排队（默认开启）
                    </label>
                  ) : null}
                  {ui.settings.includes("modelAliases") ? (
                    <label className={styles.field}>
                      模型别名（每行一条 `别名=上游模型`，`*=free` 作为未知模型兜底）
                      <textarea
                        rows={4}
                        value={aliasText}
                        placeholder={"gpt-6.1-sol=free\n*=free"}
                        onChange={(event) => {
                          const value = event.target.value
                          setAliasText(value)
                          patchDraft({ modelAliases: textToAliases(value) })
                        }}
                      />
                    </label>
                  ) : null}
                  <div className={styles.toolbar} style={{ marginBottom: 0 }}>
                    <button
                      type="button"
                      className="c2a-btn"
                      disabled={busy === "settings" || draft === null}
                      onClick={() => void saveSettings()}
                    >
                      {busy === "settings" ? "保存中…" : "保存设置"}
                    </button>
                    {ui.bridge ? (
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        disabled={busy === "connection-test" || draft === null}
                        onClick={() => void testConnection()}
                      >
                        {busy === "connection-test" ? "测试中…" : "测试连接"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="c2a-btn c2a-btn--ghost"
                      disabled={draft === null}
                      onClick={() => setDraft(settings)}
                    >
                      还原
                    </button>
                  </div>
                  {connectionTest !== null ? (
                    <div className={styles.loginBox} style={{ marginTop: 10 }}>
                      <div>
                        连接测试{" "}
                        <span className={connectionTest.ok ? styles.badgeOk : styles.badgeBad}>
                          {connectionTest.ok ? "连接成功" : "连接失败"}
                        </span>
                      </div>
                      <span className={styles.hint}>{connectionTest.message}</span>
                    </div>
                  ) : null}
                  <p className={styles.hint}>
                    {ui.settingsHint ?? "保存后立即生效；账号池与模型目录仍可在对应分页单独刷新。"}
                  </p>
                </>
              )}
            </section>

            {ui.proxy === true ? (
              <section className={styles.card}>
                <h2 className={styles.cardTitle}>代理设置</h2>
                <div className={styles.statRow}>
                  <span>代理状态</span>
                  <strong>
                    {proxyForm.enabled
                      ? proxyConfigured
                        ? `已启用 · ${proxySummary}`
                        : "已启用但未填写地址"
                      : proxyConfigured
                        ? `未启用（已保存 ${proxySummary}）`
                        : "未启用（直连）"}
                  </strong>
                </div>
                <label className={styles.switchRow}>
                  <input
                    type="checkbox"
                    checked={proxyForm.enabled}
                    onChange={(event) => {
                      setProxyTest(null)
                      patchProxy({ enabled: event.target.checked })
                    }}
                  />
                  启用代理
                </label>
                <label className={styles.field}>
                  代理类型
                  <select
                    value={proxyForm.type}
                    onChange={(event) => {
                      setProxyTest(null)
                      patchProxy({ type: event.target.value })
                    }}
                  >
                    <option value="http">HTTP</option>
                    <option value="https">HTTPS</option>
                    <option value="socks5">SOCKS5</option>
                    <option value="socks5h">SOCKS5H（远端解析域名）</option>
                  </select>
                </label>
                <label className={styles.field}>
                  代理主机
                  <input
                    type="text"
                    value={proxyForm.host}
                    placeholder="127.0.0.1"
                    onChange={(event) => {
                      setProxyTest(null)
                      patchProxy({ host: event.target.value })
                    }}
                  />
                </label>
                <label className={styles.field}>
                  代理端口（1–65535）
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={proxyForm.port}
                    onChange={(event) => {
                      setProxyTest(null)
                      patchProxy({ port: Number(event.target.value) })
                    }}
                  />
                </label>
                <label className={styles.field}>
                  用户名（可选）
                  <input
                    type="text"
                    value={proxyForm.username}
                    autoComplete="off"
                    placeholder="留空表示无需认证"
                    onChange={(event) => {
                      setProxyTest(null)
                      patchProxy({ username: event.target.value })
                    }}
                  />
                </label>
                <label className={styles.field}>
                  密码（可选）
                  <input
                    type="password"
                    value={proxyForm.password}
                    autoComplete="new-password"
                    placeholder="留空表示无需密码"
                    onChange={(event) => {
                      setProxyTest(null)
                      patchProxy({ password: event.target.value })
                    }}
                  />
                </label>
                <div className={styles.toolbar} style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    className="c2a-btn"
                    disabled={busy === "settings" || draft === null}
                    onClick={() => void saveSettings()}
                  >
                    {busy === "settings" ? "保存中…" : "保存代理设置"}
                  </button>
                  <button
                    type="button"
                    className="c2a-btn c2a-btn--ghost"
                    disabled={busy === "proxy-test"}
                    onClick={() => void testProxy()}
                  >
                    {busy === "proxy-test" ? "测试中…" : "测试连接"}
                  </button>
                  <button
                    type="button"
                    className="c2a-btn c2a-btn--ghost"
                    disabled={draft === null}
                    onClick={() => {
                      setDraft(settings)
                      setProxyTest(null)
                    }}
                  >
                    还原
                  </button>
                </div>
                {proxyTest !== null ? (
                  <div className={styles.loginBox} style={{ marginTop: 10 }}>
                    <div>
                      测试结果{" "}
                      <span className={proxyTest.ok ? styles.badgeOk : styles.badgeBad}>
                        {proxyTest.ok ? "连接成功" : "连接失败"}
                      </span>
                    </div>
                    <span className={styles.hint}>{proxyTest.message}</span>
                  </div>
                ) : null}
                <p className={styles.hint}>
                  代理用于 KroWork 国际版的服务端请求（模型目录、对话、余额、OAuth 换取令牌与公钥校验），
                  并持久化到渠道状态；授权浏览器窗口也会使用该代理。修改后建议先「测试连接」再「保存代理设置」。
                </p>
              </section>
            ) : null}
          </div>
        )}
      </div>

      <ParallelCookieModal
        open={cookieAccount !== null}
        channel={ui}
        account={cookieAccount}
        onClose={() => setCookieAccount(null)}
        onDone={(message) => {
          setCookieAccount(null)
          setNotice(message)
          void load()
        }}
      />

      <ParallelLogin
        open={loginOpen}
        channel={ui}
        onClose={() => setLoginOpen(false)}
        onDone={() => {
          setLoginOpen(false)
          setNotice("登录 / 导入成功")
          void load()
        }}
        onUpdated={() => {
          setNotice("已保存账号")
          void load()
        }}
      />
    </div>
  )
}

export default function ParallelPanelPage({ channel }: { channel: string }) {
  return <ParallelPanel channel={channel} />
}
