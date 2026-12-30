import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { createCodar } from "../src/modules/codar/index.ts"
import { restrictionReason } from "../src/modules/codar/protocol.ts"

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

const restrictedBody = {
  detail: { code: "account_restricted", message: "API access is restricted. Please contact support." },
}

test("Codar 受限信封识别：顶层/detail/error/response.error 的 code 与 type", () => {
  assert.match(restrictionReason(restrictedBody), /restricted/)
  assert.match(restrictionReason({ error: { type: "account_restricted" } }), /restricted/)
  assert.match(restrictionReason({ response: { error: { code: "account_restricted", message: "no" } } }), /^no$/)
  assert.equal(restrictionReason({ error: { message: "account_restricted is just text" } }), "")
  assert.equal(restrictionReason(null), "")
})

test("Codar 账号受限：403 标记并停止调度，黑名单拦截相同请求，手动解除/清空后恢复", async () => {
  const dir = tempDir("codar-restricted")
  seedCatalog(dir)
  const originalFetch = globalThis.fetch
  const chatCalls: { username: string; body: any }[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (url.includes("/v1/codar/models")) {
      return Response.json({ code: 200, data: [{ id: "auto", protocol: { type: "openai_chat_completions" } }] })
    }
    if (url.includes("/v1/chat/completions")) {
      const auth = String(init?.headers?.authorization ?? "")
      const token = auth.replace(/^Bearer\s+/i, "")
      const username = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).username
      const body = JSON.parse(String(init?.body ?? "{}"))
      chatCalls.push({ username, body })
      if (username === "bad") return Response.json(restrictedBody, { status: 403 })
      return Response.json({ id: "ok", model: body.model, choices: [{ message: { content: "ok" } }] })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as any

  const channel = await createCodar({ dataDir: dir })
  const express = (await import("express")).default
  const app = express()
  app.use("/admin/api/codar", channel.router)
  const server = app.listen(0)
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/codar`
  const json = async (path: string, init?: RequestInit): Promise<any> => {
    const res = await originalFetch(base + path, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    })
    return { status: res.status, body: await res.json() }
  }
  try {
    channel.importBundle(
      {
        accounts: [
          { name: "bad", token: jwt("bad"), username: "bad" },
          { name: "good", token: jwt("good"), username: "good" },
        ],
      },
      "replace",
    )
    const list = (await json("/accounts")).body.accounts as any[]
    const bad = list.find((item) => item.username === "bad")
    const good = list.find((item) => item.username === "good")
    await json(`/accounts/${bad.id}/select`, { method: "POST" })
    await json("/settings", { method: "PUT", body: JSON.stringify({ rotate: false, restrictedRequestBlock: false }) })

    const body = { model: "codar/auto", messages: [{ role: "user", content: "hi" }], stream: false }
    const first = new FakeRes()
    await channel.handleChat(first as any, body, "codar/auto")
    assert.equal(first.status, 403)
    assert.equal(chatCalls.length, 1)
    const afterFirst = (await json("/accounts")).body.accounts.find((item: any) => item.id === bad.id)
    assert.equal(afterFirst.restricted, true)
    assert.match(afterFirst.error, /账号受限/)

    // 受限账号不再被选中：即使仍指定 bad，也会落到 good。
    const second = new FakeRes()
    await channel.handleChat(second as any, body, "codar/auto")
    assert.equal(second.status, 200)
    assert.equal(chatCalls.length, 2)
    assert.equal(chatCalls[1].username, "good")

    // 手动解除后可再次指定 bad；开启黑名单后，相同请求触发 403 并被拉黑。
    await json(`/accounts/${bad.id}`, { method: "PATCH", body: JSON.stringify({ clearRestriction: true }) })
    await json(`/accounts/${bad.id}/select`, { method: "POST" })
    await json("/settings", { method: "PUT", body: JSON.stringify({ restrictedRequestBlock: true }) })
    const third = new FakeRes()
    await channel.handleChat(third as any, body, "codar/auto")
    assert.equal(third.status, 403)
    assert.equal(chatCalls.length, 3)

    // 相同内容（键序不同）直接本地拦截，不再请求上游。
    const reordered = { stream: false, messages: [{ content: "hi", role: "user" }], model: "codar/auto" }
    const blocked = new FakeRes()
    await channel.handleChat(blocked as any, reordered, "codar/auto")
    assert.equal(blocked.status, 403)
    assert.match(blocked.body, /请求黑名单/)
    assert.equal(chatCalls.length, 3)

    // 不同内容不受黑名单影响；清空黑名单后原内容也可继续。
    const other = new FakeRes()
    await channel.handleChat(other as any, { ...body, messages: [{ role: "user", content: "other" }] }, "codar/auto")
    assert.equal(other.status, 200)
    assert.equal(chatCalls.length, 4)
    const cleared = await json("/request-blocklist/clear", { method: "POST" })
    assert.equal(cleared.body.cleared, 1)
    const again = new FakeRes()
    await channel.handleChat(again as any, body, "codar/auto")
    assert.equal(again.status, 200)
    assert.equal(chatCalls.length, 5)
    assert.equal(chatCalls[4].username, "good")
    assert.ok(good)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await channel.stop()
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Codar 账号受限：HTTP 200 SSE 流内 account_restricted 也会标记账号", async () => {
  const dir = tempDir("codar-sse")
  seedCatalog(dir)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    if (url.includes("/v1/codar/models")) {
      return Response.json({ code: 200, data: [{ id: "auto", protocol: { type: "openai_chat_completions" } }] })
    }
    if (url.includes("/v1/chat/completions")) {
      const stream =
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n' +
        'data: {"error":{"code":"account_restricted","message":"restricted"}}\n\n' +
        "data: [DONE]\n\n"
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as any
  const channel = await createCodar({ dataDir: dir })
  const express = (await import("express")).default
  const app = express()
  app.use("/admin/api/codar", channel.router)
  const server = app.listen(0)
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as any).port}/admin/api/codar`
  try {
    channel.importBundle({ accounts: [{ name: "bad", token: jwt("bad"), username: "bad" }] }, "replace")
    const res = new FakeRes()
    await channel.handleChat(res as any, { model: "codar/auto", stream: true, messages: [] }, "codar/auto")
    assert.equal(res.status, 200)
    assert.match(res.body, /account_restricted/)
    const accounts = await (await originalFetch(base + "/accounts")).json()
    assert.equal(accounts.accounts[0].restricted, true)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await channel.stop()
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})
