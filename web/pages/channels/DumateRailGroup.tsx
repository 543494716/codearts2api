/**
 * 在渠道管理左侧 rail 的「平行渠道」分组里注入百度搭子渠道行。
 *
 * 与 astudio2 / lingxi 三方互斥：任一渠道选中时，另外两个面板立即隐藏；
 * 自己被别人抢走选中态时（main 的 className 被重写）自动收起。
 */
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import DumatePanel from "../dumate/DumatePanel"
import styles from "./DumateRailGroup.module.less"

const PROVIDER = "dumate"

/** 首次挂载时 main 的原始类名（不含任何渠道的 module 哈希）。 */
let mainBaseClass: string | null = null

export function DumateRailGroup() {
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
      // 重置为「原始类名 + 本渠道选中态」：各渠道的 .mainActive 是各自的 module 哈希，
      // 两套规则会互相把对方面板藏掉，只能由最后点的那方独占。
      mainBaseClass ??= main.className
      main.className = value ? `${mainBaseClass} ${styles.mainActive}` : mainBaseClass
      main.style.position = value ? "relative" : ""
    }
    if (value) {
      document
        .querySelectorAll<HTMLElement>('[data-c2a-astudio2="panel"],[data-c2a-lingxi="panel"]')
        .forEach((node) => {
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
        row.setAttribute("data-c2a-dumate", "row")
        const button = document.createElement("button")
        button.type = "button"
        button.setAttribute("role", "tab")
        button.className = "dim-jh-provider " + styles.button
        button.setAttribute("aria-selected", "false")
        button.setAttribute("aria-label", "百度搭子平行渠道")
        button.title = "百度搭子平行渠道（dumate/ 前缀）"
        const logo = document.createElement("span")
        logo.className = styles.logo
        logo.textContent = "DZ"
        const label = document.createElement("span")
        label.className = "dim-jh-providerLabel"
        const strong = document.createElement("strong")
        strong.textContent = "百度搭子 (dumate)"
        const sub = document.createElement("small")
        sub.className = "dim-jh-providerSub"
        sub.textContent = "百度搭子 · 浏览器登录"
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
        // 并进已有的「平行渠道」分组，避免冒出第二个同名标题。
        const group =
          rail.querySelector<HTMLElement>('[data-c2a-astudio2="group"]') ??
          rail.querySelector<HTMLElement>('[data-c2a-lingxi="group"]')
        if (group !== null) {
          group.appendChild(row)
        } else {
          const pinned = rail.querySelector<HTMLElement>(".dim-jh-railPinned")
          const own = document.createElement("div")
          own.className = "dim-jh-railGroup " + styles.group
          own.setAttribute("data-c2a-dumate", "group")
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
        panel.setAttribute("data-c2a-dumate", "panel")
        panel.style.display = "none"
        panelRef.current = panel
        setPanelHost(panel)
      }
      if (panelRef.current.parentElement !== main) main.appendChild(panelRef.current)

      // 被别的渠道抢走选中态时（它重写了 main 的 className），自动收起自己。
      const flag = main as HTMLElement & { _c2aDumateWatch?: boolean }
      if (flag._c2aDumateWatch !== true) {
        flag._c2aDumateWatch = true
        new MutationObserver(() => {
          if (activeRef.current && !main.classList.contains(styles.mainActive)) apply(false)
        }).observe(main, { attributes: true, attributeFilter: ["class"] })
      }

      const railFlag = rail as HTMLElement & { _c2aDumateClick?: boolean }
      if (railFlag._c2aDumateClick !== true) {
        railFlag._c2aDumateClick = true
        rail.addEventListener(
          "click",
          (event) => {
            const target = event.target as HTMLElement
            if (target.closest("[data-c2a-dumate]")) return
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

  return <>{panelHost && active ? createPortal(<DumatePanel />, panelHost) : null}</>
}
