/**
 * 插件面板抽屉。
 *
 * 装载失败时显示**可读错误**（缺哪个模块、是不是没有浏览器产物），绝不白屏 ——
 * 这是这个抽屉存在的意义：插件界面跑不起来时，用户至少知道为什么。
 *
 * ErrorBoundary 单独一层：插件组件内部抛错（hooks 用错、访问了宿主没有的 ctx）
 * 只会让抽屉内容区变成错误卡片，不会把整个插件市场页打挂。
 */
import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from "react"

import { pluginMarketApi, type InstalledPlugin } from "../../api/plugin-market"
import { loadPluginPanel, type LoadedPanel } from "../../api/plugin-panel"
import styles from "./index.module.less"

interface Props {
  plugin: InstalledPlugin
  onClose: () => void
}

interface BoundaryProps {
  children: ReactNode
}

interface BoundaryState {
  error: Error | null
}

class PanelBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // 面板崩溃不该影响宿主页面，因此只记录不抛出。
    console.error("[plugin-panel] 插件面板渲染失败", error, info.componentStack)
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return <PanelError title="面板渲染失败" error={this.state.error} />
    }
    return this.props.children
  }
}

/** 错误卡片：标题 + 一句人话 + 可展开的原始信息。 */
function PanelError({ title, error }: { title: string; error: Error }) {
  const [open, setOpen] = useState(false)
  const hint = /本宿主不提供/.test(error.message)
    ? "该插件依赖了本宿主未内置的前端模块。它可以继续在后台运行，只是界面无法显示。"
    : "插件界面初始化失败。插件本身可能仍在正常运行。"
  return (
    <div className={styles.panelError}>
      <h3>{title}</h3>
      <p>{error.message}</p>
      <p style={{ marginTop: 6, opacity: 0.85 }}>{hint}</p>
      <button type="button" className={styles.btn} style={{ marginTop: 10 }} onClick={() => setOpen(!open)}>
        {open ? "收起详情" : "查看详情"}
      </button>
      {open ? <pre className={styles.panelErrorDetail}>{error.stack ?? error.message}</pre> : null}
    </div>
  )
}

export function PluginPanel({ plugin, onClose }: Props) {
  const [panel, setPanel] = useState<LoadedPanel | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    loadPluginPanel(pluginMarketApi.clientUrl(plugin.slug), plugin.name)
      .then((result) => {
        if (!cancelled) setPanel(result)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err : new Error(String(err)))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [plugin.slug, plugin.name])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    // 抽屉打开时锁滚动，避免背后页面跟着滚（移动端尤其明显）。
    const previous = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      window.removeEventListener("keydown", onKey)
      document.body.style.overflow = previous
    }
  }, [onClose])

  const Panel = panel?.component ?? null

  return (
    <div
      className={styles.drawerOverlay}
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <aside className={styles.drawer} role="dialog" aria-modal="true" aria-label={`${plugin.name} 面板`}>
        <div className={styles.drawerHead}>
          <h2 className={styles.drawerTitle}>
            {plugin.name} <span className={styles.rowVersion}>面板</span>
          </h2>
          <button type="button" className={styles.btn} onClick={onClose}>
            关闭
          </button>
        </div>

        <div className={styles.drawerBody}>
          {loading ? (
            <div className={styles.skeleton}>
              <div className={styles.skeletonLine} />
              <div className={styles.skeletonLine} />
              <div className={styles.skeletonLine} />
            </div>
          ) : error !== null ? (
            <PanelError title="面板加载失败" error={error} />
          ) : Panel !== null ? (
            <div className={styles.panelPane}>
              <PanelBoundary>
                <Panel {...(panel?.props ?? {})} />
              </PanelBoundary>
            </div>
          ) : (
            <div className={styles.empty}>该插件没有提供可显示的面板。</div>
          )}
        </div>
      </aside>
    </div>
  )
}
