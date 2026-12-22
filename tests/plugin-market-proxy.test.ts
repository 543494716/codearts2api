import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import {
  EMPTY_PROXY_SETTING,
  envProxyUrl,
  looksLikePort,
  normalizeProxyInput,
  parseEffectiveProxy,
  probeLocalPort,
  resolveProxyView,
} from "../src/modules/plugin-market/server/proxy.service.ts"
import { createPluginMarketStore } from "../src/modules/plugin-market/server/state.store.ts"
import type { ProxySetting } from "../src/modules/plugin-market/shared/types.ts"

/* ── 输入归一化：只填端口是最常见的用法，必须支持 ─────────────────────── */

test("代理归一化：只填端口补成 127.0.0.1 的 http 代理", () => {
  assert.deepEqual(normalizeProxyInput("7897"), { ok: true, url: "http://127.0.0.1:7897" })
  assert.deepEqual(normalizeProxyInput("  1080  "), { ok: true, url: "http://127.0.0.1:1080" })
  assert.equal(looksLikePort("7897"), true)
  assert.equal(looksLikePort("http://x"), false)
})

test("代理归一化：裸 host:port 补 http://，完整 URL 保留协议", () => {
  assert.deepEqual(normalizeProxyInput("192.168.1.10:7897"), { ok: true, url: "http://192.168.1.10:7897" })
  assert.deepEqual(normalizeProxyInput("socks5://127.0.0.1:1080"), { ok: true, url: "socks5://127.0.0.1:1080" })
  assert.deepEqual(normalizeProxyInput("socks5h://127.0.0.1:1080"), { ok: true, url: "socks5h://127.0.0.1:1080" })
})

test("代理归一化：保留认证信息且做 URL 编码", () => {
  const result = normalizeProxyInput("http://user:p%40ss@127.0.0.1:8080")
  assert.equal(result.ok, true)
  if (result.ok === false) return
  const parsed = parseEffectiveProxy(result.url)
  assert.ok(parsed)
  assert.equal(parsed.username, "user")
  assert.equal(parsed.password, "p@ss")
  assert.equal(parsed.port, 8080)
})

test("代理归一化：拒绝空值 / 越界端口 / 不支持的协议 / 缺端口", () => {
  assert.equal(normalizeProxyInput("").ok, false)
  assert.equal(normalizeProxyInput("   ").ok, false)
  assert.equal(normalizeProxyInput("70000").ok, false)
  const ftp = normalizeProxyInput("ftp://127.0.0.1:21")
  assert.equal(ftp.ok, false)
  if (ftp.ok === false) assert.match(ftp.reason, /不支持的代理协议/)
  const noPort = normalizeProxyInput("http://127.0.0.1")
  assert.equal(noPort.ok, false)
  if (noPort.ok === false) assert.match(noPort.reason, /缺少端口/)
})

/* ── 生效优先级：设置 > 环境变量 > 直连 ───────────────────────────────── */

test("proxy 视图：设置优先于环境变量，清空后回退环境变量，再退回直连", () => {
  const setting: ProxySetting = { url: "http://127.0.0.1:7897", input: "7897", updatedAt: 1 }
  const env = { HTTPS_PROXY: "http://127.0.0.1:1080" } as NodeJS.ProcessEnv

  const withSetting = resolveProxyView(setting, env)
  assert.equal(withSetting.effectiveFrom, "settings")
  assert.equal(withSetting.effective, "http://127.0.0.1:7897")
  assert.equal(withSetting.envProxy, "http://127.0.0.1:1080")

  const cleared = resolveProxyView(EMPTY_PROXY_SETTING, env)
  assert.equal(cleared.effectiveFrom, "env")
  assert.equal(cleared.effective, "http://127.0.0.1:1080")

  const direct = resolveProxyView(EMPTY_PROXY_SETTING, {} as NodeJS.ProcessEnv)
  assert.equal(direct.effectiveFrom, "direct")
  assert.equal(direct.effective, "")
})

test("环境变量代理：大小写都认，非法值当作没设", () => {
  assert.equal(envProxyUrl({ https_proxy: "7897" } as NodeJS.ProcessEnv), "http://127.0.0.1:7897")
  assert.equal(envProxyUrl({ HTTP_PROXY: "http://10.0.0.2:3128" } as NodeJS.ProcessEnv), "http://10.0.0.2:3128")
  assert.equal(envProxyUrl({ HTTPS_PROXY: "不是地址" } as NodeJS.ProcessEnv), "")
  assert.equal(envProxyUrl({} as NodeJS.ProcessEnv), "")
})

test("parseEffectiveProxy：空串与非法值都返回 undefined（按直连处理）", () => {
  assert.equal(parseEffectiveProxy(""), undefined)
  assert.equal(parseEffectiveProxy("   "), undefined)
  assert.ok(parseEffectiveProxy("http://127.0.0.1:7897"))
})

/* ── 端口探测 ─────────────────────────────────────────────────────────── */

test("probeLocalPort：未监听端口返回 false，不抛异常", async () => {
  // 取一个几乎不可能被监听的端口，确保走的是「连不上」分支而不是超时挂住。
  const alive = await probeLocalPort(1)
  assert.equal(alive, false)
})

/* ── 持久化：代理设置与源配置同文件，读坏值不崩 ───────────────────────── */

test("store：代理设置可保存、可持久化、读盘时脏值退化为直连", async () => {
  const home = mkdtempSync(join(tmpdir(), "c2a-proxy-"))
  try {
    const store = createPluginMarketStore(home)
    await store.load()
    assert.deepEqual(store.proxy(), EMPTY_PROXY_SETTING)

    store.setProxy({ url: "http://127.0.0.1:7897", input: "7897", updatedAt: 123 })
    await store.flush()

    const reopened = createPluginMarketStore(home)
    await reopened.load()
    assert.deepEqual(reopened.proxy(), { url: "http://127.0.0.1:7897", input: "7897", updatedAt: 123 })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("store：状态文件里代理字段被写坏时退回直连，不影响源配置读取", async () => {
  const home = mkdtempSync(join(tmpdir(), "c2a-proxy-bad-"))
  try {
    const store = createPluginMarketStore(home)
    await store.load()
    // 直接写一份「proxy 是个字符串」的坏文件，模拟手改或旧版本残留。
    const { writeFileSync, mkdirSync } = await import("node:fs")
    mkdirSync(join(home), { recursive: true })
    writeFileSync(store.paths.marketFile, JSON.stringify({ sources: [], proxy: "oops" }), "utf8")

    const reopened = createPluginMarketStore(home)
    await reopened.load()
    assert.deepEqual(reopened.proxy(), EMPTY_PROXY_SETTING)
    // 内置源始终存在，证明源配置没被这次脏读带崩。
    assert.equal(
      reopened.sources().some((item) => item.builtin),
      true,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
