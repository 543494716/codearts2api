/**
 * 已安装 Tab。
 *
 * 状态是这一页的全部价值：用户要能一眼看出「在跑 / 停了 / 装载失败 / 装坏了」，
 * 失败时直接看到原因，而不是去翻日志或重启程序。
 *
 * 卸载走 `DELETE /:slug`，后端把目录 `rename` 进 `<home>/plugins/.trash`；
 * 这里如实把回收站路径显示出来（删除只进回收站，用户可以自己还原）。
 */
import { useState } from "react"

import { pluginMarketApi, type InstalledPlugin } from "../../api/plugin-market"
import styles from "./index.module.less"
import { PluginPanel } from "./PluginPanel"

interface Props {
  plugins: InstalledPlugin[]
  onChanged: () => Promise<void>
  onError: (message: string) => void
  onNotice: (message: string) => void
}

type StatusKind = "running" | "stopped" | "failed" | "incomplete"

const STATUS_TEXT: Record<StatusKind, string> = {
  running: "运行中",
  stopped: "已停用",
  failed: "装载失败",
  incomplete: "安装不完整",
}

function statusKind(plugin: InstalledPlugin): StatusKind {
  if (plugin.running) return "running"
  if (plugin.status === "failed") return "failed"
  if (plugin.status === "incomplete") return "incomplete"
  return "stopped"
}

function dotClass(kind: StatusKind): string {
  if (kind === "running") return `${styles.dot} ${styles.dotRunning}`
  if (kind === "failed" || kind === "incomplete") return `${styles.dot} ${styles.dotFailed}`
  return `${styles.dot} ${styles.dotWarn}`
}

function formatTime(stamp: number): string {
  if (stamp <= 0) return "—"
  const date = new Date(stamp)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function InstalledList(props: Props) {
  const { plugins } = props
  const [pending, setPending] = useState<string>("")
  const [expanded, setExpanded] = useState<string>("")
  const [panelPlugin, setPanelPlugin] = useState<InstalledPlugin | null>(null)
  const [confirmSlug, setConfirmSlug] = useState<string>("")

  const act = async (slug: string, action: "start" | "stop" | "restart") => {
    setPending(slug)
    try {
      await pluginMarketApi[action](slug)
      await props.onChanged()
    } catch (error: unknown) {
      props.onError(error instanceof Error ? error.message : String(error))
    } finally {
      setPending("")
    }
  }

  const uninstall = async (slug: string) => {
    setPending(slug)
    setConfirmSlug("")
    try {
      const result = await pluginMarketApi.uninstall(slug)
      props.onNotice(
        result.trashPath === ""
          ? "插件已卸载"
          : `插件已移入回收站：${result.trashPath}（文件未被物理删除，可自行还原）`,
      )
      await props.onChanged()
    } catch (error: unknown) {
      props.onError(error instanceof Error ? error.message : String(error))
    } finally {
      setPending("")
    }
  }

  if (plugins.length === 0) {
    return <div className={styles.empty}>还没有安装任何插件。去「市场」页挑一个试试。</div>
  }

  return (
    <>
      <div className={styles.list}>
        {plugins.map((plugin) => {
          const kind = statusKind(plugin)
          const busy = pending === plugin.slug
          const isExpanded = expanded === plugin.slug
          return (
            <div
              key={plugin.slug}
              className={`${styles.row} ${kind === "failed" || kind === "incomplete" ? styles.rowFailed : ""}`}
            >
              <span className={dotClass(kind)} aria-hidden="true" />

              <div className={styles.rowMain}>
                <div className={styles.rowTitle}>
                  <span className={styles.rowName} title={plugin.name}>
                    {plugin.name}
                  </span>
                  <span className={styles.rowVersion}>v{plugin.version}</span>
                  <span className={styles.tag}>{STATUS_TEXT[kind]}</span>
                  {plugin.hasClient ? <span className={`${styles.tag} ${styles.tagBrand}`}>含面板</span> : null}
                </div>

                <div className={styles.rowMeta}>
                  <span>安装于 {formatTime(plugin.installedAt)}</span>
                  <span>{plugin.routes.length === 0 ? "无注册路由" : `路由 ${plugin.routes.length} 个`}</span>
                  <span title={plugin.spec}>{plugin.spec}</span>
                </div>

                {plugin.lastError !== "" ? (
                  <p className={styles.rowError}>
                    {isExpanded || plugin.lastError.length <= 160
                      ? plugin.lastError
                      : `${plugin.lastError.slice(0, 160)}…`}
                    {plugin.lastError.length > 160 ? (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnGhost}`}
                        onClick={() => setExpanded(isExpanded ? "" : plugin.slug)}
                      >
                        {isExpanded ? "收起" : "查看详情"}
                      </button>
                    ) : null}
                  </p>
                ) : null}
              </div>

              <div className={styles.rowActions}>
                <label className={styles.switch}>
                  <input
                    type="checkbox"
                    checked={plugin.enabled}
                    disabled={busy}
                    aria-label={plugin.enabled ? `停用 ${plugin.name}` : `启用 ${plugin.name}`}
                    onChange={() => void act(plugin.slug, plugin.enabled ? "stop" : "start")}
                  />
                  {plugin.enabled ? "启用" : "停用"}
                </label>

                {plugin.enabled ? (
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={busy}
                    onClick={() => void act(plugin.slug, "restart")}
                  >
                    重载
                  </button>
                ) : null}

                {plugin.hasClient ? (
                  <button type="button" className={styles.btn} onClick={() => setPanelPlugin(plugin)}>
                    面板
                  </button>
                ) : null}

                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDanger}`}
                  disabled={busy}
                  onClick={() => setConfirmSlug(plugin.slug)}
                >
                  卸载
                </button>
              </div>
            </div>
          )
        })}
      </div>

      {confirmSlug !== "" ? (
        <div
          className={styles.overlay}
          role="presentation"
          onMouseDown={(event) => event.target === event.currentTarget && setConfirmSlug("")}
        >
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="确认卸载插件">
            <div className={styles.modalHead}>
              <h2 className={styles.modalTitle}>卸载插件</h2>
              <span className={styles.modalSub}>插件会先被停用，然后整个目录移入回收站（不会物理删除）。</span>
            </div>
            <div className={styles.modalBody}>
              <dl className={styles.kv}>
                <dt>插件</dt>
                <dd>{confirmSlug}</dd>
                <dt>去向</dt>
                <dd>
                  <code>{"<home>/plugins/.trash/"}</code>
                  {confirmSlug}-&lt;时间戳&gt;
                </dd>
              </dl>
            </div>
            <div className={styles.modalFoot}>
              <button type="button" className={styles.btn} onClick={() => setConfirmSlug("")}>
                取消
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => void uninstall(confirmSlug)}
              >
                确认卸载
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {panelPlugin !== null ? <PluginPanel plugin={panelPlugin} onClose={() => setPanelPlugin(null)} /> : null}
    </>
  )
}
