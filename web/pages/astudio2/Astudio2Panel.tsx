/** astudio 平行渠道：账户（自动签到、账号池、积分）与模型（接入信息）双页。 */
import { useCallback, useEffect, useState } from "react"

import {
  benefitsSummary,
  checkinAll,
  checkinOne,
  endpointInfo,
  exportBackup,
  geetest as fetchGeetest,
  getSettings,
  importAccount,
  importBackup,
  importFile,
  listAccounts,
  putSettings,
  refreshCredential,
  refreshModels,
  refreshStatus,
  removeAccount,
  sendSms,
  systemInfo,
  verifySms,
  type AstudioAccount,
  type AstudioEndpoint,
  type AstudioSettings,
  type CheckinResult,
} from "../../api/astudio2"
import { solveGeetest } from "../../lib/geetest"
import { copyText } from "../../utils/clipboard"
import QrLoginTab from "./QrLoginTab"
import styles from "./index.module.less"

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

type Tab = "account" | "models"

/** 可嵌入面板：顶层导航页与渠道管理 rail 注入共用。 */
export default function Astudio2Panel() {
  const [tab, setTab] = useState<Tab>("account")
  const [accounts, setAccounts] = useState<AstudioAccount[]>([])
  const [settings, setSettings] = useState<AstudioSettings | null>(null)
  const [status, setStatus] = useState<any>(null)
  const [benefits, setBenefits] = useState<any>(null)
  const [system, setSystem] = useState<any>(null)
  const [endpoint, setEndpoint] = useState<AstudioEndpoint | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState("")
  const [addOpen, setAddOpen] = useState(false)
  const [copied, setCopied] = useState("")

  const load = useCallback(async () => {
    try {
      const [a, s, b, sys, ep] = await Promise.all([
        listAccounts(),
        getSettings(),
        benefitsSummary(),
        systemInfo(),
        endpointInfo(),
      ])
      setAccounts(a.accounts ?? [])
      setSettings(s.settings)
      setStatus(s.status)
      setBenefits(b)
      setSystem(sys)
      setEndpoint(ep)
      setError("")
    } catch (e) {
      setError(errText(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key)
    setError("")
    try {
      await fn()
      await load()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy("")
    }
  }

  const updateSetting = async (patch: Partial<AstudioSettings>) => {
    setBusy("settings")
    setError("")
    try {
      const out = await putSettings(patch)
      setSettings(out.settings)
      const s = await getSettings()
      setStatus(s.status)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy("")
    }
  }

  /** 导出 astudio2 账号整包（含明文凭据），落盘为 JSON 文件。 */
  const doExport = async () => {
    setBusy("backup-export")
    setError("")
    try {
      const bundle = await exportBackup()
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "")
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = `astudio2-accounts-${stamp}.json`
      link.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy("")
    }
  }

  /** 导入 astudio2 账号整包；默认合并（同 accountId 跳过），可切整体替换。 */
  const doImport = async (file: File) => {
    setBusy("backup-import")
    setError("")
    try {
      const text = await file.text()
      const parsed: unknown = JSON.parse(text)
      // 允许直接喂「上游备份文件」里的 astudio2 子结构，省去手工裁剪。
      const payload =
        typeof parsed === "object" && parsed !== null && "astudio2" in parsed
          ? (parsed as { astudio2: unknown }).astudio2
          : parsed
      const mode = window.confirm("点击「确定」= 合并（已存在的账号跳过）；点击「取消」= 整体替换（清空后恢复）")
        ? "merge"
        : "replace"
      const result = await importBackup(payload, mode)
      await load()
      const skipped = result.accountsSkipped.length
      setError(
        `导入完成：新增 ${result.accountsImported} 个账号、${result.credentialsImported} 条凭据` +
          (skipped > 0 ? `，跳过 ${skipped} 个已存在` : "") +
          (result.warnings.length > 0 ? `；${result.warnings.join("；")}` : ""),
      )
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy("")
    }
  }

  /** 立即刷新模型目录：成功后重载接入信息；部分账号失败时展示汇总错误。 */
  const doRefreshModels = async () => {
    setBusy("refresh-models")
    setError("")
    try {
      const result = await refreshModels()
      await load()
      if (result.error) setError(`模型目录已刷新，但部分账号失败：${result.error}`)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy("")
    }
  }

  const doCheckinOne = async (id: string) => {
    setBusy("checkin-" + id)
    setError("")
    try {
      const result: CheckinResult = await checkinOne(id)
      if (result.error) setError(`${result.name}：${result.error}`)
      await load()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy("")
    }
  }

  return (
    <div className={styles.panel} id="c2a-astudio2-panel">
      <div className={styles.page}>
        <div className={styles.pageHead}>
          <div>
            <h1 className="c2a-page-title">AStudio 渠道</h1>
            <p className="c2a-page-sub">
              平行渠道 <code>astudio2/&lt;模型&gt;</code> · {accounts.length} 个账号 · 可用模型 {system?.models ?? 0} 个
              {status?.doneToday ? " · 今日已签到" : " · 今日未签到"}
            </p>
          </div>
          <div className="c2a-page-actions">
            <button type="button" className="c2a-btn" onClick={() => void load()} disabled={busy !== ""}>
              {busy === "refresh" ? "刷新中…" : "刷新"}
            </button>
            <button type="button" className="c2a-btn c2a-btn--primary" onClick={() => setAddOpen(true)}>
              添加账号
            </button>
          </div>
        </div>

        {error ? <div className={styles.errorBar}>{error}</div> : null}

        <div className={styles.tabs} role="tablist" aria-label="账户与模型">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "account"}
            className={tab === "account" ? styles.on : ""}
            onClick={() => setTab("account")}
          >
            账户
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "models"}
            className={tab === "models" ? styles.on : ""}
            onClick={() => setTab("models")}
          >
            模型
          </button>
        </div>

        {tab === "models" ? (
          <ModelsTab
            endpoint={endpoint}
            copied={copied}
            refreshing={busy === "refresh-models"}
            onRefresh={() => void doRefreshModels()}
            onCopy={async (label, value) => {
              try {
                await copyText(value)
                setCopied(label)
                window.setTimeout(() => setCopied(""), 1600)
              } catch {
                setError("复制失败，请手动选中文本复制")
              }
            }}
          />
        ) : (
          <>
            <div className={styles.grid}>
              <div className={styles.card}>
                <h2 className={styles.cardTitle}>自动签到</h2>
                {settings ? (
                  <>
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={settings.autoCheckin}
                        disabled={busy === "settings"}
                        onChange={(e) => void updateSetting({ autoCheckin: e.target.checked })}
                      />
                      <span>启用每日自动签到</span>
                    </label>
                    <label className={styles.field}>
                      <span>开始时间（整点）</span>
                      <input
                        type="number"
                        min={0}
                        max={23}
                        value={settings.checkinHour}
                        onChange={(e) => void updateSetting({ checkinHour: Number(e.target.value) })}
                        disabled={busy === "settings"}
                      />
                    </label>
                    <div className={styles.subTitle}>签到附带任务</div>
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={settings.checkinCompletePopups}
                        disabled={busy === "settings"}
                        onChange={(e) => void updateSetting({ checkinCompletePopups: e.target.checked })}
                      />
                      <span>完成每日弹窗</span>
                    </label>
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={settings.checkinClaimDownload}
                        disabled={busy === "settings"}
                        onChange={(e) => void updateSetting({ checkinClaimDownload: e.target.checked })}
                      />
                      <span>领取下载奖励</span>
                    </label>
                    <label className={styles.switchRow}>
                      <input
                        type="checkbox"
                        checked={settings.checkinClaimBeta}
                        disabled={busy === "settings"}
                        onChange={(e) => void updateSetting({ checkinClaimBeta: e.target.checked })}
                      />
                      <span>领取 Beta 资格</span>
                    </label>
                    <label className={styles.field}>
                      <span>保活间隔（分钟，0=关闭）</span>
                      <input
                        type="number"
                        min={0}
                        max={1440}
                        value={settings.keepaliveMinutes}
                        onChange={(e) => void updateSetting({ keepaliveMinutes: Number(e.target.value) })}
                        disabled={busy === "settings"}
                      />
                    </label>
                    <div className={styles.hint}>
                      调度器每分钟检查一次；到达设定小时后对所有启用账号各签到一次，每账号每天最多一次。
                      {status?.lastRunDay ? ` 最近执行：${status.lastRunDay}` : ""}
                    </div>
                  </>
                ) : (
                  <div className={styles.hint}>设置加载中…</div>
                )}
              </div>

              <div className={styles.card}>
                <h2 className={styles.cardTitle}>积分概览</h2>
                <div className={styles.statRow}>
                  <span>账号</span>
                  <strong>
                    {benefits?.accounts ?? 0}（启用 {benefits?.enabledAccounts ?? 0}）
                  </strong>
                </div>
                <div className={styles.statRow}>
                  <span>通用积分</span>
                  <strong>{benefits?.generalPoints ?? 0}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>星钻积分</span>
                  <strong>{benefits?.sparkPoints ?? 0}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>待完成弹窗</span>
                  <strong>{benefits?.pendingPopups ?? 0}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>有效会员</span>
                  <strong>{benefits?.activePlans ?? 0}</strong>
                </div>
                <button
                  type="button"
                  className="c2a-btn c2a-btn--primary"
                  style={{ marginTop: 12 }}
                  onClick={() => void run("checkin-all", checkinAll)}
                  disabled={busy !== ""}
                >
                  {busy === "checkin-all" ? "签到中…" : "立即签到全部账号"}
                </button>
              </div>
            </div>

            <div className={styles.tableCard}>
              <div className={styles.tableHead}>
                <h2 className={styles.cardTitle}>账号池</h2>
                <span className={styles.hint}>
                  模型调用需 <code>astudio2/</code> 前缀
                </span>
                <button
                  type="button"
                  className="c2a-btn c2a-btn--ghost"
                  disabled={busy !== ""}
                  onClick={() => void doExport()}
                >
                  {busy === "backup-export" ? "导出中…" : "导出"}
                </button>
                <label className="c2a-btn c2a-btn--ghost" style={{ cursor: "pointer" }}>
                  {busy === "backup-import" ? "导入中…" : "导入"}
                  <input
                    type="file"
                    accept=".json,application/json"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      e.target.value = ""
                      if (file) void doImport(file)
                    }}
                  />
                </label>
              </div>
              {accounts.length === 0 ? (
                <div className={styles.empty}>还没有账号，点右上角「添加账号」用微信扫码、短信或 Cookie 导入。</div>
              ) : (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th>账号</th>
                      <th>积分 / 星钻</th>
                      <th>会员</th>
                      <th>会话</th>
                      <th>今日签到</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {accounts.map((a) => {
                      const c = status?.perAccount?.find((x: any) => x.id === a.id)
                      return (
                        <tr key={a.id}>
                          <td>{a.nickname || a.name}</td>
                          <td className={styles.mono}>{a.mobileMasked || a.accountId || "—"}</td>
                          <td>
                            {a.pointsBalance} / {a.sparkBalance}
                          </td>
                          <td>{a.planName || "—"}</td>
                          <td>
                            {a.sessionOk ? (
                              <span className={styles.ok}>正常</span>
                            ) : (
                              <span className={styles.warn}>失效</span>
                            )}
                          </td>
                          <td>
                            {c?.day === status?.day ? (
                              <span className={styles.ok}>
                                {c.result || "已签到"}
                                {c.delta ? ` (+${c.delta})` : ""}
                              </span>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>
                            <div className={styles.rowActions}>
                              <button
                                type="button"
                                className="c2a-btn c2a-btn--ghost"
                                disabled={busy !== ""}
                                onClick={() => void doCheckinOne(a.id)}
                              >
                                签到
                              </button>
                              <button
                                type="button"
                                className="c2a-btn c2a-btn--ghost"
                                disabled={busy !== ""}
                                onClick={() => void run("status-" + a.id, () => refreshStatus(a.id))}
                              >
                                查积分
                              </button>
                              <button
                                type="button"
                                className="c2a-btn c2a-btn--ghost"
                                disabled={busy !== ""}
                                onClick={() => void run("refresh-" + a.id, () => refreshCredential(a.id))}
                              >
                                刷新凭据
                              </button>
                              <button
                                type="button"
                                className="c2a-btn c2a-btn--ghost"
                                disabled={busy !== ""}
                                onClick={() => {
                                  if (confirm(`删除账号 ${a.nickname || a.name}？`))
                                    void run("del-" + a.id, () => removeAccount(a.id))
                                }}
                              >
                                删除
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </>
        )}
      </div>

      {addOpen ? (
        <AddAccountDialog
          onClose={() => setAddOpen(false)}
          onDone={() => {
            setAddOpen(false)
            void load()
          }}
        />
      ) : null}
    </div>
  )
}

/** 模型页：v1 接入地址、网关 Key 与本渠道可用模型清单。 */
function ModelsTab({
  endpoint,
  copied,
  onCopy,
  refreshing,
  onRefresh,
}: {
  endpoint: AstudioEndpoint | null
  copied: string
  onCopy: (label: string, value: string) => Promise<void>
  refreshing: boolean
  onRefresh: () => void
}) {
  if (endpoint === null) return <div className={styles.empty}>接入信息加载中…</div>
  const origin = typeof window === "undefined" ? "" : window.location.origin
  // 优先用后端枚举的局域网地址（宿主机本机打开窗口时 origin 是 127.0.0.1，局域网用不了）；
  // 没有枚举到（如纯回环环境）再回退到当前访问 origin。
  const lanUrls = (endpoint.baseUrls ?? []).filter((u) => u)
  const baseUrls = lanUrls.length > 0 ? lanUrls : [`${origin}${endpoint.baseUrl}`]
  const models = endpoint.models
  return (
    <>
      <div className={styles.grid}>
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>接入信息</h2>
          {baseUrls.map((url, i) => (
            <div className={styles.copyRow} key={url}>
              <div className={styles.copyText}>
                <span className={styles.copyLabel}>{baseUrls.length > 1 ? `Base URL ${i + 1}` : "Base URL"}</span>
                <code className={styles.mono}>{url}</code>
              </div>
              <button
                type="button"
                className="c2a-btn c2a-btn--ghost"
                onClick={() => void onCopy("base" + (baseUrls.length > 1 ? i : ""), url)}
              >
                {copied === "base" + (baseUrls.length > 1 ? i : "") ? "已复制" : "复制"}
              </button>
            </div>
          ))}
          <div className={styles.copyRow}>
            <div className={styles.copyText}>
              <span className={styles.copyLabel}>API Key</span>
              <code className={styles.mono}>
                {endpoint.apiKey === "" ? "（未生成，请到总览重置网关 Key）" : endpoint.apiKey}
              </code>
            </div>
            {endpoint.apiKey === "" ? null : (
              <button
                type="button"
                className="c2a-btn c2a-btn--ghost"
                onClick={() => void onCopy("key", endpoint.apiKey)}
              >
                {copied === "key" ? "已复制" : "复制"}
              </button>
            )}
          </div>
          <div className={styles.hint}>
            OpenAI 兼容客户端里填入上面两项即可；模型名必须带 <code>astudio2/</code> 前缀。
            <br />
            对话端点 <code>{endpoint.chatPath}</code> · 模型列表 <code>{endpoint.modelsPath}</code>
          </div>
        </div>

        <div className={styles.card}>
          <h2 className={styles.cardTitle}>渠道概览</h2>
          <div className={styles.statRow}>
            <span>可用模型</span>
            <strong>{models.length}</strong>
          </div>
          <div className={styles.statRow}>
            <span>对话端点</span>
            <strong className={styles.mono}>{endpoint.chatPath}</strong>
          </div>
          <div className={styles.statRow}>
            <span>模型端点</span>
            <strong className={styles.mono}>{endpoint.modelsPath}</strong>
          </div>
          <div className={styles.hint}>
            本渠道与上游其它渠道共用同一把网关 Key；用量会计入「调用方」页的 master 行。
          </div>
        </div>
      </div>

      <div className={styles.tableCard}>
        <div className={styles.tableHead}>
          <h2 className={styles.cardTitle}>可用模型</h2>
          <div className={styles.rowActions}>
            <span className={styles.hint}>共 {models.length} 个</span>
            <button
              type="button"
              className="c2a-btn"
              onClick={onRefresh}
              disabled={refreshing}
            >
              {refreshing ? "刷新中…" : "刷新模型目录"}
            </button>
          </div>
        </div>
        {models.length === 0 ? (
          <div className={styles.empty}>模型目录为空。请先添加可用账号，再点「刷新模型目录」。</div>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>模型名</th>
                <th>展示名</th>
                <th>上下文</th>
                <th>最大输出</th>
                <th>输入</th>
                <th>来源</th>
              </tr>
            </thead>
            <tbody>
              {models.map((m) => (
                <tr key={m.id}>
                  <td className={styles.mono}>{m.id}</td>
                  <td>{m.name}</td>
                  <td>{m.contextWindow > 0 ? m.contextWindow.toLocaleString("zh-CN") : "—"}</td>
                  <td>{m.maxOutputTokens > 0 ? m.maxOutputTokens.toLocaleString("zh-CN") : "—"}</td>
                  <td>{(m.inputModalities ?? []).join(" / ") || "—"}</td>
                  <td>{m.source || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  )
}

function AddAccountDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [tab, setTab] = useState<"qr" | "sms" | "cookie" | "file">("qr")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [mobile, setMobile] = useState("")
  const [code, setCode] = useState("")
  const [countdown, setCountdown] = useState(0)
  const [smsSent, setSmsSent] = useState(false)
  const [paste, setPaste] = useState({
    token: "",
    ssoSessionId: "",
    accountId: "",
    uid: "",
    mobile: "",
    modelBearerToken: "",
    name: "",
  })
  const [configToml, setConfigToml] = useState("")
  const [sessionJson, setSessionJson] = useState("")

  useEffect(() => {
    if (countdown <= 0) return
    const timer = window.setInterval(() => setCountdown((v) => Math.max(0, v - 1)), 1000)
    return () => window.clearInterval(timer)
  }, [countdown])

  const sendCode = async () => {
    if (!/^1[3-9]\d{9}$/u.test(mobile.trim())) return setError("请输入 11 位中国大陆手机号")
    setError("")
    setBusy(true)
    try {
      const cfg = await fetchGeetest()
      const solved = await solveGeetest(cfg.geetest)
      await sendSms({
        mobile: mobile.trim(),
        challenge: solved.geetest_challenge,
        validate: solved.geetest_validate,
        seccode: solved.geetest_seccode,
      })
      setSmsSent(true)
      setCountdown(60)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const verify = async () => {
    if (code.trim() === "") return setError("请填写短信验证码")
    setError("")
    setBusy(true)
    try {
      await verifySms(mobile.trim(), code.trim())
      onDone()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const submitPaste = async () => {
    setError("")
    setBusy(true)
    try {
      await importAccount(paste)
      onDone()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const submitFile = async () => {
    if (configToml === "" && sessionJson === "") return setError("至少选择一个会话文件")
    setError("")
    setBusy(true)
    try {
      await importFile({ configToml, sessionJson })
      onDone()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const readFile = async (file: File | undefined, setter: (v: string) => void) => {
    if (file) setter(await file.text())
  }

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true">
      <div className={styles.modal}>
        <div className={styles.modalHead}>
          <h2>添加 AStudio 账号</h2>
          <button type="button" className="c2a-btn c2a-icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className={styles.tabs}>
          <button className={tab === "qr" ? styles.on : ""} onClick={() => setTab("qr")}>
            微信扫码
          </button>
          <button className={tab === "sms" ? styles.on : ""} onClick={() => setTab("sms")}>
            短信登录
          </button>
          <button className={tab === "cookie" ? styles.on : ""} onClick={() => setTab("cookie")}>
            Cookie / Token
          </button>
          <button className={tab === "file" ? styles.on : ""} onClick={() => setTab("file")}>
            导入文件
          </button>
        </div>
        {error ? <div className={styles.errorBar}>{error}</div> : null}

        {tab === "qr" ? <QrLoginTab onDone={onDone} /> : null}

        {tab === "sms" ? (
          <div className={styles.form}>
            <label className={styles.field}>
              <span>手机号</span>
              <input value={mobile} onChange={(e) => setMobile(e.target.value)} placeholder="11 位中国大陆手机号" />
            </label>
            <div className={styles.row}>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="短信验证码"
                disabled={!smsSent}
              />
              <button
                type="button"
                className="c2a-btn"
                onClick={() => void sendCode()}
                disabled={busy || countdown > 0}
              >
                {countdown > 0 ? `${countdown}s 后重发` : "发送验证码"}
              </button>
            </div>
            <div className={styles.hint}>发送验证码需完成极验滑块（首次会加载安全验证脚本）。</div>
            <button
              type="button"
              className="c2a-btn c2a-btn--primary"
              onClick={() => void verify()}
              disabled={busy || !smsSent}
            >
              登录并添加
            </button>
          </div>
        ) : null}

        {tab === "cookie" ? (
          <div className={styles.form}>
            <label className={styles.field}>
              <span>Token（Cookie 中的 token）</span>
              <input value={paste.token} onChange={(e) => setPaste({ ...paste, token: e.target.value })} />
            </label>
            <label className={styles.field}>
              <span>ssoSessionId</span>
              <input
                value={paste.ssoSessionId}
                onChange={(e) => setPaste({ ...paste, ssoSessionId: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span>accountId</span>
              <input value={paste.accountId} onChange={(e) => setPaste({ ...paste, accountId: e.target.value })} />
            </label>
            <label className={styles.field}>
              <span>uid（可空，导入时自动补齐）</span>
              <input value={paste.uid} onChange={(e) => setPaste({ ...paste, uid: e.target.value })} />
            </label>
            <label className={styles.field}>
              <span>modelBearerToken（可空）</span>
              <input
                value={paste.modelBearerToken}
                onChange={(e) => setPaste({ ...paste, modelBearerToken: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span>备注名（可空）</span>
              <input value={paste.name} onChange={(e) => setPaste({ ...paste, name: e.target.value })} />
            </label>
            <div className={styles.hint}>
              有 Cookie 时网关会自动换取 modelBearerToken；只填 Bearer 也能用作模型专用账号，但无法签到。
            </div>
            <button
              type="button"
              className="c2a-btn c2a-btn--primary"
              onClick={() => void submitPaste()}
              disabled={busy}
            >
              导入
            </button>
          </div>
        ) : null}

        {tab === "file" ? (
          <div className={styles.form}>
            <label className={styles.field}>
              <span>config.toml（模型 Bearer）</span>
              <input
                type="file"
                accept=".toml,.txt"
                onChange={(e) => void readFile(e.target.files?.[0], setConfigToml)}
              />
            </label>
            <label className={styles.field}>
              <span>astron-session.json（完整会话）</span>
              <input type="file" accept=".json" onChange={(e) => void readFile(e.target.files?.[0], setSessionJson)} />
            </label>
            <div className={styles.hint}>文件只在浏览器本地读取后提交给本服务，不会上传到第三方。</div>
            <button
              type="button"
              className="c2a-btn c2a-btn--primary"
              onClick={() => void submitFile()}
              disabled={busy}
            >
              导入
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
