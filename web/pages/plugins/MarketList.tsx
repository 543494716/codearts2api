/**
 * 市场 Tab：搜索 + 源/分类筛选 + 卡片网格 + 安装确认弹层。
 *
 * 安装是**会下载代码**的动作，所以流程刻意分两步：
 * `installPlan()` 先问后端「会装什么、装到哪、跑什么命令」→ 弹层逐条展示 →
 * 用户点确认才发 `install`。这样即使误点卡片也只会看到一个说明弹层。
 */
import { useEffect, useMemo, useRef, useState } from "react"

import {
  pluginMarketApi,
  type InstallPlan,
  type MarketPlugin,
  type MarketSource,
  type SourceError,
} from "../../api/plugin-market"
import { when } from "../../utils/time"
import styles from "./index.module.less"

interface Props {
  items: MarketPlugin[]
  sources: MarketSource[]
  sourceErrors: SourceError[]
  /** 本次结果是否不是刚拉到的全量（有源失败、沿用缓存）。 */
  stale: boolean
  /** 在用缓存最近一次成功拉取的时间（0 = 从未成功过）。 */
  cachedAt: number
  installedCount: number
  pnpm: string
  /** 是否已确认 pnpm 状态；false 时不要误显示「未内置 pnpm」。 */
  pnpmReady?: boolean
  onInstalled: () => Promise<void>
  onOpenInstalled: () => void
}

/** 名称首字母（无图标时的占位）。 */
function initials(name: string): string {
  const cleaned = name.replace(/^@[^/]+\//, "")
  return cleaned.slice(0, 2).toUpperCase()
}

export function MarketList(props: Props) {
  const { items, sources, sourceErrors } = props
  const [keyword, setKeyword] = useState("")
  const [sourceId, setSourceId] = useState("")
  const [category, setCategory] = useState("")
  const [plan, setPlan] = useState<InstallPlan | null>(null)
  /** 弹层的显示开关：与 `plan` 分开，避免「正在取计划」时无 plan 可渲染。 */
  const [planOpen, setPlanOpen] = useState(false)
  const [planError, setPlanError] = useState("")
  const [installing, setInstalling] = useState(false)
  const [installLog, setInstallLog] = useState("")
  const [installError, setInstallError] = useState("")
  const [planLoading, setPlanLoading] = useState(false)

  const categories = useMemo(() => {
    const set = new Set<string>()
    for (const item of items) if (item.category !== "") set.add(item.category)
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"))
  }, [items])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return items.filter((item) => {
      if (sourceId !== "" && item.sourceId !== sourceId) return false
      if (category !== "" && item.category !== category) return false
      if (kw === "") return true
      return (
        item.name.toLowerCase().includes(kw) ||
        item.title.toLowerCase().includes(kw) ||
        item.description.toLowerCase().includes(kw) ||
        item.author.toLowerCase().includes(kw)
      )
    })
  }, [items, keyword, sourceId, category])

  const openPlan = async (item: MarketPlugin) => {
    setPlanError("")
    setInstallError("")
    setInstallLog("")
    setPlan(null)
    setPlanOpen(true)
    setPlanLoading(true)
    try {
      const result = await pluginMarketApi.installPlan(item.name, item.recommended, item.sourceId)
      setPlan(result)
    } catch (error: unknown) {
      setPlanError(error instanceof Error ? error.message : String(error))
    } finally {
      setPlanLoading(false)
    }
  }

  const closePlan = () => {
    if (installing) return
    setPlanOpen(false)
    setPlan(null)
    setPlanError("")
    setInstallError("")
    setInstallLog("")
  }

  const doInstall = async () => {
    if (plan === null || installing) return
    setInstalling(true)
    setInstallError("")
    try {
      const result = await pluginMarketApi.install(plan.name, plan.version, plan.sourceId)
      setInstallLog(result.log)
      await props.onInstalled()
      setInstalling(false)
      setPlanOpen(false)
      setPlan(null)
      setInstallLog("")
    } catch (error: unknown) {
      setInstallError(error instanceof Error ? error.message : String(error))
      setInstalling(false)
    }
  }

  // Esc 关弹层（安装中不关，避免误以为已取消）。
  useEffect(() => {
    if (!planOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !installing) {
        setPlanOpen(false)
        setPlan(null)
        setPlanError("")
        setInstallError("")
        setInstallLog("")
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [planOpen, installing])

  const confirmRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (planOpen && plan !== null && planError === "" && !planLoading && !installing) confirmRef.current?.focus()
  }, [planOpen, plan, planError, planLoading, installing])

  return (
    <>
      <div className={styles.toolbar}>
        <input
          className={styles.search}
          type="search"
          value={keyword}
          placeholder="搜索插件名、标题、描述或作者"
          aria-label="搜索插件"
          onChange={(event) => setKeyword(event.target.value)}
        />
        <select
          className={styles.select}
          value={sourceId}
          aria-label="按索引源筛选"
          onChange={(event) => setSourceId(event.target.value)}
        >
          <option value="">全部来源</option>
          {sources
            .filter((source) => source.enabled)
            .map((source) => (
              <option key={source.id} value={source.id}>
                {source.title}
              </option>
            ))}
        </select>
        {categories.length > 0 ? (
          <button
            type="button"
            className={`${styles.btn} ${category === "" ? styles.btnPrimary : ""}`}
            onClick={() => setCategory("")}
          >
            全部
          </button>
        ) : null}
      </div>

      {categories.length > 0 ? (
        <div className={styles.chipRow} role="group" aria-label="按分类筛选">
          {categories.map((item) => (
            <button
              key={item}
              type="button"
              className={`${styles.chip} ${category === item ? styles.chipActive : ""}`}
              onClick={() => setCategory(category === item ? "" : item)}
            >
              {item}
            </button>
          ))}
        </div>
      ) : null}

      {sourceErrors.length > 0 ? (
        <div className={styles.noticeBar} style={{ marginTop: 14 }}>
          {sourceErrors.map((item) => (
            <div key={item.sourceId}>
              源 <code>{item.url}</code> 拉取失败：{item.error}
            </div>
          ))}
        </div>
      ) : null}

      {props.stale && items.length > 0 ? (
        <div className={styles.noticeBar} style={{ marginTop: 14 }}>
          正在显示 {when(props.cachedAt)} 拉取的缓存结果（部分索引源暂不可用，去「索引源」页重试或检查代理）。
        </div>
      ) : null}

      {props.pnpmReady !== false && props.pnpm === "" ? (
        <div className={styles.errorBar} style={{ marginTop: 14 }}>
          本程序未内置 pnpm，安装功能不可用。把 pnpm 放到 <code>vendor/pnpm</code> 后重新打包，或用
          <code>CODEARTS2API_PNPM_BIN</code> 指定入口。
        </div>
      ) : null}

      {filtered.length === 0 ? (
        <div className={styles.empty}>
          {items.length === 0
            ? "还没有任何插件。索引源可能拉取失败或还没刷新，去「索引源」页看看。"
            : "没有匹配的插件，换个关键词或清掉筛选试试。"}
        </div>
      ) : (
        <div className={styles.grid}>
          {filtered.map((item) => (
            <article key={`${item.sourceId}:${item.name}`} className={styles.card}>
              <div className={styles.cardHead}>
                {item.icon !== "" ? (
                  <img className={styles.icon} src={item.icon} alt="" loading="lazy" />
                ) : (
                  <span className={styles.iconFallback} aria-hidden="true">
                    {initials(item.name)}
                  </span>
                )}
                <div className={styles.cardTitleWrap}>
                  <h2 className={styles.cardTitle} title={item.title}>
                    {item.title}
                  </h2>
                  <p className={styles.cardPkg} title={item.name}>
                    {item.name}
                  </p>
                </div>
              </div>

              <p className={styles.desc}>{item.description === "" ? "（该插件没有提供描述）" : item.description}</p>

              <div className={styles.tagRow}>
                <span className={`${styles.tag} ${styles.tagBrand}`}>
                  v{item.installed ? item.installedVersion : item.recommended}
                </span>
                {item.category !== "" ? <span className={styles.tag}>{item.category}</span> : null}
                {item.labels.slice(0, 3).map((label) => (
                  <span key={label} className={styles.tag}>
                    {label}
                  </span>
                ))}
                {item.author !== "" ? <span className={styles.tag}>{item.author}</span> : null}
              </div>

              <div className={styles.cardFoot}>
                {item.repository !== "" ? (
                  <a className={styles.btn} href={item.repository} target="_blank" rel="noreferrer">
                    仓库
                  </a>
                ) : item.homepage !== "" ? (
                  <a className={styles.btn} href={item.homepage} target="_blank" rel="noreferrer">
                    主页
                  </a>
                ) : null}
                <span className={styles.cardFootSpacer} />
                {item.installed ? (
                  <>
                    <span className={styles.tag}>已安装</span>
                    <button type="button" className={styles.btn} onClick={props.onOpenInstalled}>
                      管理
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    disabled={props.pnpmReady !== false && props.pnpm === ""}
                    onClick={() => void openPlan(item)}
                  >
                    安装
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}

      {planOpen ? (
        <div
          className={styles.overlay}
          role="presentation"
          onMouseDown={(event) => event.target === event.currentTarget && closePlan()}
        >
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="安装插件确认">
            <div className={styles.modalHead}>
              <h2 className={styles.modalTitle}>{installing ? "正在安装…" : "确认安装插件"}</h2>
              <span className={styles.modalSub}>
                {installing ? "安装期间会下载依赖，请勿关闭窗口。" : "安装会下载并写入文件到本机，请确认以下信息。"}
              </span>
            </div>

            <div className={styles.modalBody}>
              {planError !== "" ? (
                <div className={styles.panelError}>
                  <h3>无法获取安装信息</h3>
                  <p>{planError}</p>
                </div>
              ) : planLoading || plan === null ? (
                <div className={styles.skeleton}>
                  <div className={styles.skeletonLine} />
                  <div className={styles.skeletonLine} />
                  <div className={styles.skeletonLine} />
                </div>
              ) : (
                <>
                  <dl className={styles.kv}>
                    <dt>插件包</dt>
                    <dd>{plan.name}</dd>
                    <dt>版本</dt>
                    <dd>{plan.version === "" ? "推荐版本" : plan.version}</dd>
                    <dt>安装目标</dt>
                    <dd>{plan.dir}</dd>
                    <dt>安装命令</dt>
                    <dd>
                      <code className={styles.command}>{plan.command}</code>
                    </dd>
                  </dl>
                  {installing ? (
                    <pre className={styles.log}>{installLog === "" ? "正在解依赖…" : installLog}</pre>
                  ) : null}
                  {installError !== "" ? (
                    <div className={styles.panelError} style={{ marginTop: 12 }}>
                      <h3>安装失败</h3>
                      <p>{installError}</p>
                    </div>
                  ) : null}
                </>
              )}
            </div>

            <div className={styles.modalFoot}>
              <button type="button" className={styles.btn} onClick={closePlan} disabled={installing}>
                {installError === "" ? "取消" : "关闭"}
              </button>
              {installError === "" && planError === "" && !planLoading ? (
                <button
                  ref={confirmRef}
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={installing}
                  onClick={() => void doInstall()}
                >
                  {installing ? "安装中…" : "确认安装"}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
