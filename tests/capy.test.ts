import assert from "node:assert/strict"
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import {
  buildTranscript,
  latestInput,
  mapReasoningMode,
  parseToolEnvelope,
  parseToolPolicy,
  parseToolSpecs,
  sendCapyChat,
  toolBridgeDirective,
} from "../src/modules/capy/chat.ts"
import { SessionJwtManager, resolveClientSession, signInWithPassword } from "../src/modules/capy/clerk.ts"
import { capyCookiesToCapture } from "../src/modules/capy/cookie-browser.ts"
import { createCapy } from "../src/modules/capy/index.ts"
import { decodeJwtPayload, newJamId, redactText, ulid } from "../src/modules/capy/protocol.ts"
import { PublicAccumulator } from "../src/modules/capy/publicapi.ts"
import { CapyUpstreamClient } from "../src/modules/capy/upstream.ts"

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `c2a-${prefix}-`))
}

function fakeRes() {
  const out = { status: 0, body: "", headersSent: false, writableEnded: false, chunks: [] as string[] }
  return Object.assign(out, {
    writeHead(status: number) {
      out.status = status
      out.headersSent = true
    },
    write(chunk: string) {
      out.chunks.push(String(chunk))
      return true
    },
    end(text?: string) {
      if (text !== undefined) out.chunks.push(String(text))
      out.body = out.chunks.join("")
      out.writableEnded = true
    },
  })
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url")
}

function fakeJwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(payload)}.signature`
}

interface Call {
  method: string
  path: string
  headers: Record<string, string | string[] | undefined>
  raw: string
}

type Handler = (
  req: IncomingMessage,
  raw: string,
  call: Call,
) => { status?: number; json?: any; text?: string; headers?: Record<string, string> }

async function fakeServer(handler: Handler): Promise<{ base: string; calls: Call[]; close: () => Promise<void> }> {
  const calls: Call[] = []
  const server = createServer((req, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      const call: Call = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, raw }
      calls.push(call)
      const reply = handler(req, raw, call)
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers })
      res.end(reply.text ?? JSON.stringify(reply.json ?? {}))
    })
  })
  server.listen(0, "127.0.0.1")
  await new Promise<void>((resolvePromise) => server.once("listening", () => resolvePromise()))
  const port = (server.address() as any).port
  return {
    base: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())),
  }
}

function wsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8")
  const len = payload.length
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload])
  const ext = Buffer.alloc(2)
  ext.writeUInt16BE(len, 0)
  return Buffer.concat([Buffer.from([0x81, 126]), ext, payload])
}

/** 最小 WebSocket 服务端：握手后立刻发 session-config，让设备隧道进入在线态。 */
async function fakeTunnelWs(): Promise<{ url: string; close: () => Promise<void>; accepted: () => boolean }> {
  let accepted = false
  const sockets = new Set<any>()
  const server = createServer((_req, res) => {
    res.writeHead(426)
    res.end("upgrade required")
  })
  server.on("upgrade", (req, socket) => {
    accepted = true
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    const key = String(req.headers["sec-websocket-key"] ?? "")
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket.write(wsTextFrame(JSON.stringify({ type: "session-config", bearer: "x", transferSecret: "y" })))
    socket.on("data", () => {
      /* 忽略客户端帧（hello / ready / pong） */
    })
    socket.on("error", () => undefined)
  })
  server.listen(0, "127.0.0.1")
  await new Promise<void>((resolvePromise) => server.once("listening", () => resolvePromise()))
  const port = (server.address() as any).port
  return {
    url: `ws://127.0.0.1:${port}/tunnel`,
    accepted: () => accepted,
    close: () =>
      new Promise<void>((resolvePromise) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolvePromise())
        server.closeAllConnections?.()
      }),
  }
}

test("Capy 协议：ULID / JWT 解析 / 凭据脱敏", () => {
  const id = ulid(1_700_000_000_000)
  assert.equal(id.length, 26)
  assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/)
  assert.ok(newJamId().startsWith("jam_"))
  assert.equal(newJamId().length, 30)

  const payload = decodeJwtPayload(fakeJwt({ sub: "user_1", azp: "capy://app", exp: 2000000000 }))
  assert.equal(payload.sub, "user_1")
  assert.equal(payload.azp, "capy://app")

  const text = redactText("key capy_abcdefghijklmnop token capyd_zzzzzzzzzzzz jwt " + fakeJwt({ a: 1 }))
  assert.ok(!text.includes("capy_abcdefghijklmnop"))
  assert.ok(!text.includes("capyd_zzzzzzzzzzzz"))
  assert.ok(!text.includes("eyJ"))
  assert.match(text, /\[redacted\]/)
})

test("Capy 对话整形：system/消息 transcript、暖会话 latestInput 与思考档位映射", () => {
  const parts = buildTranscript(
    [
      { role: "system", content: "你是助手" },
      { role: "user", content: "你好" },
      { role: "assistant", content: "嗨" },
      {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image_url", image_url: { url: "data:..." } },
        ],
      },
    ],
    "DIRECTIVE",
  )
  assert.equal(parts.system, "你是助手\n\nDIRECTIVE")
  assert.match(parts.conversation, /User: 你好/)
  assert.match(parts.conversation, /Assistant: 嗨/)
  assert.match(parts.conversation, /User: 看图/)
  assert.ok(!parts.conversation.includes("[image omitted]"))

  const latest = latestInput([
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "tool", tool_call_id: "c1", name: "get_weather", content: "晴" },
    { role: "user", content: "第二问" },
  ])
  assert.match(latest, /第二问/)
  assert.ok(!latest.includes("第一问"))

  assert.equal(mapReasoningMode("particle/particle-1", "max"), "high")
  assert.equal(mapReasoningMode("deepseek/deepseek-v4.1-flash-ads", "xhigh"), "max")
  assert.equal(mapReasoningMode("deepseek/deepseek-v4.1-flash-ads", "medium"), "high")
  assert.equal(mapReasoningMode("unknown/model", "weird"), "")
})

test("Capy 工具桥接：envelope 解析、schema 校验与策略约束", () => {
  const specs = parseToolSpecs([
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "查天气",
        parameters: {
          type: "object",
          properties: { city: { type: "string" }, unit: { type: "string", enum: ["c", "f"] } },
          required: ["city"],
          additionalProperties: false,
        },
      },
    },
    { type: "function", function: { name: "get_time", parameters: {} } },
  ])
  assert.deepEqual(
    specs.map((spec) => spec.name),
    ["get_time", "get_weather"],
  )
  const directive = toolBridgeDirective(specs, { mode: "", name: "", parallel: true })
  assert.match(directive, /capy_tool_call/)
  assert.match(directive, /get_weather/)

  const ok = parseToolEnvelope('{"capy_tool_call":{"name":"get_weather","arguments":{"city":"北京"}}}', specs, {
    mode: "",
    name: "",
    parallel: true,
  })
  assert.equal(ok.matched, true)
  assert.equal(ok.error, "")
  assert.equal(ok.calls.length, 1)
  assert.equal(ok.calls[0]!.function.name, "get_weather")
  assert.deepEqual(JSON.parse(ok.calls[0]!.function.arguments), { city: "北京" })

  const fenced = parseToolEnvelope(
    '```json\n{"capy_tool_calls":[{"name":"get_time","arguments":"{}"},{"name":"get_weather","arguments":{"city":"上海"}}]}\n```',
    specs,
    { mode: "", name: "", parallel: true },
  )
  assert.equal(fenced.error, "")
  assert.equal(fenced.calls.length, 2)

  const unknown = parseToolEnvelope('{"capy_tool_call":{"name":"nope","arguments":{}}}', specs, {
    mode: "",
    name: "",
    parallel: true,
  })
  assert.equal(unknown.matched, true)
  assert.match(unknown.error, /unknown tool/)

  const missing = parseToolEnvelope('{"capy_tool_call":{"name":"get_weather","arguments":{}}}', specs, {
    mode: "",
    name: "",
    parallel: true,
  })
  assert.match(missing.error, /missing required field "city"/)

  const extra = parseToolEnvelope('{"capy_tool_call":{"name":"get_weather","arguments":{"city":"x","k":1}}}', specs, {
    mode: "",
    name: "",
    parallel: true,
  })
  assert.match(extra.error, /unexpected field/)

  const badEnum = parseToolEnvelope(
    '{"capy_tool_call":{"name":"get_weather","arguments":{"city":"x","unit":"k"}}}',
    specs,
    { mode: "", name: "", parallel: true },
  )
  assert.match(badEnum.error, /enum/)

  const parallelOff = parseToolEnvelope(
    '{"capy_tool_calls":[{"name":"get_time","arguments":{}},{"name":"get_time","arguments":{}}]}',
    specs,
    { mode: "", name: "", parallel: false },
  )
  assert.match(parallelOff.error, /parallel tool calls are disabled/)

  const named = parseToolEnvelope('{"capy_tool_call":{"name":"get_time","arguments":{}}}', specs, {
    mode: "named",
    name: "get_weather",
    parallel: true,
  })
  assert.match(named.error, /tool_choice requires tool/)

  const plain = parseToolEnvelope("今天天气不错", specs, { mode: "", name: "", parallel: true })
  assert.equal(plain.matched, false)

  assert.deepEqual(parseToolPolicy("required", false), { mode: "required", name: "", parallel: false })
  assert.deepEqual(parseToolPolicy({ type: "function", function: { name: "get_time" } }, undefined), {
    mode: "named",
    name: "get_time",
    parallel: true,
  })
})

test("Capy 响应输出：非流式 / 流式 OpenAI 协议与 tool_calls / usage", () => {
  const nonStream = fakeRes()
  sendCapyChat(nonStream as any, {
    id: "chatcmpl-1",
    model: "capy/particle/particle-1",
    stream: false,
    includeUsage: false,
    result: { text: "你好", reasoning: "", toolCalls: [], finishReason: "stop", usage: undefined },
  })
  assert.equal(nonStream.status, 200)
  const json = JSON.parse(nonStream.body)
  assert.equal(json.model, "capy/particle/particle-1")
  assert.equal(json.choices[0].message.content, "你好")
  assert.equal(json.choices[0].finish_reason, "stop")

  const stream = fakeRes()
  sendCapyChat(stream as any, {
    id: "chatcmpl-2",
    model: "capy/particle/particle-1",
    stream: true,
    includeUsage: true,
    result: {
      text: "",
      reasoning: "想一下",
      toolCalls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } }],
      finishReason: "tool_calls",
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    },
  })
  const out = stream.chunks.join("")
  assert.match(out, /"reasoning_content":"想一下"/)
  assert.match(out, /"tool_calls"/)
  assert.match(out, /"finish_reason":"tool_calls"/)
  assert.match(out, /"usage":\{"prompt_tokens":3/)
  assert.ok(out.trimEnd().endsWith("data: [DONE]"))
})

test("Capy 公开 SSE 累加器：累计 / 分片 assistant 帧与权威 transcript 帧", () => {
  const acc = new PublicAccumulator()
  assert.equal(acc.frame({ event: "assistant", data: JSON.stringify({ callId: "c1", text: "你" }), id: "" }), "你")
  assert.equal(acc.frame({ event: "assistant", data: JSON.stringify({ callId: "c1", text: "你好" }), id: "" }), "好")
  assert.equal(acc.text(), "你好")
  const delta = acc.frame({
    event: "transcript",
    data: JSON.stringify({ source: "assistant", text: "你好世界" }),
    id: "E9",
  })
  assert.equal(delta, "世界")
  assert.equal(acc.text(), "你好世界")
  acc.frame({ event: "done", data: "{}", id: "" })
  assert.equal(acc.isDone(), true)
})

test("Capy Clerk：邮箱密码两步登录（form 编码、无 Origin）与 session JWT 换取（__client Cookie + Origin）", async () => {
  let tokensCalls = 0
  const sessionJwt = fakeJwt({ sub: "user_1", azp: "capy://app", exp: Math.floor(Date.now() / 1000) + 60 })
  const server = await fakeServer((_req, raw, call) => {
    const path = call.path.split("?")[0]
    if (call.method === "POST" && path === "/v1/client/sign_ins") {
      assert.equal(String(call.headers["content-type"]), "application/x-www-form-urlencoded")
      assert.equal(call.headers["origin"], undefined)
      const params = new URLSearchParams(raw)
      assert.equal(params.get("identifier"), "alice@example.com")
      return {
        status: 200,
        json: { response: { id: "sia_1", status: "needs_first_factor" } },
        headers: { authorization: "client-jwt-1" },
      }
    }
    if (path === "/v1/client/sign_ins/sia_1/attempt_first_factor") {
      assert.equal(call.headers["authorization"], "Bearer client-jwt-1")
      const params = new URLSearchParams(raw)
      assert.equal(params.get("strategy"), "password")
      assert.equal(params.get("password"), "pw-123")
      return {
        status: 200,
        json: {
          response: { id: "sia_1", status: "complete", created_session_id: "sess_1" },
          client: { sessions: [{ id: "sess_1", user_id: "user_1", status: "active" }] },
        },
        headers: { authorization: "client-jwt-2" },
      }
    }
    if (path === "/v1/client/sessions/sess_1/tokens") {
      tokensCalls += 1
      assert.equal(call.headers["cookie"], "__client=client-jwt-2")
      assert.equal(call.headers["origin"], "capy://app")
      return { status: 200, json: { object: "token", jwt: sessionJwt } }
    }
    return { status: 404, json: { errors: [{ message: `unexpected ${call.method} ${call.path}` }] } }
  })
  try {
    const result = await signInWithPassword(server.base, "alice@example.com", "pw-123")
    assert.equal(result.clientJwt, "client-jwt-2")
    assert.equal(result.sessionId, "sess_1")
    assert.equal(result.userId, "user_1")

    const manager = new SessionJwtManager(server.base, () => 5000)
    const first = await manager.get("user_1", "sess_1", "client-jwt-2")
    const second = await manager.get("user_1", "sess_1", "client-jwt-2")
    assert.equal(first, sessionJwt)
    assert.equal(second, sessionJwt)
    assert.equal(tokensCalls, 1)

    // 错误密码时给出 Clerk 的错误文案
    await assert.rejects(() => signInWithPassword(server.base, "not-an-email", "x"), /邮箱/)
  } finally {
    await server.close()
  }
})

test("Capy 免费模型双源判定：pricing 为 null 的模型不会被误判为免费，routing 只收 ticked 的 -ads", async () => {
  const server = await fakeServer((_req, _raw, call) => {
    const path = call.path.split("?")[0]
    if (path === "/app/models") {
      return {
        json: [
          { id: "particle/particle-1", name: "Particle 1", auth: "capy", pricing: { input: 0, output: 0 } },
          { id: "openai/gpt-6-cyber", name: "GPT-6 Cyber", auth: "capy", pricing: null },
          { id: "paid/model", name: "Paid", auth: "capy", pricing: { input: 1, output: 2 } },
          { id: "other/model", name: "Other", auth: "openai", pricing: { input: 0, output: 0 } },
        ],
      }
    }
    if (path === "/app/orgs/org_1/models/routing") {
      return {
        json: {
          credentials: [
            {
              provider: "route",
              ticks: [
                {
                  lab: "deepseek",
                  models: [
                    { entryId: "deepseek/deepseek-v4.1-flash-ads", name: "DeepSeek Flash Ads", ticked: true },
                    { entryId: "zai/glm-5.3-flash-ads", name: "GLM Ads", ticked: false },
                  ],
                },
              ],
            },
          ],
        },
      }
    }
    return { status: 404, json: {} }
  })
  try {
    const client = new CapyUpstreamClient(server.base, () => 5000)
    const models = await client.listFreeModels("jwt", "org_1")
    assert.deepEqual(
      models.map((m) => [m.id, m.ads]),
      [
        ["particle/particle-1", false],
        ["deepseek/deepseek-v4.1-flash-ads", true],
      ],
    )
    // 请求头族
    const getCall = server.calls.find((call) => call.path.startsWith("/app/models"))
    assert.ok(getCall)
    assert.equal(getCall!.headers["origin"], "capy://app")
    assert.equal(getCall!.headers["x-capy-client-surface"], "desktop")
    assert.match(String(getCall!.headers["x-capy-client-id"]), /^[0-9a-f]{32}$/)
  } finally {
    await server.close()
  }
})

test("Capy 渠道端到端：密码登录 → 绑定设备 → 隧道上线 → 刷新免费模型 → 对话（非流式/流式/付费拒收）", async () => {
  const dir = tempDir("capy")
  const sessionJwt = fakeJwt({ sub: "user_1", azp: "capy://app", exp: Math.floor(Date.now() / 1000) + 60 })
  const clientJwt = "client-jwt-1"
  const clerk = await fakeServer((_req, raw, call) => {
    const path = call.path.split("?")[0]
    if (path === "/v1/client/sign_ins") {
      return {
        status: 200,
        json: { response: { id: "sia_1", status: "needs_first_factor" } },
        headers: { authorization: clientJwt },
      }
    }
    if (path === "/v1/client/sign_ins/sia_1/attempt_first_factor") {
      const params = new URLSearchParams(raw)
      assert.equal(params.get("strategy"), "password")
      return {
        status: 200,
        json: {
          response: { status: "complete", created_session_id: "sess_1" },
          client: { sessions: [{ id: "sess_1", user_id: "user_1" }] },
        },
        headers: { authorization: "client-jwt-2" },
      }
    }
    if (path === "/v1/client/sessions/sess_1/tokens") {
      return { status: 200, json: { object: "token", jwt: sessionJwt } }
    }
    return { status: 404, json: {} }
  })
  const upstream = await fakeServer((_req, raw, call) => {
    const path = call.path.split("?")[0]
    const method = call.method
    if (path === "/app/me")
      return { json: { id: "user_1", email: "alice@example.com", firstName: "Alice", lastName: "L" } }
    if (path === "/app/organizations") return { json: [{ id: "org_1", name: "Org One" }] }
    if (path === "/app/orgs/org_1/devices" && method === "GET") return { json: [] }
    if (path === "/app/orgs/org_1/api-keys" && method === "POST")
      return { status: 500, json: { message: "mint unavailable" } }
    if (path === "/app/devices/code" && method === "POST") {
      return { json: { userCode: "UC-1", deviceCode: "DC-1", pollIntervalSeconds: 1 } }
    }
    if (path === "/app/orgs/org_1/devices/code/approve") return { json: {} }
    if (path === "/app/devices/code/poll") {
      return {
        json: {
          status: "approved",
          enrolled: { orgId: "org_1", token: "capyd_token_123456", device: { id: "device_1", name: "srv-test" } },
        },
      }
    }
    if (path === "/app/models") {
      return {
        json: [{ id: "particle/particle-1", name: "Particle 1", auth: "capy", pricing: { input: 0, output: 0 } }],
      }
    }
    if (path === "/app/orgs/org_1/models/routing") {
      return {
        json: {
          credentials: [
            {
              provider: "r",
              ticks: [{ lab: "deepseek", models: [{ entryId: "deepseek/deepseek-v4.1-flash-ads", ticked: true }] }],
            },
          ],
        },
      }
    }
    if (path === "/app/orgs/org_1/jams" && method === "POST") {
      const body = JSON.parse(raw)
      return { json: { id: body.jamId, status: "idle" } }
    }
    if (/^\/app\/orgs\/org_1\/jams\/[^/]+\/events$/.test(path) && method === "GET") {
      return {
        json: {
          items: [
            { id: "E1", kind: "message", payload: { actor: { type: "user" } } },
            {
              id: "E2",
              kind: "assistant",
              payload: {
                actor: { type: "agent" },
                blocks: [
                  {
                    id: "b1",
                    type: "tool_use",
                    toolName: "message_user",
                    args: { state: "final", text: "hello from capy" },
                  },
                ],
                usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 0 },
              },
            },
          ],
        },
      }
    }
    if (path.startsWith("/app/orgs/org_1/jams/") && method === "GET") {
      return { json: { id: "jam_test", status: "idle", runStatus: "idle" } }
    }
    return { status: 404, json: { message: `unexpected ${method} ${call.path}` } }
  })
  const tunnel = await fakeTunnelWs()
  const channel = await createCapy({
    dataDir: dir,
    clerkBase: clerk.base,
    apiBase: upstream.base,
    tunnelUrl: tunnel.url,
  })
  try {
    const express = (await import("express")).default
    const app = express()
    app.use("/admin/api/capy", channel.router)
    const server = app.listen(0, "127.0.0.1")
    await new Promise<void>((resolvePromise) => server.once("listening", () => resolvePromise()))
    const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/capy`
    try {
      const started = await (
        await fetch(`${base}/login/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ account: "alice@example.com", password: "pw" }),
        })
      ).json()
      assert.equal((started as any).status, "done", JSON.stringify(started))
      const accounts = (await (await fetch(`${base}/accounts`)).json()) as any
      assert.equal(accounts.accounts.length, 1)
      assert.equal(accounts.accounts[0].deviceId, "device_1")
      assert.equal(accounts.accounts[0].hasDeviceToken, true)

      const refreshed = (await (await fetch(`${base}/models/refresh`, { method: "POST" })).json()) as any
      // 免费模型目录已按双源合并：pricing 0/0 的 particle-1 + routing 里 ticked 的 -ads
      assert.ok(refreshed.models.some((m: any) => m.id === "capy/particle/particle-1"))
      assert.ok(refreshed.models.some((m: any) => m.id === "capy/deepseek/deepseek-v4.1-flash-ads"))

      // 对话：非流式（轮询路径）
      const fakeBody = {
        model: "capy/particle/particle-1",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }
      const res1 = fakeRes()
      await channel.handleChat(res1 as any, fakeBody, fakeBody.model)
      assert.equal(res1.status, 200, res1.body)
      const json1 = JSON.parse(res1.body)
      assert.equal(json1.choices[0].message.content, "hello from capy")
      assert.equal(json1.choices[0].finish_reason, "stop")
      assert.equal(json1.usage.prompt_tokens, 12)
      assert.equal(json1.model, "capy/particle/particle-1")

      const res2 = fakeRes()
      await channel.handleChat(res2 as any, { ...fakeBody, stream: true }, fakeBody.model)
      const out2 = res2.chunks.join("")
      assert.match(out2, /"content":"hello from capy"/)
      assert.match(out2, /data: \[DONE\]/)

      // 付费模型拒收
      const res3 = fakeRes()
      await channel.handleChat(
        res3 as any,
        { ...fakeBody, model: "capy/openai/gpt-6-cyber" },
        "capy/openai/gpt-6-cyber",
      )
      assert.equal(res3.status, 403)
      assert.equal(JSON.parse(res3.body).error.code, "model_not_allowed")

      // 备份导出 / 导入往返
      const exported = channel.exportBundle() as any
      assert.equal(exported.format, "capy/accounts")
      assert.equal(exported.accounts.length, 1)
      assert.equal(tunnel.accepted(), true)
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    }
  } finally {
    await channel.stop()
    await tunnel.close()
    await upstream.close()
    await clerk.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Capy 网页登录：Cookie 提取 __client/__session、解析活跃 session 与网页 Origin 回退换 token", async () => {
  const capture = capyCookiesToCapture([
    { name: "__client", value: "client-a", domain: ".capy.ai" },
    { name: "__client", value: "client-clerk", domain: "clerk.capy.ai" },
    { name: "__session", value: "h.p.s", domain: ".capy.ai" },
    { name: "__client", value: "other", domain: ".example.com" },
  ])
  assert.equal(capture.clientJwt, "client-clerk")
  assert.equal(capture.session, "h.p.s")
  // 非 capy.ai 域及其近似域名（evilcapy.ai）不采信
  assert.deepEqual(capyCookiesToCapture([{ name: "__client", value: "x", domain: "evilcapy.ai" }]), {
    clientJwt: "",
    session: "",
  })

  // client token 自带 sid 时直接返回
  const direct = fakeJwt({ sid: "sess_direct", sub: "user_direct", exp: 9999999999 })
  assert.deepEqual(await resolveClientSession("http://127.0.0.1:1", direct), {
    sessionId: "sess_direct",
    userId: "user_direct",
  })

  // 不带 sid：调用 FAPI /v1/client 取活跃 session（Cookie __client）
  let sawCookie = ""
  const noSid = fakeJwt({ sub: "x", exp: 9999999999 })
  const fapi = await fakeServer((_req, _raw, call) => {
    if (call.path.startsWith("/v1/client")) {
      sawCookie = String(call.headers["cookie"] ?? "")
      return {
        json: {
          response: {
            last_active_session_id: "sess_2",
            sessions: [
              { id: "sess_1", user_id: "user_1", status: "ended" },
              { id: "sess_2", user_id: "user_2", status: "active" },
            ],
          },
        },
      }
    }
    return { status: 404, json: {} }
  })
  try {
    const resolved = await resolveClientSession(fapi.base, noSid)
    assert.deepEqual(resolved, { sessionId: "sess_2", userId: "user_2" })
    assert.equal(sawCookie, `__client=${noSid}`)

    // 网页来源的 client token：capy://app Origin 被拒（4xx）时自动改用 https://capy.ai
    const origins: string[] = []
    const tokens = await fakeServer((_req, _raw, call) => {
      if (call.path === "/v1/client/sessions/sess_2/tokens") {
        const origin = String(call.headers["origin"] ?? "")
        origins.push(origin)
        if (origin === "capy://app") {
          return { status: 400, json: { errors: [{ message: "origin_authorization_headers_conflict" }] } }
        }
        return { json: { jwt: fakeJwt({ azp: origin, exp: Math.floor(Date.now() / 1000) + 60 }) } }
      }
      return { status: 404, json: {} }
    })
    try {
      const manager = new SessionJwtManager(tokens.base, () => 5000)
      const jwt = await manager.get("user_2", "sess_2", "client-jwt-web")
      assert.equal(decodeJwtPayload(jwt)["azp"], "https://capy.ai")
      assert.deepEqual(origins, ["capy://app", "https://capy.ai"])
    } finally {
      await tokens.close()
    }
  } finally {
    await fapi.close()
  }
})

test("Capy 渠道代理：配置校验与测试连接，启用后 Clerk 与业务 API 请求全部经 HTTP 代理", async () => {
  const dir = tempDir("capy-proxy")
  const sessionJwt = fakeJwt({ sub: "user_1", azp: "capy://app", exp: Math.floor(Date.now() / 1000) + 60 })
  const clerk = await fakeServer((_req, _raw, call) => {
    const path = call.path.split("?")[0]
    if (path === "/v1/client/sign_ins") {
      return {
        status: 200,
        json: { response: { id: "sia_1", status: "needs_first_factor" } },
        headers: { authorization: "client-jwt-1" },
      }
    }
    if (path === "/v1/client/sign_ins/sia_1/attempt_first_factor") {
      return {
        status: 200,
        json: {
          response: { status: "complete", created_session_id: "sess_1" },
          client: { sessions: [{ id: "sess_1", user_id: "user_1" }] },
        },
        headers: { authorization: "client-jwt-2" },
      }
    }
    if (path === "/v1/client/sessions/sess_1/tokens") return { json: { jwt: sessionJwt } }
    return { status: 404, json: {} }
  })
  const upstream = await fakeServer((_req, _raw, call) => {
    const path = call.path.split("?")[0]
    if (path === "/app/me")
      return { json: { id: "user_1", email: "alice@example.com", firstName: "Alice", lastName: "" } }
    if (path === "/app/organizations") return { json: [{ id: "org_1", name: "Org One" }] }
    if (path === "/app/orgs/org_1/devices") return { json: [] }
    if (path === "/app/orgs/org_1/api-keys") return { status: 500, json: { message: "mint unavailable" } }
    if (path === "/app/devices/code") return { json: { userCode: "UC-1", deviceCode: "DC-1", pollIntervalSeconds: 1 } }
    if (path === "/app/orgs/org_1/devices/code/approve") return { json: {} }
    if (path === "/app/devices/code/poll") {
      return {
        json: {
          status: "approved",
          enrolled: { orgId: "org_1", token: "capyd_token_123456", device: { id: "device_1", name: "srv-test" } },
        },
      }
    }
    if (path === "/app/models") {
      return {
        json: [{ id: "particle/particle-1", name: "Particle 1", auth: "capy", pricing: { input: 0, output: 0 } }],
      }
    }
    if (path === "/app/orgs/org_1/models/routing") return { json: { credentials: [] } }
    return { status: 404, json: { message: "not found" } }
  })

  // 简易 HTTP 正向代理：http 目标按绝对 URL 转发；CONNECT（隧道/HTTPS）直接 502（测试里只验证 http 链路）。
  const proxyCalls: string[] = []
  const proxy = createServer((req, res) => {
    if (req.method === "CONNECT") {
      res.writeHead(502)
      res.end("connect disabled in test")
      return
    }
    const raw = req.url ?? "/"
    proxyCalls.push(raw)
    let target: URL
    try {
      target = new URL(raw)
    } catch {
      res.writeHead(400)
      res.end("bad proxy url")
      return
    }
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const body = Buffer.concat(chunks)
      const headers: Record<string, any> = { ...req.headers }
      delete headers["proxy-connection"]
      headers.host = target.host
      headers["content-length"] = String(body.length)
      const forwarded = httpRequest(
        {
          hostname: target.hostname,
          port: target.port === "" ? 80 : Number(target.port),
          path: `${target.pathname}${target.search}`,
          method: req.method ?? "GET",
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers)
          upRes.pipe(res)
        },
      )
      forwarded.on("error", () => {
        res.writeHead(502)
        res.end("forward failed")
      })
      forwarded.end(body)
    })
  })
  proxy.listen(0, "127.0.0.1")
  await new Promise<void>((resolvePromise) => proxy.once("listening", () => resolvePromise()))
  const proxyPort = (proxy.address() as any).port

  const tunnel = await fakeTunnelWs()
  const channel = await createCapy({
    dataDir: dir,
    clerkBase: clerk.base,
    apiBase: upstream.base,
    tunnelUrl: tunnel.url,
  })
  const express = (await import("express")).default
  const app = express()
  app.use("/admin/api/capy", channel.router)
  const server = app.listen(0, "127.0.0.1")
  await new Promise<void>((resolvePromise) => server.once("listening", () => resolvePromise()))
  const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/capy`
  try {
    // 默认直连：settings 返回完整 proxy 配置（disabled）
    const initial = (await (await fetch(`${base}/settings`)).json()) as any
    assert.equal(initial.proxy.enabled, false)

    // 非法配置拒绝
    const bad = await fetch(`${base}/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ proxy: { enabled: true, host: "" } }),
    })
    assert.equal(bad.status, 400)

    // 保存代理
    const saved = await fetch(`${base}/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ proxy: { enabled: true, type: "http", host: "127.0.0.1", port: proxyPort } }),
    })
    assert.equal(saved.status, 200)
    const savedBody = (await saved.json()) as any
    assert.equal(savedBody.proxy.enabled, true)
    assert.equal(savedBody.proxy.port, proxyPort)

    // 测试连接：经代理访问 apiBase 根
    proxyCalls.length = 0
    const testResult = (await (
      await fetch(`${base}/proxy/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json()) as any
    assert.equal(testResult.ok, true, JSON.stringify(testResult))
    assert.ok(proxyCalls.some((url) => url.startsWith(`${upstream.base}/`)))

    // 登录：Clerk 登录、换 token、/app/me、设备绑定码全部经代理
    proxyCalls.length = 0
    const started = (await (
      await fetch(`${base}/login/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: "alice@example.com", password: "pw" }),
      })
    ).json()) as any
    assert.equal(started.status, "done", JSON.stringify(started))
    assert.ok(
      proxyCalls.some((url) => url.startsWith(`${clerk.base}/v1/client/sign_ins`)),
      proxyCalls.join(" | "),
    )
    assert.ok(
      proxyCalls.some((url) => url.startsWith(`${upstream.base}/app/me`)),
      proxyCalls.join(" | "),
    )
    assert.ok(
      proxyCalls.some((url) => url.startsWith(`${upstream.base}/app/devices/code`)),
      proxyCalls.join(" | "),
    )

    // 关闭代理后恢复直连：请求不再经过代理
    const disabled = await fetch(`${base}/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ proxy: { enabled: false } }),
    })
    assert.equal(disabled.status, 200)
    assert.equal(((await disabled.json()) as any).proxy.enabled, false)
    proxyCalls.length = 0
    const refreshed = (await (await fetch(`${base}/models/refresh`, { method: "POST" })).json()) as any
    assert.ok(refreshed.models.some((m: any) => m.id === "capy/particle/particle-1"))
    assert.deepEqual(proxyCalls, [])

    // Cookie 登录接口：未开始的轮询返回 idle，未知目标账号 404
    const poll = (await (await fetch(`${base}/accounts/new/cookie/poll`)).json()) as any
    assert.equal(poll.status, "idle")
    const missing = await fetch(`${base}/accounts/not-exist/cookie/start`, { method: "POST" })
    assert.equal(missing.status, 404)
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  }
  await channel.stop()
  await tunnel.close()
  await proxy.close()
  await upstream.close()
  await clerk.close()
  rmSync(dir, { recursive: true, force: true })
})

test("Capy 刷新模型：无组织/设备/API Key 的半配置账号自动刷新自愈，失败时抛可读错误而非静默空列表", async () => {
  const dir = tempDir("capy-heal")
  const sessionJwt = fakeJwt({ sub: "user_1", azp: "capy://app", exp: Math.floor(Date.now() / 1000) + 60 })
  const clerk = await fakeServer((_req, _raw, call) => {
    if (call.path === "/v1/client/sessions/sess_1/tokens") return { json: { jwt: sessionJwt } }
    return { status: 404, json: {} }
  })
  const upstream = await fakeServer((_req, _raw, call) => {
    const path = call.path.split("?")[0]
    if (path === "/app/me")
      return { json: { id: "user_1", email: "alice@example.com", firstName: "Alice", lastName: "" } }
    if (path === "/app/organizations") return { json: [{ id: "org_1", name: "Org One" }] }
    if (path === "/app/orgs/org_1/devices") return { json: [] }
    if (path === "/app/orgs/org_1/api-keys") return { json: { plaintext: "capy_orgkey_123456" } }
    if (path === "/app/devices/code") return { json: { userCode: "UC-1", deviceCode: "DC-1", pollIntervalSeconds: 1 } }
    if (path === "/app/orgs/org_1/devices/code/approve") return { json: {} }
    if (path === "/app/devices/code/poll") {
      return {
        json: {
          status: "approved",
          enrolled: { orgId: "org_1", token: "capyd_token_123456", device: { id: "device_1", name: "srv-test" } },
        },
      }
    }
    if (path === "/app/models") {
      return {
        json: [
          { id: "particle/particle-1", name: "Particle-1", auth: "capy", pricing: { input: 0, output: 0 } },
          { id: "openai/gpt-6-cyber", name: "GPT-6 Cyber", auth: "capy", pricing: null },
        ],
      }
    }
    if (path === "/app/orgs/org_1/models/routing") {
      return {
        json: {
          credentials: [
            {
              provider: "r",
              ticks: [
                {
                  lab: "deepseek",
                  models: [{ entryId: "deepseek/deepseek-v4.1-flash-ads", name: "DeepSeek Ads", ticked: true }],
                },
              ],
            },
          ],
        },
      }
    }
    if (path === "/api/v1/usage/balance") return { json: { currency: "USD", remainingDollars: 0, unlimited: false } }
    if (path === "/api/v1/usage") return { json: { tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } } }
    return { status: 404, json: { message: "not found" } }
  })
  const tunnel = await fakeTunnelWs()
  const channel = await createCapy({
    dataDir: dir,
    clerkBase: clerk.base,
    apiBase: upstream.base,
    tunnelUrl: tunnel.url,
  })
  const express = (await import("express")).default
  const app = express()
  app.use("/admin/api/capy", channel.router)
  const server = app.listen(0, "127.0.0.1")
  await new Promise<void>((resolvePromise) => server.once("listening", () => resolvePromise()))
  const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/capy`
  try {
    // 没有账号：强制刷新必须报错（带可读原因），而不是返回空列表
    const empty = await fetch(`${base}/models/refresh`, { method: "POST" })
    assert.ok(empty.status >= 400)
    const emptyBody = (await empty.json()) as any
    assert.match(String(emptyBody.error), /刷新 Capy 模型目录失败/)
    assert.match(String(emptyBody.error), /还没有可用账号/)

    // 导入一个缺 orgId / 设备 / API Key 的账号（模拟登录时 /app/organizations 瞬断留下的半配置状态）
    channel.importBundle(
      {
        format: "capy/accounts",
        version: 1,
        accounts: [
          { name: "半配置账号", enabled: true, clientJwt: "client-jwt-1", sessionId: "sess_1", userId: "user_1" },
        ],
      },
      "replace",
    )
    const refreshed = await fetch(`${base}/models/refresh`, { method: "POST" })
    assert.equal(refreshed.status, 200)
    const payload = (await refreshed.json()) as any
    const ids = payload.models.map((m: any) => m.id).sort()
    assert.deepEqual(ids, ["capy/deepseek/deepseek-v4.1-flash-ads", "capy/particle/particle-1"])

    // 自愈后账号补全了组织 / 设备 / API Key
    const accounts = (await (await fetch(`${base}/accounts`)).json()) as any
    assert.equal(accounts.accounts[0].orgId, "org_1")
    assert.equal(accounts.accounts[0].deviceId, "device_1")
    assert.equal(accounts.accounts[0].hasDeviceToken, true)
    assert.equal(accounts.accounts[0].hasApiKey, true)
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  }
  await channel.stop()
  await tunnel.close()
  await upstream.close()
  await clerk.close()
  rmSync(dir, { recursive: true, force: true })
})

test("Capy 公开 SSE 静默失败：并行探测器识别 region_unsupported 错误并快速返回 400（不再等到超时）", async () => {
  const dir = tempDir("capy-region")
  const sessionJwt = fakeJwt({ sub: "user_1", azp: "capy://app", exp: Math.floor(Date.now() / 1000) + 60 })
  const clerk = await fakeServer((_req, _raw, call) => {
    const path = call.path.split("?")[0]
    if (path === "/v1/client/sign_ins") {
      return {
        status: 200,
        json: { response: { id: "sia_1", status: "needs_first_factor" } },
        headers: { authorization: "client-jwt-1" },
      }
    }
    if (path === "/v1/client/sign_ins/sia_1/attempt_first_factor") {
      return {
        status: 200,
        json: {
          response: { status: "complete", created_session_id: "sess_1" },
          client: { sessions: [{ id: "sess_1", user_id: "user_1" }] },
        },
        headers: { authorization: "client-jwt-2" },
      }
    }
    if (path === "/v1/client/sessions/sess_1/tokens") return { json: { jwt: sessionJwt } }
    return { status: 404, json: {} }
  })
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      const path = (req.url ?? "").split("?")[0]!
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(data))
      }
      // 公开 SSE：对失败的 jam 保持静默（只发 keepalive，不发终态），复现真实上游行为
      if (path.startsWith("/api/v1/threads/") && path.endsWith("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(": keepalive\n\n")
        return
      }
      if (path === "/api/v1/usage/balance") return json(200, { currency: "USD", remainingDollars: 0, unlimited: false })
      if (path === "/api/v1/usage") return json(200, { tokens: {} })
      if (path === "/app/me")
        return json(200, { id: "user_1", email: "alice@example.com", firstName: "Alice", lastName: "" })
      if (path === "/app/organizations") return json(200, [{ id: "org_1", name: "Org" }])
      if (path === "/app/orgs/org_1/devices") return json(200, [])
      if (path === "/app/orgs/org_1/api-keys") return json(200, { plaintext: "capy_orgkey_123456" })
      if (path === "/app/devices/code") return json(200, { userCode: "UC", deviceCode: "DC", pollIntervalSeconds: 1 })
      if (path === "/app/orgs/org_1/devices/code/approve") return json(200, {})
      if (path === "/app/devices/code/poll") {
        return json(200, {
          status: "approved",
          enrolled: { orgId: "org_1", token: "capyd_token_123456", device: { id: "device_1", name: "srv-test" } },
        })
      }
      if (path === "/app/models") {
        return json(200, [
          { id: "particle/particle-1", name: "Particle", auth: "capy", pricing: { input: 0, output: 0 } },
        ])
      }
      if (path === "/app/orgs/org_1/models/routing") return json(200, { credentials: [] })
      if (path === "/app/orgs/org_1/jams" && req.method === "POST") {
        const body = JSON.parse(raw === "" ? "{}" : raw) as any
        return json(200, { id: body.jamId ?? "jam_x", status: "idle" })
      }
      if (/^\/app\/orgs\/org_1\/jams\/[^/]+\/events$/.test(path)) {
        return json(200, {
          items: [
            { id: "E1", kind: "message", payload: { actor: { type: "user" } } },
            {
              id: "E2",
              kind: "error",
              payload: {
                actor: { type: "system" },
                code: "region_unsupported",
                message:
                  "The free version of this model, supported by ads, is available only in these countries: United States, Canada, United Kingdom, and Australia.",
                retryable: false,
              },
            },
          ],
        })
      }
      if (/^\/app\/orgs\/org_1\/jams\/[^/]+$/.test(path)) return json(200, { id: "jam_x", status: "failed" })
      return json(404, { message: "not found" })
    })
  })
  upstream.listen(0, "127.0.0.1")
  await new Promise<void>((resolvePromise) => upstream.once("listening", () => resolvePromise()))
  const apiBase = `http://127.0.0.1:${(upstream.address() as any).port}`
  const tunnel = await fakeTunnelWs()
  const channel = await createCapy({ dataDir: dir, clerkBase: clerk.base, apiBase, tunnelUrl: tunnel.url })
  const express = (await import("express")).default
  const app = express()
  app.use("/admin/api/capy", channel.router)
  const server = app.listen(0, "127.0.0.1")
  await new Promise<void>((resolvePromise) => server.once("listening", () => resolvePromise()))
  const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/capy`
  try {
    const started = (await (
      await fetch(`${base}/login/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: "alice@example.com", password: "pw" }),
      })
    ).json()) as any
    assert.equal(started.status, "done", JSON.stringify(started))

    const began = Date.now()
    const res = fakeRes()
    await channel.handleChat(
      res as any,
      { model: "capy/particle/particle-1", stream: false, messages: [{ role: "user", content: "hi" }] },
      "capy/particle/particle-1",
    )
    const elapsed = Date.now() - began
    assert.equal(res.status, 400, res.body)
    const body = JSON.parse(res.body)
    assert.equal(body.error.code, "region_unsupported")
    assert.match(body.error.message, /region_unsupported/)
    assert.match(body.error.message, /United States/)
    // 并行探测器约 2 秒发现错误，而不是等到 turnTimeout（180s）
    assert.ok(elapsed < 15_000, `应快速失败，实际耗时 ${elapsed}ms`)

    // 请求级错误不应把账号标记为异常 / 进入冷却
    const accounts = (await (await fetch(`${base}/accounts`)).json()) as any
    assert.equal(accounts.accounts[0].error, "")
    assert.equal(accounts.accounts[0].cooldownUntil, 0)
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  }
  await channel.stop()
  await tunnel.close()
  await new Promise<void>((resolvePromise) => {
    upstream.close(() => resolvePromise())
    upstream.closeAllConnections?.()
  })
  await clerk.close()
  rmSync(dir, { recursive: true, force: true })
})
