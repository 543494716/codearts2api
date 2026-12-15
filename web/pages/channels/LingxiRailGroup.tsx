/**
 * 在渠道管理左侧 rail 的「平行渠道」分组里注入灵犀渠道行。
 *
 * 若 astudio2 已建好该分组，则把本行**并入同一个分组**（避免出现两个「平行渠道」标题）；
 * 否则自建分组。右侧面板与 astudio2 互斥显示。
 */
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import LingxiPanel from "../lingxi/LingxiPanel"
import styles from "./LingxiRailGroup.module.less"

const PROVIDER = "lingxi"

/** 首次挂载时 main 的原始类名（不含任何渠道的 module 哈希）。 */
let mainBaseClass: string | null = null

export function LingxiRailGroup() {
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
      // 重置为「原始类名 + 本渠道选中态」：astudio2 用的是它自己的 module 哈希，
      // 两套 .mainActive 规则会互相把对方面板藏掉，只能由最后点的那方独占。
      mainBaseClass ??= main.className
      main.className = value ? `${mainBaseClass} ${styles.mainActive}` : mainBaseClass
      main.style.position = value ? "relative" : ""
    }
    if (value) {
      document.querySelectorAll<HTMLElement>('[data-c2a-astudio2="panel"]').forEach((node) => {
        node.style.display = "none"
      })
    }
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
        row.className = "dim-jh-providerRow " + styles.row
        row.setAttribute("data-provider", PROVIDER)
        row.setAttribute("data-c2a-lingxi", "row")
        const button = document.createElement("button")
        button.type = "button"
        button.setAttribute("role", "tab")
        button.className = "dim-jh-provider " + styles.button
        button.setAttribute("aria-selected", "false")
        button.setAttribute("aria-label", "灵犀平行渠道")
        button.title = "灵犀平行渠道（lingxi/ 前缀）"
        const logo = document.createElement("span")
        logo.className = styles.logo
        logo.textContent = "LX"
        const label = document.createElement("span")
        label.className = "dim-jh-providerLabel"
        const strong = document.createElement("strong")
        strong.textContent = "灵犀 (lingxi)"
        const sub = document.createElement("small")
        sub.className = "dim-jh-providerSub"
        sub.textContent = "独立账号池 · 每日签到"
        label.append(strong, sub)
        button.append(logo, label)
        button.addEventListener("click", (event) => {
          event.stopPropagation()
          apply(true)
        })
        row.appendChild(button)
        rowRef.current = row
      }

      const row = rowRef.current
      if (row.parentElement === null) {
        const astudioGroup = rail.querySelector<HTMLElement>('[data-c2a-astudio2="group"]')
        if (astudioGroup !== null) {
          astudioGroup.appendChild(row)
        } else {
          const pinned = rail.querySelector<HTMLElement>(".dim-jh-railPinned")
          const own = document.createElement("div")
          own.className = "dim-jh-railGroup " + styles.group
          own.setAttribute("data-c2a-lingxi", "group")
          const title = document.createElement("div")
          title.className = "dim-jh-railGroupTitle"
          title.textContent = "平行渠道"
          own.append(title, row)
          if (pinned?.nextElementSibling) rail.insertBefore(own, pinned.nextElementSibling)
          else rail.appendChild(own)
        }
      } else if (!row.parentElement.isConnected) {
        row.remove()
      }

      if (!panelRef.current) {
        const panel = document.createElement("div")
        panel.className = styles.panelHost
        panel.setAttribute("data-c2a-lingxi", "panel")
        panel.style.display = "none"
        panelRef.current = panel
        setPanelHost(panel)
      }
      if (panelRef.current.parentElement !== main) main.appendChild(panelRef.current)

      // 被 astudio2 抢走选中态时（它重写了 main 的 className），自动收起自己。
      if (!(main as any)._c2aLingxiWatch) {
        ;(main as any)._c2aLingxiWatch = true
        new MutationObserver(() => {
          if (activeRef.current && !main.classList.contains(styles.mainActive)) apply(false)
        }).observe(main, { attributes: true, attributeFilter: ["class"] })
      }

      if (!(rail as any)._c2aLingxiClick) {
        ;(rail as any)._c2aLingxiClick = true
        rail.addEventListener(
          "click",
          (event) => {
            const target = event.target as HTMLElement
            if (target.closest("[data-c2a-lingxi]")) return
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
        if (activeRef.current) main.className = "dim-jh-panel"
      }
    }
  }, [])

  return <>{panelHost && active ? createPortal(<LingxiPanel />, panelHost) : null}</>
}
