import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, afterAll } from "vite-plus/test"

import { createOpenAiGateway } from "../build/stage-app/node_modules/dsh-providers-hub/lib/openai-gateway/server.js"

const home = mkdtempSync(join(tmpdir(), "c2a-gateway-first-frame-"))

function makeLlm(streamImpl) {
  return {
    stream: streamImpl,
    resolveModelInfo: async () => ({ contextWindow: 128000, maxOutputTokens: 8192 }),
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr !== null ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function withGateway(llm, run) {
  const port = String(await freePort())
  const gw = createOpenAiGateway({
    home,
    env: { DSH_OPENAI_GATEWAY_PORT: port, DSH_OPENAI_GATEWAY_HOST: "127.0.0.1" },
    llm,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  await gw.start()
  const addr = gw.address()
  try {
    await run(`http://${addr.host}:${addr.port}/v1/chat/completions`, gw.apiKey.value)
  } finally {
    await gw.close()
  }
}

const chatBody = (stream) =>
  JSON.stringify({
    model: "marvis/deepseek-v4.1-flash-official",
    messages: [{ role: "user", content: "hi" }],
    stream,
  })

test("首帧就是 finish 错误块（LlmRuntime 包装形态）→ 返回真实 403 JSON，而不是 200 SSE error", async () => {
  // LlmRuntime 会把适配器抛出的错误包成 finish 错误块作为首帧返回，不抛出
  const failureChunk = {
    type: "finish",
    reason: {
      kind: "error",
      failure: {
        message: 'marvis: HTTP 403 — {"code":4100406,"msg":"非法请求"}',
        code: "PERMISSION",
        status: 403,
      },
    },
  }
  await withGateway(
    makeLlm(async function* () {
      yield failureChunk
    }),
    async (url, apiKey) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: chatBody(true),
      })
      assert.equal(res.status, 403, "首帧即错误块时应返回真实 4xx")
      assert.match(res.headers.get("content-type") ?? "", /application\/json/)
      const body = await res.json()
      assert.match(body.error.message, /4100406/)
      assert.match(body.error.message, /非法请求/)
    },
  )
})

test("正常流式首帧仍写 200 SSE", async () => {
  await withGateway(
    makeLlm(async function* () {
      yield { type: "text-delta", text: "OK", index: 0 }
      yield { type: "finish", reason: { kind: "stop" } }
    }),
    async (url, apiKey) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: chatBody(true),
      })
      assert.equal(res.status, 200)
      const text = await res.text()
      assert.match(text, /"content":"OK"/)
      assert.match(text, /data: \[DONE\]/)
    },
  )
})

test("首帧成功、中途失败仍以 SSE error 帧收尾", async () => {
  await withGateway(
    makeLlm(async function* () {
      yield { type: "text-delta", text: "part", index: 0 }
      yield {
        type: "finish",
        reason: { kind: "error", failure: { message: "upstream broke", code: "SERVER", status: 502 } },
      }
    }),
    async (url, apiKey) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: chatBody(true),
      })
      assert.equal(res.status, 200)
      const text = await res.text()
      assert.match(text, /"content":"part"/)
      assert.match(text, /"error"/)
    },
  )
})

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})
