/**
 * 浏览器路径兜底的断言：Chrome/Chromium/Brave 缺失时不能直接落到 Edge（部分机器上
 * Edge 以 code=0 自退导致网页登录失败），要先用 360极速浏览器X 与注册表 App Paths 兜底。
 */
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { join } from "node:path"
import {
  BROWSER_OVERRIDE_ENV,
  ensureBrowserPath,
  findBrowserExecutable,
  windowsBrowserCandidates,
} from "../src/core/browser-path.ts"

const ENV: NodeJS.ProcessEnv = {
  PROGRAMFILES: "C:\\Program Files",
  ProgramW6432: "C:\\Program Files",
  "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\wlj\\AppData\\Local",
  USERPROFILE: "C:\\Users\\wlj",
}

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const C360 = join("C:\\Users\\wlj\\AppData\\Local", "360ChromeX", "Chrome", "Application", "360ChromeX.exe")

/** 只把给定路径当作「存在」，其余候选一律不存在。 */
function existsOnly(...paths: string[]) {
  const set = new Set(paths.map((item) => item.toLowerCase()))
  return (candidate: string) => set.has(candidate.toLowerCase())
}

test("Chrome 存在时优先选 Chrome（不被 360 / Edge 抢）", () => {
  const found = findBrowserExecutable(ENV, "win32", {
    exists: existsOnly(CHROME, C360, EDGE),
    appPath: null,
  })
  assert.equal(found, CHROME)
})

test("没有 Chrome/Chromium/Brave 时选 360极速浏览器X，而不是 Edge", () => {
  const found = findBrowserExecutable(ENV, "win32", {
    exists: existsOnly(C360, EDGE),
    appPath: null,
  })
  assert.equal(found, C360)
})

test("只有 Edge 时才回落到 Edge", () => {
  const found = findBrowserExecutable(ENV, "win32", {
    exists: existsOnly(EDGE),
    appPath: null,
  })
  assert.equal(found, EDGE)
})

test("注册表 App Paths 里的非标准安装 Chrome 排在 Edge 之前", () => {
  const custom = "D:\\Portable\\Chrome\\chrome.exe"
  const found = findBrowserExecutable(ENV, "win32", {
    exists: existsOnly(custom, EDGE),
    appPath: (exeName) => (exeName === "chrome.exe" ? custom : undefined),
  })
  assert.equal(found, custom)
})

test("不传 appPath 时 windowsBrowserCandidates 是纯字符串计算（含 360，Edge 全在其后）", () => {
  const candidates = windowsBrowserCandidates(ENV)
  assert.equal(candidates[0], CHROME)
  const idx360 = candidates.indexOf(C360)
  const idxEdge = candidates.indexOf(EDGE)
  assert.ok(idx360 >= 0, "应包含 360ChromeX 候选")
  assert.ok(idxEdge > idx360, "Edge 必须排在 360ChromeX 之后")
  assert.ok(
    candidates.slice(idxEdge).every((item) => item.toLowerCase().endsWith("msedge.exe")),
    "Edge 之后不应再有其它浏览器",
  )
})

test("ensureBrowserPath 不覆盖用户显式设置的 ZCODE_CHROME_PATH", () => {
  const env: NodeJS.ProcessEnv = { ...ENV, [BROWSER_OVERRIDE_ENV]: "D:\\my-chromium\\chrome.exe" }
  const written = ensureBrowserPath(env, "win32", {
    exists: existsOnly(CHROME, C360, EDGE),
    appPath: null,
  })
  assert.equal(written, undefined)
  assert.equal(env[BROWSER_OVERRIDE_ENV], "D:\\my-chromium\\chrome.exe")
})

test("ensureBrowserPath 未设置时写入选中的 360ChromeX", () => {
  const env: NodeJS.ProcessEnv = { ...ENV }
  const written = ensureBrowserPath(env, "win32", {
    exists: existsOnly(C360, EDGE),
    appPath: null,
  })
  assert.equal(written, C360)
  assert.equal(env[BROWSER_OVERRIDE_ENV], C360)
})
