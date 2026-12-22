import { beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  loadScriptOnce: vi.fn(),
  moduleIds: vi.fn(),
  instantiateModule: vi.fn(),
  hostRpcCall: vi.fn(),
}))

vi.mock("../web/api/module-loader", () => ({
  loadScriptOnce: mocks.loadScriptOnce,
  moduleIds: mocks.moduleIds,
  instantiateModule: mocks.instantiateModule,
}))
vi.mock("../web/api/rpc", () => ({ hostRpcCall: mocks.hostRpcCall }))

import { loadPluginPanel } from "../web/api/plugin-panel"

let urlSeq = 0

beforeEach(() => {
  vi.clearAllMocks()
  mocks.loadScriptOnce.mockResolvedValue(undefined)
  mocks.hostRpcCall.mockResolvedValue({ ok: true })
})

function mockBundle(id: string, exported: any) {
  let calls = 0
  mocks.moduleIds.mockImplementation(() => {
    calls += 1
    return calls <= 1 ? [] : [id]
  })
  mocks.instantiateModule.mockReturnValue(exported)
  return `/admin/plugins/client/${id}-${++urlSeq}`
}

describe("loadPluginPanel 的 ctx.locale 桩", () => {
  test("apply 用 ctx.locale.bind 注册面板时不再因 locale 缺失而失败", async () => {
    const Panel = () => null
    const url = mockBundle("locale-plugin", {
      apply(ctx: any) {
        const t = ctx.locale.bind("demo")
        ctx.locale.register("demo", { zh: { title: "演示面板" } })
        ctx.slots.register({ name: "settings.section", label: t("title") }, Panel)
      },
    })

    const result = await loadPluginPanel(url, "locale-plugin")

    expect(result.slot).toBe("settings.section")
    expect(result.component).toBe(Panel)
  })

  test("ctx.get('locale') 也能取到同一份桩（服务表与 ctx 一致）", async () => {
    const Panel = () => null
    const url = mockBundle("locale-service-plugin", {
      apply(ctx: any) {
        const locale = ctx.get("locale")
        expect(locale).toBe(ctx.locale)
        expect(typeof locale.bind).toBe("function")
        ctx.slots.register({ name: "panel" }, Panel)
      },
    })

    const result = await loadPluginPanel(url, "locale-service-plugin")

    expect(result.slot).toBe("panel")
  })

  test("locale.bind 返回的 t 用已 register 的字典翻译并支持插值", async () => {
    let translated = ""
    const url = mockBundle("locale-dict-plugin", {
      apply(ctx: any) {
        ctx.locale.register("demo", { zh: { greet: "你好 {name}" } })
        translated = ctx.locale.bind("demo")("greet", { name: "小明" })
        ctx.slots.register({ name: "panel" }, () => null)
      },
    })

    await loadPluginPanel(url, "locale-dict-plugin")

    expect(translated).toBe("你好 小明")
  })

  test("slot 的 inject() 产物作为渲染 props 带出（含 t）", async () => {
    const seen: any[] = []
    const Panel = (props: any) => {
      seen.push(props)
      return null
    }
    const url = mockBundle("inject-props-plugin", {
      apply(ctx: any) {
        const t = ctx.locale.bind("demo")
        ctx.slots.register(
          { name: "settings.section", locale: "demo", inject: () => ({ t, extra: 42 }) },
          Panel,
        )
      },
    })

    const result = await loadPluginPanel(url, "inject-props-plugin")

    expect(typeof result.props.t).toBe("function")
    expect(result.props.extra).toBe(42)
    expect(result.props.t("missing.key")).toBe("missing.key")
  })

  test("未提供 inject 的 slot 也带出 locale 兜底的 t", async () => {
    const url = mockBundle("no-inject-plugin", {
      apply(ctx: any) {
        ctx.slots.register({ name: "panel", locale: "demo" }, () => null)
      },
    })

    const result = await loadPluginPanel(url, "no-inject-plugin")

    expect(typeof result.props.t).toBe("function")
  })
})
