import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { onboardProject, identifyWithCookie, identifyWithPersonalAK } from "../src/modules/meoo/account.ts"
import { CatalogCache, mergeCatalog, parseUpstreamCatalog, resolveAlias } from "../src/modules/meoo/catalog.ts"
import { cooldownKind, insufficientBalance, retryableFailure, shapeChatRequest } from "../src/modules/meoo/chat.ts"
import { runCheckin } from "../src/modules/meoo/checkin.ts"
import { createMeoo } from "../src/modules/meoo/index.ts"
import {
  BUILTIN_MODELS,
  DEFAULT_ALIASES,
  MEOO_SCOPES,
  MeooCredentialError,
  emptyCreds,
  parseBusinessError,
  redactText,
} from "../src/modules/meoo/protocol.ts"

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

interface Call {
  method: string
  path: string
  headers: Record<string, string | string[] | undefined>
  body: any
}

type Handler = (
  req: IncomingMessage,
  body: any,
  call: Call,
) => { status?: number; json?: any; text?: string; sse?: string[] }

async function fakeUpstream(handler: Handler): Promise<{ base: string; calls: Call[]; close: () => Promise<void> }> {
  const calls: Call[] = []
  const server = createServer((req, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body: any = null
      try {
        body = raw === "" ? null : JSON.parse(raw)
      } catch {
        body = raw
      }
      const call: Call = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body }
      calls.push(call)
      const reply = handler(req, body, call)
      if (reply.sse !== undefined) {
        res.writeHead(200, { "content-type": "text/event-stream" })
        for (const chunk of reply.sse) res.write(chunk)
        res.end()
        return
      }
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" })
      res.end(reply.text ?? JSON.stringify(reply.json ?? {}))
    })
  })
  server.listen(0)
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const port = (server.address() as any).port
  return {
    base: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const defaultOnboard: Handler = (_req, _body, call) => {
  const path = call.path.split("?")[0]
  if (path === "/api/v1/user/me") {
    return { json: { success: true, data: { user_id: "u1", username: "alice", name: "Alice" } } }
  }
  if (path === "/open/v1/cli-compat/account/identity") {
    return { json: { success: true, data: { user_id: "u1", username: "alice", name: "Alice" } } }
  }
  if (path === "/api/v1/user/api-keys") {
    return { json: { success: true, data: { apiKey: "meoo_ak_personal_12345678" } } }
  }
  if (path === "/open/v1/cli-compat/account/points") {
    return { json: { success: true, data: { account: { availableBalance: 250 } } } }
  }
  if (path === "/open/v1/cli-compat/projects" && call.method === "POST") {
    return { json: { success: true, data: { url_id: "proj-1" } } }
  }
  if (path === "/open/v1/cli-compat/projects/proj-1/cloud" && call.method === "POST") {
    return { json: { success: true } }
  }
  if (path === "/open/v1/cli-compat/projects/proj-1/cloud/environment") {
    return { json: { success: true, data: { enabled: true, meooProjectApiKey: "meoo_project_abcdefgh" } } }
  }
  return { status: 404, json: { success: false, error: { errCode: "NOT_FOUND", message: "not found" } } }
}

test("Meoo 协议：业务错误解析与脱敏", () => {
  assert.deepEqual(parseBusinessError({ success: false, error: { errCode: "QUOTA_EXCEEDED", message: "额度不足" } }), {
    code: "QUOTA_EXCEEDED",
    message: "额度不足",
  })
  assert.equal(parseBusinessError({ success: true, data: {} }), null)
  assert.equal(parseBusinessError([1, 2]), null)

  const text = redactText("bad key meoo_ak_secret123456 and meoo_project_zzz999999 cookie: a=1; b=2", [
    "meoo_ak_secret123456",
  ])
  assert.ok(!text.includes("meoo_ak_secret123456"))
  assert.ok(!text.includes("meoo_project_zzz999999"))
  assert.match(text, /\[redacted\]/)
  assert.equal(MEOO_SCOPES.length, 13)
})

test("Meoo 账号：Cookie 开通个人 AK → 项目 → 云服务 → 项目 AK，并复用已有项目", async () => {
  const upstream = await fakeUpstream(defaultOnboard)
  try {
    const options = { apiBase: upstream.base }
    const identity = await identifyWithCookie(options, "cookie=1")
    assert.equal(identity.userId, "u1")

    const creds = emptyCreds({ cookie: "cookie=1", userId: "u1" })
    const onboarded = await onboardProject(options, creds)
    assert.equal(onboarded.personalAK, "meoo_ak_personal_12345678")
    assert.equal(onboarded.projectId, "proj-1")
    assert.equal(onboarded.projectAK, "meoo_project_abcdefgh")

    // 已开通账号直接复用，不再请求上游
    const before = upstream.calls.length
    const reused = await onboardProject(options, onboarded)
    assert.equal(reused.projectAK, "meoo_project_abcdefgh")
    assert.equal(upstream.calls.length, before)

    // 个人 AK 失效且有 Cookie 时重建
    const broken = await fakeUpstream((req, body, call) => {
      if (call.path === "/open/v1/cli-compat/account/identity") {
        return { status: 401, json: { success: false, error: { message: "expired" } } }
      }
      return defaultOnboard(req, body, call)
    })
    try {
      const rebuilt = await onboardProject(
        { apiBase: broken.base },
        emptyCreds({ cookie: "cookie=1", userId: "u1", personalAK: "meoo_ak_stale_000000" }),
      )
      assert.equal(rebuilt.personalAK, "meoo_ak_personal_12345678")
    } finally {
      await broken.close()
    }

    // 个人 AK 401 且无 Cookie → 明确凭据失效；超时不误判
    const unauthorized = await fakeUpstream(() => ({
      status: 401,
      json: { success: false, error: { message: "invalid" } },
    }))
    try {
      await assert.rejects(identifyWithPersonalAK({ apiBase: unauthorized.base }, "bad-key"), MeooCredentialError)
      await assert.rejects(
        onboardProject({ apiBase: unauthorized.base }, emptyCreds({ personalAK: "bad-key" })),
        MeooCredentialError,
      )
    } finally {
      await unauthorized.close()
    }
  } finally {
    await upstream.close()
  }
})

test("Meoo 账号：额度不足时只读查找可复用项目，不新建", async () => {
  const upstream = await fakeUpstream((req, body, call) => {
    const path = call.path.split("?")[0]
    if (call.path.startsWith("/open/v1/cli-compat/projects?")) {
      return {
        json: {
          success: true,
          data: {
            list: [
              {
                url_id: "other",
                creator_user_id: "u9",
                custom_conf: { service_access: { enabled: true, ak_status: "active" } },
              },
              {
                url_id: "proj-2",
                creator_user_id: "u1",
                custom_conf: { service_access: { enabled: true, ak_status: "active" } },
              },
            ],
          },
        },
      }
    }
    if (path === "/open/v1/cli-compat/projects/proj-2/cloud/environment") {
      return { json: { success: true, data: { enabled: true, meooProjectApiKey: "meoo_project_reused999" } } }
    }
    if (path === "/open/v1/cli-compat/account/identity") {
      return { json: { success: true, data: { user_id: "u1", username: "alice", name: "Alice" } } }
    }
    if (path === "/open/v1/cli-compat/projects" && call.method === "POST") {
      return { json: { success: true, data: { url_id: "proj-new" } } }
    }
    if (path === "/open/v1/cli-compat/projects/proj-new/cloud") {
      return { status: 200, json: { success: false, error: { errCode: "QUOTA_EXCEEDED", message: "额度不足" } } }
    }
    return defaultOnboard(req, body, call)
  })
  try {
    const result = await onboardProject(
      { apiBase: upstream.base },
      emptyCreds({ personalAK: "meoo_ak_personal_12345678", userId: "u1" }),
    )
    assert.equal(result.projectId, "proj-2")
    assert.equal(result.projectAK, "meoo_project_reused999")
  } finally {
    await upstream.close()
  }
})

test("Meoo 签到：成功、已到账、凭据失效与失败判定", async () => {
  const ok = await fakeUpstream(() => ({
    json: {
      success: true,
      data: { initialized: true, dailyLoginGranted: true, dailyLoginGrantAmount: 100, dailyLoginBalanceAfter: 350 },
    },
  }))
  try {
    const outcome = await runCheckin(ok.base, "cookie=1", 5000)
    assert.equal(outcome.ok, true)
    assert.equal(outcome.granted, true)
    assert.equal(outcome.amount, 100)
    assert.equal(outcome.balanceAfter, 350)
    assert.equal(outcome.alreadyGranted, false)
  } finally {
    await ok.close()
  }

  const already = await fakeUpstream(() => ({
    json: { success: true, data: { dailyLoginSkipReason: "ALREADY_GRANTED_TODAY", dailyLoginGrantAmount: 100 } },
  }))
  try {
    const outcome = await runCheckin(already.base, "cookie=1", 5000)
    assert.equal(outcome.ok, true)
    assert.equal(outcome.alreadyGranted, true)
  } finally {
    await already.close()
  }

  const expired = await fakeUpstream(() => ({ status: 401, json: { success: false } }))
  try {
    const outcome = await runCheckin(expired.base, "cookie=1", 5000)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.credentialInvalid, true)
  } finally {
    await expired.close()
  }

  const failed = await fakeUpstream(() => ({
    json: { success: false, error: { errCode: "E", message: "签到服务不可用" } },
  }))
  try {
    const outcome = await runCheckin(failed.base, "cookie=1", 5000)
    assert.equal(outcome.ok, false)
    assert.ok(outcome.error.includes("签到服务不可用"))
  } finally {
    await failed.close()
  }
})

test("Meoo 模型目录：内置与上游并集、别名解析、隐藏过滤与缓存失败保留", async () => {
  const parsed = parseUpstreamCatalog({
    models: ["qwen3.8-flash", { id: "new-model", context_window: 64000, max_tokens: 8192, vision: true }],
    defaultModel: "qwen3.8-flash",
  })
  assert.ok(parsed !== null)
  const merged = mergeCatalog(parsed!.entries)
  assert.ok(merged.some((entry) => entry.id === "qwen3.8-flash"))
  assert.ok(merged.some((entry) => entry.id === "new-model" && entry.contextWindow === 64000 && entry.vision === true))
  assert.equal(merged.length >= BUILTIN_MODELS.length, true)
  assert.equal(parseUpstreamCatalog({ error: { message: "x" } }), null)

  assert.equal(resolveAlias("DeepSeek-Flash", {}), DEFAULT_ALIASES["deepseek-flash"])
  assert.equal(resolveAlias("deepseek-flash", {}), "deepseek-v4.1-flash-1017")
  assert.equal(resolveAlias("qwen", { qwen: "qwen3.8-max" }), "qwen3.8-max")
  assert.equal(resolveAlias("qwen3.8-flash", {}), "qwen3.8-flash")

  const cache = new CatalogCache()
  assert.equal(cache.current().source, "builtin")
  await cache.refresh(["ak-1"], async () => ({ entries: [parsed!.entries[1]], defaultModel: "new-model" }))
  const first = cache.current()
  assert.equal(first.source, "upstream")
  assert.equal(first.stale, false)
  assert.ok(first.data.some((entry) => entry.id === "new-model"))

  await cache.refresh(
    ["ak-1"],
    async () => {
      throw new Error("网络中断")
    },
    true,
  )
  const afterFail = cache.current()
  assert.equal(afterFail.source, "upstream")
  assert.ok(afterFail.data.some((entry) => entry.id === "new-model"))
  assert.match(afterFail.error, /网络中断/)
})

test("Meoo 对话整形：别名、max_completion_tokens 迁移、n=1 与流式用量", () => {
  const shaped = shapeChatRequest({
    body: {
      model: "x",
      messages: [],
      max_completion_tokens: 512,
      stream: false,
      stream_options: { include_usage: true },
    },
    resolvedModel: "deepseek-v4.1-flash-1017",
    defaultMaxTokens: 0,
  })
  assert.equal(shaped.model, "deepseek-v4.1-flash-1017")
  assert.equal(shaped.max_tokens, 512)
  assert.equal("max_completion_tokens" in shaped, false)
  assert.equal("stream_options" in shaped, false)
  assert.equal(shaped.n, 1)

  const defaulted = shapeChatRequest({
    body: { model: "x", messages: [], max_tokens: 10 },
    resolvedModel: "m",
    defaultMaxTokens: 4096,
  })
  assert.equal(defaulted.max_tokens, 10)
  const filled = shapeChatRequest({ body: { model: "x", messages: [] }, resolvedModel: "m", defaultMaxTokens: 4096 })
  assert.equal(filled.max_tokens, 4096)

  assert.equal(insufficientBalance(400, Object.assign(new Error("x"), { code: "QUOTA_EXCEEDED" })), true)
  assert.equal(insufficientBalance(500, new Error("积分余额不足")), true)
  assert.equal(retryableFailure(429, undefined), true)
  assert.equal(retryableFailure(400, undefined), false)
  assert.equal(cooldownKind(Object.assign(new Error("x"), { code: "QUOTA_EXCEEDED" }), 400), "balance")
  assert.equal(cooldownKind(undefined, 401), "hard")
  assert.equal(cooldownKind(undefined, 503), "soft")
})

test("Meoo 渠道：账号导入去重、签到幂等、备份导入导出与设备码登录", async () => {
  const upstream = await fakeUpstream((req, body, call) => {
    const path = call.path.split("?")[0]
    if (path === "/api/v1/cli/auth/session" && call.method === "POST") {
      return { json: { success: true, data: { sessionId: "sess-1" } } }
    }
    if (path === "/api/v1/cli/auth/session/sess-1") {
      return {
        json: {
          success: true,
          data: { status: "approved", userId: "u1", username: "alice", apiKey: "meoo_ak_personal_12345678" },
        },
      }
    }
    if (path === "/api/mc/entitlement/init") {
      return {
        json: {
          success: true,
          data: { initialized: true, dailyLoginGranted: true, dailyLoginGrantAmount: 100, dailyLoginBalanceAfter: 300 },
        },
      }
    }
    return defaultOnboard(req, body, call)
  })
  const dir = tempDir("meoo")
  const channel = await createMeoo({ dataDir: dir, apiBase: upstream.base, aiBase: upstream.base })
  try {
    const express = (await import("express")).default
    const app = express()
    app.use("/admin/api/meoo", channel.router)
    const server = app.listen(0)
    await new Promise<void>((resolve) => server.once("listening", () => resolve()))
    const port = (server.address() as any).port
    const base = `http://127.0.0.1:${port}/admin/api/meoo`
    try {
      const settings = (await (await fetch(`${base}/settings`)).json()) as any
      assert.equal(settings.rotate, false)
      assert.equal(settings.autoCheckin, true)
      assert.equal(settings.checkinHour, 9)
      assert.equal(settings.requestTimeoutSeconds, 180)

      // 设备码登录：start → poll → approved → 自动建号
      const started = (await (
        await fetch(`${base}/login/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).json()) as any
      assert.equal(started.status, "waiting")
      assert.match(String(started.url), /session_id=sess-1/)
      const polled = (await (await fetch(`${base}/login/poll`)).json()) as any
      assert.equal(polled.status, "done")
      const accountsAfterLogin = (await (await fetch(`${base}/accounts`)).json()) as any
      assert.equal(accountsAfterLogin.accounts.length, 1)
      assert.equal(accountsAfterLogin.accounts[0].userId, "u1")

      // 同一 Cookie 再导入：按 userId 去重，仍只有一个账号
      const imported = await fetch(`${base}/accounts/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ raw: "cookie=1" }),
      })
      assert.equal(imported.status, 200)
      const list = (await (await fetch(`${base}/accounts`)).json()) as any
      assert.equal(list.accounts.length, 1)

      // 签到（需要 Cookie；上面已合并 Cookie）
      const id = list.accounts[0].id as string
      const checkin = await fetch(`${base}/accounts/${id}/checkin`, { method: "POST" })
      assert.equal(checkin.status, 200)
      const checkinPayload = (await checkin.json()) as any
      assert.equal(checkinPayload.checkin.state, "done")
      const afterCheckin = (await (await fetch(`${base}/accounts`)).json()) as any
      assert.equal(afterCheckin.accounts[0].checkin.day, new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10))
      assert.equal(afterCheckin.accounts[0].balance.remaining, 300)

      // 导出 / 导入（replace）
      const bundle = (await (await fetch(`${base}/export`)).json()) as any
      assert.equal(bundle.format, "meoo/accounts")
      assert.equal(bundle.accounts.length, 1)
      const replaced = await fetch(`${base}/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "replace", bundle }),
      })
      assert.equal(replaced.status, 200)
      const afterImport = (await (await fetch(`${base}/accounts`)).json()) as any
      assert.equal(afterImport.accounts.length, 1)

      // 模型目录：内置模型 + 别名入口
      const models = (await (await fetch(`${base}/models`)).json()) as any
      assert.ok(models.models.some((model: any) => model.id === "meoo/qwen3.8-flash"))
      assert.ok(models.models.some((model: any) => model.id === "meoo/qwen" && model.available === true))
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Meoo 渠道：对话失败切换与冷却（401 标记项目 AK 失效后换号）", async () => {
  const upstream = await fakeUpstream((req, body, call) => {
    const path = call.path.split("?")[0]
    if (path === "/meoo-ai/compatible-mode/v1/chat/completions") {
      const auth = String(call.headers["authorization"] ?? "")
      if (auth.includes("meoo_project_first")) {
        return { status: 503, json: { error: { message: "service unavailable", code: "UPSTREAM_BUSY" } } }
      }
      return {
        json: {
          id: "chatcmpl-1",
          object: "chat.completion",
          model: body?.model,
          choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        },
      }
    }
    if (path === "/api/v1/user/me") {
      return {
        json: { success: true, data: { user_id: call.headers["x-user"] ?? "u1", username: "alice", name: "Alice" } },
      }
    }
    return defaultOnboard(req, body, call)
  })
  const dir = tempDir("meoo-chat")
  const channel = await createMeoo({
    dataDir: dir,
    apiBase: upstream.base,
    aiBase: `${upstream.base}/meoo-ai/compatible-mode/v1`,
  })
  try {
    // 直接通过备份导入两个账号（绕过身份接口差异）
    channel.importBundle(
      {
        format: "meoo/accounts",
        version: 1,
        settings: { rotate: false, rotateEach: false, aliases: {} },
        accounts: [
          {
            id: "a1",
            name: "A",
            enabled: true,
            cookie: "cookie=a",
            personalAK: "meoo_ak_personal_a",
            projectAK: "meoo_project_first",
            projectId: "p1",
            userId: "u1",
          },
          {
            id: "a2",
            name: "B",
            enabled: true,
            cookie: "cookie=b",
            personalAK: "meoo_ak_personal_b",
            projectAK: "meoo_project_second",
            projectId: "p2",
            userId: "u2",
          },
        ],
      },
      "replace",
    )
    const res = fakeRes()
    await channel.handleChat(
      res as any,
      { model: "meoo/deepseek-flash", messages: [{ role: "user", content: "hi" }] },
      "meoo/deepseek-flash",
    )
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.model, "deepseek-flash")
    assert.equal(payload.choices[0].message.content, "hi")
    const attempts = upstream.calls.filter((call) => call.path.includes("/chat/completions"))
    assert.equal(attempts.length, 2)
    assert.equal(attempts[1].body.model, "deepseek-v4.1-flash-1017")
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Meoo 渠道：流式 usage 帧过滤与错误脱敏", async () => {
  const frames = [
    'data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
    'data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
    "data: [DONE]\n\n",
  ]
  const upstream = await fakeUpstream((_req, _body, call) => {
    if (call.path.includes("/chat/completions")) return { sse: frames }
    return { status: 404, json: { success: false, error: { message: "no" } } }
  })
  const dir = tempDir("meoo-stream")
  const channel = await createMeoo({
    dataDir: dir,
    apiBase: upstream.base,
    aiBase: `${upstream.base}/meoo-ai/compatible-mode/v1`,
  })
  try {
    channel.importBundle(
      {
        format: "meoo/accounts",
        version: 1,
        accounts: [
          {
            id: "a1",
            name: "A",
            enabled: true,
            cookie: "c",
            personalAK: "meoo_ak_p_a",
            projectAK: "meoo_project_a",
            projectId: "p1",
            userId: "u1",
          },
        ],
      },
      "replace",
    )
    const res = fakeRes()
    await channel.handleChat(
      res as any,
      { model: "meoo/deepseek-flash", messages: [], stream: true },
      "meoo/deepseek-flash",
    )
    assert.equal(res.status, 200)
    assert.ok(res.body.includes("[DONE]"))
    assert.equal(res.body.includes("usage"), false)
    const sent = upstream.calls.find((call) => call.path.includes("/chat/completions"))!
    assert.equal(sent.body.stream_options.include_usage, true)

    // 客户端要求 usage 时保留 usage 帧
    const res2 = fakeRes()
    await channel.handleChat(
      res2 as any,
      { model: "meoo/deepseek-flash", messages: [], stream: true, stream_options: { include_usage: true } },
      "meoo/deepseek-flash",
    )
    assert.ok(res2.body.includes("usage"))
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
