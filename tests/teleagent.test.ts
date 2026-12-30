import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { createTeleagent } from "../src/modules/teleagent/index.ts"
import { createTeleagentStandalone } from "../src/modules/teleagent/standalone.ts"
import {
  BUILTIN_GATEWAY_KEY,
  CHAT_PATH,
  MODELS,
  accountAnchor,
  canonicalModel,
  cleanToken,
  deriveSessionId,
  deviceIdentity,
  hmacSha256Hex,
  jwtPayload,
  normalizeToken,
  sanitizeBody,
  signedHeaders,
  uuidV7,
} from "../src/modules/teleagent/protocol.ts"

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `c2a-${prefix}-`))
}

// 三段式 JWT（payload 里带 accountId），仅用于本地算法测试，不是真实凭据。
const b64url = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url")
const FAKE_TOKEN = `tenant1.${b64url({ accountId: "acc-123", exp: 1990000000, iat: 1760000000 })}.sig-value`

test("TeleAgent 协议：canonicalModel / JWT / 设备指纹 / 会话隔离", () => {
  assert.equal(canonicalModel("teleagent/CHAT-PRO"), "chat-pro")
  assert.equal(canonicalModel("智能"), "chat-pro")
  assert.equal(canonicalModel("teleagent:qwen4-max"), "qwen4-max")
  assert.equal(canonicalModel("unknown-model"), "unknown-model")

  assert.equal(normalizeToken(`  Bearer "${FAKE_TOKEN}" `), FAKE_TOKEN)
  assert.equal(cleanToken(FAKE_TOKEN), true)
  assert.equal(cleanToken("not-a-jwt"), false)
  assert.equal(jwtPayload(FAKE_TOKEN)?.accountId, "acc-123")
  assert.equal(accountAnchor(FAKE_TOKEN), "acc-123")

  const a = deviceIdentity("acc-123")
  const b = deviceIdentity("acc-123")
  const c = deviceIdentity("acc-456")
  assert.deepEqual(a, b)
  assert.notDeepEqual(a, c)
  assert.match(a.deviceId, /^[0-9a-f]{12}$/)
  assert.match(a.installId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

  const s1 = deriveSessionId({ recordId: "r1", identity: "u1", account: "acc-123", firstUserDigest: "d1" })
  const s2 = deriveSessionId({ recordId: "r1", identity: "u1", account: "acc-123", firstUserDigest: "d1" })
  const s3 = deriveSessionId({ recordId: "r1", identity: "u1", account: "acc-456", firstUserDigest: "d1" })
  assert.equal(s1, s2)
  assert.notEqual(s1, s3)
  assert.match(s1, /^ses_[0-9a-f]{32}$/)
})

test("TeleAgent 协议：两步 HMAC 签名头", async () => {
  const device = deviceIdentity("acc-123")
  const body = JSON.stringify({ model: "chat-pro", messages: [] })
  const headers = signedHeaders(
    FAKE_TOKEN,
    device.deviceId,
    device.installId,
    "3.3.0-rc.3",
    "POST",
    CHAT_PATH,
    body,
    1_700_000_000,
    "nonce-1",
  )
  assert.equal(headers["X-Token"], FAKE_TOKEN)
  assert.equal(headers["X-Route-Target"], "ops-gateway")
  assert.equal(headers["X-SuperAgent-Sign-Version"], "v1")
  assert.equal(headers["X-Timestamp"], "1700000000")
  assert.equal(headers["X-Nonce"], "nonce-1")
  const key1 = hmacSha256Hex("sig-value", `superagent-auth-v1/${FAKE_TOKEN}/${device.installId}/1700000000/nonce-1`)
  const { sha256Hex } = await import("../src/modules/teleagent/protocol.ts")
  const expected = hmacSha256Hex(
    key1,
    ["superagent-auth-v1", "POST", CHAT_PATH, "1700000000", "nonce-1", "3.3.0-rc.3", sha256Hex(body)].join("\n"),
  )
  assert.equal(headers["X-SuperAgent-Signature"], expected)
  assert.match(uuidV7(), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test("TeleAgent 请求体白名单与默认字段", () => {
  const clean = sanitizeBody(
    {
      model: "chat-pro",
      messages: [{ role: "user", content: "hi" }],
      nope: 1,
      max_completion_tokens: 99999,
      stream: true,
    },
    "high",
    65536,
  )
  assert.equal(clean.model, "chat-pro")
  assert.equal(clean.nope, undefined)
  assert.equal(clean.max_tokens, 65536)
  assert.equal(clean.reasoning_effort, "high")
  assert.equal(clean.temperature, 0.2)
  assert.equal(clean.tool_stream, true)
  assert.deepEqual(clean.stream_options, { include_usage: true })
  assert.equal(BUILTIN_GATEWAY_KEY.startsWith("sk-"), true)
  assert.equal(
    MODELS.some((m) => m.id === "chat-pro"),
    true,
  )
})

test("TeleAgent 渠道：自包含设置、模型目录、导入导出与未登录对话", async () => {
  const dir = tempDir("teleagent-admin")
  const channel = await createTeleagent({ dataDir: dir })
  try {
    const express = (await import("express")).default
    const app = express()
    app.use(express.json())
    app.use("/admin/api/teleagent", channel.router)
    const admin = app.listen(0)
    await new Promise<void>((resolve) => admin.once("listening", () => resolve()))
    try {
      const port = (admin.address() as any).port
      const base = `http://127.0.0.1:${port}/admin/api/teleagent`

      // 未登录对话给出明确提示（在导入账号之前）
      const express2 = (await import("express")).default
      const app2 = express2()
      app2.use(express2.json())
      app2.post("/chat", async (req, res) => {
        await channel.handleChat(res, req.body, String(req.body.model ?? ""))
      })
      const proxy = app2.listen(0)
      await new Promise<void>((resolve) => proxy.once("listening", () => resolve()))
      try {
        const response = await fetch(`http://127.0.0.1:${(proxy.address() as any).port}/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "teleagent/chat-pro", messages: [{ role: "user", content: "hi" }] }),
        })
        assert.equal(response.status, 401)
        assert.match(((await response.json()) as any).error.message, /尚未登录/)
      } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()))
      }

      const sys = (await (await fetch(`${base}/system`)).json()) as any
      assert.equal(sys.prefix, "teleagent")
      assert.equal(sys.bridge, false)
      assert.equal(sys.supportsCheckin, true)
      assert.equal(sys.connected, false)
      assert.equal(sys.models, MODELS.length)

      const models = (await (await fetch(`${base}/models`)).json()) as any
      assert.deepEqual(
        models.models.map((model: any) => model.id),
        MODELS.map((m) => `teleagent/${m.id}`),
      )
      assert.equal(models.models[0].available, true)

      const settings = (await (await fetch(`${base}/settings`)).json()) as any
      assert.equal(settings.autoCheckin, true)
      assert.equal(settings.keepaliveEnabled, false)
      assert.equal(settings.checkinHour, 8)

      const saved = (await (
        await fetch(`${base}/settings`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ autoCheckin: false, keepaliveEnabled: false, checkinHour: 22 }),
        })
      ).json()) as any
      assert.equal(saved.autoCheckin, false)
      assert.equal(saved.keepaliveEnabled, false)
      assert.equal(saved.checkinHour, 22)

      // 手动导入 operationToken → 账号入池
      const imported = (await (
        await fetch(`${base}/accounts/import`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ account: "13800000000", token: FAKE_TOKEN, name: "测试号" }),
        })
      ).json()) as any
      assert.equal(imported.accounts.length, 1)
      assert.equal(imported.accounts[0].name, "测试号")
      assert.equal(imported.accounts[0].maskedAccount, "138****0000")

      const bundle = channel.exportBundle() as any
      assert.equal(bundle.format, "teleagent/accounts")
      assert.equal(bundle.accounts.length, 1)
      assert.equal(bundle.accounts[0].token, FAKE_TOKEN)
      assert.equal(bundle.settings.autoCheckin, false)
    } finally {
      await new Promise<void>((resolve) => admin.close(() => resolve()))
    }
  } finally {
    await channel.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("TeleAgent 独立入口：鉴权、前缀限制、模型目录（不依赖 Agent2API）", async () => {
  const dir = tempDir("teleagent-standalone")
  const standalone = await createTeleagentStandalone({
    port: 0,
    dataDir: dir,
    clientApiKey: "client-key",
    adminApiKey: "admin-key",
  })
  try {
    const address = await standalone.start()
    const base = `http://127.0.0.1:${address.port}`

    const health = (await (await fetch(`${base}/health`)).json()) as any
    assert.equal(health.ok, true)
    assert.equal(health.channel, "teleagent")
    assert.deepEqual(health.aliases, ["teleagnet"])
    assert.equal(health.agent2apiBaseUrl, undefined)

    const noAuthModels = await fetch(`${base}/v1/models`)
    assert.equal(noAuthModels.status, 401)

    const listed = (await (
      await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer client-key" } })
    ).json()) as any
    assert.deepEqual(
      listed.data.map((model: any) => model.id),
      MODELS.map((m) => `teleagent/${m.id}`),
    )

    const noAdmin = await fetch(`${base}/admin/api/teleagent/system`)
    assert.equal(noAdmin.status, 401)
    const system = (await (
      await fetch(`${base}/admin/api/teleagent/system`, { headers: { authorization: "Bearer admin-key" } })
    ).json()) as any
    assert.equal(system.connected, false)
    assert.equal(system.models, MODELS.length)

    const outsidePrefix = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer client-key" },
      body: JSON.stringify({ model: "gpt-4o", messages: [] }),
    })
    assert.equal(outsidePrefix.status, 400)
    assert.match(((await outsidePrefix.json()) as any).error.message, /仅接受/)
  } finally {
    await standalone.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
