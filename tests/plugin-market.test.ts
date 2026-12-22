import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { createInstaller } from "../src/modules/plugin-market/server/install.service.ts"
import {
  buildCatalog,
  compareSemver,
  installSpec,
  isPrerelease,
  isSemver,
  localizedText,
  normalizePlugin,
  parseIndex,
  pickRecommended,
  resolveIcon,
} from "../src/modules/plugin-market/server/index-source.service.ts"
import { slugFor } from "../src/modules/plugin-market/server/state.store.ts"
import type { CatalogItem, IndexVersion, MarketSource } from "../src/modules/plugin-market/shared/types.ts"

/* ── LocalizedText ─────────────────────────────────────────────────────── */

test("localizedText：zh 优先，其次 en，再退化为第一个非空值", () => {
  assert.equal(localizedText("纯字符串"), "纯字符串")
  assert.equal(localizedText({ en: "English", zh: "中文" }), "中文")
  assert.equal(localizedText({ en: "English" }), "English")
  assert.equal(localizedText({ en: "  ", ja: "日本語" } as never), "日本語")
  assert.equal(localizedText(undefined, "兜底"), "兜底")
})

/* ── SemVer ───────────────────────────────────────────────────────────── */

test("SemVer：识别与比较（含预发布）", () => {
  assert.equal(isSemver("1.0.0"), true)
  assert.equal(isSemver("0.2.2-rc.1"), true)
  assert.equal(isSemver("1.0"), false)
  assert.equal(isSemver("v1.0.0"), false)

  assert.equal(isPrerelease("1.0.0"), false)
  assert.equal(isPrerelease("1.0.0-rc.1"), true)
  // 构建元数据里的点不能误判成预发布
  assert.equal(isPrerelease("1.0.0+build.7"), false)

  assert.equal(compareSemver("1.2.0", "1.10.0"), -1, "按数字而非字典序比较")
  assert.equal(compareSemver("2.0.0", "2.0.0"), 0)
  assert.equal(compareSemver("1.0.0", "1.0.0-rc.1"), 1, "正式版高于同名预发布版")
  assert.equal(compareSemver("1.0.0-rc.2", "1.0.0-rc.10"), -1)
})

/* ── 索引校验 ─────────────────────────────────────────────────────────── */

const GOOD_INDEX = {
  format: 1,
  title: "测试索引",
  plugins: [
    {
      name: "@demo/plugin-a",
      title: { en: "Plugin A", zh: "插件 A" },
      description: "第一个插件",
      author: "demo",
      versions: [
        { version: "1.0.0", publishTimestamp: 1700000000, source: { type: "npm" } },
        { version: "1.1.0-rc.1", publishTimestamp: 1700000100, source: { type: "npm", registry: "https://r.example" } },
      ],
      metadata: { category: "工具", labels: ["日志", "诊断"] },
    },
    {
      name: "plugin-b",
      versions: [
        {
          version: "0.3.0",
          publishTimestamp: 1700000200,
          source: { type: "git", url: "https://github.com/demo/b", commit: "a".repeat(40), path: "packages/b" },
          engines: { node: ">=22" },
        },
      ],
    },
  ],
}

test("parseIndex：合法索引通过，坏条目只跳过不整体失败", () => {
  const result = parseIndex(JSON.stringify(GOOD_INDEX), "https://demo.example/index.json")
  assert.equal(result.ok, true)
  if (result.ok === false) return
  assert.equal(result.file.format, 1)
  assert.equal(result.file.plugins.length, 2)
  assert.equal(result.total, 2)
})

test("parseIndex：format 不为 1 / 非 JSON / 顶层非对象都给出可读错误", () => {
  const wrongFormat = parseIndex(JSON.stringify({ format: 2, plugins: [] }), "https://x.example/i.json")
  assert.equal(wrongFormat.ok, false)
  if (wrongFormat.ok === false) assert.match(wrongFormat.error, /format/)

  const notJson = parseIndex("{ not json", "https://x.example/i.json")
  assert.equal(notJson.ok, false)
  if (notJson.ok === false) assert.match(notJson.error, /JSON/)

  const notObject = parseIndex("[]", "https://x.example/i.json")
  assert.equal(notObject.ok, false)
})

test("normalizePlugin：缺 name / 无合法版本 / 非法 git commit 都被拒绝", () => {
  assert.match(normalizePlugin({ versions: [] }, 0).error ?? "", /name/)
  assert.match(normalizePlugin({ name: "x", versions: [] }, 1).error ?? "", /versions/)

  const badGit = normalizePlugin(
    {
      name: "x",
      versions: [
        { version: "1.0.0", publishTimestamp: 1, source: { type: "git", url: "https://a/b", commit: "short" } },
      ],
    },
    2,
  )
  assert.ok(badGit.error !== undefined)

  const good = normalizePlugin(
    { name: "x", versions: [{ version: "1.0.0", publishTimestamp: 1, source: { type: "npm" } }] },
    0,
  )
  assert.equal(good.plugin?.name, "x")
})

test("normalizeVersionSource 只接受 https 的 git 源", () => {
  const http = normalizePlugin(
    {
      name: "x",
      versions: [
        {
          version: "1.0.0",
          publishTimestamp: 1,
          source: { type: "git", url: "http://insecure/b", commit: "b".repeat(40) },
        },
      ],
    },
    0,
  )
  assert.ok(http.error !== undefined, "http 的 git 源必须被拒（不能把明文下载混进来）")
})

/* ── 推荐版本与 spec ──────────────────────────────────────────────────── */

function version(value: string, extra: Partial<IndexVersion> = {}): IndexVersion {
  return {
    version: value,
    publishTimestamp: 1700000000,
    source: { type: "npm" },
    ...extra,
  }
}

test("pickRecommended：优先非预发布最高版，其次满足引擎约束", () => {
  const plugin = {
    name: "x",
    versions: [version("1.0.0"), version("1.2.0"), version("2.0.0-rc.1")],
  }
  assert.equal(pickRecommended(plugin, "24.0.0")?.version, "1.2.0")

  const onlyPrerelease = { name: "y", versions: [version("2.0.0-rc.1"), version("1.0.0-rc.3")] }
  assert.equal(pickRecommended(onlyPrerelease, "24.0.0")?.version, "2.0.0-rc.1")

  const engineBound = {
    name: "z",
    versions: [version("3.0.0", { engines: { node: ">=99" } }), version("1.0.0", { engines: { node: ">=20" } })],
  }
  assert.equal(pickRecommended(engineBound, "24.11.0")?.version, "1.0.0", "引擎不满足的版本要让位")
})

test("installSpec：npm 用 name@version，git 用 commit 且子目录以 &path: 追加", () => {
  assert.equal(installSpec("@scope/pkg", version("1.2.3")), "@scope/pkg@1.2.3")

  const git = installSpec("pkg", {
    version: "0.1.0",
    publishTimestamp: 1,
    source: { type: "git", url: "https://github.com/demo/repo", commit: "c".repeat(40) },
  })
  assert.equal(git, `git+https://github.com/demo/repo.git#${"c".repeat(40)}`)

  const sub = installSpec("pkg", {
    version: "0.1.0",
    publishTimestamp: 1,
    source: { type: "git", url: "https://github.com/demo/repo.git", commit: "d".repeat(40), path: "/packages/sub" },
  })
  assert.equal(sub, `git+https://github.com/demo/repo.git#${"d".repeat(40)}&path:/packages/sub`)
})

test("resolveIcon：只允许 data: 与 https（相对路径按索引 URL 解析）", () => {
  assert.equal(resolveIcon("data:image/png;base64,AAA", "https://a/i.json"), "data:image/png;base64,AAA")
  assert.equal(resolveIcon("https://cdn.example/i.png", "https://a/i.json"), "https://cdn.example/i.png")
  assert.equal(resolveIcon("./icons/a.png", "https://a/dir/i.json"), "https://a/dir/icons/a.png")
  assert.equal(resolveIcon("http://plain.example/i.png", "https://a/i.json"), "", "http 图标要丢弃")
  assert.equal(resolveIcon(undefined, "https://a/i.json"), "")
})

/* ── 聚合 ────────────────────────────────────────────────────────────── */

test("buildCatalog：同名插件保留推荐版本更高的一条，并标注已安装", () => {
  const sources: MarketSource[] = [
    {
      id: "s1",
      url: "https://a/i.json",
      title: "源一",
      builtin: true,
      enabled: true,
      lastFetchedAt: 0,
      lastError: "",
      pluginCount: 1,
      cachedAt: 0,
    },
    {
      id: "s2",
      url: "https://b/i.json",
      title: "源二",
      builtin: false,
      enabled: true,
      lastFetchedAt: 0,
      lastError: "",
      pluginCount: 1,
      cachedAt: 0,
    },
  ]
  const older = parseIndex(
    JSON.stringify({
      format: 1,
      title: "一",
      plugins: [{ name: "dup", versions: [{ version: "1.0.0", publishTimestamp: 1, source: { type: "npm" } }] }],
    }),
    "https://a/i.json",
  )
  const newer = parseIndex(
    JSON.stringify({
      format: 1,
      title: "二",
      plugins: [{ name: "dup", versions: [{ version: "2.0.0", publishTimestamp: 2, source: { type: "npm" } }] }],
    }),
    "https://b/i.json",
  )
  assert.equal(older.ok && newer.ok, true)
  if (older.ok === false || newer.ok === false) return

  const items: CatalogItem[] = buildCatalog(
    [
      { sourceId: "s1", file: older.file },
      { sourceId: "s2", file: newer.file },
    ],
    sources,
    [{ name: "dup", version: "1.0.0" }],
    "24.11.0",
  )
  assert.equal(items.length, 1)
  assert.equal(items[0].recommended, "2.0.0")
  assert.equal(items[0].sourceId, "s2")
  assert.equal(items[0].installed, true)
  assert.equal(items[0].installedVersion, "1.0.0")
})

test("buildCatalog：禁用的源不参与聚合", () => {
  const sources: MarketSource[] = [
    {
      id: "s1",
      url: "https://a/i.json",
      title: "源一",
      builtin: true,
      enabled: false,
      lastFetchedAt: 0,
      lastError: "",
      pluginCount: 1,
      cachedAt: 0,
    },
  ]
  const parsed = parseIndex(
    JSON.stringify({
      format: 1,
      title: "一",
      plugins: [{ name: "only", versions: [{ version: "1.0.0", publishTimestamp: 1, source: { type: "npm" } }] }],
    }),
    "https://a/i.json",
  )
  if (parsed.ok === false) return
  assert.equal(buildCatalog([{ sourceId: "s1", file: parsed.file }], sources, [], "24.11.0").length, 0)
})

/* ── 目录名 ───────────────────────────────────────────────────────────── */

test("slugFor：作用域包名规范化成安全目录名", () => {
  assert.equal(slugFor("@scope/pkg"), "scope__pkg")
  assert.equal(slugFor("plain"), "plain")
  assert.equal(slugFor("@a/b.c"), "a__b.c")
  // 不能含路径分隔符（否则装到 plugins 之外）
  assert.ok(!slugFor("@scope/pkg").includes("/"))
  assert.ok(!slugFor("../../etc/passwd").includes(".."))
})

/* ── 卸载：只移入回收站 ───────────────────────────────────────────────── */

test("uninstall：插件目录移入 .trash，不物理删除", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-plugin-uninstall-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  const installer = createInstaller({ home, rootDir: home })
  const dir = installer.pluginDir("demo-plugin")
  await mkdir(join(dir, "node_modules", "demo-plugin"), { recursive: true })
  writeFileSync(
    join(dir, "node_modules", "demo-plugin", "package.json"),
    JSON.stringify({ name: "demo-plugin", version: "1.0.0" }),
  )
  // 一个「用户数据」文件，用来证明搬移是整目录而非挑拣
  writeFileSync(join(dir, "user-data.txt"), "keep me")

  const outcome = await installer.uninstall("demo-plugin")
  assert.equal(outcome.ok, true)
  assert.equal(existsSync(dir), false, "原目录应已不存在")
  assert.ok(outcome.trashPath !== "")

  const trashFiles = readdirSync(outcome.trashPath)
  assert.ok(trashFiles.includes("user-data.txt"), "整个目录（含用户数据）都应保留在回收站")
  assert.ok(trashFiles.includes("node_modules"))
})

test("uninstall：目录本来就不存在时视为成功", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-plugin-uninstall-empty-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const installer = createInstaller({ home, rootDir: home })
  const outcome = await installer.uninstall("never-installed")
  assert.equal(outcome.ok, true)
  assert.equal(outcome.trashPath, "")
})

/* ── 插件清单读取 ─────────────────────────────────────────────────────── */

test("readPluginManifest：读到依赖列表，用于决定补链哪些宿主包", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-plugin-manifest-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  const installer = createInstaller({ home, rootDir: home })
  const pkgDir = join(installer.pluginDir("demo"), "node_modules", "@demo", "panel")
  await mkdir(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@demo/panel",
      version: "2.1.0",
      main: "index.js",
      dsh: { client: { platform: "web", entry: "client.js" } },
      peerDependencies: { "@deepseek-ai/cordis": "^1.0.0" },
      dependencies: { semver: "^7.0.0" },
    }),
  )

  const manifest = await installer.readPluginManifest("demo", "@demo/panel")
  assert.ok(manifest !== undefined)
  assert.equal(manifest.name, "@demo/panel")
  assert.equal(manifest.version, "2.1.0")
  assert.equal(manifest.dsh["client"] !== undefined, true)
  assert.ok(manifest.deps.includes("@deepseek-ai/cordis"))
  assert.ok(manifest.deps.includes("semver"))
})

test("readPluginManifest：没装上时返回 undefined 而不是抛错", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-plugin-manifest-missing-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const installer = createInstaller({ home, rootDir: home })
  assert.equal(await installer.readPluginManifest("absent", "absent"), undefined)
})

/* ── pnpm 定位 ────────────────────────────────────────────────────────── */

test("resolvePnpmBin：env 覆盖优先，其次 vendor，找不到返回 undefined", async (t) => {
  const { resolvePnpmBin } = await import("../src/modules/plugin-market/server/install.service.ts")
  const root = mkdtempSync(join(tmpdir(), "c2a-plugin-pnpm-"))
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  assert.equal(resolvePnpmBin({ rootDir: root, env: {} }), undefined)

  const vendorBin = join(root, "vendor", "pnpm", "bin")
  await mkdir(vendorBin, { recursive: true })
  writeFileSync(join(vendorBin, "pnpm.cjs"), "/* stub */")
  assert.equal(resolvePnpmBin({ rootDir: root, env: {} }), join(vendorBin, "pnpm.cjs"))

  assert.equal(
    resolvePnpmBin({ rootDir: root, env: { CODEARTS2API_PNPM_BIN: "C:\\custom\\pnpm.cjs" } }),
    "C:\\custom\\pnpm.cjs",
    "显式覆盖必须优先于 vendor",
  )
})
