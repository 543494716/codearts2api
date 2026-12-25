import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import {
  buildKbotMessages,
  createKbot,
  kbotSignText,
  normalizeKbotTools,
  parseKbotToolCalls,
} from "../src/modules/kbot/index.ts"
import { createKrowork } from "../src/modules/krowork/index.ts"
import { createQuWork, normalizeQuworkModels } from "../src/modules/quwork2/index.ts"
import { wsgDecrypt, wsgEncrypt } from "../src/modules/parallel-kit/index.ts"
import { createChannelRouter } from "../src/modules/parallel-kit/channel-router.ts"
import {
  browserProxyServer,
  DEFAULT_PROXY_CONFIG,
  describeProxy,
  normalizeProxyConfig,
  proxyUrlOf,
  readProxyConfig,
  testProxyConnection,
} from "../src/modules/parallel-kit/proxy.ts"

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `c2a-${prefix}-`))
}

test("平行渠道公共层：wsg 加解密往返", () => {
  const secret = "64b6dab569294b3e99ad04e140b66302"
  const encrypted = wsgEncrypt("{}", secret, 0x3714)
  assert.equal(wsgDecrypt(encrypted, secret), "{}")
})

test("平行渠道统一路由：账号列表返回 selectedId，并支持指定当前账号", async () => {
  const express = (await import("express")).default
  let selected = "a"
  const accounts = [
    { id: "a", name: "A", enabled: true },
    { id: "b", name: "B", enabled: true },
  ]
  const service: any = {
    slug: "demo",
    prefix: "Demo",
    displayName: "Demo",
    settings: () => ({ rotate: false }),
    saveSettings: (patch: any) => patch,
    accounts: () => accounts,
    selectedAccountId: () => selected,
    selectAccount: (id: string) => {
      if (!accounts.some((account) => account.id === id)) throw Object.assign(new Error("账号不存在"), { status: 404 })
      selected = id
      return { selectedId: id }
    },
    importAccount: () => undefined,
    updateAccount: () => ({}),
    removeAccount: () => undefined,
    refreshAccount: async () => ({}),
    testAccount: async () => ({}),
    modelsPayload: async () => ({ models: [], hidden: [] }),
    refreshModels: async () => ({ models: [], hidden: [] }),
    setModelHidden: async () => ({ models: [], hidden: [] }),
    exportBundle: () => ({}),
    importBundle: () => ({}),
    listModelsOpenAi: () => [],
  }
  const app = express()
  app.use("/admin/api/demo", createChannelRouter(service))
  const server = app.listen(0)
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  try {
    const port = (server.address() as any).port
    const list = (await (await fetch(`http://127.0.0.1:${port}/admin/api/demo/accounts`)).json()) as any
    assert.equal(list.selectedId, "a")
    const switched = await fetch(`http://127.0.0.1:${port}/admin/api/demo/accounts/b/select`, { method: "POST" })
    assert.equal(switched.status, 200)
    assert.deepEqual(await switched.json(), { selectedId: "b" })
    const missing = await fetch(`http://127.0.0.1:${port}/admin/api/demo/accounts/zzz/select`, { method: "POST" })
    assert.equal(missing.status, 404)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test("书生·端砚：凭据解析、模型目录、工具 schema 清洗与 API Key 通道整形", async () => {
  const dir = tempDir("inkstone")
  try {
    const { createInkstone } = await import("../src/modules/inkstone/index.ts")
    const { parseCredential } = await import("../src/modules/inkstone/session.ts")
    const { parseBeijingMs } = await import("../src/modules/inkstone/protocol.ts")
    const { sanitizeToolSchema, shapeApiRequest } = await import("../src/modules/inkstone/chat.ts")
    const channel = await createInkstone({ dataDir: dir })
    try {
      // 粘贴文本：API Key 与 uaa-token 识别
      const fromKey = parseCredential("sk-abcdefghijklmnop")
      assert.equal(fromKey.apiKey, "sk-abcdefghijklmnop")
      const payload = Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")
      const jwt = "eyJhbGciOiJIUzI1NiJ9." + payload + ".abcdefghijklmnop"
      const fromJwt = parseCredential(jwt)
      assert.equal(fromJwt.uaa, jwt)
      const fromCookie = parseCredential("uaa-token=" + jwt + "; other=1")
      assert.equal(fromCookie.uaa, jwt)
      assert.match(fromCookie.cookie, /uaa-token=/)

      // 导入备份并检查导出结构
      const bundle = {
        format: "inkstone/accounts",
        version: 1,
        accounts: [
          {
            name: "测试号",
            uaaToken: jwt,
            ssoUid: "uid-1",
            apiKey: "sk-abcdefghijklmnop",
            loginKind: "manual",
          },
        ],
      }
      const result = channel.importBundle(bundle, "replace") as any
      assert.equal(result.imported, 1)
      const exported = channel.exportBundle() as any
      assert.equal(exported.format, "inkstone/accounts")
      assert.equal(exported.accounts.length, 1)
      assert.equal(exported.accounts[0].uaaToken, jwt)

      // 模型目录：包含 SystemOne 决策模型
      const models = channel.listModels() as any[]
      assert.ok(models.some((item) => item.id === "inkstone/intern-decision-4b"))
      assert.ok(models.some((item) => item.id === "inkstone/Auto"))

      // 工具 schema 清洗：空 schema / nullable / additionalProperties
      const cleaned = sanitizeToolSchema(
        {
          type: "object",
          properties: {
            a: { nullable: true, type: "string" },
            b: {},
          },
          additionalProperties: {},
        },
        true,
      )
      assert.equal(cleaned.additionalProperties, true)
      assert.deepEqual(cleaned.properties.a.type, ["string", "null"])
      assert.equal(cleaned.properties.a.nullable, undefined)
      assert.ok(Array.isArray(cleaned.properties.b.type))

      // API Key 通道整形：移除思考字段、补 stream 与 include_usage
      const shaped = shapeApiRequest(
        {
          model: "inkstone/glm-5.3",
          reasoning_effort: "high",
          thinking: { type: "enabled" },
          messages: [{ role: "user", content: "hi" }],
        },
        "glm-5.3",
      )
      assert.equal(shaped.reasoning_effort, undefined)
      assert.equal(shaped.thinking, undefined)
      assert.equal(shaped.stream, true)
      assert.equal(shaped.stream_options.include_usage, true)
      assert.equal(shaped.model, "glm-5.3")

      // 北京时间解析
      assert.ok(parseBeijingMs("2026-12-18 15:27:18") > 0)
      assert.equal(parseBeijingMs("bad"), 0)
    } finally {
      await channel.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("KroWork 代理：配置校验、认证 URL 编码与展示摘要", () => {
  assert.deepEqual(readProxyConfig(undefined), DEFAULT_PROXY_CONFIG)
  assert.deepEqual(readProxyConfig({ enabled: true, type: "socks5", host: " 127.0.0.1 ", port: "1080" }), {
    enabled: true,
    type: "socks5",
    host: "127.0.0.1",
    port: 1080,
    username: "",
    password: "",
  })
  assert.throws(() => normalizeProxyConfig({ enabled: true, host: "" }), /启用代理前请填写代理主机/)
  assert.throws(() => normalizeProxyConfig({ host: "127.0.0.1", port: 70000 }), /1–65535/)
  assert.throws(() => normalizeProxyConfig({ host: "http://127.0.0.1" }), /只填主机名或 IP/)

  const normalized = normalizeProxyConfig({
    enabled: true,
    type: "socks5h",
    host: "proxy.example.com",
    port: "1080",
    username: "user@name",
    password: "p@ss:word",
  })
  assert.equal(normalized.type, "socks5h")
  assert.equal(normalized.port, 1080)
  assert.equal(proxyUrlOf(normalized), "socks5h://user%40name:p%40ss%3Aword@proxy.example.com:1080")
  assert.equal(browserProxyServer(normalized), "socks5://proxy.example.com:1080")
  assert.doesNotMatch(describeProxy(normalized), /p@ss:word|p%40ss/)
  assert.match(describeProxy(normalized), /\*\*\*/)

  // 部分更新保留已有字段（密码不会被前端留空覆盖）
  const partial = normalizeProxyConfig({ host: "10.0.0.2" }, normalized)
  assert.equal(partial.username, "user@name")
  assert.equal(partial.password, "p@ss:word")
  assert.equal(partial.host, "10.0.0.2")
})

test("KroWork 代理：连接失败时返回可读错误而不是抛异常", async () => {
  const result = await testProxyConnection(
    { enabled: true, type: "http", host: "127.0.0.1", port: 9, username: "", password: "" },
    "https://example.invalid/",
    400,
  )
  assert.equal(result.ok, false)
  assert.match(result.message, /代理连接失败/)
})

test("KroWork 代理：连接测试确实经代理发起并携带用户名密码认证", async () => {
  const seen: { url?: string; auth?: string } = {}
  const proxy = createServer((req, res) => {
    seen.url = req.url
    seen.auth = req.headers["proxy-authorization"] as string | undefined
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()))
  try {
    const port = (proxy.address() as any).port
    const result = await testProxyConnection(
      { enabled: true, type: "http", host: "127.0.0.1", port, username: "alice", password: "s3cret" },
      "http://example.invalid/ping",
      3000,
    )
    assert.equal(result.ok, true)
    assert.equal(result.status, 200)
    assert.match(result.message, /代理连接成功/)
    assert.equal(seen.url, "http://example.invalid/ping")
    assert.equal(seen.auth, `Basic ${Buffer.from("alice:s3cret").toString("base64")}`)
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
  }
})

test("KroWork 国际版：代理配置校验、保存并跨重启持久化", async () => {
  const express = (await import("express")).default
  const dir = tempDir("krowork-proxy")
  let channel = await createKrowork({ dataDir: dir, region: "global", prefix: "KroWork" })
  const mount = async () => {
    const app = express()
    app.use("/admin/api/krowork", channel.router)
    const server = app.listen(0)
    await new Promise<void>((resolve) => server.once("listening", () => resolve()))
    return { server, base: `http://127.0.0.1:${(server.address() as any).port}/admin/api/krowork` }
  }
  try {
    let mounted = await mount()
    try {
      const bad = await fetch(`${mounted.base}/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proxy: { enabled: true, host: "" } }),
      })
      assert.equal(bad.status, 400)
      assert.match(String(((await bad.json()) as any).error), /启用代理前请填写代理主机/)

      const saved = await fetch(`${mounted.base}/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          proxy: { enabled: true, type: "socks5", host: "127.0.0.1", port: 1080, username: "u", password: "p" },
        }),
      })
      assert.equal(saved.status, 200)
      const settings = (await saved.json()) as any
      assert.equal(settings.proxy.enabled, true)
      assert.equal(settings.proxy.type, "socks5")
      assert.equal(settings.proxy.host, "127.0.0.1")
      assert.equal(settings.proxy.port, 1080)
      assert.equal(settings.proxy.password, "p")

      const badTest = await fetch(`${mounted.base}/proxy/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ host: "" }),
      })
      assert.equal(badTest.status, 400)
    } finally {
      await new Promise<void>((resolve) => mounted.server.close(() => resolve()))
    }

    await channel.stop()
    channel = await createKrowork({ dataDir: dir, region: "global", prefix: "KroWork" })
    mounted = await mount()
    try {
      const loaded = (await (await fetch(`${mounted.base}/settings`)).json()) as any
      assert.deepEqual(loaded.proxy, {
        enabled: true,
        type: "socks5",
        host: "127.0.0.1",
        port: 1080,
        username: "u",
        password: "p",
      })
    } finally {
      await new Promise<void>((resolve) => mounted.server.close(() => resolve()))
    }
  } finally {
    await channel.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("KBot：请求签名带 3714 前缀且随文本变化", () => {
  const a = kbotSignText("secret", "GET:/x:ut:biz:req:", 1700000000000)
  const b = kbotSignText("secret", "GET:/x:ut:biz:req:", 1700000000001)
  assert.match(a, /^3714[0-9a-f]{40}$/)
  assert.notEqual(a, b)
})

test("KBot 工具调用：tools/工具结果消息转换与工具调用 JSON 解析", () => {
  const tools = normalizeKbotTools([
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "查询天气",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    },
    { type: "function", function: { name: "get_time" } },
    { type: "function", function: { name: "get_weather" } },
  ])
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["get_weather", "get_time"],
  )

  const messages = buildKbotMessages(
    [
      { role: "system", content: "你是助手" },
      { role: "user", content: "北京天气" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "晴 25℃" },
    ],
    tools,
    "auto",
  )
  assert.equal(messages[0].role, "system")
  assert.match(messages[0].content, /get_weather/)
  assert.match(messages[0].content, /tool_calls/)
  assert.ok(messages.every((message) => ["system", "user", "assistant"].includes(message.role)))
  assert.ok(
    messages.some(
      (message) =>
        message.role === "user" && message.content.includes("【工具结果") && message.content.includes("晴 25℃"),
    ),
  )
  assert.ok(
    messages.some(
      (message) => message.role === "assistant" && message.content.includes('调用工具 get_weather({"city":"北京"})'),
    ),
  )

  // tool_choice=none 时不注入工具提示词
  const noTools = buildKbotMessages([{ role: "user", content: "你好" }], tools, "none")
  assert.equal(noTools.length, 1)
  assert.equal(noTools[0].role, "user")

  const fenced = parseKbotToolCalls(
    '```json\n{"tool_calls":[{"name":"get_weather","arguments":{"city":"北京"}}]}\n```',
    tools,
  )
  assert.equal(fenced.calls.length, 1)
  assert.equal(fenced.calls[0].type, "function")
  assert.equal(fenced.calls[0].function.name, "get_weather")
  assert.deepEqual(JSON.parse(fenced.calls[0].function.arguments), { city: "北京" })
  assert.equal(fenced.content, "")

  const withText = parseKbotToolCalls('好的，先查一下：{"name":"get_time","arguments":"{}"}', tools)
  assert.equal(withText.calls.length, 1)
  assert.equal(withText.calls[0].function.name, "get_time")
  assert.match(withText.content, /好的/)

  const plain = parseKbotToolCalls("今天北京晴", tools)
  assert.equal(plain.calls.length, 0)
  assert.equal(plain.content, "今天北京晴")

  // 未知工具名不会被误判为工具调用
  assert.equal(parseKbotToolCalls('{"name":"unknown_tool","arguments":{}}', tools).calls.length, 0)
})

test("KBot 工具调用：兼容模型输出的 XML 风格 <tool_call> 标签", () => {
  const tools = normalizeKbotTools([
    {
      type: "function",
      function: {
        name: "ToolSearch",
        description: "搜索工具",
        parameters: { type: "object", properties: { queries: { type: "array" }, top_k: { type: "number" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "查询天气",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    },
  ])

  // 截图里夸克返回的真实写法：工具名 + 扁平键值对（带多余 </arg_value> 收尾）
  const loose = parseKbotToolCalls(
    '<tool_call>ToolSearch queries:["web_search"] tool_names:["web_search"] top_k:1</arg_value> </tool_call>',
    tools,
  )
  assert.equal(loose.calls.length, 1)
  assert.equal(loose.calls[0].type, "function")
  assert.equal(loose.calls[0].function.name, "ToolSearch")
  assert.deepEqual(JSON.parse(loose.calls[0].function.arguments), {
    queries: ["web_search"],
    tool_names: ["web_search"],
    top_k: 1,
  })
  assert.equal(loose.content, "")

  // 标签体是 JSON 的情况
  const jsonInTag = parseKbotToolCalls(
    '<tool_call>{"name":"get_weather","arguments":{"city":"杭州"}}</tool_call>',
    tools,
  )
  assert.equal(jsonInTag.calls.length, 1)
  assert.equal(jsonInTag.calls[0].function.name, "get_weather")
  assert.deepEqual(JSON.parse(jsonInTag.calls[0].function.arguments), { city: "杭州" })

  // name 写在属性上、标签体为空
  const attrName = parseKbotToolCalls('<tool_call name="get_weather">{"city":"北京"}</tool_call>', tools)
  assert.equal(attrName.calls.length, 1)
  assert.equal(attrName.calls[0].function.name, "get_weather")
  assert.deepEqual(JSON.parse(attrName.calls[0].function.arguments), { city: "北京" })

  // <invoke name="x"><parameter name="k">v</parameter></invoke>
  const invoke = parseKbotToolCalls(
    '好的，我先查一下：\n<invoke name="get_weather"><parameter name="city">上海</parameter></invoke>',
    tools,
  )
  assert.equal(invoke.calls.length, 1)
  assert.equal(invoke.calls[0].function.name, "get_weather")
  assert.deepEqual(JSON.parse(invoke.calls[0].function.arguments), { city: "上海" })
  assert.match(invoke.content, /好的/)

  // 未闭合的标签也能解析；未知工具名仍不误判
  assert.equal(parseKbotToolCalls("<tool_call>get_weather city:深圳", tools).calls.length, 1)
  assert.equal(parseKbotToolCalls("<tool_call>unknown_tool city:深圳</tool_call>", tools).calls.length, 0)
})

test("KBot 工具调用：兼容 DeepSeek DSML 标记的 <｜DSML｜ invoke> 写法", () => {
  const tools = normalizeKbotTools([
    {
      type: "function",
      function: {
        name: "ToolSearch",
        description: "搜索工具",
        parameters: { type: "object", properties: { queries: { type: "array" }, top_k: { type: "number" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "查询天气",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    },
  ])

  // 截图里的真实写法：全角竖线包裹的 DSML invoke + parameter
  const dsml = parseKbotToolCalls(
    '看下杭州明天天气\n\n<｜DSML｜ calls> <｜DSML｜ invoke name="ToolSearch"> <｜DSML｜ parameter name="queries" string="false">["web_search", "搜索"]</｜DSML｜ parameter> </｜DSML｜ invoke> </｜DSML｜ calls>',
    tools,
  )
  assert.equal(dsml.calls.length, 1)
  assert.equal(dsml.calls[0].type, "function")
  assert.equal(dsml.calls[0].function.name, "ToolSearch")
  assert.deepEqual(JSON.parse(dsml.calls[0].function.arguments), { queries: ["web_search", "搜索"] })
  assert.match(dsml.content, /看下杭州明天天气/)
  assert.doesNotMatch(dsml.content, /DSML/i)

  // 半角竖线、多个参数、带 string/int 属性也应识别
  const multi = parseKbotToolCalls(
    '<|DSML|invoke name="get_weather"><|DSML|parameter name="city" string="true">杭州</|DSML|parameter></|DSML|invoke>',
    tools,
  )
  assert.equal(multi.calls.length, 1)
  assert.equal(multi.calls[0].function.name, "get_weather")
  assert.deepEqual(JSON.parse(multi.calls[0].function.arguments), { city: "杭州" })

  // 未知工具名的 DSML 不误判为工具调用
  assert.equal(parseKbotToolCalls('<｜DSML｜invoke name="unknown_tool"></｜DSML｜invoke>', tools).calls.length, 0)
})

test("KBot 工具调用：handleChat 不再对 tools/tool 消息报 400，并返回 OpenAI tool_calls", async () => {
  const dir = tempDir("kbot-tools")
  const channel = await createKbot({ dataDir: dir })
  const originalFetch = globalThis.fetch
  const seenBodies: any[] = []
  const sse = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (url.includes("/harness/models")) {
      return new Response(
        JSON.stringify({ success: true, data: { models: [{ model: "test-model", name: "Test Model" }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (url.includes("/harness/chat/completions")) {
      const body = JSON.parse(String(init?.body ?? "{}"))
      seenBodies.push(body)
      const content =
        seenBodies.length === 1
          ? '{"tool_calls":[{"name":"get_weather","arguments":{"city":"北京"}}]}'
          : "北京今天晴，25℃。"
      const text = sse({
        choices: [{ delta: { content }, finish_reason: null }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      })
      return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as any
  const fakeRes = () => {
    const chunks: string[] = []
    return {
      headersSent: false,
      status: 0,
      chunks,
      writeHead(status: number) {
        this.status = status
        this.headersSent = true
        return this
      },
      write(chunk: any) {
        chunks.push(String(chunk))
        return true
      },
      end(chunk?: any) {
        if (chunk !== undefined) chunks.push(String(chunk))
      },
    }
  }
  try {
    channel.importBundle(
      {
        format: "kbot/accounts",
        version: 1,
        accounts: [{ name: "测试", kpsWg: "k", signWg: "s", utdId: "utd", userId: "u", vcode: "v" }],
      },
      "replace",
    )
    const tools = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "查询天气",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ]

    // 第一轮：带 tools，模型输出工具调用 JSON → 返回 OpenAI tool_calls
    const first = fakeRes()
    await channel.handleChat(
      first as any,
      {
        model: "KBot/test-model",
        stream: true,
        tools,
        messages: [{ role: "user", content: "北京天气怎样" }],
      },
      "KBot/test-model",
    )
    const firstOut = first.chunks.join("")
    assert.match(firstOut, /"tool_calls"/)
    assert.match(firstOut, /"name":"get_weather"/)
    assert.match(firstOut, /"finish_reason":"tool_calls"/)
    assert.ok(seenBodies[0].messages[0].role === "system" && seenBodies[0].messages[0].content.includes("get_weather"))

    // 第二轮：客户端回传 assistant.tool_calls + role:"tool" 结果 → 不应 400，模型继续文本回答
    const second = fakeRes()
    await channel.handleChat(
      second as any,
      {
        model: "KBot/test-model",
        stream: false,
        tools,
        messages: [
          { role: "user", content: "北京天气怎样" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } },
            ],
          },
          { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "晴 25℃" },
        ],
      },
      "KBot/test-model",
    )
    const secondOut = second.chunks.join("")
    assert.equal(second.status, 200)
    assert.match(secondOut, /北京今天晴/)
    assert.ok(secondOut.includes('"object":"chat.completion"'))
    const upstreamMessages = seenBodies[1].messages
    assert.ok(upstreamMessages.every((message: any) => ["system", "user", "assistant"].includes(message.role)))
    assert.ok(upstreamMessages.some((message: any) => String(message.content).includes("【工具结果")))
  } finally {
    globalThis.fetch = originalFetch
    await channel.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("QuWork2：目录过滤非对话模型并映射标准字段", () => {
  const models = normalizeQuworkModels({
    data: [
      {
        id: "deepseek-v4",
        display_name: "DeepSeek V4",
        context_length: 131072,
        max_tokens: 8192,
        ability_tags: ["tools", "reasoning", "vision"],
      },
      { id: "text-embedding-3", ability_tags: ["embedding"] },
      { id: "image-gen", ability_tags: ["image"] },
      { id: "glm-5", context_length: "65536", max_tokens: "4096" },
    ],
  })
  assert.equal(models.length, 2)
  const ds = models.find((item) => item.rawId === "deepseek-v4")!
  assert.equal(ds.contextWindow, 131072)
  assert.equal(ds.maxTokens, 8192)
  assert.equal(ds.toolCall, true)
  assert.equal(ds.reasoning, true)
  assert.equal(ds.images, true)
  assert.equal(models.find((item) => item.rawId === "glm-5")!.contextWindow, 65536)
})

test("4 个平行渠道工厂可初始化、导出备份并可停止（无网络请求）", async () => {
  const dirs: string[] = []
  const make = (name: string) => {
    const dir = tempDir(name)
    dirs.push(dir)
    return dir
  }
  try {
    const channels = [
      await createKrowork({ dataDir: make("kroworkcn"), region: "cn", prefix: "KroWorkcn" }),
      await createKrowork({ dataDir: make("krowork"), region: "global", prefix: "KroWork" }),
      await createKbot({ dataDir: make("kbot") }),
      await createQuWork({ dataDir: make("quwork2") }),
    ]
    assert.deepEqual(
      channels.map((channel) => channel.prefix),
      ["KroWorkcn", "KroWork", "KBot", "QuWork2"],
    )
    for (const channel of channels) {
      assert.ok(Array.isArray(channel.listModels()))
      const bundle = channel.exportBundle() as { format?: string; accounts?: unknown[] }
      assert.equal(typeof bundle.format, "string")
      assert.ok(Array.isArray(bundle.accounts))
      assert.equal(typeof channel.handleChat, "function")
      await channel.stop()
    }
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  }
})

/** 生成一对测试用 RSA 密钥与 JWKS（kid 固定），并构造可被 verifyIdToken 验签的 ID Token。 */
async function makeJwtFixture() {
  const { generateKeyPairSync, createSign } = await import("node:crypto")
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid: "kro-test",
    use: "sig",
    alg: "RS256",
  }
  const signToken = (claims: Record<string, unknown>) => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "kro-test" })).toString("base64url")
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url")
    const signature = createSign("RSA-SHA256").update(`${header}.${body}`).sign(privateKey).toString("base64url")
    return `${header}.${body}.${signature}`
  }
  const nowSec = Math.floor(Date.now() / 1000)
  const baseClaims = {
    iss: "https://auth.krowork.com/realms/krow",
    aud: "krow-app",
    azp: "krow-app",
    sub: "u-test-1",
    iat: nowSec,
  }
  return {
    certs: { keys: [jwk] },
    /** 已过期 5 分钟的令牌（模拟过夜后）。 */
    expiredToken: signToken({ ...baseClaims, iat: nowSec - 3600, exp: nowSec - 300 }),
    /** 剩余 10 分钟的令牌。 */
    validToken: (expiresInSec = 600) => signToken({ ...baseClaims, iat: nowSec, exp: nowSec + expiresInSec }),
  }
}

test("KroWork 国内版：启动时后台保活自动续期已过期令牌，避免第二天签到失败", async () => {
  const dir = tempDir("krowork-keepalive")
  const originalFetch = globalThis.fetch
  const jwt = await makeJwtFixture()
  const calls: string[] = []
  const renewedToken = jwt.validToken(1800)
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    calls.push(url)
    // 测试自身通过 HTTP 调用的本地管理接口：走原生 fetch，避免递归。
    if (url.startsWith("http://127.0.0.1:")) return originalFetch(input, init)
    if (url.includes("/protocol/openid-connect/certs")) {
      return new Response(JSON.stringify(jwt.certs), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/protocol/openid-connect/token")) {
      return new Response(
        JSON.stringify({ id_token: renewedToken, refresh_token: "refresh-2", token_type: "Bearer" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (url.includes("/config/model-map")) {
      return new Response(JSON.stringify({ data: { models: {}, slots: { cn: {} } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (url.includes("/credit/balance")) {
      return new Response(JSON.stringify({ data: { totalCredits: 100 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (url.includes("/checkin/status")) {
      const auth = String(init?.headers?.Authorization ?? init?.headers?.authorization ?? "")
      if (auth.includes(renewedToken.slice(-20))) {
        return new Response(JSON.stringify({ status: 200, data: { claimedToday: false, canClaim: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ status: 401, message: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    }
    if (url.includes("/checkin/claim")) {
      return new Response(JSON.stringify({ status: 200, data: { credits: 10, claimedToday: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as any

  let channel = await createKrowork({ dataDir: dir, region: "cn", prefix: "KroWorkcn" })
  try {
    await channel.stop()
    // 写入「过夜后已过期」的账号状态（经公开的 bundle 导入路径生成加密凭据）。
    const expiredBundle = {
      format: "krowork/accounts",
      version: 1,
      region: "cn",
      accounts: [
        {
          name: "过夜账号",
          enabled: true,
          region: "cn",
          userId: "u-test-1",
          deviceId: "d-1",
          key: jwt.expiredToken,
          refresh: "refresh-1",
        },
      ],
    }
    channel = await createKrowork({ dataDir: dir, region: "cn", prefix: "KroWorkcn" })
    channel.importBundle(expiredBundle, "replace")
    await channel.stop()

    calls.length = 0
    // 模拟次日重启：启动后 maintain() 应立即用 refresh_token 续期过夜过期的令牌。
    channel = await createKrowork({ dataDir: dir, region: "cn", prefix: "KroWorkcn" })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.ok(
      calls.some((url) => url.includes("/protocol/openid-connect/token")),
      `启动后应自动用 refresh_token 续期，实际请求：${calls.join(", ")}`,
    )
    const accounts = (channel as any).exportBundle().accounts as any[]
    assert.equal(accounts.length, 1)
    assert.notEqual(accounts[0].key, jwt.expiredToken, "续期后应保存新的 ID Token")

    // 续期后的新令牌应能通过签到状态查询并领取成功。
    const express = (await import("express")).default
    const server = express().use("/admin/api/kroworkcn", channel.router).listen(0)
    await new Promise<void>((resolve) => server.once("listening", () => resolve()))
    try {
      const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/kroworkcn`
      const accountsResponse = (await (await fetch(`${base}/accounts`)).json()) as any
      const id = accountsResponse.accounts[0].id
      const checkin = await fetch(`${base}/accounts/${id}/checkin`, { method: "POST" })
      const result = (await checkin.json()) as any
      assert.equal(result.state, "done", `签到应成功：${JSON.stringify(result)}`)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    globalThis.fetch = originalFetch
    await channel.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("KroWork 国内版：签到遇上游 401 时先续期再重试一次", async () => {
  const dir = tempDir("krowork-checkin-401")
  const originalFetch = globalThis.fetch
  const jwt = await makeJwtFixture()
  const calls: string[] = []
  const renewedToken = jwt.validToken(2400)
  // 导入时的令牌「看似未过期」，但上游已经拒绝（如服务端时钟/吊销），只能靠 401 触发续期。
  // 与 renewedToken 的有效期不同，确保两次签发的 JWT 内容不同。
  const staleButUnexpired = jwt.validToken(1800)
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    calls.push(url)
    if (url.startsWith("http://127.0.0.1:")) return originalFetch(input, init)
    if (url.includes("/protocol/openid-connect/certs")) {
      return new Response(JSON.stringify(jwt.certs), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/protocol/openid-connect/token")) {
      return new Response(
        JSON.stringify({ id_token: renewedToken, refresh_token: "refresh-2", token_type: "Bearer" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (url.includes("/checkin/status")) {
      const auth = String(init?.headers?.Authorization ?? init?.headers?.authorization ?? "")
      if (auth.includes(renewedToken.slice(-20))) {
        return new Response(JSON.stringify({ status: 200, data: { claimedToday: true, canClaim: false } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ status: 401, message: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as any

  let channel = await createKrowork({ dataDir: dir, region: "cn", prefix: "KroWorkcn" })
  try {
    await channel.stop()
    channel = await createKrowork({ dataDir: dir, region: "cn", prefix: "KroWorkcn" })
    channel.importBundle(
      {
        format: "krowork/accounts",
        version: 1,
        region: "cn",
        accounts: [
          {
            name: "被拒账号",
            enabled: true,
            region: "cn",
            userId: "u-test-1",
            deviceId: "d-1",
            key: staleButUnexpired,
            refresh: "refresh-1",
          },
        ],
      },
      "replace",
    )
    calls.length = 0
    const express = (await import("express")).default
    const server = express().use("/admin/api/kroworkcn", channel.router).listen(0)
    await new Promise<void>((resolve) => server.once("listening", () => resolve()))
    try {
      const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/kroworkcn`
      const accountsResponse = (await (await fetch(`${base}/accounts`)).json()) as any
      const id = accountsResponse.accounts[0].id
      const checkin = await fetch(`${base}/accounts/${id}/checkin`, { method: "POST" })
      const result = (await checkin.json()) as any
      assert.equal(result.state, "done", `401 后应自动续期并重试成功：${JSON.stringify(result)}`)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    assert.ok(
      calls.some((url) => url.includes("/protocol/openid-connect/token")),
      "应触发 refresh_token 续期",
    )
    assert.equal(
      calls.filter((url) => url.includes("/checkin/status")).length,
      2,
      "签到状态查询应请求两次（首次 401 + 续期后重试）",
    )
  } finally {
    globalThis.fetch = originalFetch
    await channel.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
