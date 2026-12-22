/**
 * 新增 4 个平行渠道（KroWorkcn / KroWork / KBot / QuWork2）通用的左侧 rail 分组行。
 *
 * 复用现有平行渠道的注入方式：MutationObserver 找 `.dim-jh-railScroll`，
 * 把行挂进「平行渠道」分组（没有就自建），选中时在 `main.dim-jh-panel` 里 portal 出对应面板。
 */
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import { PARALLEL_CHANNELS } from "../parallel/channels"
import { ParallelPanel } from "../parallel/ParallelPanel"
import styles from "./ParallelRailGroup.module.less"
import { setMainActive } from "./rail-utils"

export function ParallelRailGroup({ channel }: { channel: string }) {
  const ui = PARALLEL_CHANNELS[channel]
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
      setMainActive(main, styles.mainActive, value)
      main.style.position = value ? "relative" : ""
    }
    if (value) {
      document
        .querySelectorAll<HTMLElement>(
          '[data-c2a-astudio2="panel"],[data-c2a-lingxi="panel"],[data-c2a-kuku="panel"],[data-c2a-dumate="panel"],[data-c2a-parallel-panel]',
        )
        .forEach((node) => {
          if (node !== panel) node.style.display = "none"
        })
    }
    const own = rowRef.current?.querySelector("button")
    own?.setAttribute("aria-selected", value ? "true" : "false")
    if (value) {
      document.querySelectorAll<HTMLElement>(".dim-jh-railScroll button.dim-jh-provider").forEach((button) => {
        if (button !== own) button.setAttribute("aria-selected", "false")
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
        row.setAttribute("data-provider", ui.slug)
        row.setAttribute("data-c2a-parallel-row", ui.slug)
        const button = document.createElement("button")
        button.type = "button"
        button.setAttribute("role", "tab")
        button.className = "dim-jh-provider " + styles.button
        button.setAttribute("aria-selected", "false")
        button.setAttribute("aria-label", `${ui.title}平行渠道`)
        button.title = `${ui.title}平行渠道（${ui.prefix}/ 前缀）`
        const logo = document.createElement("span")
        logo.className = styles.logo
        logo.textContent = ui.short
        const label = document.createElement("span")
        label.className = "dim-jh-providerLabel"
        const strong = document.createElement("strong")
        strong.textContent = `${ui.title} (${ui.prefix})`
        const sub = document.createElement("small")
        sub.className = "dim-jh-providerSub"
        sub.textContent = ui.railSub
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
        const group =
          rail.querySelector<HTMLElement>('[data-c2a-astudio2="group"]') ??
          rail.querySelector<HTMLElement>('[data-c2a-lingxi="group"]') ??
          rail.querySelector<HTMLElement>('[data-c2a-parallel-group]')
        if (group !== null) {
          group.appendChild(row)
        } else {
          const pinned = rail.querySelector<HTMLElement>(".dim-jh-railPinned")
          const own = document.createElement("div")
          own.className = "dim-jh-railGroup " + styles.group
          own.setAttribute("data-c2a-parallel-group", "1")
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
        panel.setAttribute("data-c2a-parallel-panel", ui.slug)
        panel.style.display = "none"
        panelRef.current = panel
        setPanelHost(panel)
      }
      if (panelRef.current.parentElement !== main) main.appendChild(panelRef.current)

      const flag = main as HTMLElement & { _c2aParallelWatch?: boolean }
      if (flag._c2aParallelWatch !== true) {
        flag._c2aParallelWatch = true
        new MutationObserver(() => {
          if (activeRef.current && !main.classList.contains(styles.mainActive)) apply(false)
        }).observe(main, { attributes: true, attributeFilter: ["class"] })
      }

      // 每个渠道实例都要各自注册监听（之前共用一个标记时只有第一个实例能收到点击，
      // 其它实例切走后 active 状态不会退出）。
      const railFlag = rail as HTMLElement & Record<string, unknown>
      const clickFlag = `_c2aParallelClick_${ui.slug}`
      if (railFlag[clickFlag] !== true) {
        railFlag[clickFlag] = true
        rail.addEventListener(
          "click",
          (event) => {
            const target = event.target as HTMLElement
            if (target.closest(`[data-c2a-parallel-row="${ui.slug}"]`)) return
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
      if (main && activeRef.current) {
        main.style.position = ""
        main.classList.remove(styles.mainActive)
      }
    }
  }, [ui.slug, ui.prefix, ui.short, ui.title, ui.railSub])

  return <>{panelHost && active ? createPortal(<ParallelPanel channel={channel} />, panelHost) : null}</>
}
