import clsx from "clsx"
import { useCallback, useEffect, useState } from "react"

import { fetchParallelCheckins, type ParallelCheckinResponse } from "../../api/parallel-checkin"
import { when } from "../../utils/time"
import { Card } from "./Card"
import { Cards } from "./Cards"
import { Section } from "./Section"
import styles from "./sections.module.less"
import local from "./ParallelCheckinSection.module.less"

const STATE_LABEL: Record<string, string> = {
  done: "成功",
  skipped: "已跳过",
  blocked: "不可领取",
  unknown: "待确认",
  error: "失败",
}

const STATE_TONE: Record<string, "ok" | "warn" | "bad" | "off"> = {
  done: "ok",
  skipped: "off",
  blocked: "warn",
  unknown: "warn",
  error: "bad",
}

export function ParallelCheckinSection({
  active = true,
  reloadToken = "",
}: {
  active?: boolean
  reloadToken?: string
}) {
  const [data, setData] = useState<ParallelCheckinResponse | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const next = await fetchParallelCheckins(100)
      setData(next)
      setError("")
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void load()
  }, [active, reloadToken, load])

  const summary = data?.summary
  const records = data?.records ?? []
  const channels = summary?.channels ?? []

  return (
    <Section title="平行渠道签到">
      <Cards>
        <Card
          k="今日签到"
          v={summary?.todayTotal ?? 0}
          u="次"
          f={`手动 ${summary?.todayManual ?? 0} · 自动 ${summary?.todayAuto ?? 0}`}
        />
        <Card
          k="今日成功"
          v={summary?.todayDone ?? 0}
          u="次"
          f={`失败 ${summary?.todayError ?? 0} · 跳过/待确认 ${summary?.todaySkipped ?? 0}`}
          tone={(summary?.todayError ?? 0) > 0 ? "warn" : "ok"}
        />
        <Card
          k="累计记录"
          v={summary?.total ?? 0}
          u="条"
          f={`覆盖 ${channels.length} 个渠道`}
        />
      </Cards>
      <div className={local.toolbar}>
        <span className={styles.muted}>
          {data
            ? `最近更新：${when(Date.parse(data.generatedAt))}${
                channels.length > 0 ? ` · 已记录渠道：${channels.join(" / ")}` : ""
              }`
            : loading
              ? "正在加载平行渠道签到记录…"
              : "暂无签到记录"}
        </span>
        <button
          type="button"
          className="c2a-btn c2a-btn--ghost"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? "刷新中…" : "刷新记录"}
        </button>
      </div>
      {error !== "" ? <div className={clsx(styles.err, "c2a-mt-6")}>签到记录加载失败：{error}</div> : null}
      {records.length === 0 ? (
        <div className={clsx(styles.muted, "c2a-mt-6")}>
          还没有平行渠道签到记录。手动签到或自动签到任务执行后会出现在这里。
        </div>
      ) : (
        <div className={clsx(styles.tblWrap, "c2a-mt-8")}>
          <table className={styles.tbl}>
            <thead>
              <tr>
                <th>时间</th>
                <th>渠道</th>
                <th>账号</th>
                <th>方式</th>
                <th>状态</th>
                <th>结果</th>
              </tr>
            </thead>
            <tbody>
              {records.map((item) => (
                <tr key={item.id}>
                  <td className={styles.nowrap}>{when(item.at)}</td>
                  <td>
                    <span className={styles.ch} title={item.channel}>
                      {item.channelName || item.channel}
                    </span>
                  </td>
                  <td>{item.accountName || item.accountId || "—"}</td>
                  <td>
                    <span
                      className={clsx(
                        local.mode,
                        item.mode === "auto" ? local.modeAuto : local.modeManual,
                      )}
                    >
                      {item.mode === "auto" ? "自动" : "手动"}
                    </span>
                  </td>
                  <td className={styles.nowrap}>
                    <span className={clsx(styles.dot, styles[STATE_TONE[item.state] ?? "warn"])} />
                    {STATE_LABEL[item.state] ?? item.state}
                  </td>
                  <td>
                    {item.message || "—"}
                    {typeof item.points === "number" && item.points > 0 ? (
                      <span className={local.points}>+{item.points}</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}
