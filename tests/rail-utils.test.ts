/** @vitest-environment jsdom */
import { expect, test } from "vite-plus/test"

import { mainBaseClassOf, setMainActive } from "../web/pages/channels/rail-utils"

test("setMainActive 独占激活类：切换渠道时不累积其它渠道的 mainActive", () => {
  const main = document.createElement("main")
  main.className = "dim-jh-panel upstream-extra"

  setMainActive(main, "_mainActive_a_1", true)
  expect(main.className).toBe("dim-jh-panel upstream-extra _mainActive_a_1")

  // 切到另一个渠道：旧的 mainActive 必须被清掉，否则两套隐藏规则会同时生效导致全空白。
  setMainActive(main, "_mainActive_b_2", true)
  expect(main.className).toBe("dim-jh-panel upstream-extra _mainActive_b_2")

  setMainActive(main, "_mainActive_b_2", false)
  expect(main.className).toBe("dim-jh-panel upstream-extra")
  expect(mainBaseClassOf(main)).toBe("dim-jh-panel upstream-extra")
})
