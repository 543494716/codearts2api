/**
 * `/plugins` 插件市场。
 *
 * 三个 Tab 各自独立取数（市场 / 已安装 / 索引源），但共享同一次 `catalog`
 * 结果：切 Tab 不该重新打网络，而源拉取是这里最慢、最容易失败的一步。
 *
 * 页面只做编排：数据与动作在 `web/api/plugin-market.ts`，卡片/列表/抽屉在
 * 同目录的兄弟文件里。
 */
import { useCallback, useEffect, useRef, useState } from "react"

import {
  pluginMarketApi,
  type CatalogPayload,
  type InstalledPlugin,
  type MarketPlugin,
  type MarketSource,
  type ProxyView,
  type SourceError,
} from "../../api/plugin-market"
import { when } from "../../utils/time"
import styles from "./index.module.less"
import { InstalledList } from "./InstalledList"
import { MarketList } from "./MarketList"
import { ProxySettings } from "./ProxySettings"
import { SourceEditor } from "./SourceEditor"

type Tab = "market" | "installed" | "sources"

const TABS: { key: Tab; label: string }[] = [
  { key: "market", label: "市场" },
  { key: "installed", label: "已安装" },
  { key: "sources", label: "索引源" },
]

export default function PluginsPage() {
  const [tab, setTab] = useState<Tab>("market")
  const [items, setItems] = useState<MarketPlugin[]>([])
  const [sources, setSources] = useState<MarketSource[]>([])
  const [sourceErrors, setSourceErrors] = useState<SourceError[]>([])
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([])
  const [pnpm, setPnpm] = useState("")
  /** 是否已经从后端拿到过 pnpm 路径（首屏先渲染缓存时，源信息还没回来，不能误报「未内置 pnpm」）。 */
  const [pnpmReady, setPnpmReady] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [proxyOpen, setProxyOpen] = useState(false)
  /** 当前生效的代理（空串=直连），用于页头提示「拉取失败先看这里」。 */
  const [proxyEffective, setProxyEffective] = useState("")
  /** 本次结果是否不是刚拉到的全量（有源失败、沿用缓存）。 */
  const [stale, setStale] = useState(false)
  /** 在用缓存最近一次成功拉取的时间（0 = 从未成功过）。 */
  const [cachedAt, setCachedAt] = useState(0)
  /** 当前 notice 是否「正在显示缓存」类提示：后台刷新恢复成功后只清这一类。 */
  const noticeIsCache = useRef(false)

  /** 只刷已安装列表（启停、卸载后不必重拉全部源）。 */
  const loadInstalled = useCallback(async () => {
    const result = await pluginMarketApi.installed()
    setPlugins(result.plugins)
  }, [])

  /** 把一次目录结果写进页面状态（保持「展示的是哪份缓存」自洽）。 */
  const applyCatalog = useCallback((catalog: CatalogPayload) => {
    setItems(catalog.items)
    setSources(catalog.sources)
    setSourceErrors(catalog.errors)
    setStale(catalog.stale)
    setCachedAt(catalog.cachedAt)
  }, [])

  /** 全量刷新：市场目录 + 已安装 + 源状态。 */
  const loadAll = useCallback(
    async (force: boolean) => {
      setBusy(true)
      try {
        const [catalog, installed, sourceInfo, proxyView] = await Promise.all([
          force ? pluginMarketApi.refresh() : pluginMarketApi.catalog(),
          pluginMarketApi.installed(),
          pluginMarketApi.sources(),
          // 代理视图只用于页头提示，取不到不影响主体（老版本后端/权限异常）。
          pluginMarketApi.proxy().catch(() => null as ProxyView | null),
        ])
        applyCatalog(catalog)
        setPlugins(installed.plugins)
        setPnpm(sourceInfo.pnpm)
        setPnpmReady(true)
        setProxyEffective(proxyView?.effective ?? "")
        setError("")
        if (force) {
          // 手动刷新：无论成败都给出明确反馈，替换掉之前的任何提示。
          noticeIsCache.current = false
          setNotice(
            catalog.errors.length === 0
              ? `已刷新 ${catalog.sources.filter((item) => item.enabled).length} 个索引源，共 ${catalog.items.length} 个插件`
              : catalog.items.length > 0
                ? `刷新未完成：${catalog.errors.length} 个源拉取失败，正在显示 ${when(catalog.cachedAt)} 的缓存`
                : `刷新失败：${catalog.errors.length} 个源全部拉取失败，且没有可用缓存`,
          )
        } else if (catalog.errors.length > 0) {
          // 后台静默刷新也失败：界面保留缓存，提示来路，避免「空白 + 无解释」。
          noticeIsCache.current = true
          setNotice(
            catalog.items.length > 0
              ? `部分源拉取失败，正在显示 ${when(catalog.cachedAt)} 的缓存`
              : `索引源拉取失败，且暂无可用缓存`,
          )
        } else if (noticeIsCache.current) {
          // 后台刷新恢复成功：把之前的「正在显示缓存」提示清掉，避免残留误导。
          noticeIsCache.current = false
          setNotice("")
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
        setLoading(false)
      }
    },
    [applyCatalog],
  )

  /**
   * 首屏策略：先渲染缓存（立即出现上次成功的结果，不等待网络），再后台静默
   * 拉最新。这样「默认显示上次成功结果」在慢网/离线时也成立 —— 拉取失败只是
   * 让 `stale` 为真，界面保留缓存并在下方给出说明。
   */
  const mounted = useRef(false)
  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void (async () => {
      try {
        const cached = await pluginMarketApi.catalog(false, true)
        applyCatalog(cached)
        if (cached.errors.length > 0) {
          noticeIsCache.current = true
          setNotice(
            cached.items.length > 0
              ? `部分源拉取失败，正在显示 ${when(cached.cachedAt)} 的缓存`
              : `索引源拉取失败，且暂无可用缓存`,
          )
        }
      } catch {
        // 缓存接口本身失败（无缓存/服务异常）就继续走网络路径，不阻断首屏。
      } finally {
        setLoading(false)
      }
      void loadAll(false)
    })()
  }, [applyCatalog, loadAll])

  /** 安装后：市场卡片要变成「已安装」，所以两边一起刷。 */
  const onInstalled = useCallback(async () => {
    const [catalog, installed] = await Promise.all([pluginMarketApi.catalog(), pluginMarketApi.installed()])
    setItems(catalog.items)
    setPlugins(installed.plugins)
  }, [])

  const marketInstalledCount = items.filter((item) => item.installed).length

  return (
    <section className="c2a-view" id="c2a-view-plugins" data-view="plugins">
      <div className="c2a-page">
        <div className="c2a-page-head">
          <div>
            <h1 className="c2a-page-title">插件市场</h1>
            <p className="c2a-page-sub">
              插件按 npm 包安装到本机状态目录，装好后由宿主独立装载、可单独启停。插件代码在本机进程内运行，
              <strong>等同本机可信代码</strong>，请只安装你信任的来源。
            </p>
          </div>
          <div className="c2a-page-actions">
            <button
              type="button"
              className={`${styles.btn} ${styles.btnGhost}`}
              onClick={() => setProxyOpen(true)}
              title={
                proxyEffective === ""
                  ? "未设置代理（直连）。网络受限时可在这里配置"
                  : `索引拉取与插件安装走 ${proxyEffective}`
              }
            >
              <span
                className={`${styles.proxyDot} ${proxyEffective === "" ? styles.proxyDotOff : ""}`}
                aria-hidden="true"
              />
              {proxyEffective === "" ? "代理：直连" : "代理：已启用"}
            </button>
            <button type="button" className={styles.btn} disabled={busy} onClick={() => void loadAll(true)}>
              {busy ? "刷新中…" : "刷新索引"}
            </button>
          </div>
        </div>

        <div className={styles.tabs} role="tablist" aria-label="插件市场分区">
          {TABS.map((item) => {
            const count =
              item.key === "market" ? items.length : item.key === "installed" ? plugins.length : sources.length
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={tab === item.key ? "true" : "false"}
                className={`${styles.tab} ${tab === item.key ? styles.tabActive : ""}`}
                onClick={() => setTab(item.key)}
              >
                {item.label}
                {count > 0 ? <span className={styles.tabCount}>{count}</span> : null}
              </button>
            )
          })}
        </div>

        {error !== "" ? <div className={styles.errorBar}>{error}</div> : null}
        {notice !== "" ? (
          <div className={styles.noticeBar}>
            <span>{notice}</span>{" "}
            <button type="button" className={`${styles.btn} ${styles.btnGhost}`} onClick={() => setNotice("")}>
              关闭
            </button>
          </div>
        ) : null}

        {loading ? (
          <div className={styles.loading}>正在读取索引与已安装插件…</div>
        ) : tab === "market" ? (
          <MarketList
            items={items}
            sources={sources}
            sourceErrors={sourceErrors}
            stale={stale}
            cachedAt={cachedAt}
            installedCount={marketInstalledCount}
            pnpm={pnpm}
            pnpmReady={pnpmReady}
            onInstalled={onInstalled}
            onOpenInstalled={() => setTab("installed")}
          />
        ) : tab === "installed" ? (
          <InstalledList plugins={plugins} onChanged={loadInstalled} onError={setError} onNotice={setNotice} />
        ) : (
          <SourceEditor
            sources={sources}
            sourceErrors={sourceErrors}
            pnpm={pnpm}
            pnpmReady={pnpmReady}
            onChanged={() => void loadAll(false)}
            onError={setError}
            onNotice={setNotice}
          />
        )}
      </div>

      {proxyOpen ? (
        <ProxySettings
          onClose={() => setProxyOpen(false)}
          onSaved={(view) => {
            setProxyEffective(view.effective)
            setProxyOpen(false)
            setNotice(
              view.effective === ""
                ? "已清空代理设置，市场将直连（若设置了 HTTPS_PROXY 环境变量则跟随它）"
                : `已切换到 ${view.effective}，正在用新出口重新拉取索引…`,
            )
            // 换了出口，旧索引可能是「用别的代理拉的」，立刻重拉一次更符合直觉。
            void loadAll(true)
          }}
        />
      ) : null}
    </section>
  )
}
