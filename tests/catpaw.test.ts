import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { converse, type GatewayClient } from "../src/modules/catpaw/conversation.ts"
import { createCatpaw } from "../src/modules/catpaw/index.ts"
import { catalogModel, modelTypeOf, parsedCredential } from "../src/modules/catpaw/protocol.ts"
import { createRegistry } from "../src/modules/catpaw/registry.ts"
import { buildToolConfigs, prepareMessages, RequestError, toolChoiceOf } from "../src/modules/catpaw/shape.ts"

function sseResponse(events: any[]): Response {
  const text = events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("")
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function fakeClient(handler: (path: string, body: any) => any) {
  const calls: { path: string; body: any; accept: string }[] = []
  const client: GatewayClient = {
    async request(path, body, accept) {
      calls.push({ path, body, accept })
      const reply = handler(path, body)
      return { status: reply?.status ?? 200, text: reply?.text ?? JSON.stringify({ code: 0 }) }
    },
    async stream(path, body) {
      calls.push({ path, body, accept: "text/event-stream" })
      const reply = handler(path, body)
      if (reply instanceof Response) return reply
      throw new Error(`unexpected non-stream reply for ${path}`)
    },
    modelTypeOf: (id) => modelTypeOf(id),
  }
  return { client, calls }
}

test("catpaw shape：system/developer 拆出，工具调用与结果成对校验", () => {
  const prepared = prepareMessages([
    { role: "system", content: "你是助手" },
    { role: "developer", content: [{ type: "text", text: "规则一" }] },
    { role: "user", content: "查一下天气" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"北京"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", name: "weather", content: "晴 25℃" },
  ])
  assert.equal(prepared.system, "你是助手")
  assert.equal(prepared.rules, "规则一")
  assert.equal(prepared.conversation.length, 3)
  assert.equal(prepared.conversation[2].content[0].toolResult, "晴 25℃")
  assert.equal(prepared.conversation[2].content[0].toolName, "weather")

  assert.throws(
    () =>
      prepareMessages([
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_x", type: "function", function: { name: "f", arguments: "{}" } }],
        },
      ]),
    RequestError,
  )
  assert.throws(
    () =>
      prepareMessages([
        { role: "system", content: "x" },
        { role: "user", content: [] },
      ]),
    RequestError,
  )
})

test("catpaw shape：tool_choice 与工具配置校验", () => {
  assert.deepEqual(toolChoiceOf("auto"), { kind: "auto" })
  assert.deepEqual(toolChoiceOf({ type: "function", function: { name: "f" } }), { kind: "function", name: "f" })
  const built = buildToolConfigs(
    [
      {
        type: "function",
        function: {
          name: "search",
          description: "搜",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ],
    { type: "function", function: { name: "search" } },
  )
  assert.equal(built.configs.length, 1)
  assert.equal(built.configs[0].fromClient, true)
  assert.equal(built.choice.kind, "function")
  assert.throws(() => buildToolConfigs([], "required"), RequestError)
  assert.throws(
    () =>
      buildToolConfigs(
        [
          {
            type: "function",
            function: { name: "bad", parameters: { type: "object", properties: { constructor: { type: "string" } } } },
          },
        ],
        "auto",
      ),
    RequestError,
  )
  assert.throws(() => toolChoiceOf("somehow"), RequestError)
})

test("catpaw 凭据与静态模型解析", () => {
  const cred = parsedCredential({
    auth: { loginType: "passport", accessToken: "tok-1", uid: "u-1" },
    account: { loginName: "alice" },
  })
  assert.deepEqual(cred, { token: "tok-1", uid: "u-1", name: "alice" })
  assert.throws(() => parsedCredential({ auth: { loginType: "sso", accessToken: "x" } }))
  assert.throws(() => parsedCredential({}))
  assert.equal(modelTypeOf("catpaw/deepseek-v4-pro"), 64)
  assert.equal(modelTypeOf("91"), 91)
  assert.equal(modelTypeOf("unknown-model"), 77)
  const model = catalogModel({
    modelTypeName: "kimi-k3",
    modelTypeId: 83,
    provider: "MOONSHOT",
    description: "Kimi K3",
    supportImage: true,
    supportThinking: true,
    parameterDefinitions: [{ id: "context", values: [{ value: 128000 }, { value: 256000 }] }],
  })
  assert.equal(model?.type, 83)
  assert.equal(model?.image, true)
  assert.equal(model?.reasoning, true)
  assert.equal(model?.context, 256000)
  assert.equal(catalogModel({ modelTypeName: "auto", modelTypeId: 1, extendedInfo: { isAuto: true } }), null)
})

test("catpaw 会话注册表：会话复用与身份变化清理", () => {
  const registry = createRegistry()
  let now = 1_000
  registry.setClock(() => now)
  const record = registry.remember("s1", "conv-1", "acc-1", "uid-1", 77)
  assert.equal(registry.resolve("s1", "acc-1", "uid-1", 77)?.conversationId, "conv-1")
  assert.equal(registry.resolve("s1", "acc-1", "uid-1", 64), null)
  assert.equal(registry.resolve("s1", "acc-1", "uid-1", 77), null)
  registry.reconcile("acc-1", "uid-2")
  assert.equal(registry.resolve(record.sessionId, "acc-1", "uid-2", 77), null)
  assert.equal(registry.size(), 0)
})

test("catpaw 对话：新会话走 round → event → turn，并解析 SSE 增量与用量", async () => {
  const registry = createRegistry()
  const { client, calls } = fakeClient((path) => {
    if (path.endsWith("/turn"))
      return sseResponse([
        { message: { content: [{ type: "text", text: "你好" }], finished: false } },
        {
          message: { content: [{ type: "text", text: "你好，世界" }], finished: true },
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        },
        "[DONE]",
      ])
    return { text: JSON.stringify({ code: 0 }) }
  })
  const deltas: string[] = []
  const outcome = await converse(
    client,
    {
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "你好" },
      ],
      model: "longcat-2.0",
    },
    registry,
    "acc-1",
    "uid-1",
    "sess-1",
    undefined,
    (delta) => {
      if (delta.text) deltas.push(delta.text)
    },
  )
  assert.equal(outcome.mode, "new")
  assert.equal(outcome.answer.text, "你好，世界")
  assert.equal(outcome.answer.usage?.total_tokens, 15)
  assert.equal(deltas.join(""), "你好，世界")
  assert.deepEqual(
    calls.map((call) => call.path),
    [
      "/api/agent/conversation/round",
      "/api/agent/conversation/event",
      "/api/agent/conversation/turn",
      "/api/agent/conversation/event",
    ],
  )
  const round = calls[0].body
  assert.equal(round.source, "CatX")
  assert.equal(round.mode, "CATX_APP")
  assert.equal(round.toolVersion, "2.0.2")
  assert.equal(round.permissionMode, "unsafeBypassPermissions")
  assert.equal(round.systemPromptContext.systemPromptOverride, "sys")
  assert.equal(round.messages.length, 1)
  const event = calls[1].body
  assert.equal(event.eventType, "conversation")
  assert.equal(event.data.status, "running")
})

test("catpaw 对话：会话续接只发新增消息；工具结果续接直接发 turn", async () => {
  const registry = createRegistry()
  let turnCount = 0
  const { client, calls } = fakeClient((path) => {
    if (path.endsWith("/turn")) {
      turnCount++
      if (turnCount === 1)
        return sseResponse([
          {
            message: {
              content: [{ type: "tool_use", toolCallId: "call_1", toolName: "weather", toolParams: '{"city":"北京"}' }],
              finished: true,
            },
          },
        ])
      return sseResponse([{ message: { content: [{ type: "text", text: "北京晴" }], finished: true } }])
    }
    return { text: JSON.stringify({ code: 0 }) }
  })

  const tools = [
    {
      type: "function",
      function: {
        name: "weather",
        description: "天气",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    },
  ]
  const first = await converse(
    client,
    { messages: [{ role: "user", content: "北京天气" }], tools, model: "longcat-2.0" },
    registry,
    "acc-1",
    "uid-1",
    "sess-tool",
  )
  assert.equal(first.answer.calls.length, 1)
  assert.equal(first.answer.calls[0].name, "weather")
  const callsAfterFirst = calls.length

  const second = await converse(
    client,
    {
      messages: [
        { role: "user", content: "北京天气" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"北京"}' } }],
        },
        { role: "tool", tool_call_id: "call_1", name: "weather", content: "晴 25℃" },
      ],
      tools,
      model: "longcat-2.0",
    },
    registry,
    "acc-1",
    "uid-1",
    "sess-tool",
  )
  assert.equal(second.mode, "tool-continuation")
  assert.equal(second.answer.text, "北京晴")
  const continuationCalls = calls.slice(callsAfterFirst)
  assert.deepEqual(
    continuationCalls.map((call) => call.path),
    ["/api/agent/conversation/turn", "/api/agent/conversation/event"],
  )
  assert.equal(continuationCalls[0].body.message.type, "tool")
  assert.deepEqual(continuationCalls[0].body.availableTools, ["weather"])

  // 会话续接：同一 session 且新历史以已发消息结尾 → 只发新增 user 消息
  const { client: client2, calls: calls2 } = fakeClient((path) => {
    if (path.endsWith("/turn"))
      return sseResponse([{ message: { content: [{ type: "text", text: "第一答" }], finished: true } }])
    return { text: JSON.stringify({ code: 0 }) }
  })
  const registry2 = createRegistry()
  await converse(
    client2,
    { messages: [{ role: "user", content: "第一问" }], model: "longcat-2.0" },
    registry2,
    "acc-2",
    "uid-2",
    "sess-2",
  )
  const followUp = await converse(
    client2,
    {
      messages: [
        { role: "user", content: "第一问" },
        { role: "assistant", content: "第一答" },
        { role: "user", content: "第二问" },
      ],
      model: "longcat-2.0",
    },
    registry2,
    "acc-2",
    "uid-2",
    "sess-2",
  )
  assert.equal(followUp.mode, "session")
  const rounds = calls2.filter((call) => call.path.endsWith("/round"))
  assert.equal(rounds.length, 2)
  const followRound = rounds.at(-1)!
  assert.equal(followRound.body.messages.length, 1)
  assert.equal(followRound.body.messages[0].content[0].text, "第二问")
})

test("catpaw 渠道：导入导出、模型列表与管理接口", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c2a-catpaw-"))
  const channel = await createCatpaw({ dataDir: dir })
  const app = (await import("express")).default()
  app.use("/api/catpaw", channel.router)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    assert.equal(channel.matchesModel("catpaw/longcat-2.0"), true)
    assert.equal(channel.matchesModel("longcat-2.0"), false)
    assert.ok(channel.listModels().some((model: any) => model.id === "catpaw/longcat-2.0"))
    const port = (server.address() as any).port
    const base = `http://127.0.0.1:${port}/api/catpaw`

    const imported = await fetch(`${base}/accounts/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "tok-1", uid: "u-1", name: "alice" }),
    })
    assert.equal(imported.status, 200)
    const payload = await imported.json()
    const account = payload.accounts[0]
    assert.equal(account.uid, "u-1")
    assert.equal(account.name, "alice")

    const accounts = await (await fetch(`${base}/accounts`)).json()
    assert.equal(accounts.accounts.length, 1)
    assert.equal(accounts.accounts[0].id, account.id)

    const models = await (await fetch(`${base}/models`)).json()
    assert.ok(models.models.some((model: any) => model.id === "catpaw/longcat-2.0"))

    const system = await (await fetch(`${base}/system`)).json()
    assert.equal(system.supportsCheckin, true)
    const beforeSettings = await (await fetch(`${base}/settings`)).json()
    assert.equal(beforeSettings.autoCheckin, false)
    assert.equal(beforeSettings.checkinHour, 9)
    const savedSettings = await (
      await fetch(`${base}/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoCheckin: true, checkinHour: 7 }),
      })
    ).json()
    assert.equal(savedSettings.autoCheckin, true)
    assert.equal(savedSettings.checkinHour, 7)

    const single = await fetch(`${base}/accounts/${account.id}/checkin`, { method: "POST" })
    assert.equal(single.status, 200)
    const singleResult = await single.json()
    assert.equal(singleResult.state, "unavailable")
    assert.match(singleResult.message, /无签到活动/)
    const withCheckin = await (await fetch(`${base}/accounts`)).json()
    assert.equal(withCheckin.accounts[0].checkin.state, "unavailable")
    assert.equal(withCheckin.accounts[0].checkin.message, singleResult.message)

    const all = await fetch(`${base}/checkin`, { method: "POST" })
    assert.equal(all.status, 200)
    const allResult = await all.json()
    assert.equal(allResult.results.length, 1)
    assert.equal(allResult.results[0].state, "unavailable")

    const exported = channel.exportBundle() as any
    assert.equal(exported.format, "catpaw/accounts")
    assert.equal(exported.accounts.length, 1)
    assert.equal(exported.accounts[0].token, "tok-1")

    const replaced = channel.importBundle(
      { accounts: [{ token: "tok-2", uid: "u-2", accountName: "bob", name: "B" }] },
      "replace",
    )
    assert.equal(replaced.imported, 1)
    const afterReplace = channel.exportBundle() as any
    assert.equal(afterReplace.accounts.length, 1)
    assert.equal(afterReplace.accounts[0].token, "tok-2")
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await channel.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
