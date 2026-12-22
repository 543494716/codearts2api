/**
 * 在渠道管理左侧 rail 的「跨渠道」之后注入一个独立平行渠道分组：astudio2。
 * 点击该渠道行时，在右侧主面板渲染 astudio2 管理面板；点回上游渠道时自动收起。
 * 与 ModelsPanelHost 同款做法：MutationObserver 找锚点 → 原生 host → createPortal。
 */
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import Astudio2Panel from "../astudio2/Astudio2Panel"
import styles from "./Astudio2RailGroup.module.less"
import { setMainActive } from "./rail-utils"

const PROVIDER = "astudio2"

export function Astudio2RailGroup() {
  const [panelHost, setPanelHost] = useState<HTMLElement | null>(null)
  const [active, setActive] = useState(false)
  const activeRef = useRef(false)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  const apply = (value: boolean) => {
    activeRef.current = value
    setActive(value)
    const panel = panelRef.current
    const main = document.querySelector<HTMLElement>("main.dim-jh-panel")
    if (panel) panel.style.display = value ? "" : "none"
    if (main) {
      main.style.position = value ? "relative" : ""
      setMainActive(main, styles.mainActive, value)
    }
    // 同步左侧选中态：astudio2 行 vs 上游渠道行。
    const own = rowRef.current?.querySelector("button")
    own?.setAttribute("aria-selected", value ? "true" : "false")
    if (value) {
      document.querySelectorAll<HTMLElement>(".dim-jh-railScroll button.dim-jh-provider").forEach((b) => {
        if (b !== own) b.setAttribute("aria-selected", "false")
      })
    }
  }

  useEffect(() => {
    const ensure = () => {
      const rail = document.querySelector<HTMLElement>(".dim-jh-railScroll")
      const main = document.querySelector<HTMLElement>("main.dim-jh-panel")
      if (!rail || !main) return

      if (!rowRef.current) {
        const row = document.createElement("div")
        row.className = "dim-jh-railGroup " + styles.group
        row.setAttribute("data-c2a-astudio2", "group")
        const title = document.createElement("div")
        title.className = "dim-jh-railGroupTitle"
        title.textContent = "平行渠道"
        const line = document.createElement("div")
        line.className = "dim-jh-providerRow " + styles.row
        line.setAttribute("data-provider", PROVIDER)
        const button = document.createElement("button")
        button.type = "button"
        button.setAttribute("role", "tab")
        button.className = "dim-jh-provider " + styles.button
        button.setAttribute("aria-selected", "false")
        button.setAttribute("aria-label", "AStudio 平行渠道")
        button.title = "AStudio 平行渠道（astudio2/ 前缀）"
        const logo = document.createElement("span")
        logo.className = styles.logo
        logo.textContent = "A2"
        const label = document.createElement("span")
        label.className = "dim-jh-providerLabel"
        const strong = document.createElement("strong")
        strong.textContent = "AStudio (astudio2)"
        const sub = document.createElement("small")
        sub.className = "dim-jh-providerSub"
        sub.textContent = "独立账号池 · 自动签到"
        label.append(strong, sub)
        button.append(logo, label)
        button.addEventListener("click", (event) => {
          event.stopPropagation()
          apply(true)
        })
        line.appendChild(button)
        row.append(title, line)
        rowRef.current = row
      }

      // 红线位置：跨渠道块之后、第一个「已打开/已关闭」分组之前。
      const pinned = rail.querySelector<HTMLElement>(".dim-jh-railPinned")
      const firstGroup = rail.querySelector<HTMLElement>(".dim-jh-railGroup:not([data-c2a-astudio2])")
      const row = rowRef.current
      if (row.parentElement !== rail) {
        if (pinned?.nextElementSibling) rail.insertBefore(row, pinned.nextElementSibling)
        else if (firstGroup) rail.insertBefore(row, firstGroup)
        else rail.appendChild(row)
      }

      if (!panelRef.current) {
        const panel = document.createElement("div")
        panel.className = styles.panelHost
        panel.setAttribute("data-c2a-astudio2", "panel")
        panel.style.display = "none"
        panelRef.current = panel
        setPanelHost(panel)
      }
      if (panelRef.current.parentElement !== main) main.appendChild(panelRef.current)

      // 用户点上游任意渠道 → 收起 astudio2。用捕获阶段的事件委托，避免依赖
      // 上游 React 重渲染后的 aria-selected（它始终有一个渠道是选中态）。
      if (!(rail as any)._c2aAstudio2Click) {
        ;(rail as any)._c2aAstudio2Click = true
        rail.addEventListener(
          "click",
          (event) => {
            const target = event.target as HTMLElement
            // 只忽略自己的行；不能忽略 [data-c2a-astudio2] 分组容器，因为其它平行渠道的行
            // 都挂在 astudio2 创建的分组里，否则切换其它渠道时 astudio2 不会退出选中态。
            if (target.closest('[data-provider="astudio2"]')) return
            if (target.closest("button.dim-jh-provider") && activeRef.current) apply(false)
          },
          true,
        )
      }
    }

    ensure()
    const observer = new MutationObserver(() => ensure())
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      rowRef.current?.remove()
      panelRef.current?.remove()
      rowRef.current = null
      panelRef.current = null
      const main = document.querySelector<HTMLElement>("main.dim-jh-panel")
      if (main) {
        main.style.position = ""
        main.classList.remove(styles.mainActive)
      }
    }
  }, [])

  return <>{panelHost && active ? createPortal(<Astudio2Panel />, panelHost) : null}</>
}
