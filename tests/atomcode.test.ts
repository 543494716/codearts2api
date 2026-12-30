import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { matchesAtomCodeModel, rawModel, resolveCatalogModel } from "../src/modules/atomcode/chat.ts"
import {
  FALLBACK_MODELS,
  normalizeModel,
  planNeedsClaim,
  planOf,
  planTier,
  quotaFromStatus,
  sanitizeModelKey,
} from "../src/modules/atomcode/codingplan.ts"
import { createAtomCode } from "../src/modules/atomcode/index.ts"
import { stripForceLogin } from "../src/modules/atomcode/oauth.ts"
import { MASTER_KEY_HEX, trustedModelBaseURL, trustedURL } from "../src/modules/atomcode/protocol.ts"
import { signAtomCodeRequest } from "../src/modules/atomcode/sign.ts"
import { extractVersionFromManifest } from "../src/modules/atomcode/version.ts"
import { createDailyModelCheck, modelCheckDay } from "../src/modules/parallel-kit/model-check.ts"

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `c2a-${prefix}-`))
}

function fakeRes() {
  const out = { status: 0, body: "", headersSent: false, writableEnded: false }
  return Object.assign(out, {
    writeHead(status: number) {
      out.status = status
      out.headersSent = true
    },
    end(text?: string) {
      out.body = text ?? ""
      out.writableEnded = true
    },
  })
}

test("AtomCode 签名：固定向量与 Atom2Api 契约一致", () => {
  const headers = signAtomCodeRequest({
    method: "POST",
    path: "/v1/chat/completions",
    body: '{"model":"deepseek-v4-flash"}',
    oauthToken: "token-fixture",
    userId: "user-fixture",
    clientVersion: "5.0.2",
    timestamp: 1767225600,
    nonce: Buffer.from("000102030405060708090a0b0c0d0e0f", "hex"),
  })

  assert.equal(headers["X-AtomCode-Sig"], "v1:c5bafa716c0fdc31a6e2738412d0b21a9d9e9d1ca09cc44eb17949a1b4fa4bdd")
  assert.equal(headers["X-AtomCode-Ts"], "1767225600")
  assert.equal(headers["X-AtomCode-Nonce"], "000102030405060708090a0b0c0d0e0f")
  assert.equal(headers["X-AtomCode-Alg"], "1")
  assert.equal(headers["X-AtomCode-Ver"], "5.0.2")
})

test("AtomCode 签名：覆盖 token、用户、版本与 body 原始字节", () => {
  const base = {
    method: "POST",
    path: "/v1/chat/completions",
    body: "{}",
    oauthToken: "token",
    userId: "user",
    clientVersion: "5.2.3",
    timestamp: 1767225600,
    nonce: Buffer.alloc(16, 7),
  }
  const signature = (overrides: Record<string, unknown> = {}) =>
    signAtomCodeRequest({ ...base, ...overrides })["X-AtomCode-Sig"]

  assert.notEqual(signature(), signature({ oauthToken: "other-token" }))
  assert.notEqual(signature(), signature({ userId: "other-user" }))
  assert.notEqual(signature(), signature({ clientVersion: "5.2.4" }))
  assert.notEqual(signature(), signature({ body: '{"x":1}' }))
  assert.notEqual(signature(), signature({ path: "/v1/other" }))
  assert.equal(signature({ body: "{}" }), signature({ body: Buffer.from("{}") }))
})

test("AtomCode 签名：不完整输入直接拒绝", () => {
  assert.throws(
    () => signAtomCodeRequest({ method: "", path: "/v1", oauthToken: "t", userId: "u", clientVersion: "v" }),
    /method/,
  )
  assert.throws(
    () => signAtomCodeRequest({ method: "GET", path: "v1", oauthToken: "t", userId: "u", clientVersion: "v" }),
    /path/,
  )
  assert.throws(
    () => signAtomCodeRequest({ method: "GET", path: "/v1", oauthToken: "", userId: "u", clientVersion: "v" }),
    /token/,
  )
  assert.throws(
    () => signAtomCodeRequest({ method: "GET", path: "/v1", oauthToken: "t", userId: "", clientVersion: "v" }),
    /user id/,
  )
  assert.throws(
    () => signAtomCodeRequest({ method: "GET", path: "/v1", oauthToken: "t", userId: "u", clientVersion: "" }),
    /version/,
  )
  assert.match(MASTER_KEY_HEX, /^[0-9a-f]{64}$/)
})

test("AtomCode 版本：只解析 [workspace.package] 段", () => {
  const manifest = [
    "[package]",
    'name = "atomcode"',
    'version = "0.1.0"',
    "",
    "[workspace.package]",
    'edition = "2021"',
    'version = "5.2.3"',
  ].join("\n")
  assert.equal(extractVersionFromManifest(manifest), "5.2.3")
  assert.equal(extractVersionFromManifest('[package]\nversion = "0.1.0"\n'), null)
  assert.equal(extractVersionFromManifest('[workspace.package]\nversion = "not-semver"\n'), null)
  assert.equal(extractVersionFromManifest(undefined), null)
})

test("AtomCode OAuth：登录地址剥离 force_login", () => {
  const stripped = stripForceLogin("https://gitcode.com/login?force_login=true&redirect=abc")
  assert.ok(!stripped.includes("force_login"))
  assert.ok(stripped.includes("redirect=abc"))
})

test("AtomCode 模型：key 清洗、rawId 保留、默认值与 base_url 白名单", () => {
  assert.equal(sanitizeModelKey("GLM-5.3 Flash (Preview)"), "GLM-5.3_Flash__Preview_")
  assert.equal(sanitizeModelKey(""), "")

  const rejected: string[] = []
  const model = normalizeModel(
    {
      display_model_name: "  GLM-5.3 Flash (Preview)  ",
      context_window: 200000,
      reasoning_effort_levels: ["low", " high ", 1],
      supports_vision: true,
      base_url: "https://llm-api.atomgit.com/v1",
    },
    { onReject: (url) => rejected.push(url) },
  )
  assert.ok(model)
  assert.equal(model.key, "GLM-5.3_Flash__Preview_")
  assert.equal(model.rawId, "GLM-5.3 Flash (Preview)")
  assert.equal(model.contextWindow, 200000)
  assert.equal(model.maxOutput, 32768)
  assert.deepEqual(model.levels, ["low", "high"])
  assert.equal(model.vision, true)
  assert.equal(model.baseUrl, "https://llm-api.atomgit.com/v1")
  assert.deepEqual(rejected, [])

  const defaults = normalizeModel({ display_model_name: "qwen3.8-27b" })
  assert.ok(defaults)
  assert.equal(defaults.contextWindow, 64000)
  assert.equal(defaults.maxOutput, 32768)
  assert.equal(defaults.vision, false)
  assert.equal(defaults.baseUrl, "")

  const badBase = normalizeModel(
    { display_model_name: "m", base_url: "https://evil.example.com/v1" },
    { onReject: (url) => rejected.push(url) },
  )
  assert.equal(badBase?.baseUrl, "")
  assert.deepEqual(rejected, ["https://evil.example.com/v1"])

  assert.equal(normalizeModel({ display_model_name: "m", base_url: "https://api.gitcode.com/v1" })?.baseUrl, "")
  assert.equal(normalizeModel({ display_model_name: "" }), null)
  assert.equal(normalizeModel({}), null)

  assert.equal(FALLBACK_MODELS.length, 2)
  assert.ok(FALLBACK_MODELS.every((m) => m.key === m.rawId))
})

test("AtomCode 可信 URL：协议、域名、凭据与白名单校验", () => {
  assert.equal(
    trustedURL("https://acs.atomgit.com/auth/login?state=1", { domains: ["atomgit.com"], allowSearch: true }),
    "https://acs.atomgit.com/auth/login?state=1",
  )
  assert.equal(trustedURL("http://acs.atomgit.com/auth/login", { domains: ["atomgit.com"] }), undefined)
  assert.equal(trustedURL("https://evil.com/auth", { domains: ["atomgit.com"] }), undefined)
  assert.equal(trustedURL("https://user:pass@acs.atomgit.com/auth", { domains: ["atomgit.com"] }), undefined)
  assert.equal(trustedURL("https://acs.atomgit.com/auth?state=1", { domains: ["atomgit.com"] }), undefined)

  assert.equal(trustedModelBaseURL("https://llm-api.atomgit.com/v1"), "https://llm-api.atomgit.com/v1")
  assert.equal(trustedModelBaseURL("https://api-ai.gitcode.com/v1"), "https://api-ai.gitcode.com/v1")
  assert.equal(trustedModelBaseURL("https://api.gitcode.com/v1"), undefined)
  assert.equal(trustedModelBaseURL("https://evil.example.com/v1"), undefined)
  assert.equal(trustedModelBaseURL(""), undefined)
})

test("AtomCode 模型解析：按 key 命中并回退真实 id", () => {
  const models = FALLBACK_MODELS
  assert.equal(resolveCatalogModel(models, "qwen3.8-27b")?.rawId, "qwen3.8-27b")
  assert.equal(resolveCatalogModel(models, "unknown"), undefined)
  assert.equal(resolveCatalogModel([], "qwen3.8-27b"), undefined)

  assert.equal(rawModel("atomcode/qwen3.8-27b"), "qwen3.8-27b")
  assert.equal(rawModel("qwen3.8-27b"), "qwen3.8-27b")
  assert.equal(matchesAtomCodeModel("atomcode/qwen3.8-27b"), true)
  assert.equal(matchesAtomCodeModel("atomcode"), true)
  assert.equal(matchesAtomCodeModel("kbot/qwen3.8-27b"), false)
})

test("AtomCode 套餐：档位识别与是否需要领取", () => {
  assert.equal(planTier("AtomCode Max"), "Max")
  assert.equal(planTier("CodingPlan Pro"), "Pro")
  assert.equal(planTier("CodingPlan Lite"), "Lite")
  assert.equal(planTier(undefined), "Lite")

  assert.equal(planOf({ codingplan_free: { plan_name: "Pro" } })?.plan_name, "Pro")
  assert.equal(planOf({ plan: { plan_name: "Lite" } })?.plan_name, "Lite")
  assert.equal(planOf(null), null)
  assert.equal(planOf({}), null)

  const now = Date.parse("2026-12-25T00:00:00Z")
  assert.equal(planNeedsClaim(null, now), true)
  assert.equal(planNeedsClaim({}, now), true)
  assert.equal(planNeedsClaim({ codingplan_free: {} }, now), true)
  assert.equal(planNeedsClaim({ codingplan_free: { plan_name: "Pro", remaining_days: 0 } }, now), true)
  assert.equal(planNeedsClaim({ codingplan_free: { plan_name: "Pro", remaining_days: 5 } }, now), false)
  assert.equal(
    planNeedsClaim(
      { codingplan_free: { plan_name: "Pro", remaining_days: 5, expires_at: "2026-12-23T23:00:00Z" } },
      now,
    ),
    true,
  )
  assert.equal(
    planNeedsClaim(
      { codingplan_free: { plan_name: "Pro", remaining_days: 1, expires_at: "2026-12-24T12:00:00Z" } },
      now,
    ),
    false,
  )
})

test("AtomCode 额度：主窗口余额与完整多窗口保留", () => {
  const quota = quotaFromStatus(
    {
      codingplan_free: {
        plan_name: "AtomCode Pro",
        plan_type: "pro",
        expires_at: "2027-01-20T00:00:00Z",
        remaining_days: 26,
      },
      rate_limit_windows: [
        { window_hours: 5, calls_used: 40, call_limit: 100, usage_percent: 40, seconds_until_reset: 900 },
        { window_hours: 168, calls_used: 150, call_limit: 100, usage_percent: 150 },
      ],
    },
    123,
  )
  assert.equal(quota.plan, "AtomCode Pro")
  assert.equal(quota.planType, "pro")
  assert.equal(quota.until, "2027-01-20T00:00:00Z")
  assert.equal(quota.at, 123)
  assert.equal(quota.windows.length, 2)
  assert.equal(quota.main?.name, "5 小时窗口")
  assert.equal(quota.main?.used, 40)
  assert.equal(quota.main?.remaining, 60)
  assert.equal(quota.main?.total, 100)
  assert.equal(quota.main?.resetSecs, 900)
  assert.equal(quota.windows[1].used, 150)
  assert.equal(quota.windows[1].remaining, -50)
  assert.equal(quota.remaining, 60)
  assert.equal(quota.total, 100)

  const fallback = quotaFromStatus({
    codingplan_free: { plan_name: "Lite" },
    current_usage: { usage_percent: 12, window_hours: 5, reset_at: "2026-12-25T05:00:00Z" },
  })
  assert.equal(fallback.windows.length, 1)
  assert.equal(fallback.main?.used, 12)
  assert.equal(fallback.main?.resetsAt, "2026-12-25T05:00:00Z")
  assert.equal(fallback.plan, "Lite")

  const empty = quotaFromStatus({})
  assert.equal(empty.plan, "未领取套餐")
  assert.equal(empty.windows.length, 0)
  assert.equal(empty.remaining, 0)
})

test("AtomCode 每日模型名校验：每日首次刷新、同日不重复、不匹配写 400", async () => {
  const today = modelCheckDay()
  let checkDay = ""
  let refreshes = 0
  let fetchedAt = 0

  const check = createDailyModelCheck({
    bare: rawModel,
    names: () => ["qwen3.8-27b", "glm5.3-flash"],
    refresh: async () => {
      refreshes += 1
      fetchedAt = Date.now()
    },
    fetchedAt: () => fetchedAt,
    lastCheckDay: () => checkDay || undefined,
    setCheckDay: (day) => {
      checkDay = day
    },
  })

  const ok = fakeRes()
  assert.equal(await check.rejectMismatch(ok, "atomcode/qwen3.8-27b"), false)
  assert.equal(refreshes, 1)
  assert.equal(checkDay, today)
  assert.equal(ok.status, 0)

  const again = fakeRes()
  assert.equal(await check.rejectMismatch(again, "atomcode/glm5.3-flash"), false)
  assert.equal(refreshes, 1)

  const bad = fakeRes()
  assert.equal(await check.rejectMismatch(bad, "atomcode/glm5.3"), true)
  assert.equal(bad.status, 400)
  assert.equal(bad.writableEnded, true)
  const payload = JSON.parse(bad.body)
  assert.equal(payload.error.code, "model_not_found")
  assert.match(payload.error.message, /模型名称不匹配/)
  assert.match(payload.error.message, /glm5\.3-flash/)
  assert.equal(refreshes, 1)
})

test("AtomCode 渠道：导入校验、备份往返、兜底模型与优雅停止", async () => {
  const dir = tempDir("atomcode")
  const channel = await createAtomCode({ dataDir: dir })
  const express = (await import("express")).default
  const app = express()
  app.use("/admin/api/atomcode", channel.router)
  const server = app.listen(0)
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const port = (server.address() as any).port
  try {
    const settings = (await (await fetch(`http://127.0.0.1:${port}/admin/api/atomcode/settings`)).json()) as any
    assert.equal(settings.rotate, false)
    assert.equal(settings.autoCheckin, true)
    assert.equal(settings.autoClaim, true)
    assert.equal(settings.checkinHour, 9)
    assert.equal(settings.keepaliveEnabled, false)

    const rejected = await fetch(`http://127.0.0.1:${port}/admin/api/atomcode/accounts/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessToken: "access-token-12345678", refreshToken: "refresh-token-12345678" }),
    })
    assert.equal(rejected.status, 400)
    const rejectedBody = (await rejected.json()) as any
    assert.match(rejectedBody.error, /uid/)

    const bundle = {
      format: "atomcode/accounts",
      version: 1,
      settings: { rotate: true, autoCheckin: false, checkinHour: 7 },
      hidden: ["atomcode/hidden-model"],
      accounts: [
        {
          id: "at_seed",
          name: "主账号",
          enabled: true,
          accessToken: "access-token-12345678",
          refreshToken: "refresh-token-12345678",
          uid: "u-1001",
          expiresAt: 1900000000000,
          email: "a@example.com",
          sessionId: "11111111-1111-4111-8111-111111111111",
        },
        { accessToken: "no-uid-token-12345678" },
      ],
    }
    const outcome = channel.importBundle(bundle, "replace") as any
    assert.equal(outcome.ok, true)
    assert.equal(outcome.imported, 1)
    assert.equal(outcome.mode, "replace")

    const exported = channel.exportBundle() as any
    assert.equal(exported.format, "atomcode/accounts")
    assert.equal(exported.version, 1)
    assert.equal(exported.accounts.length, 1)
    assert.equal(exported.accounts[0].uid, "u-1001")
    assert.equal(exported.accounts[0].accessToken, "access-token-12345678")
    assert.equal(exported.accounts[0].sessionId, "11111111-1111-4111-8111-111111111111")
    assert.equal(exported.settings.rotate, true)
    assert.equal(exported.settings.autoCheckin, false)
    assert.equal(exported.settings.checkinHour, 7)
    assert.ok(exported.hidden.includes("atomcode/hidden-model"))

    assert.throws(() => channel.importBundle({ format: "other/accounts", accounts: [] }, "merge"), /备份格式/)

    const models = channel.listModels() as any[]
    assert.ok(models.length >= 2)
    assert.ok(models.every((m) => m.id.startsWith("atomcode/")))
    const qwen = models.find((m) => m.id === "atomcode/qwen3.8-27b")
    assert.equal(qwen?.rawId, "qwen3.8-27b")
    assert.equal(qwen?.context_window, 262144)
    assert.equal(qwen?.vision, true)
    assert.equal(qwen?.owned_by, "atomcode")

    assert.equal(channel.matchesModel?.("atomcode/qwen3.8-27b"), true)
    assert.equal(channel.matchesModel?.("other/qwen3.8-27b"), false)
  } finally {
    server.close()
    await channel.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
