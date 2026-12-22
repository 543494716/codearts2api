import assert from "node:assert/strict"
import { describe, test } from "vite-plus/test"

import { hostRequire, UI_PRIMITIVES } from "../web/api/module-loader.ts"

describe("react/jsx-runtime 桩", () => {
  test("第三参数 key 不会被当成 children（void 元素不再触发 React #137）", () => {
    const runtime = hostRequire("react/jsx-runtime") as any
    const element = runtime.jsx("input", { type: "checkbox" }, "key-1")
    assert.equal(element.key, "key-1")
    assert.equal(element.props.children, undefined)
  })

  test("jsxs 的 children 原样保留", () => {
    const runtime = hostRequire("react/jsx-runtime") as any
    const element = runtime.jsxs("div", { children: ["a", "b"] }, "k")
    assert.equal(element.key, "k")
    assert.deepEqual(element.props.children, ["a", "b"])
  })
})

describe("UI primitives 桩", () => {
  test("dsh-codearts 用到的组件都已提供（否则 React #130）", () => {
    const ui = hostRequire(UI_PRIMITIVES) as any
    for (const name of ["Button", "Tag", "Input", "Checkbox", "Switch", "SegmentedTabs", "StateDot"]) {
      assert.equal(typeof ui[name], "function", `缺少 primitive: ${name}`)
    }
  })
})
