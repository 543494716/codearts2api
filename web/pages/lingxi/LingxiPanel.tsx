/** 灵犀平行渠道：账号（签到、账号池、智点）、模型（目录、接入信息）与任务中心三页。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  autoAccountTasks,
  browserLoginCancel,
  browserLoginPoll,
  browserLoginStart,
  checkinAll,
  checkinOne,
  claimAccountTasks,
  endpointInfo,
  exportBackup,
  getSettings,
  getTasks,
  importAccounts,
  importBackup,
  listAccounts,
  listModels,
  putSettings,
  refreshAccount,
  refreshModels,
  removeAccount,
  runTasks,
  setModelVisibility,
  systemInfo,
  testAccount,
  updateAccount,
  type BrowserLoginState,
  type LingxiAccount,
  type LingxiEndpoint,
  type LingxiModel,
  type LingxiSettings,
  type LingxiSystem,
  type LingxiTaskBoard,
  type LingxiTaskRunResult,
} from "../../api/lingxi"
import styles from "./index.module.less"

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

type Tab = "account" | "models" | "tasks"

function fmtTime(value: number): string {
  if (!value) return "—"
  const d = new Date(value)
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

function fmtContext(tokens: number): string {
  if (!tokens) return "—"
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  return `${Math.round(tokens / 1000)}K`
}

export default function LingxiPanel() {
  const [tab, setTab] = useState<Tab>("account")
  const [accounts, setAccounts] = useState<LingxiAccount[]>([])
  const [settings, setSettings] = useState<LingxiSettings | null>(null)
  const [models, setModels] = useState<LingxiModel[]>([])
  const [hidden, setHidden] = useState<string[]>([])
  const [system, setSystem] = useState<LingxiSystem | null>(null)
  const [catalogError, setCatalogError] = useState("")
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState("")
  const [addOpen, setAddOpen] = useState(false)
  const [addTab, setAddTab] = useState<"paste" | "browser">("paste")
  const [browser, setBrowser] = useState<BrowserLoginState | null>(null)
  const [taskBoard, setTaskBoard] = useState<LingxiTaskBoard | null>(null)
  const [taskResult, setTaskResult] = useState<LingxiTaskRunResult | null>(null)
  const [endpoint, setEndpoint] = useState<LingxiEndpoint | null>(null)
  const [copied, setCopied] = useState("")
  const [paste, setPaste] = useState("")
  const [pasteName, setPasteName] = useState("")
  const [importMode, setImportMode] = useState<"merge" | "replace">("merge")
  const fileRef = useRef<HTMLInputElement | null>(null)

  const load = useCallback(async () => {
    try {
      const [a, s, m, sys] = await Promise.all([listAccounts(), getSettings(), listModels(), systemInfo()])
      setAccounts(a.accounts ?? [])
      setSettings(s)
      setModels(m.models ?? [])
      setHidden(m.hidden ?? [])
      setCatalogError(m.error ?? "")
      setSystem(sys)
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
    setNotice("")
    try {
      await fn()
      await load()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy("")
    }
  }

  const updateSetting = (patch: Partial<LingxiSettings>) =>
    run("settings", async () => {
      const next = await putSettings(patch)
      setSettings(next)
    })

  const doImport = () =>
    run("import", async () => {
      const out = await importAccounts(paste, pasteName)
      const parts = [`已导入 ${out.accounts?.length ?? 0} 个账号`]
      if (out.notice) parts.push(out.notice)
      if ((out.errors?.length ?? 0) > 0) parts.push(`${out.errors.length} 行失败：${out.errors.join("；")}`)
      setNotice(parts.join("；"))
      setPaste("")
      setPasteName("")
      setAddOpen(false)
    })

  /** 关闭导入弹窗：浏览器还开着就一起收掉，免得留下一个没人管的窗口。 */
  const closeAdd = () => {
    if (browser !== null && (browser.status === "waiting" || browser.status === "need_login")) {
      void browserLoginCancel().catch(() => undefined)
    }
    setBrowser(null)
    setAddOpen(false)
  }

  const doBrowserLogin = () =>
    run("browser", async () => {
      const out = await browserLoginStart()
      setBrowser(out)
      setNotice(out.hint)
    })

  const cancelBrowserLogin = () =>
    run("browser-cancel", async () => {
      await browserLoginCancel()
      setBrowser(null)
      setNotice("已关闭登录窗口")
    })

  // 等待用户在浏览器里登录：每 2 秒问后端一次是否抓到 wps_sid。
  useEffect(() => {
    if (browser === null || (browser.status !== "waiting" && browser.status !== "need_login")) return
    const timer = window.setInterval(() => {
      void browserLoginPoll()
        .then((out) => {
          if (out.status === "done") {
            setNotice(out.hint)
            setBrowser(null)
            setAddOpen(false)
            void load()
            return
          }
          if (out.status === "waiting" || out.status === "need_login") {
            setBrowser(out)
            return
          }
          setError(out.hint)
          setBrowser(null)
        })
        .catch((e) => {
          setError(errText(e))
          setBrowser(null)
        })
    }, 2000)
    return () => window.clearInterval(timer)
  }, [browser, load])

  // 接入信息要后端枚举本机网卡，切到模型页签时才问，省一次首屏请求。
  useEffect(() => {
    if (tab !== "models") return
    void endpointInfo()
      .then(setEndpoint)
      .catch((e: unknown) => setError(errText(e)))
  }, [tab])

  const copyText = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(label)
      window.setTimeout(() => setCopied(""), 1200)
    } catch {
      setNotice("复制失败，请手动选中")
    }
  }

  // 局域网地址由后端枚举网卡给出；回环地址只对本机有效，所以优先展示局域网那几条。
  const lanUrls = (endpoint?.baseUrls ?? []).filter((url) => url !== "")
  const baseUrls =
    lanUrls.length > 0 ? lanUrls : [typeof window === "undefined" ? "/v1" : `${window.location.origin}/v1`]

  const loadTasks = useCallback(async () => {
    try {
      setTaskBoard(await getTasks())
    } catch (e) {
      setError(errText(e))
    }
  }, [])

  // 任务看板要逐个账号问上游，切到任务页签时才拉，别拖慢面板首屏。
  useEffect(() => {
    if (tab === "tasks") void loadTasks()
  }, [tab, loadTasks])

  const doTasksRun = (mode: "claim" | "auto") =>
    run("tasks-run", async () => {
      const out = await runTasks(mode)
      setTaskResult(out)
      setNotice(
        `${mode === "auto" ? "执行待办" : "领取"}完成：成功 ${out.done} 项，失败 ${out.failed} 项${
          out.claimedCredit > 0 ? `，共 +${out.claimedCredit} 智点` : ""
        }`,
      )
      setTaskBoard(await getTasks())
    })

  const doAccountTasks = (id: string, mode: "claim" | "auto") =>
    run(`tasks-${id}`, async () => {
      const out = mode === "auto" ? await autoAccountTasks(id) : await claimAccountTasks(id)
      const done = out.items.filter((item) => item.status === "done")
      const credit = done.reduce((sum, item) => sum + item.credit, 0)
      setNotice(
        `${out.name}：${done.length} 项成功${credit > 0 ? `，+${credit} 智点` : ""}${
          out.error !== "" ? `；${out.error}` : ""
        }`,
      )
      setTaskResult(null)
      setTaskBoard(await getTasks())
    })

  const doExport = () =>
    run("export", async () => {
      const bundle = await exportBackup()
      const stamp = new Date().toISOString().slice(0, 10)
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = `lingxi-accounts-${stamp}.json`
      link.click()
      URL.revokeObjectURL(url)
    })

  const doImportFile = async (file: File) => {
    await run("import-file", async () => {
      const text = await file.text()
      const parsed = JSON.parse(text) as unknown
      const out = await importBackup(parsed, importMode)
      setNotice(`已导入 ${out.imported} 个账号，跳过 ${out.skipped} 个`)
    })
  }

  const totalCredits = useMemo(
    () => accounts.reduce((sum, account) => sum + (account.creditsKnown ? account.credits : 0), 0),
    [accounts],
  )

  const readyCount = useMemo(() => accounts.filter((a) => a.enabled && a.credentials.sid).length, [accounts])

  return (
    <div className={styles.panel}>
      <div className={styles.page}>
        <header className={styles.pageHead}>
          <div>
            <h1>灵犀（WPS Lingxi）平行渠道</h1>
            <p>
              模型以 <code>lingxi/</code> 前缀暴露，独立账号池与每日签到，不经过上游网关。
            </p>
          </div>
        </header>

        {error !== "" && <div className={styles.errorBar}>{error}</div>}
        {notice !== "" && <div className={styles.noticeBar}>{notice}</div>}

        <nav className={styles.tabs}>
          <button type="button" className={tab === "account" ? "on" : ""} onClick={() => setTab("account")}>
            账号
          </button>
          <button type="button" className={tab === "models" ? "on" : ""} onClick={() => setTab("models")}>
            模型
          </button>
          <button type="button" className={tab === "tasks" ? "on" : ""} onClick={() => setTab("tasks")}>
            任务
          </button>
        </nav>

        {tab === "account" && (
          <>
            <div className={styles.grid}>
              <section className={styles.card}>
                <h2 className={styles.cardTitle}>概览</h2>
                <div className={styles.statRow}>
                  <span>可用账号</span>
                  <strong>
                    {readyCount} / {accounts.length}
                  </strong>
                </div>
                <div className={styles.statRow}>
                  <span>智点合计</span>
                  <strong>{totalCredits.toLocaleString()}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>模型目录</span>
                  <strong>{models.length} 个</strong>
                </div>
                <div className={styles.statRow}>
                  <span>目录更新</span>
                  <strong>{fmtTime(system?.catalogFetchedAt ?? 0)}</strong>
                </div>
                {catalogError !== "" && (
                  <p className={styles.hint}>
                    <span className={styles.warn}>目录拉取失败：</span>
                    {catalogError}
                  </p>
                )}
              </section>

              <section className={styles.card}>
                <h2 className={styles.cardTitle}>自动任务</h2>
                <label className={styles.switchRow}>
                  <input
                    type="checkbox"
                    checked={settings?.autoCheckin ?? false}
                    disabled={busy === "settings"}
                    onChange={(e) => void updateSetting({ autoCheckin: e.target.checked })}
                  />
                  每日自动签到
                </label>
                <label className={styles.field}>
                  签到时刻（0–23 时）
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={settings?.checkinHour ?? 9}
                    disabled={busy === "settings"}
                    onChange={(e) => void updateSetting({ checkinHour: Number(e.target.value) })}
                  />
                </label>
                <label className={styles.field}>
                  目录刷新间隔（分钟，0 关闭）
                  <input
                    type="number"
                    min={0}
                    value={settings?.catalogRefreshMinutes ?? 30}
                    disabled={busy === "settings"}
                    onChange={(e) => void updateSetting({ catalogRefreshMinutes: Number(e.target.value) })}
                  />
                </label>
                <label className={styles.field}>
                  账号保活间隔（分钟，0 关闭）
                  <input
                    type="number"
                    min={0}
                    value={settings?.keepaliveMinutes ?? 0}
                    disabled={busy === "settings"}
                    onChange={(e) => void updateSetting({ keepaliveMinutes: Number(e.target.value) })}
                  />
                </label>
                <label className={styles.switchRow}>
                  <input
                    type="checkbox"
                    checked={settings?.reportLifecycle ?? false}
                    disabled={busy === "settings"}
                    onChange={(e) => void updateSetting({ reportLifecycle: e.target.checked })}
                  />
                  上报 run 结算（会扣智点）
                </label>
                <label className={styles.switchRow}>
                  <input
                    type="checkbox"
                    checked={settings?.includeUsage ?? false}
                    disabled={busy === "settings"}
                    onChange={(e) => void updateSetting({ includeUsage: e.target.checked })}
                  />
                  流式末尾附带 usage
                </label>
                <p className={styles.hint}>
                  关闭「上报 run 结算」时上游不结算、不扣智点，但会导致 run 长期停留在进行中；
                  要与真实客户端一致请打开。
                </p>
              </section>
            </div>

            <section className={styles.tableCard}>
              <div className={styles.tableHead}>
                <h2 className={styles.cardTitle}>账号池</h2>
              </div>
              <div className={styles.toolbar}>
                <button type="button" onClick={() => setAddOpen(true)}>
                  添加账号
                </button>
                <button
                  type="button"
                  disabled={busy === "checkin-all"}
                  onClick={() => void run("checkin-all", () => checkinAll())}
                >
                  全部签到
                </button>
                <button type="button" disabled={busy === "export"} onClick={() => void doExport()}>
                  导出
                </button>
                <button type="button" disabled={busy === "import-file"} onClick={() => fileRef.current?.click()}>
                  导入备份
                </button>
                <select
                  value={importMode}
                  onChange={(e) => setImportMode(e.target.value === "replace" ? "replace" : "merge")}
                  title="导入备份时的模式"
                >
                  <option value="merge">合并</option>
                  <option value="replace">整体替换</option>
                </select>
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/json,.json"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    e.target.value = ""
                    if (file) void doImportFile(file)
                  }}
                />
              </div>

              {accounts.length === 0 ? (
                <div className={styles.empty}>还没有账号。点击「导入 wps_sid」粘贴灵犀 Cookie 或裸 sid。</div>
              ) : (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th>UID</th>
                      <th>状态</th>
                      <th>智点</th>
                      <th>最近签到</th>
                      <th>成功/失败</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {accounts.map((account) => (
                      <tr key={account.id}>
                        <td>
                          {account.name}
                          {!account.enabled && <span className={styles.badge}>已停用</span>}
                        </td>
                        <td className={styles.mono}>{account.uid}</td>
                        <td>
                          <span className={account.sessionOk ? styles.badgeOk : styles.badgeBad}>
                            {account.sessionOk ? account.statusNote || "就绪" : account.statusNote || "未验活"}
                          </span>
                          {account.lastError !== "" && (
                            <div className={styles.hint} title={account.lastError}>
                              {account.lastError.slice(0, 40)}
                            </div>
                          )}
                        </td>
                        <td>{account.creditsKnown ? account.credits.toLocaleString() : "—"}</td>
                        <td>
                          {account.lastCheckinDay === ""
                            ? "—"
                            : `${account.lastCheckinDay} ${account.lastCheckinResult === "ok" ? "✓" : "✗"}`}
                        </td>
                        <td>
                          <span className={styles.ok}>{account.successes}</span> /{" "}
                          <span className={styles.warn}>{account.failures}</span>
                        </td>
                        <td>
                          <div className={styles.rowActions}>
                            <button
                              type="button"
                              disabled={busy === `refresh-${account.id}`}
                              onClick={() => void run(`refresh-${account.id}`, () => refreshAccount(account.id))}
                            >
                              刷新
                            </button>
                            <button
                              type="button"
                              disabled={busy === `checkin-${account.id}`}
                              onClick={() => void run(`checkin-${account.id}`, () => checkinOne(account.id))}
                            >
                              签到
                            </button>
                            <button
                              type="button"
                              disabled={busy === `test-${account.id}`}
                              onClick={() =>
                                void run(`test-${account.id}`, async () => {
                                  const result = await testAccount(account.id, models[0]?.slug ?? "")
                                  setNotice(
                                    result.ok ? `探活成功（${result.latencyMs}ms）` : `探活失败：${result.message}`,
                                  )
                                })
                              }
                            >
                              探活
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void run(`toggle-${account.id}`, () =>
                                  updateAccount(account.id, { enabled: !account.enabled }),
                                )
                              }
                            >
                              {account.enabled ? "停用" : "启用"}
                            </button>
                            <button
                              type="button"
                              onClick={() => void run(`remove-${account.id}`, () => removeAccount(account.id))}
                            >
                              删除
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </>
        )}

        {tab === "models" && (
          <>
            <div className={styles.grid}>
              <section className={styles.card}>
                <h2 className={styles.cardTitle}>接入信息</h2>
                {baseUrls.map((url, i) => {
                  const label = baseUrls.length > 1 ? `Base URL ${i + 1}` : "Base URL"
                  return (
                    <div className={styles.copyRow} key={url}>
                      <div className={styles.copyText}>
                        <span className={styles.copyLabel}>{label}</span>
                        <code className={styles.mono}>{url}</code>
                      </div>
                      <button
                        type="button"
                        className="c2a-btn c2a-btn--ghost"
                        onClick={() => void copyText(`base${i}`, url)}
                      >
                        {copied === `base${i}` ? "已复制" : "复制"}
                      </button>
                    </div>
                  )
                })}
                <div className={styles.copyRow}>
                  <div className={styles.copyText}>
                    <span className={styles.copyLabel}>API Key</span>
                    <code className={styles.mono}>
                      {endpoint === null
                        ? "加载中…"
                        : endpoint.apiKey === ""
                          ? "（未生成，请到总览重置网关 Key）"
                          : endpoint.apiKey}
                    </code>
                  </div>
                  {endpoint === null || endpoint.apiKey === "" ? null : (
                    <button
                      type="button"
                      className="c2a-btn c2a-btn--ghost"
                      onClick={() => void copyText("key", endpoint.apiKey)}
                    >
                      {copied === "key" ? "已复制" : "复制"}
                    </button>
                  )}
                </div>
                <div className={styles.copyRow}>
                  <div className={styles.copyText}>
                    <span className={styles.copyLabel}>模型前缀</span>
                    <code className={styles.mono}>lingxi/&lt;模型名&gt;，例如 lingxi/deepseek-v4.1-flash</code>
                  </div>
                </div>
                <p className={styles.hint}>
                  上面是后端枚举出的局域网地址，供同网段其它设备填写；本机自己用 <code>127.0.0.1</code>{" "}
                  的同端口地址即可。 鉴权沿用网关 Key（与上游渠道同一把），模型列表{" "}
                  <code>{endpoint?.modelsPath ?? "/v1/models"}</code>。
                </p>
              </section>

              <section className={styles.card}>
                <h2 className={styles.cardTitle}>目录</h2>
                <div className={styles.statRow}>
                  <span>模型数</span>
                  <strong>{models.length}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>上次拉取</span>
                  <strong>{fmtTime(system?.catalogFetchedAt ?? 0)}</strong>
                </div>
                <button
                  type="button"
                  disabled={busy === "models"}
                  onClick={() =>
                    void run("models", async () => {
                      await refreshModels()
                    })
                  }
                >
                  立即刷新目录
                </button>
                {catalogError !== "" && <p className={styles.hint}>{catalogError}</p>}
              </section>
            </div>

            <section className={styles.tableCard}>
              <div className={styles.tableHead}>
                <h2 className={styles.cardTitle}>模型列表</h2>
              </div>
              {models.length === 0 ? (
                <div className={styles.empty}>目录为空。先导入一个可用账号，再点「立即刷新目录」。</div>
              ) : (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>模型</th>
                      <th>上下文</th>
                      <th>最大输出</th>
                      <th>倍率</th>
                      <th>能力</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {models.map((model) => {
                      const slug = model.slug.replace(/^lingxi\//u, "")
                      const isHidden = hidden.includes(slug)
                      return (
                        <tr key={model.slug}>
                          <td>
                            <span className={styles.mono}>{model.slug}</span>
                            <div className={styles.hint}>{model.name}</div>
                          </td>
                          <td>{fmtContext(model.contextWindow)}</td>
                          <td>{fmtContext(model.maxOutputTokens)}</td>
                          <td>{model.multiplier || "—"}</td>
                          <td>
                            {model.supportsImages && <span className={styles.badge}>图像</span>}{" "}
                            {model.supportsToolCall && <span className={styles.badge}>工具</span>}{" "}
                            {model.efforts.length > 0 && (
                              <span className={styles.badge}>{model.efforts.join("/")}</span>
                            )}
                          </td>
                          <td>
                            <button
                              type="button"
                              disabled={busy === `vis-${slug}`}
                              onClick={() =>
                                void run(`vis-${slug}`, async () => {
                                  await setModelVisibility(slug, !isHidden)
                                })
                              }
                            >
                              {isHidden ? "显示" : "隐藏"}
                            </button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </section>
          </>
        )}

        {tab === "tasks" && (
          <>
            <div className={styles.grid}>
              <section className={styles.card}>
                <h2 className={styles.cardTitle}>任务中心</h2>
                <p className={styles.hint}>
                  灵犀只有 4 个任务：每日签到 + 专家模式 / 群聊 / 客户端三个一次性体验任务。 没有「接受 → 进度」环节 ——
                  未完成的必须先产生真实行为（真实对话、建群）才会变成可领。
                </p>
                <div className={styles.statRow}>
                  <span>账号</span>
                  <strong>{taskBoard?.summary.accounts ?? 0}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>可领取</span>
                  <strong>{taskBoard?.summary.claimable ?? 0}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>待完成</span>
                  <strong>{taskBoard?.summary.incomplete ?? 0}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>待领智点</span>
                  <strong>{taskBoard?.summary.pendingCredit ?? 0}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>已领智点</span>
                  <strong>{taskBoard?.summary.claimedCredit ?? 0}</strong>
                </div>
                <div className={styles.rowActions}>
                  <button type="button" disabled={busy === "tasks-run"} onClick={() => void doTasksRun("claim")}>
                    领取可领奖励
                  </button>
                  <button type="button" disabled={busy === "tasks-run"} onClick={() => void doTasksRun("auto")}>
                    执行待办并领取
                  </button>
                  <button type="button" onClick={() => void loadTasks()}>
                    刷新
                  </button>
                </div>
                <p className={styles.hint}>
                  「执行待办」会对未完成任务发起真实对话（专家模式 / 客户端）或建群再解散（群聊），
                  耗时较长，建议少量账号分批跑。
                </p>
              </section>
            </div>

            <section className={styles.tableCard}>
              <div className={styles.tableHead}>
                <h2 className={styles.cardTitle}>账号任务</h2>
              </div>
              {taskResult !== null && taskResult.results.length > 0 && (
                <div className={styles.hint}>
                  {taskResult.results.map((row) => (
                    <div key={row.id}>
                      {row.name}：
                      {row.error !== ""
                        ? row.error
                        : row.items
                            .map(
                              (item) =>
                                `${item.title} ${item.status === "done" ? "✓" : item.status === "error" ? "✗" : "—"} ${item.message}`,
                            )
                            .join("；")}
                    </div>
                  ))}
                </div>
              )}
              {taskBoard === null || taskBoard.accounts.length === 0 ? (
                <div className={styles.empty}>没有可查询的账号，或任务看板尚未加载。点「刷新」重试。</div>
              ) : (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>任务</th>
                      <th>状态</th>
                      <th>奖励</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  {taskBoard.accounts.map((row) => (
                    <tbody key={row.id}>
                      <tr>
                        <td colSpan={4}>
                          <strong>{row.name}</strong> <span className={styles.mono}>{row.uid}</span>
                          {row.error !== "" && <span className={styles.warn}> {row.error}</span>}
                        </td>
                      </tr>
                      {row.tasks.length === 0 ? (
                        <tr>
                          <td colSpan={4} className={styles.hint}>
                            上游未返回任务列表
                          </td>
                        </tr>
                      ) : (
                        row.tasks.map((task) => (
                          <tr key={`${row.id}-${task.code}`}>
                            <td title={task.description}>{task.title}</td>
                            <td>
                              <span className={task.claimed ? styles.ok : task.claimable ? styles.warn : styles.hint}>
                                {task.claimed ? "已领取" : task.claimable ? "可领取" : "未完成"}
                              </span>
                              <div className={styles.hint}>{task.hint}</div>
                            </td>
                            <td>{task.reward > 0 ? task.reward : "—"}</td>
                            <td>
                              <div className={styles.rowActions}>
                                {task.claimable && (
                                  <button
                                    type="button"
                                    disabled={busy === `tasks-${row.id}`}
                                    onClick={() => void doAccountTasks(row.id, "claim")}
                                  >
                                    领取
                                  </button>
                                )}
                                {!task.claimable && !task.claimed && task.auto && (
                                  <button
                                    type="button"
                                    disabled={busy === `tasks-${row.id}`}
                                    onClick={() => void doAccountTasks(row.id, "auto")}
                                  >
                                    执行
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  ))}
                </table>
              )}
            </section>
          </>
        )}
      </div>

      {addOpen && (
        <div className={styles.overlay} onClick={closeAdd}>
          <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
            <div className={styles.modalHead}>
              <h2>添加灵犀账号</h2>
              <button type="button" onClick={closeAdd}>
                关闭
              </button>
            </div>
            <nav className={styles.tabs}>
              <button type="button" className={addTab === "paste" ? "on" : ""} onClick={() => setAddTab("paste")}>
                粘贴 wps_sid
              </button>
              <button type="button" className={addTab === "browser" ? "on" : ""} onClick={() => setAddTab("browser")}>
                浏览器登录
              </button>
            </nav>
            {addTab === "paste" ? (
              <div className={styles.form}>
                <label className={styles.field}>
                  昵称（可选）
                  <input
                    type="text"
                    value={pasteName}
                    placeholder="留空自动命名"
                    onChange={(e) => setPasteName(e.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  wps_sid / Cookie（每行一个，可批量）
                  <textarea
                    value={paste}
                    placeholder={"wps_sid=xxxxxxxx\n或整段：wps_sid=xxx; wpsua=yyy; csrf=zzz"}
                    onChange={(e) => setPaste(e.target.value)}
                  />
                </label>
                <p className={styles.hint}>
                  导入时会立刻调余额接口验活；每行一个账号，个别无效的行会被跳过并在结果里提示，不影响其它行导入。
                </p>
                <div className={styles.row}>
                  <button
                    type="button"
                    disabled={busy === "import" || paste.trim() === ""}
                    onClick={() => void doImport()}
                  >
                    导入
                  </button>
                  <button type="button" onClick={closeAdd}>
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <div className={styles.form}>
                <p className={styles.hint}>
                  会打开一个独立的浏览器窗口（每次登录都用全新的临时配置，不碰你日常浏览器的登录状态，
                  也不会带上之前登录过的账号）。在窗口里登录灵犀，登录成功后自动导入账号并关闭窗口；
                  需要添加多个账号时，再次打开登录窗口分别登录即可。需要本机装有 Chrome 或 Edge。
                </p>
                {browser !== null && browser.status !== "done" && <p className={styles.hint}>{browser.hint}</p>}
                <div className={styles.row}>
                  {browser === null ? (
                    <button type="button" disabled={busy === "browser"} onClick={() => void doBrowserLogin()}>
                      打开登录窗口
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busy === "browser-cancel"}
                      onClick={() => void cancelBrowserLogin()}
                    >
                      关闭登录窗口
                    </button>
                  )}
                  <button type="button" onClick={closeAdd}>
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
