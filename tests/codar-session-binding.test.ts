import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { createCodar } from "../src/modules/codar/index.ts"
import {
  MAX_SESSION_BINDINGS,
  parseSessionBindings,
  sessionKeyOf,
  trimSessionBindings,
} from "../src/modules/codar/session-binding.ts"

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `c2a-${prefix}-`))
}

function jwt(username: string): string {
  const payload = Buffer.from(JSON.stringify({ username, exp: Math.floor(Date.now() / 1000) + 86_400 })).toString(
    "base64url",
  )
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.abcdefghijklmnop`
}

class FakeRes extends EventEmitter {
  status = 0
  chunks: string[] = []
  headersSent = false
  writableEnded = false
  writeHead(status: number): this {
    this.status = status
    this.headersSent = true
    return this
  }
  write(chunk: any): boolean {
    this.chunks.push(String(chunk))
    return true
  }
  end(chunk?: any): this {
    if (chunk !== undefined) this.chunks.push(String(chunk))
    this.writableEnded = true
    return this
  }
  get body(): string {
    return this.chunks.join("")
  }
}

function seedCatalog(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 1,
      settings: {},
      accounts: [],
      hidden: [],
      extra: {
        models: [{ id: "auto", name: "auto", protocol: "openai_chat_completions", contextWindow: 1_000_000 }],
        modelsAt: Date.now(),
      },
    }),
  )
}

/** 拦截全局 fetch：模型目录返回静态数据，对话请求记录使用的用户名并返回 200；其余（本机管理接口）透传。 */
function setupFetch(): { calls: string[]; restore: () => void } {
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (url.includes("/v1/codar/models")) {
      return Response.json({ code: 200, data: [{ id: "auto", protocol: { type: "openai_chat_completions" } }] })
    }
    if (url.includes("/v1/chat/completions")) {
      const auth = String(init?.headers?.authorization ?? "")
      const token = auth.replace(/^Bearer\s+/i, "")
      const username = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).username
      calls.push(username)
      const body = JSON.parse(String(init?.body ?? "{}"))
      return Response.json({ id: "ok", model: body.model, choices: [{ message: { content: "ok" } }] })
    }
    if (url.startsWith("http://127.0.0.1:")) return originalFetch(input, init)
    throw new Error(`unexpected fetch ${url}`)
  }) as any
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

async function withAdminServer(
  channel: Awaited<ReturnType<typeof createCodar>>,
  run: (json: (path: string, init?: RequestInit) => Promise<any>) => Promise<void>,
): Promise<void> {
  const express = (await import("express")).default
  const app = express()
  app.use("/admin/api/codar", channel.router)
  const server = app.listen(0)
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/codar`
  const json = async (path: string, init?: RequestInit): Promise<any> => {
    const res = await fetch(base + path, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    })
    return { status: res.status, body: await res.json() }
  }
  try {
    await run(json)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test("Codar 会话-账号强制绑定：同会话固定同一账号，新会话按轮询分配到下一个账号", async () => {
  const dir = tempDir("codar-binding-rr")
  seedCatalog(dir)
  const fake = setupFetch()
  const channel = await createCodar({ dataDir: dir })
  try {
    channel.importBundle(
      {
        accounts: [
          { name: "alice", token: jwt("alice"), username: "alice" },
          { name: "bob", token: jwt("bob"), username: "bob" },
        ],
      },
      "replace",
    )
    await withAdminServer(channel, async (json) => {
      await json("/settings", { method: "PUT", body: JSON.stringify({ rotate: true }) })

      // 会话 A 多次请求：始终固定 alice，不推进轮询。
      const sessionA = { model: "codar/auto", stream: false, messages: [{ role: "user", content: "hello A" }] }
      for (let i = 0; i < 3; i++) {
        const res = new FakeRes()
        await channel.handleChat(res as any, sessionA, "codar/auto")
        assert.equal(res.status, 200, res.body)
      }
      assert.deepEqual(fake.calls, ["alice", "alice", "alice"])

      // 新会话 B → 轮询到下一个账号 bob。
      const sessionB = { model: "codar/auto", stream: false, messages: [{ role: "user", content: "hello B" }] }
      const resB = new FakeRes()
      await channel.handleChat(resB as any, sessionB, "codar/auto")
      assert.equal(resB.status, 200)
      assert.equal(fake.calls[3], "bob")

      // 新会话 C → 回到 alice。
      const sessionC = { model: "codar/auto", stream: false, messages: [{ role: "user", content: "hello C" }] }
      const resC = new FakeRes()
      await channel.handleChat(resC as any, sessionC, "codar/auto")
      assert.equal(resC.status, 200)
      assert.equal(fake.calls[4], "alice")
    })
  } finally {
    await channel.stop()
    fake.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Codar 会话-账号强制绑定：同会话尝试调用第二个账号立即 409，且不向上游发送消息", async () => {
  const dir = tempDir("codar-binding-conflict")
  seedCatalog(dir)
  const fake = setupFetch()
  const channel = await createCodar({ dataDir: dir })
  try {
    channel.importBundle(
      {
        accounts: [
          { name: "alice", token: jwt("alice"), username: "alice" },
          { name: "bob", token: jwt("bob"), username: "bob" },
        ],
      },
      "replace",
    )
    const body = {
      model: "codar/auto",
      stream: false,
      messages: [{ role: "user", content: "same conversation" }],
    }
    // 首轮请求（rotate 默认关闭 → 指定账号为 alice）建立绑定。
    const first = new FakeRes()
    await channel.handleChat(first as any, body, "codar/auto", undefined, { "x-session-id": "sess-1" })
    assert.equal(first.status, 200)
    assert.deepEqual(fake.calls, ["alice"])

    // 同一会话显式指定第二个账号 bob → 409，且上游无新请求。
    const conflict = new FakeRes()
    await channel.handleChat(conflict as any, body, "codar/auto", undefined, {
      "x-session-id": "sess-1",
      "x-codar-account": "bob",
    })
    assert.equal(conflict.status, 409)
    const payload = JSON.parse(conflict.body)
    assert.equal(payload.error.code, "session_account_conflict")
    assert.equal(payload.error.type, "session_account_conflict")
    assert.match(payload.error.message, /alice/)
    assert.deepEqual(fake.calls, ["alice"], "冲突时不得向任何上游发送消息")

    // 同一会话指定不存在的账号 → 400，同样不发上游。
    const unknown = new FakeRes()
    await channel.handleChat(unknown as any, body, "codar/auto", undefined, {
      "x-session-id": "sess-1",
      "x-codar-account": "nobody",
    })
    assert.equal(unknown.status, 400)
    assert.equal(JSON.parse(unknown.body).error.code, "account_not_found")
    assert.deepEqual(fake.calls, ["alice"])

    // 同一会话改用 body 的 session_id 标识（而非请求头）：若命中同一会话仍固定 alice。
    const viaBody = new FakeRes()
    await channel.handleChat(viaBody as any, { ...body, session_id: "sess-1" }, "codar/auto")
    assert.equal(viaBody.status, 200)
    assert.equal(fake.calls[1], "alice")
  } finally {
    await channel.stop()
    fake.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Codar 会话-账号强制绑定：绑定账号不可用时同一会话 409 且不回退，清空绑定后可重新编号", async () => {
  const dir = tempDir("codar-binding-unavailable")
  seedCatalog(dir)
  const fake = setupFetch()
  const channel = await createCodar({ dataDir: dir })
  try {
    channel.importBundle(
      {
        accounts: [
          { name: "alice", token: jwt("alice"), username: "alice" },
          { name: "bob", token: jwt("bob"), username: "bob" },
        ],
      },
      "replace",
    )
    await withAdminServer(channel, async (json) => {
      await json("/settings", { method: "PUT", body: JSON.stringify({ rotate: false }) })
      const list = (await json("/accounts")).body.accounts as any[]
      const alice = list.find((item) => item.name === "alice")
      const bob = list.find((item) => item.name === "bob")
      await json(`/accounts/${alice.id}/select`, { method: "POST" })

      const body = {
        model: "codar/auto",
        stream: false,
        messages: [{ role: "user", content: "bound to alice" }],
      }
      const first = new FakeRes()
      await channel.handleChat(first as any, body, "codar/auto")
      assert.equal(first.status, 200)
      assert.deepEqual(fake.calls, ["alice"])

      // 停用绑定账号 alice：同一会话直接 409，绝不回退到 bob。
      await json(`/accounts/${alice.id}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) })
      const blocked = new FakeRes()
      await channel.handleChat(blocked as any, body, "codar/auto")
      assert.equal(blocked.status, 409)
      assert.match(JSON.parse(blocked.body).error.message, /不可用/)
      assert.deepEqual(fake.calls, ["alice"])

      // 清空会话绑定后，同一内容重新编号到当前可用的 bob。
      await json(`/accounts/${bob.id}/select`, { method: "POST" })
      const cleared = await json("/session-bindings/clear", { method: "POST" })
      assert.equal(cleared.body.ok, true)
      assert.equal(cleared.body.cleared, 1)

      const again = new FakeRes()
      await channel.handleChat(again as any, body, "codar/auto")
      assert.equal(again.status, 200)
      assert.equal(fake.calls[1], "bob")
    })
  } finally {
    await channel.stop()
    fake.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Codar 会话标识推导与绑定表工具：头/体/元数据/首条 user 消息、LRU 裁剪", () => {
  assert.ok(sessionKeyOf({ "X-Session-Id": "abc" }, {}) !== null)
  assert.equal(
    sessionKeyOf({ "X-Session-Id": "abc" }, { messages: [{ role: "user", content: "x" }] }),
    sessionKeyOf({ "x-session-id": "abc" }, {}),
  )
  assert.equal(sessionKeyOf({}, { prompt_cache_key: " pk " }), sessionKeyOf({}, { prompt_cache_key: "pk" }))
  assert.equal(sessionKeyOf({}, { metadata: { user_id: "u1" } }), sessionKeyOf({}, { metadata: { user_id: "u1" } }))
  assert.equal(
    sessionKeyOf({}, { messages: [{ role: "user", content: { b: 2, a: 1 } }] }),
    sessionKeyOf({}, { messages: [{ role: "user", content: { a: 1, b: 2 } }] }),
  )
  assert.notEqual(
    sessionKeyOf({}, { messages: [{ role: "user", content: "hello A" }] }),
    sessionKeyOf({}, { messages: [{ role: "user", content: "hello B" }] }),
  )
  assert.equal(sessionKeyOf({}, { messages: [{ role: "assistant", content: "no user" }] }), null)

  const parsed = parseSessionBindings({
    k1: { accountId: "acc1", boundAt: 1, lastSeenAt: 2 },
    bad: { accountId: "" },
    junk: "x",
  })
  assert.deepEqual(Object.keys(parsed), ["k1"])
  assert.equal(parsed["k1"].accountId, "acc1")

  const big: Record<string, { accountId: string; boundAt: number; lastSeenAt: number }> = {}
  for (let i = 0; i < MAX_SESSION_BINDINGS + 5; i++) {
    big[`k${i}`] = { accountId: "a", boundAt: i, lastSeenAt: i }
  }
  const trimmed = trimSessionBindings(big)
  assert.equal(Object.keys(trimmed).length, MAX_SESSION_BINDINGS)
  assert.equal(trimmed["k0"], undefined)
  assert.ok(trimmed[`k${MAX_SESSION_BINDINGS + 4}`])
})
