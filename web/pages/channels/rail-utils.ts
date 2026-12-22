/**
 * 渠道管理左侧平行渠道 rail 与右侧 main 面板互斥的公共类名工具。
 *
 * 各渠道的 `.mainActive` 是各自 CSS module 的哈希类名；如果多个渠道的激活类同时留在
 * `main` 上，各家的 `> :not([data-c2a-xxx="panel"]) { display:none !important }` 会同时
 * 生效，把所有面板（包括自己的）全部藏掉，表现为右侧空白。
 */
export function mainBaseClassOf(main: HTMLElement): string {
  return main.className
    .split(/\s+/)
    .filter((token) => token !== "" && !/mainActive/i.test(token))
    .join(" ")
}

/** 选中某个渠道时清掉其它渠道残留的激活类，只保留自己的；取消选中时只移除自己的。 */
export function setMainActive(main: HTMLElement, activeClass: string, active: boolean): void {
  if (active) {
    main.className = `${mainBaseClassOf(main)} ${activeClass}`.trim()
  } else {
    main.classList.remove(activeClass)
  }
}
