/**
 * 索引源 Tab。
 *
 * 源拉取失败是**常态**（离线、代理没开、对方站点改结构），所以错误不做全局
 * 弹窗，而是就地显示在对应源下面：用户一眼能把「哪条 URL 出了什么问题」对上。
 */
import { useState } from "react"

import { pluginMarketApi, type MarketSource, type SourceError } from "../../api/plugin-market"
import styles from "./index.module.less"

interface Props {
  sources: MarketSource[]
  sourceErrors: SourceError[]
  pnpm: string
  pnpmReady?: boolean
  onChanged: () => void
  onError: (message: string) => void
  onNotice: (message: string) => void
}

function formatTime(stamp: number): string {
  if (stamp <= 0) return "尚未拉取"
  const date = new Date(stamp)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function SourceEditor(props: Props) {
  const { sources, sourceErrors } = props
  const [url, setUrl] = useState("")
  const [title, setTitle] = useState("")
  const [busy, setBusy] = useState("")
  const [localError, setLocalError] = useState("")
  const [confirmId, setConfirmId] = useState("")

  const errorOf = (sourceId: string) => sourceErrors.find((item) => item.sourceId === sourceId)?.error ?? ""

  const add = async () => {
    const target = url.trim()
    if (target === "") {
      setLocalError("请填写索引地址（index.json 的 http/https URL）")
      return
    }
    setBusy("add")
    setLocalError("")
    try {
      const result = await pluginMarketApi.addSource(target, title.trim())
      props.onNotice(`已添加源 ${result.source.title}，拉到 ${result.items.length} 个插件`)
      setUrl("")
      setTitle("")
      props.onChanged()
    } catch (error: unknown) {
      setLocalError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy("")
    }
  }

  const toggle = async (source: MarketSource) => {
    setBusy(source.id)
    try {
      await pluginMarketApi.patchSource(source.id, { enabled: !source.enabled })
      props.onChanged()
    } catch (error: unknown) {
      props.onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy("")
    }
  }

  const remove = async (source: MarketSource) => {
    setBusy(source.id)
    setConfirmId("")
    try {
      await pluginMarketApi.removeSource(source.id)
      props.onNotice(`已删除源 ${source.title}`)
      props.onChanged()
    } catch (error: unknown) {
      props.onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy("")
    }
  }

  return (
    <>
      <div className={styles.addSource}>
        <input
          className={styles.input}
          type="url"
          value={url}
          placeholder="索引地址，例如 https://awesome-dsh-plugin.com/index.json"
          aria-label="索引地址"
          onChange={(event) => setUrl(event.target.value)}
        />
        <input
          className={styles.input}
          type="text"
          value={title}
          placeholder="标题（可留空，默认用域名）"
          aria-label="索引标题"
          style={{ flex: "0 1 200px" }}
          onChange={(event) => setTitle(event.target.value)}
        />
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          disabled={busy === "add"}
          onClick={() => void add()}
        >
          {busy === "add" ? "添加中…" : "添加源"}
        </button>
        {localError !== "" ? (
          <div className={styles.errorBar} style={{ flexBasis: "100%", margin: 0 }}>
            {localError}
          </div>
        ) : null}
      </div>

      {sources.length === 0 ? (
        <div className={styles.empty}>还没有索引源。添加一个 index.json 地址即可浏览社区插件。</div>
      ) : (
        <div className={styles.list}>
          {sources.map((source) => {
            const failure = errorOf(source.id)
            const busyThis = busy === source.id
            return (
              <div key={source.id} className={styles.sourceRow}>
                <div className={styles.sourceMain}>
                  <div className={styles.sourceTitleRow}>
                    <span className={styles.sourceTitle}>{source.title}</span>
                    {source.builtin ? (
                      <span className={styles.tag}>内置</span>
                    ) : (
                      <span className={styles.tag}>自定义</span>
                    )}
                    {source.enabled ? (
                      <span className={`${styles.tag} ${styles.tagBrand}`}>{source.pluginCount} 个插件</span>
                    ) : (
                      <span className={styles.tag}>已禁用</span>
                    )}
                  </div>
                  <span className={styles.sourceUrl} title={source.url}>
                    {source.url}
                  </span>
                  <div className={styles.rowMeta}>
                    <span>最近拉取：{formatTime(source.lastFetchedAt)}</span>
                    {source.cachedAt > 0 ? (
                      <span>正在显示缓存：{formatTime(source.cachedAt)}</span>
                    ) : (
                      <span>暂无可用缓存</span>
                    )}
                  </div>
                  {failure !== "" ? (
                    <p className={styles.rowError}>
                      拉取失败：{failure}
                      {source.cachedAt > 0 ? `（仍显示 ${formatTime(source.cachedAt)} 的缓存）` : ""}
                    </p>
                  ) : null}
                  {failure === "" && source.lastError !== "" ? (
                    <p className={styles.rowError}>
                      上次错误：{source.lastError}
                      {source.cachedAt > 0 ? `（仍显示 ${formatTime(source.cachedAt)} 的缓存）` : ""}
                    </p>
                  ) : null}
                </div>

                <div className={styles.rowActions}>
                  <button type="button" className={styles.btn} disabled={busyThis} onClick={() => void toggle(source)}>
                    {source.enabled ? "禁用" : "启用"}
                  </button>
                  {source.builtin ? (
                    <button type="button" className={styles.btn} disabled title="内置源只能禁用，不能删除">
                      删除
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnDanger}`}
                      disabled={busyThis}
                      onClick={() => setConfirmId(source.id)}
                    >
                      删除
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {props.pnpmReady !== false && props.pnpm === "" ? (
        <div className={styles.errorBar} style={{ marginTop: 14 }}>
          本程序未内置 pnpm，插件可以浏览但无法安装。
        </div>
      ) : null}

      {confirmId !== "" ? (
        <div
          className={styles.overlay}
          role="presentation"
          onMouseDown={(event) => event.target === event.currentTarget && setConfirmId("")}
        >
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="确认删除索引源">
            <div className={styles.modalHead}>
              <h2 className={styles.modalTitle}>删除索引源</h2>
              <span className={styles.modalSub}>只移除这条来源配置，不会卸载已安装的插件。</span>
            </div>
            <div className={styles.modalBody}>
              <dl className={styles.kv}>
                <dt>标题</dt>
                <dd>{sources.find((item) => item.id === confirmId)?.title ?? ""}</dd>
                <dt>地址</dt>
                <dd>{sources.find((item) => item.id === confirmId)?.url ?? ""}</dd>
              </dl>
            </div>
            <div className={styles.modalFoot}>
              <button type="button" className={styles.btn} onClick={() => setConfirmId("")}>
                取消
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => {
                  const target = sources.find((item) => item.id === confirmId)
                  if (target !== undefined) void remove(target)
                }}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
