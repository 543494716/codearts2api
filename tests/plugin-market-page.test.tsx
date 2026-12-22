/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test"

/**
 * 插件市场页的行为测试。
 *
 * 重点只覆盖「出错时用户看到什么」—— 正常路径靠后端单测与真机验证，
 * 而白屏/静默失败这类问题最容易在界面上漏掉，也正是这里要钉死的。
 */
const mocks = vi.hoisted(() => ({
  catalog: vi.fn(),
  refresh: vi.fn(),
  sources: vi.fn(),
  installed: vi.fn(),
  installPlan: vi.fn(),
  install: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  restart: vi.fn(),
  uninstall: vi.fn(),
  addSource: vi.fn(),
  patchSource: vi.fn(),
  removeSource: vi.fn(),
  proxy: vi.fn(),
  proxyCandidates: vi.fn(),
  saveProxy: vi.fn(),
  testProxy: vi.fn(),
  loadPluginPanel: vi.fn(),
}))

vi.mock("../web/api/plugin-market", () => ({
  pluginMarketApi: {
    catalog: mocks.catalog,
    refresh: mocks.refresh,
    sources: mocks.sources,
    installed: mocks.installed,
    installPlan: mocks.installPlan,
    install: mocks.install,
    start: mocks.start,
    stop: mocks.stop,
    restart: mocks.restart,
    uninstall: mocks.uninstall,
    addSource: mocks.addSource,
    patchSource: mocks.patchSource,
    removeSource: mocks.removeSource,
    proxy: mocks.proxy,
    proxyCandidates: mocks.proxyCandidates,
    saveProxy: mocks.saveProxy,
    testProxy: mocks.testProxy,
    clientUrl: (slug: string) => `/admin/plugins/client/${slug}`,
  },
}))

vi.mock("../web/api/plugin-panel", () => ({ loadPluginPanel: mocks.loadPluginPanel }))

import PluginsPage from "../web/pages/plugins/index"
import { PluginPanel } from "../web/pages/plugins/PluginPanel"

const SOURCE = {
  id: "builtin-community",
  url: "https://awesome-dsh-plugin.com/index.json",
  title: "社区源",
  builtin: true,
  enabled: true,
  lastFetchedAt: 1_700_000_000_000,
  lastError: "",
  pluginCount: 1,
  cachedAt: 1_700_000_000_000,
}

const PLUGIN = {
  name: "@demo/logger",
  title: "日志增强",
  description: "把请求日志写到本地文件",
  icon: "",
  author: "demo",
  homepage: "",
  repository: "",
  category: "诊断",
  labels: ["日志"],
  versions: [
    {
      version: "1.0.0",
      publishTimestamp: 1_700_000_000,
      kind: "npm" as const,
      registry: "",
      spec: "@demo/logger@1.0.0",
      engines: "",
      prerelease: false,
    },
  ],
  recommended: "1.0.0",
  sourceId: SOURCE.id,
  sourceTitle: SOURCE.title,
  installed: false,
  installedVersion: "",
}

const PROXY_VIEW = {
  setting: { url: "", input: "", updatedAt: 0 },
  effective: "",
  effectiveFrom: "direct" as const,
  envProxy: "",
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.catalog.mockResolvedValue({ items: [PLUGIN], sources: [SOURCE], errors: [], stale: false, cachedAt: 0 })
  mocks.refresh.mockResolvedValue({ items: [PLUGIN], sources: [SOURCE], errors: [], stale: false, cachedAt: 0 })
  mocks.sources.mockResolvedValue({ sources: [SOURCE], pnpm: "C:\\app\\vendor\\pnpm\\bin\\pnpm.cjs" })
  mocks.installed.mockResolvedValue({ plugins: [] })
  mocks.proxy.mockResolvedValue(PROXY_VIEW)
  mocks.proxyCandidates.mockResolvedValue({ candidates: [], current: PROXY_VIEW })
  mocks.saveProxy.mockResolvedValue(PROXY_VIEW)
  mocks.testProxy.mockResolvedValue({ ok: true, message: "代理可用（120 ms）", via: "", elapsedMs: 120, url: "" })
})

afterEach(cleanup)

test("插件市场：源拉取失败在页面上显示为可读错误，不是空白", async () => {
  mocks.catalog.mockResolvedValue({
    items: [],
    sources: [{ ...SOURCE, lastError: "HTTP 502 Bad Gateway" }],
    errors: [{ sourceId: SOURCE.id, url: SOURCE.url, error: "HTTP 502 Bad Gateway" }],
    stale: true,
    cachedAt: 0,
  })

  render(<PluginsPage />)

  await waitFor(() => expect(screen.getByText(/HTTP 502 Bad Gateway/)).toBeTruthy())
  // 没有插件时给出下一步指引，而不是只剩一片空白
  expect(screen.getByText(/去「索引源」页看看/)).toBeTruthy()
})

test("插件市场：未内置 pnpm 时明确禁用安装并说明补救方式", async () => {
  mocks.sources.mockResolvedValue({ sources: [SOURCE], pnpm: "" })

  render(<PluginsPage />)

  await waitFor(() => expect(screen.getByText(/本程序未内置 pnpm/)).toBeTruthy())
  const installButton = screen.getByRole("button", { name: "安装" }) as HTMLButtonElement
  expect(installButton.disabled).toBe(true)
})

test("插件市场：首屏缓存已渲染但 pnpm 状态尚未确认时，不误报未内置 pnpm", async () => {
  // 后台 /sources 还在路上（挂起），此时首屏缓存已让市场列表出现。
  mocks.sources.mockImplementation(() => new Promise(() => {}))

  render(<PluginsPage />)

  const install = (await screen.findByRole("button", { name: "安装" })) as HTMLButtonElement
  expect(install.disabled).toBe(false)
  expect(screen.queryByText(/本程序未内置 pnpm/)).toBeNull()
})

test("插件市场：安装先弹确认框，展示目标目录与命令后才真正安装", async () => {
  mocks.installPlan.mockResolvedValue({
    name: PLUGIN.name,
    version: "1.0.0",
    spec: "@demo/logger@1.0.0",
    slug: "demo__logger",
    dir: "C:\\home\\plugins\\demo__logger",
    sourceId: SOURCE.id,
    registry: "",
    command: 'node "pnpm.cjs" add @demo/logger@1.0.0 --dir "C:\\home\\plugins\\demo__logger"',
    pnpm: "C:\\app\\vendor\\pnpm\\bin\\pnpm.cjs",
  })
  mocks.install.mockResolvedValue({ plugin: { ...PLUGIN, installed: true }, log: "" })

  render(<PluginsPage />)

  const install = await screen.findByRole("button", { name: "安装" })
  fireEvent.click(install)

  const dialog = await screen.findByRole("dialog", { name: "安装插件确认" })
  expect(dialog.textContent).toContain("C:\\home\\plugins\\demo__logger")
  expect(dialog.textContent).toContain("@demo/logger@1.0.0")
  // 还没确认，不能下载任何东西
  expect(mocks.install).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole("button", { name: "确认安装" }))
  await waitFor(() => expect(mocks.install).toHaveBeenCalledWith("@demo/logger", "1.0.0", SOURCE.id))
})

test("面板：加载失败时显示错误卡片与缺失模块名，不白屏", async () => {
  mocks.loadPluginPanel.mockRejectedValue(
    new Error("本宿主不提供模块 @deepseek-ai/dsh-client-chat-ui（插件依赖了未内置的前端库）"),
  )

  render(
    <PluginPanel
      plugin={{
        name: "@demo/logger",
        slug: "demo__logger",
        version: "1.0.0",
        spec: "@demo/logger@1.0.0",
        sourceId: SOURCE.id,
        installedAt: 1_700_000_000_000,
        enabled: true,
        status: "running",
        lastError: "",
        routes: [],
        running: true,
        dir: "C:\\home\\plugins\\demo__logger",
        hasClient: true,
        clientPlatform: "web",
      }}
      onClose={() => {}}
    />,
  )

  await waitFor(() => expect(screen.getByRole("heading", { name: "面板加载失败" })).toBeTruthy())
  expect(screen.getByText(/本宿主不提供模块 @deepseek-ai\/dsh-client-chat-ui/)).toBeTruthy()
  // 命中「本宿主不提供」时提示「可以继续在后台运行」，避免误以为整个插件坏了
  expect(screen.getByText(/它可以继续在后台运行/)).toBeTruthy()
})

test("已安装：装载失败的插件把原因直接显示在行内", async () => {
  mocks.installed.mockResolvedValue({
    plugins: [
      {
        name: "@demo/broken",
        slug: "demo__broken",
        version: "0.1.0",
        spec: "@demo/broken@0.1.0",
        sourceId: SOURCE.id,
        installedAt: 1_700_000_000_000,
        enabled: true,
        status: "failed",
        lastError: "插件缺少依赖 @deepseek-ai/cordis（安装不完整，请重新安装）",
        routes: [],
        running: false,
        dir: "C:\\home\\plugins\\demo__broken",
        hasClient: false,
        clientPlatform: "",
      },
    ],
  })

  render(<PluginsPage />)

  fireEvent.click(await screen.findByRole("tab", { name: /已安装/ }))
  await waitFor(() => expect(screen.getByText(/插件缺少依赖 @deepseek-ai\/cordis/)).toBeTruthy())
})

/* ── 代理设置弹窗 ─────────────────────────────────────────────────────── */

test("代理设置：页头按钮显示当前出口状态，未设置时为直连", async () => {
  render(<PluginsPage />)

  const button = await screen.findByRole("button", { name: /代理：直连/ })
  expect(button).toBeTruthy()
})

test("代理设置：弹窗列出检测到的本机代理，点击即可填入输入框", async () => {
  mocks.proxyCandidates.mockResolvedValue({
    candidates: [
      { url: "http://127.0.0.1:7897", port: 7897, origin: "port" as const, alive: true },
      { url: "http://127.0.0.1:1080", port: 1080, origin: "system" as const, alive: true },
    ],
    current: PROXY_VIEW,
  })

  render(<PluginsPage />)
  fireEvent.click(await screen.findByRole("button", { name: /代理：直连/ }))

  const dialog = await screen.findByRole("dialog", { name: "代理连接设置" })
  await waitFor(() => expect(dialog.textContent).toContain("http://127.0.0.1:7897"))
  expect(dialog.textContent).toContain("系统代理")

  const candidate = screen.getByRole("button", { name: /http:\/\/127\.0\.0\.1:7897/ })
  fireEvent.click(candidate)

  const input = screen.getByLabelText("代理地址") as HTMLInputElement
  expect(input.value).toBe("http://127.0.0.1:7897")
})

test("代理设置：只填端口时提示将补成 127.0.0.1，保存后按归一化结果提交", async () => {
  mocks.saveProxy.mockResolvedValue({
    setting: { url: "http://127.0.0.1:7897", input: "7897", updatedAt: 1 },
    effective: "http://127.0.0.1:7897",
    effectiveFrom: "settings" as const,
    envProxy: "",
  })

  render(<PluginsPage />)
  fireEvent.click(await screen.findByRole("button", { name: /代理：直连/ }))
  await screen.findByRole("dialog", { name: "代理连接设置" })

  const input = screen.getByLabelText("代理地址") as HTMLInputElement
  fireEvent.change(input, { target: { value: "7897" } })
  // 只输端口时给用户看到最终会用什么地址，避免「保存了但不确定」的猜疑
  expect(screen.getByText(/将使用：http:\/\/127\.0\.0\.1:7897/)).toBeTruthy()

  fireEvent.click(screen.getByRole("button", { name: "保存" }))
  await waitFor(() => expect(mocks.saveProxy).toHaveBeenCalledWith("7897"))
  // 换了出口要立刻用新代理重拉索引
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalled())
})

test("代理设置：测试失败时把原因直接显示出来，而不是静默", async () => {
  mocks.testProxy.mockResolvedValue({
    ok: false,
    message: "代理不可用：connect ECONNREFUSED 127.0.0.1:7897（检查代理是否开启、端口是否正确）",
    via: "http://127.0.0.1:7897",
    elapsedMs: 30,
    url: "http://127.0.0.1:7897",
  })

  render(<PluginsPage />)
  fireEvent.click(await screen.findByRole("button", { name: /代理：直连/ }))
  await screen.findByRole("dialog", { name: "代理连接设置" })

  fireEvent.change(screen.getByLabelText("代理地址"), { target: { value: "7897" } })
  fireEvent.click(screen.getByRole("button", { name: "测试当前连接" }))

  await waitFor(() => expect(screen.getByText(/代理不可用：connect ECONNREFUSED/)).toBeTruthy())
})

test("代理设置：保存非法地址时把后端给的原因显示在弹窗里，弹窗不关闭", async () => {
  mocks.saveProxy.mockRejectedValue(new Error("不支持的代理协议 ftp，仅支持 http / https / socks5 / socks5h"))

  render(<PluginsPage />)
  fireEvent.click(await screen.findByRole("button", { name: /代理：直连/ }))
  await screen.findByRole("dialog", { name: "代理连接设置" })

  fireEvent.change(screen.getByLabelText("代理地址"), { target: { value: "ftp://127.0.0.1:21" } })
  fireEvent.click(screen.getByRole("button", { name: "保存" }))

  await waitFor(() => expect(screen.getByText(/不支持的代理协议 ftp/)).toBeTruthy())
  // 出错时弹窗必须还开着，用户的输入不能丢
  expect(screen.getByRole("dialog", { name: "代理连接设置" })).toBeTruthy()
})
