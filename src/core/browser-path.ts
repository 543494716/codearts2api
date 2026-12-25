/**
 * 浏览器路径兜底 —— 把 `ZCODE_CHROME_PATH` 钉到本机真实存在的 Chromium 内核浏览器。
 *
 * ## 为什么需要（真实故障）
 *
 * 上游 `dsh-providers-hub` 的 `findBrowserExecutable()` 在 Windows 上按
 * `PROGRAMFILES` / `PROGRAMFILES(X86)` / `LOCALAPPDATA` 拼候选路径。这些变量来自
 * **宿主进程的环境**：启动环境被精简/改写，或宿主是 32 位进程（WOW64 会把
 * `PROGRAMFILES` 重定向到 `Program Files (x86)`，而 Chrome 装在 64 位目录）时，
 * 候选链会漏掉 Chrome、退而选到系统 Edge：
 *
 * - 日志出现「未检测到 Chrome/Chromium，改用系统 Edge（msedge.exe）产出」；
 * - 某些机器上 Edge 会以 exit code 0 自行退出（上游按「不支持的封装形态」判失败），
 *   表现为「浏览器进程异常退出（…msedge.exe, code=0）」，扫码/网页授权全部失败。
 *
 * ## 做法
 *
 * 只做「宿主环境就位」：**未**显式设置 `ZCODE_CHROME_PATH` 时，按**绝对路径**探测常规
 * 安装位置（`C:\Program Files` 等硬编码优先，不依赖那三个环境变量），把找到的第一个
 * Chromium 内核浏览器（Chrome → Chromium → Brave → 360极速浏览器X → Edge）写入
 * `process.env.ZCODE_CHROME_PATH`。
 * 上游把该变量排在候选链最前（`browserCandidates()` 里的 `unshift`），因此必然命中。
 *
 * ## ⚠️ 为什么要把 360ChromeX 放在 Edge 之前（真实故障）
 *
 * 国内 Windows 常常**没有安装 Chrome**，但有「360极速浏览器X」（Chromium 132 内核）。
 * 只认 Chrome 时兜底会落到系统 Edge，而部分机器上 Edge 以 `code=0` 立即退出，百智云
 * 网页登录直接失败。实测 360ChromeX 接受 `--remote-debugging-port` 与独立的
 * `--user-data-dir`（CDP `/json/version` 正常应答、主进程不退出），因此排在 Edge 前作
 * 兜底；同名的 Edge 只在完全找不到别的 Chromium 时才用。
 *
 * 另外对于装在**非标准位置**的 Chrome/360（安装器改过目录），还会读 Windows 注册表
 * `App Paths` 补一份候选，同样排在 Edge 之前。
 *
 * ⚠️ 只补「未设置」的情况：用户自己设了 `ZCODE_CHROME_PATH`（例如指向便携版或第三方
 * chromium）时不覆盖；这里也**不**校验 exe 能否运行 —— 那是上游启动浏览器时的职责。
 */

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"

/** 上游浏览器覆盖变量名（见 `dsh-providers-hub` 的 `chromium-session.ts`）。 */
export const BROWSER_OVERRIDE_ENV = "ZCODE_CHROME_PATH"

/**
 * 注册表 `App Paths` 兜底查询的 exe 名（按优先级，排在 Edge 之前）。
 *
 * ⚠️ 不要加 `msedge.exe`：Edge 在候选链里本来就占最后一位，查出来也只会重复。
 */
const APP_PATH_EXE_NAMES = ["chrome.exe", "360chromeX.exe", "360chrome.exe", "brave.exe"]

/** 把 exe 名解析成安装路径（单测注入桩；正常运行时查注册表）。 */
export type AppPathResolver = (exeName: string) => string | undefined

/** 去重保序地收集非空环境变量值。 */
function collectEnvDirs(env: NodeJS.ProcessEnv, keys: string[]): string[] {
  const dirs: string[] = []
  for (const key of keys) {
    const raw = env[key]
    if (typeof raw !== "string") continue
    const value = raw.trim()
    if (value.length === 0) continue
    if (!dirs.some((item) => item.toLowerCase() === value.toLowerCase())) dirs.push(value)
  }
  return dirs
}

/** 去重保序（Windows 路径忽略大小写）。 */
function dedupePaths(paths: string[]): string[] {
  const unique: string[] = []
  for (const candidate of paths) {
    if (!isAbsolute(candidate)) continue
    if (unique.some((item) => item.toLowerCase() === candidate.toLowerCase())) continue
    unique.push(candidate)
  }
  return unique
}

let registryDecoder: TextDecoder | undefined

/**
 * `reg.exe` 往管道写的不是 UTF-8（中文 Windows 是 GBK/936）。
 * 用 GBK 解码才能拿到含中文用户名的路径（ASCII 在 GBK 下保持不变）。
 */
function decodeRegistryOutput(buffer: Buffer): string {
  try {
    registryDecoder ??= new TextDecoder("gbk")
    return registryDecoder.decode(buffer)
  } catch {
    return buffer.toString("utf8")
  }
}

/**
 * 从 Windows 注册表 `App Paths` 读某个 exe 的安装路径。
 *
 * 覆盖「Chrome/360 装在非标准目录、但安装器登记了 App Paths」的机器。
 * 查询失败（非 Windows、键不存在、reg.exe 不可用）一律返回 `undefined` —— 这里只是
 * 候选补充，绝不能因为读注册表失败而让兜底抛错。
 */
export function registryAppPath(exeName: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return undefined
  const keys = [
    `HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
  ]
  for (const key of keys) {
    try {
      const result = spawnSync("reg", ["query", key, "/ve"], { windowsHide: true, timeout: 2_000 })
      if (result.error !== undefined || result.status !== 0 || result.stdout === null) continue
      const match = /REG_(?:EXPAND_)?SZ\s+(.+)/.exec(decodeRegistryOutput(result.stdout))
      if (match === null) continue
      const value = match[1].trim()
      if (value.length > 0 && isAbsolute(value)) return value
    } catch {
      // 单个 hive 查询失败：试下一个。
    }
  }
  return undefined
}

/**
 * Windows 浏览器候选链（Chrome → Chromium → Brave → 360极速浏览器X → 注册表补充 → Edge），
 * 全部按绝对路径拼出。
 *
 * ⚠️ 顺序有意把「硬编码 `C:\Program Files`」放在环境变量之前：本函数就是为了
 * 绕开「环境变量缺失/被 WOW64 重定向」的场景，当然不能让候选路径依赖它们。
 *
 * ⚠️ `appPath` 不传时就**不**查注册表（纯字符串计算），方便单测；`findBrowserExecutable`
 * 会传入默认实现。
 */
export function windowsBrowserCandidates(
  env: NodeJS.ProcessEnv = process.env,
  appPath?: AppPathResolver,
): string[] {
  const programFiles = collectEnvDirs(env, ["PROGRAMFILES", "ProgramFiles"])
  const programFiles64 = [
    "C:\\Program Files",
    ...collectEnvDirs(env, ["ProgramW6432"]),
    ...programFiles,
  ]
  const programFilesX86 = [
    "C:\\Program Files (x86)",
    ...collectEnvDirs(env, ["PROGRAMFILES(X86)", "ProgramFiles(x86)"]),
  ]
  const localAppData = collectEnvDirs(env, ["LOCALAPPDATA", "LocalAppData"])
  const userProfile = collectEnvDirs(env, ["USERPROFILE", "UserProfile"])[0]
  if (userProfile !== undefined) {
    localAppData.push(join(userProfile, "AppData", "Local"))
  }

  const chromeDirs = programFiles64.map((dir) => join(dir, "Google", "Chrome", "Application", "chrome.exe"))
  chromeDirs.push(
    ...programFilesX86.map((dir) => join(dir, "Google", "Chrome", "Application", "chrome.exe")),
    ...localAppData.map((dir) => join(dir, "Google", "Chrome", "Application", "chrome.exe")),
  )

  const chromiumDirs = [
    ...localAppData.map((dir) => join(dir, "Chromium", "Application", "chrome.exe")),
    ...programFiles64.map((dir) => join(dir, "Chromium", "Application", "chrome.exe")),
  ]

  const braveDirs = [
    ...programFiles64.map((dir) => join(dir, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")),
    ...programFilesX86.map((dir) => join(dir, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")),
    ...localAppData.map((dir) => join(dir, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")),
  ]

  // 国产 Chromium 内核浏览器：没装 Chrome/Chromium 的 Windows 上很常见，360 极速浏览
  // 器X 实测支持 `--remote-debugging-port` 与独立 `--user-data-dir`（Chromium 132）。
  const chromium360Dirs = [
    ...localAppData.map((dir) => join(dir, "360ChromeX", "Chrome", "Application", "360ChromeX.exe")),
    ...programFiles64.map((dir) => join(dir, "360", "360ChromeX", "Chrome", "Application", "360ChromeX.exe")),
    ...programFilesX86.map((dir) => join(dir, "360", "360ChromeX", "Chrome", "Application", "360ChromeX.exe")),
    ...localAppData.map((dir) => join(dir, "360Chrome", "Chrome", "Application", "360chrome.exe")),
    ...programFilesX86.map((dir) => join(dir, "360", "360Chrome", "Chrome", "Application", "360chrome.exe")),
  ]

  const registryCandidates =
    appPath === undefined
      ? []
      : APP_PATH_EXE_NAMES.map((exeName) => appPath(exeName)).filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        )

  const edgeDirs = [
    ...programFilesX86.map((dir) => join(dir, "Microsoft", "Edge", "Application", "msedge.exe")),
    ...programFiles64.map((dir) => join(dir, "Microsoft", "Edge", "Application", "msedge.exe")),
    ...localAppData.map((dir) => join(dir, "Microsoft", "Edge", "Application", "msedge.exe")),
  ]

  return dedupePaths([
    ...chromeDirs,
    ...chromiumDirs,
    ...braveDirs,
    ...chromium360Dirs,
    ...registryCandidates,
    ...edgeDirs,
  ])
}

/** `findBrowserExecutable` / `ensureBrowserPath` 的可注入依赖（单测用）。 */
export interface BrowserLookup {
  /** 存在性判据（默认 `existsSync`）。 */
  exists?: (path: string) => boolean
  /** 注册表 App Paths 解析器；`null` = 不查注册表，默认查本机注册表。 */
  appPath?: AppPathResolver | null
}

/** 在当前环境里挑第一个真实存在的浏览器可执行文件（非 Windows 返回 `undefined`）。 */
export function findBrowserExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookup: BrowserLookup = {},
): string | undefined {
  if (platform !== "win32") return undefined
  const exists = lookup.exists ?? existsSync
  const appPath =
    lookup.appPath === undefined
      ? (exeName: string) => registryAppPath(exeName, platform)
      : lookup.appPath === null
        ? undefined
        : lookup.appPath
  for (const candidate of windowsBrowserCandidates(env, appPath)) {
    try {
      if (exists(candidate)) return candidate
    } catch {
      // 路径含非法字符等：跳过该候选。
    }
  }
  return undefined
}

/**
 * 若用户未显式设置 `ZCODE_CHROME_PATH`，探测本机浏览器并写入该变量。
 *
 * @returns 写入的路径；未写入（用户已设置 / 找不到浏览器 / 非 Windows）时 `undefined`。
 */
export function ensureBrowserPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookup: BrowserLookup = {},
): string | undefined {
  const override = env[BROWSER_OVERRIDE_ENV]
  if (typeof override === "string" && override.trim().length > 0) return undefined
  const executable = findBrowserExecutable(env, platform, lookup)
  if (executable === undefined) return undefined
  env[BROWSER_OVERRIDE_ENV] = executable
  return executable
}
