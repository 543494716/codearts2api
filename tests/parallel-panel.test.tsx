/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vite-plus/test"

import { ParallelPanel } from "../web/pages/parallel/ParallelPanel"

function beijingDay(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
}

const ACCOUNT = {
  id: "acc_1",
  name: "测试账号",
  enabled: true,
  userId: "u-123",
  models: 1,
  balance: { remaining: 88, total: 100, unit: "积分" },
  checkin: { day: beijingDay(), state: "done", message: "已领取 10 积分" },
  error: "",
  lastCheckedAt: Date.now(),
}

const MODEL = {
  id: "KroWorkcn/model-1",
  slug: "KroWorkcn/model-1",
  rawId: "model-1",
  name: "模型一",
  available: true,
  contextWindow: 128000,
  maxTokens: 8192,
  toolCall: true,
  images: false,
  reasoning: true,
}

const RESPONSES: Record<string, unknown> = {
  "/admin/api/kroworkcn/system": {
    slug: "kroworkcn",
    prefix: "KroWorkcn",
    displayName: "KroWork 国内版",
    accounts: 1,
    models: 1,
  },
  "/admin/api/kroworkcn/endpoint": {
    baseUrl: "/v1",
    baseUrls: ["http://192.168.1.2:8080/v1"],
    apiKey: "sk-test",
    modelsPath: "/v1/models",
    chatPath: "/v1/chat/completions",
    prefix: "KroWorkcn/",
  },
  "/admin/api/kroworkcn/accounts": { accounts: [ACCOUNT], selectedId: "acc_1" },
  "/admin/api/kroworkcn/models": { models: [MODEL], hidden: [] },
  "/admin/api/kroworkcn/settings": { rotate: true, autoCheckin: false, checkinHour: 9 },
  "/admin/api/quwork2/system": {
    slug: "quwork2",
    prefix: "QuWork2",
    displayName: "QuWork",
    accounts: 2,
    models: 1,
    supportsCheckin: true,
  },
  "/admin/api/quwork2/endpoint": {
    baseUrl: "/v1",
    baseUrls: [],
    apiKey: "sk-test",
    modelsPath: "/v1/models",
    chatPath: "/v1/chat/completions",
    prefix: "QuWork2/",
  },
  "/admin/api/quwork2/accounts": {
    selectedId: "qw_1",
    accounts: [
      {
        id: "qw_1",
        name: "网页登录账号",
        enabled: true,
        userId: "u-web",
        creditsAvailable: true,
        models: 1,
        credits: {
          total: 120,
          permanent: 100,
          limited: 10,
          subscription: 10,
          expiresAt: Date.now() + 86400_000,
        },
        reward: { day: beijingDay(), state: "done", message: "签到成功，+5 积分" },
        error: "",
        lastCheckedAt: Date.now(),
      },
      {
        id: "qw_2",
        name: "仅模型令牌账号",
        enabled: true,
        userId: "u-token",
        creditsAvailable: false,
        models: 1,
        error: "",
        lastCheckedAt: Date.now(),
      },
    ],
  },
  "/admin/api/quwork2/models": {
    models: [
      {
        id: "QuWork2/glm-5",
        slug: "QuWork2/glm-5",
        rawId: "glm-5",
        name: "GLM 5",
        available: true,
        contextWindow: 65536,
        maxTokens: 4096,
        toolCall: true,
      },
    ],
    hidden: [],
  },
  "/admin/api/quwork2/settings": { rotate: false, strategy: "round-robin", autoCheckin: false, checkinHour: 9 },
  "/admin/api/krowork/system": {
    slug: "krowork",
    prefix: "KroWork",
    displayName: "KroWork 国际版",
    accounts: 0,
    models: 0,
  },
  "/admin/api/krowork/endpoint": {
    baseUrl: "/v1",
    baseUrls: [],
    apiKey: "sk-test",
    modelsPath: "/v1/models",
    chatPath: "/v1/chat/completions",
    prefix: "KroWork/",
  },
  "/admin/api/krowork/accounts": { accounts: [], selectedId: "" },
  "/admin/api/krowork/models": { models: [], hidden: [] },
  "/admin/api/krowork/settings": {
    rotate: false,
    proxy: { enabled: false, type: "http", host: "", port: 7890, username: "", password: "" },
  },
  "/admin/api/krowork/proxy/test": {
    ok: true,
    status: 200,
    latencyMs: 15,
    message: "代理连接成功（HTTP 200，15ms）",
  },
}

interface RecordedRequest {
  path: string
  method: string
  body: string
}

const REQUESTS: RecordedRequest[] = []

function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const path = raw.replace(/^https?:\/\/[^/]+/, "").split("?")[0]
  REQUESTS.push({
    path,
    method: (init?.method ?? "GET").toUpperCase(),
    body: typeof init?.body === "string" ? init.body : "",
  })
  const payload = RESPONSES[path] ?? {}
  return Promise.resolve(
    new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }),
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  REQUESTS.length = 0
})

test("平行渠道面板：按概览/账号/模型/签到/设置分页渲染", async () => {
  vi.stubGlobal("fetch", vi.fn(mockFetch))
  render(<ParallelPanel channel="kroworkcn" />)

  await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toBeTruthy())
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("KroWorkcn/")

  for (const label of ["概览", "账号", "模型", "签到", "设置"]) {
    expect(screen.getByRole("button", { name: label })).toBeTruthy()
  }
  // 概览里展示接入信息与账号统计
  expect(screen.getAllByText("/v1").length).toBeGreaterThan(0)
  expect(screen.getAllByText("1 / 1").length).toBe(2)

  // 账号页：表格 + 余额 + 今日签到
  fireEvent.click(screen.getByRole("button", { name: "账号" }))
  expect(await screen.findByText("测试账号")).toBeTruthy()
  expect(screen.getByText("u-123")).toBeTruthy()
  expect(screen.getByText("88 / 100")).toBeTruthy()
  expect(screen.getByText("已签")).toBeTruthy()
  // 当前指定账号有标记，且不再显示「设为当前」
  expect(screen.getByText("当前账号")).toBeTruthy()
  expect(screen.queryByRole("button", { name: "设为当前" })).toBeNull()

  // 模型页：接入信息 + 模型表格
  fireEvent.click(screen.getByRole("button", { name: "模型" }))
  expect(screen.getByText("KroWorkcn/model-1")).toBeTruthy()
  expect(screen.getByText("125K")).toBeTruthy()
  expect(screen.getAllByText("/v1").length).toBeGreaterThan(0)

  // 签到页：今日签到状态
  fireEvent.click(screen.getByRole("button", { name: "签到" }))
  expect(screen.getByText("已领取 10 积分")).toBeTruthy()

  // 设置页：多账号轮换 / 自动签到 / 签到时刻
  fireEvent.click(screen.getByRole("button", { name: "设置" }))
  expect(screen.getByLabelText("多账号轮换")).toBeTruthy()
  expect(screen.getByLabelText("每日自动签到")).toBeTruthy()
  expect(screen.getByLabelText("签到时刻（0–23 时）")).toBeTruthy()
})

test("QuWork 面板：签到页展示积分明细/仅模型令牌不可签到，设置页有完整卡片", async () => {
  vi.stubGlobal("fetch", vi.fn(mockFetch))
  render(<ParallelPanel channel="quwork2" />)

  await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("QuWork2/"))
  // 概览页有积分概览卡片
  expect(screen.getByText("积分概览")).toBeTruthy()
  expect(screen.getByText("永久积分")).toBeTruthy()
  expect(screen.getAllByText("120").length).toBeGreaterThan(0)

  fireEvent.click(screen.getByRole("button", { name: "签到" }))
  expect(screen.getByText("签到管理")).toBeTruthy()
  expect(screen.getByLabelText("每日自动签到")).toBeTruthy()
  expect(screen.getByText(/永久 100/)).toBeTruthy()
  expect(screen.getByText("仅模型令牌")).toBeTruthy()
  expect(screen.getByText("需网页登录后签到")).toBeTruthy()
  expect(screen.getByText("今日已完成")).toBeTruthy()

  // 账号页：当前账号有标记，其它账号可「设为当前」
  fireEvent.click(screen.getByRole("button", { name: "账号" }))
  expect(await screen.findByText("网页登录账号")).toBeTruthy()
  expect(screen.getByText("当前账号")).toBeTruthy()
  expect(screen.getAllByRole("button", { name: "设为当前" }).length).toBe(1)

  fireEvent.click(screen.getByRole("button", { name: "设置" }))
  expect(screen.getByLabelText("多账号轮换")).toBeTruthy()
  expect(screen.getByLabelText("每日自动签到")).toBeTruthy()
  expect(screen.getByLabelText("签到时刻（0–23 时）")).toBeTruthy()
  expect(screen.getByLabelText("轮换策略")).toBeTruthy()
})

test("KroWork 国际版：设置页代理卡片支持启用、状态展示、测试连接与保存", async () => {
  vi.stubGlobal("fetch", vi.fn(mockFetch))
  render(<ParallelPanel channel="krowork" />)

  await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("KroWork/"))
  fireEvent.click(screen.getByRole("button", { name: "设置" }))
  expect(screen.getByText("代理设置")).toBeTruthy()
  expect(screen.getByText("未启用（直连）")).toBeTruthy()

  fireEvent.click(screen.getByLabelText("启用代理"))
  fireEvent.change(screen.getByLabelText("代理类型"), { target: { value: "socks5" } })
  fireEvent.change(screen.getByLabelText("代理主机"), { target: { value: "127.0.0.1" } })
  fireEvent.change(screen.getByLabelText("代理端口（1–65535）"), { target: { value: "7897" } })
  fireEvent.change(screen.getByLabelText("用户名（可选）"), { target: { value: "u" } })
  fireEvent.change(screen.getByLabelText("密码（可选）"), { target: { value: "p" } })
  expect(screen.getByText("已启用 · socks5://127.0.0.1:7897")).toBeTruthy()

  // 测试连接（使用当前草稿，不必先保存）
  fireEvent.click(screen.getByRole("button", { name: "测试连接" }))
  expect((await screen.findAllByText("代理连接成功（HTTP 200，15ms）")).length).toBeGreaterThan(0)
  expect(screen.getByText("连接成功")).toBeTruthy()
  await waitFor(() => {
    const testReq = REQUESTS.find((item) => item.path === "/admin/api/krowork/proxy/test")
    expect(testReq).toBeTruthy()
    const sent = JSON.parse(testReq!.body)
    expect(sent).toMatchObject({
      enabled: true,
      type: "socks5",
      host: "127.0.0.1",
      port: 7897,
      username: "u",
      password: "p",
    })
  })

  // 保存代理设置：随设置一起 PUT /settings
  fireEvent.click(screen.getByRole("button", { name: "保存代理设置" }))
  await waitFor(() => {
    const saveReq = REQUESTS.find((item) => item.path === "/admin/api/krowork/settings" && item.method === "PUT")
    expect(saveReq).toBeTruthy()
    const sent = JSON.parse(saveReq!.body)
    expect(sent.proxy).toMatchObject({
      enabled: true,
      type: "socks5",
      host: "127.0.0.1",
      port: 7897,
      username: "u",
      password: "p",
    })
  })
})
