import { useCallback, useEffect, useState } from "react"

import {
  dumateApi,
  type DumateAccount,
  type DumateEndpoint,
  type DumateModel,
  type DumateSettings,
  type DumateSystem,
} from "../../api/dumate"
import styles from "./index.module.less"
import { DumateAccounts } from "./DumateAccounts"
import { DumateCheckin } from "./DumateCheckin"
import { DumateLogin } from "./DumateLogin"
import { DumateModels } from "./DumateModels"

type Tab = "overview" | "accounts" | "checkin" | "models" | "settings"

const TABS: { key: Tab; label: string }[] = [
  { key: "overview", label: "概览" },
  { key: "accounts", label: "账号" },
  { key: "checkin", label: "签到" },
  { key: "models", label: "模型" },
  { key: "settings", label: "设置" },
]

function fmtTime(value: number): string {
  if (value <= 0) return "—"
  return new Date(value).toLocaleString("zh-CN", { hour12: false })
}

function fmtCountdown(at: number): string {
  if (at <= 0) return "已关闭"
  const diff = at - Date.now()
  if (diff <= 0) return "即将执行"
  const minutes = Math.ceil(diff / 60_000)
  return `${minutes} 分钟后`
}

export default function DumatePanel({ standalone = false }: { standalone?: boolean }) {
  const [tab, setTab] = useState<Tab>("overview")
  const [system, setSystem] = useState<DumateSystem | null>(null)
  const [accounts, setAccounts] = useState<DumateAccount[]>([])
  const [settings, setSettings] = useState<DumateSettings | null>(null)
  const [draft, setDraft] = useState<DumateSettings | null>(null)
  const [models, setModels] = useState<DumateModel[]>([])
  const [endpoint, setEndpoint] = useState<DumateEndpoint | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState("")
  const [loginOpen, setLoginOpen] = useState(false)
  const [selectedId, setSelectedId] = useState("")

  const load = useCallback(async () => {
    try {
      const [nextSystem, nextAccounts, nextSettings, nextModels, nextEndpoint] = await Promise.all([
        dumateApi.system(),
        dumateApi.accounts(),
        dumateApi.settings(),
        dumateApi.models(),
        dumateApi.endpoint(),
      ])
      setSystem(nextSystem)
      setAccounts(nextAccounts.accounts)
      setSettings(nextSettings)
      setDraft((current) => current ?? nextSettings)
      setModels(nextModels.models)
      setEndpoint(nextEndpoint)
      setError("")
      setSelectedId((current) => {
        if (current !== "" && nextAccounts.accounts.some((item) => item.id === current)) return current
        return nextAccounts.accounts.find((item) => item.enabled)?.id ?? ""
      })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const run = async (key: string, action: () => Promise<string>) => {
    setBusy(key)
    try {
      const message = await action()
      setNotice(message)
      setError("")
      await load()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const patchDraft = (patch: Partial<DumateSettings>): void => {
    setDraft((current) => ({
      ...(current ??
        settings ?? { autoCheckin: true, checkinHour: 9, keepaliveMinutes: 100, requestTimeoutSeconds: 300 }),
      ...patch,
    }))
  }

  const saveDraft = async (): Promise<void> => {
    if (draft === null) return
    await run("settings", async () => {
      const next = await dumateApi.saveSettings({
        autoCheckin: draft.autoCheckin,
        checkinHour: draft.checkinHour,
        keepaliveMinutes: draft.keepaliveMinutes,
        requestTimeoutSeconds: draft.requestTimeoutSeconds,
      })
      setSettings(next)
      setDraft(next)
      return "设置已保存"
    })
  }

  const form = draft ?? settings

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setNotice("已复制到剪贴板")
    } catch {
      setError("复制失败，请手动选中复制")
    }
  }

  const totalPoints = accounts.reduce((sum, account) => sum + (account.pointsKnown ? account.points : 0), 0)
  const healthy = accounts.filter((account) => account.enabled && account.sessionOk).length

  return (
    <div className={styles.panel}>
      <div className={standalone ? styles.page : undefined}>
        <header className={styles.pageHead}>
          <div>
            <h1>百度搭子 · Dumate</h1>
            <p>
              模型前缀 <code>dumate/</code>，走 <code>/v1/chat/completions</code>；上游是标准 OpenAI 协议， 用网页
              Cookie 换 bearer token 后原样透传，工具调用与图片输入都由上游原生支持。
            </p>
          </div>
          <div className={styles.toolbar} style={{ margin: 0 }}>
            <button type="button" className="c2a-btn" onClick={() => setLoginOpen(true)}>
              浏览器登录
            </button>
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
          {TABS.map((item) => (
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
                <div className={styles.statRow}>
                  <span>账号</span>
                  <strong>
                    {healthy} / {accounts.length}
                  </strong>
                </div>
                <div className={styles.statRow}>
                  <span>可下发模型</span>
                  <strong>
                    {system?.models ?? 0} / {models.length}
                  </strong>
                </div>
                <div className={styles.statRow}>
                  <span>可领积分合计</span>
                  <strong>{totalPoints}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>下次保活</span>
                  <strong>{fmtCountdown(system?.nextKeepaliveAt ?? 0)}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>最近保活</span>
                  <strong>{fmtTime(system?.lastKeepaliveAt ?? 0)}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>今日签到</span>
                  <strong>{system?.lastCheckinDay ?? "—"}</strong>
                </div>
              </section>

              <section className={styles.card}>
                <h2 className={styles.cardTitle}>自动任务</h2>
                <div className={styles.statRow}>
                  <span>每日自动签到</span>
                  <strong>{form?.autoCheckin === true ? `开启（${form.checkinHour} 时）` : "关闭"}</strong>
                </div>
                <div className={styles.statRow}>
                  <span>自动保活间隔</span>
                  <strong>
                    {(form?.keepaliveMinutes ?? 100) > 0 ? `${form?.keepaliveMinutes ?? 100} 分钟` : "已关闭"}
                  </strong>
                </div>
                <div className={styles.statRow}>
                  <span>单次请求超时</span>
                  <strong>{form?.requestTimeoutSeconds ?? 300} 秒</strong>
                </div>
                <p className={styles.hint}>
                  保活 = 强制刷新 bdstoken/uinfo/uk，不消耗积分；三渠道统一 100 分钟一轮。
                  签到只领「每日登录」与「完成一次对话」。需要修改请到「设置」。
                </p>
              </section>
            </div>

            <div className={styles.grid}>
              <section className={styles.card}>
                <h2 className={styles.cardTitle}>接入信息</h2>
                {(endpoint?.baseUrls ?? []).length === 0 && (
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
                )}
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
                    <code className={styles.mono}>dumate/&lt;模型名&gt;，例如 dumate/model-text</code>
                  </div>
                </div>
                <p className={styles.hint}>
                  工具调用是 prompt 层模拟（best-effort）：流式请求带 <code>tools</code> 时会先缓冲全文再一次性下发
                  <code>tool_calls</code>，因此首字节延迟接近整段生成时间。
                </p>
              </section>
            </div>
          </>
        )}

        {tab === "accounts" && (
          <DumateAccounts
            accounts={accounts}
            busy={busy}
            onLogin={() => setLoginOpen(true)}
            onRefresh={(id) =>
              run(`refresh:${id}`, async () => {
                await dumateApi.refresh(id)
                return "已刷新登录态"
              })
            }
            onTest={(id) =>
              run(`test:${id}`, async () => {
                const result = await dumateApi.test(id)
                return result.ok
                  ? `探活通过（${result.latencyMs}ms）：${result.message}`
                  : `探活失败：${result.message}`
              })
            }
            onCheckin={(id) =>
              run(`checkin:${id}`, async () => {
                const result = await dumateApi.checkin(id)
                return result.error === "" ? `签到完成：+${result.pointsDelta} 积分` : `签到失败：${result.error}`
              })
            }
            onToggle={(id, enabled) =>
              run(`toggle:${id}`, async () => {
                await dumateApi.setEnabled(id, enabled)
                return enabled ? "账号已启用" : "账号已停用"
              })
            }
            onRemove={(id) =>
              run(`remove:${id}`, async () => {
                await dumateApi.remove(id)
                return "账号已删除"
              })
            }
          />
        )}

        {tab === "checkin" && (
          <DumateCheckin
            accounts={accounts}
            busy={busy}
            selectedId={selectedId}
            onSelect={setSelectedId}
            onClaim={(id) =>
              run(`checkin:${id}`, async () => {
                const result = await dumateApi.checkin(id)
                return result.error === "" ? `${result.name}：+${result.pointsDelta} 积分` : `领取失败：${result.error}`
              })
            }
            onClaimAll={() =>
              run("checkin:all", async () => {
                const { results } = await dumateApi.checkinAll()
                const gained = results.reduce((sum, item) => sum + item.pointsDelta, 0)
                const failed = results.filter((item) => item.error !== "").length
                return `全部领取完成：+${gained} 积分${failed > 0 ? `，${failed} 个账号失败` : ""}`
              })
            }
          />
        )}

        {tab === "models" && (
          <DumateModels
            models={models}
            busy={busy}
            onToggle={(slug, hidden) =>
              run(`model:${slug}`, async () => {
                const next = await dumateApi.setVisibility(slug, hidden)
                setModels(next.models)
                return hidden ? `${slug} 已从 /v1/models 隐藏` : `${slug} 已恢复下发`
              })
            }
          />
        )}

        {tab === "settings" && (
          <div className={styles.grid}>
            <section className={styles.card}>
              <h2 className={styles.cardTitle}>设置</h2>
              <label className={styles.switchRow}>
                <input
                  type="checkbox"
                  checked={form?.autoCheckin ?? false}
                  onChange={(event) => patchDraft({ autoCheckin: event.target.checked })}
                />
                每日自动签到
              </label>
              <label className={styles.field}>
                签到时刻（0–23 时）
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={form?.checkinHour ?? 9}
                  onChange={(event) => patchDraft({ checkinHour: Number(event.target.value) })}
                />
              </label>
              <label className={styles.field}>
                自动保活间隔（分钟，0 = 关闭）
                <input
                  type="number"
                  min={0}
                  value={form?.keepaliveMinutes ?? 100}
                  onChange={(event) => patchDraft({ keepaliveMinutes: Number(event.target.value) })}
                />
              </label>
              <label className={styles.field}>
                单次请求超时（秒）
                <input
                  type="number"
                  min={30}
                  value={form?.requestTimeoutSeconds ?? 300}
                  onChange={(event) => patchDraft({ requestTimeoutSeconds: Number(event.target.value) })}
                />
              </label>
              <div className={styles.toolbar}>
                <button
                  type="button"
                  className="c2a-btn"
                  disabled={busy === "settings" || draft === null}
                  onClick={() => void saveDraft()}
                >
                  {busy === "settings" ? "保存中…" : "保存设置"}
                </button>
                <button
                  type="button"
                  className="c2a-btn c2a-btn--ghost"
                  disabled={draft === null}
                  onClick={() => setDraft(settings)}
                >
                  还原
                </button>
              </div>
              <p className={styles.hint}>
                保存后立即生效。保活只刷新登录态（bdstoken/uinfo/uk），不会产生对话； 把间隔设为 0
                可关闭。三渠道建议统一 100 分钟。
              </p>
            </section>
          </div>
        )}
      </div>

      <DumateLogin
        open={loginOpen}
        onClose={() => setLoginOpen(false)}
        onDone={() => {
          setNotice("浏览器登录成功，账号已入池")
          setLoginOpen(false)
          void load()
        }}
      />
    </div>
  )
}
