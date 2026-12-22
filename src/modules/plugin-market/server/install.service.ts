/**
 * 插件安装器：用**内置 pnpm** 把插件装进 `<home>/plugins/<slug>`。
 *
 * ## 为什么要内置 pnpm，而不是用用户的
 *
 * 插件是 npm 包（可能是 git 依赖 + 带子目录），依赖树由 pnpm 解析 —— 自己实现
 * 「读 registry 元数据 + 解依赖 + 处理 peerDependencies」等于重写包管理器，
 * 稍有偏差就表现为「装上了但 import 失败」。所以这里 spawn 一个随程序分发的
 * pnpm（`vendor/pnpm` → exe 载荷里的 `node_modules/pnpm`）。
 *
 * ## 为什么每个插件一个目录 + hoisted
 *
 * - **一插件一目录**：卸载 = 整目录移入回收站，不必猜测「哪些文件是它的」；
 *   也避免两个插件要求同一个包的**不同版本**时互相打架。
 * - **`node-linker=hoisted`**：pnpm 默认用符号链接把依赖放全局 store，Node 在
 *   符号链接世界里按**真实路径**解析，插件从 `<home>/plugins/x/...` 加载时更容易
 *   出现「装上却 MODULE_NOT_FOUND」。hoisted 把依赖实体摊平进插件自己的
 *   `node_modules`，行为最接近 npm，也让「补链宿主 `@deepseek-ai/*`」可预测。
 *
 * ## 为什么要把宿主的 `@deepseek-ai/*` 链进来
 *
 * cordis 的 `Context` 是**同一实例**语义：插件若自己装一份 `@deepseek-ai/cordis`，
 * 它拿到的 `Context` 与宿主不是同一个类，`ctx.inject()` 的依赖解析会静默失败
 * （不报错、也不工作）。所以安装后把宿主 `node_modules` 里的同族包用 Windows
 * **junction** 指过去 —— junction 不需要管理员权限，且目标就是宿主那份。
 *
 * 注意：本文件里 **`slug` 是目录名，`name` 是 npm 包名**，两者不可混用
 * （`@scope/x` 不能直接当目录名）。
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** 安装超时（首次安装要解整个依赖树，给足时间）。 */
export const INSTALL_TIMEOUT_MS = 5 * 60 * 1000
/** 日志尾部最多保留的行数。 */
export const LOG_TAIL_LINES = 200

export interface InstallerLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface InstallerOptions {
  /** `<home>`。 */
  home: string
  /** 程序根目录（含 `node_modules` 与 `vendor`）。 */
  rootDir: string
  logger?: InstallerLogger
  /**
   * 当前生效的出网代理（空串=直连）。
   *
   * 用回调而不是构造时传值：用户在界面上改完代理立刻再点安装，必须用新的那个，
   * 不能让安装器攥着启动时的旧值。
   */
  currentProxy?: () => string
}

export interface SpawnOutcome {
  ok: boolean
  code: number | null
  /** 只保留尾部若干行，避免把整棵依赖树的日志塞进内存与界面。 */
  log: string
  error: string
}

/** 安装 spec 与目标信息（安装接口会把它原样回给前端确认框）。 */
export interface InstallPlan {
  /** npm 包名。 */
  name: string
  version: string
  /** 实际传给 pnpm 的 spec：npm 为 `name@ver`，git 为 `git+url.git#commit`。 */
  spec: string
  /** 目录名。 */
  slug: string
  /** 插件目录绝对路径。 */
  dir: string
  /** 索引指定的 registry（仅 npm 来源可能有）。 */
  registry?: string
}

/**
 * 定位 pnpm 入口（`bin/pnpm.cjs`）。
 *
 * 顺序刻意如此：
 * 1. `CODEARTS2API_PNPM_BIN`：显式覆盖（用户想用系统 pnpm 时的唯一入口）；
 * 2. `vendor/pnpm`：开发期目录（从 `E:\test\tools\pnpm\package` 复制而来）；
 * 3. `node_modules/pnpm`：exe 载荷里的位置（`build-exe.bat` 把 vendor 复制进
 *    `stage-app/node_modules/pnpm`，打包后随运行时解出）。
 *
 * 都找不到返回 `undefined`，由调用方把「没有安装器」变成界面上的一句可读错误。
 */
export function resolvePnpmBin(options: { rootDir: string; env?: NodeJS.ProcessEnv }): string | undefined {
  const env = options.env ?? process.env
  const fromEnv = env["CODEARTS2API_PNPM_BIN"]?.trim()
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv
  const candidates = [
    join(options.rootDir, "vendor", "pnpm", "bin", "pnpm.cjs"),
    join(options.rootDir, "node_modules", "pnpm", "bin", "pnpm.cjs"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** 保留尾部 N 行，并在前面标出省略了多少行（免得用户以为日志凭空少了）。 */
export function tailLines(text: string, max = LOG_TAIL_LINES): string {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "")
  if (lines.length <= max) return lines.join("\n")
  const dropped = lines.length - max
  return [`…（省略前 ${dropped} 行）`, ...lines.slice(-max)].join("\n")
}

/** 从 pnpm 输出里提炼一句人话（提炼不出时退回退出码说明）。 */
export function summarizeInstallFailure(log: string, code: number | null): string {
  const patterns: RegExp[] = [
    /ERR_PNPM_[^\n]*/i,
    /\bE404\b[^\n]*|404 Not Found[^\n]*/i,
    /ELIFECYCLE[^\n]*/i,
    /ERR_[A-Z_]+[^\n]*/,
    /(?:error|ERR)[:\s]+[^\n]+/i,
  ]
  for (const re of patterns) {
    const match = re.exec(log)
    if (match !== null && match[0].trim() !== "") return match[0].trim().slice(0, 300)
  }
  return code === null ? "" : `安装进程退出码 ${code}`
}

/**
 * 运行一个子进程并收集输出尾部。
 *
 * `shell: false` + 显式 `node <script>`：不经过 shell，参数里的 `@` / `#` / `&`
 * 不会被解释（git spec 里的 `&path:/sub` 尤其危险），也不需要 .cmd 兼容层。
 */
export function runProcess(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<SpawnOutcome> {
  const timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS
  return new Promise((resolve) => {
    let output = ""
    let settled = false

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })

    const append = (chunk: Buffer) => {
      output += chunk.toString("utf8")
      // 只在超限时裁剪，避免长安装过程中内存一直涨。
      if (output.length > 512 * 1024) output = output.slice(-256 * 1024)
    }
    child.stdout?.on("data", append)
    child.stderr?.on("data", append)

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGKILL")
      resolve({
        ok: false,
        code: null,
        log: tailLines(output),
        error: `安装超时（${Math.round(timeoutMs / 1000)} 秒），已终止`,
      })
    }, timeoutMs)
    timer.unref?.()

    const finish = (code: number | null, spawnError?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const log = tailLines(output)
      if (spawnError !== undefined) {
        resolve({ ok: false, code, log, error: `安装进程异常：${spawnError.message}` })
        return
      }
      const ok = code === 0
      resolve({ ok, code, log, error: ok ? "" : summarizeInstallFailure(log, code) || "安装失败，请查看日志" })
    }
    child.once("error", (error) => finish(null, error))
    child.once("close", (code) => finish(code ?? null))
  })
}

/** 插件目录的 `.npmrc`：把「一棵可预测的树」写死在插件目录里，不依赖全局配置。 */
const PLUGIN_NPMRC = [
  "# 由 codearts2api 插件市场生成，请勿手改（每次安装都会重写）",
  "node-linker=hoisted",
  "strict-peer-dependencies=false",
  "auto-install-peers=true",
  "package-import-method=copy",
  "",
].join("\n")

/** 需要与宿主共享的包判定：cordis 必须同一实例，DSH 家族同理。 */
export function isHostSharedPackage(name: string): boolean {
  return name === "cordis" || name === "@deepseek-ai/cordis" || name.startsWith("@deepseek-ai/")
}

export interface PluginManifest {
  name: string
  version: string
  main: string
  /** `dsh` 字段（bundle / client 声明）。 */
  dsh: Record<string, unknown>
  /** `exports` 字段原样保留，用于定位 client bundle。 */
  exports: Record<string, unknown>
  /** 三类依赖里出现的包名（用于决定补链哪些宿主包）。 */
  deps: string[]
  /** 插件实际目录（`node_modules/<name>`）。 */
  dir: string
}

export interface Installer {
  /** pnpm 入口（`undefined` 表示本程序没带安装器）。 */
  pnpmBin(): string | undefined
  /** 插件安装根目录 `<home>/plugins/<slug>`。 */
  pluginDir(slug: string): string
  /** 执行一次安装；成功后返回日志尾部。 */
  install(plan: InstallPlan): Promise<SpawnOutcome>
  /** 把插件目录移入回收站（不递归删除）。 */
  uninstall(slug: string): Promise<{ ok: boolean; trashPath: string; error: string }>
  /** 把宿主的 `@deepseek-ai/*` 与 cordis 补链到插件目录，返回补了哪些。 */
  linkHostPackages(slug: string, manifest?: PluginManifest): Promise<string[]>
  /** 读插件清单（没装上/坏了返回 undefined）。 */
  readPluginManifest(slug: string, name: string): Promise<PluginManifest | undefined>
}

function toManifest(raw: Record<string, unknown>, dir: string): PluginManifest {
  const dsh = raw["dsh"]
  const exportsField = raw["exports"]
  const deps = new Set<string>()
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const block = raw[field]
    if (typeof block !== "object" || block === null) continue
    for (const key of Object.keys(block as Record<string, unknown>)) deps.add(key)
  }
  return {
    name: typeof raw["name"] === "string" ? raw["name"] : "",
    version: typeof raw["version"] === "string" ? raw["version"] : "",
    main: typeof raw["main"] === "string" ? raw["main"] : "",
    dsh: typeof dsh === "object" && dsh !== null ? (dsh as Record<string, unknown>) : {},
    exports: typeof exportsField === "object" && exportsField !== null ? (exportsField as Record<string, unknown>) : {},
    deps: [...deps],
    dir,
  }
}

export function createInstaller(options: InstallerOptions): Installer {
  const pluginsDir = join(options.home, "plugins")
  const trashDir = join(pluginsDir, ".trash")
  const rootDir = options.rootDir
  const bin = resolvePnpmBin({ rootDir })

  const pluginDir = (slug: string) => join(pluginsDir, slug)

  const readManifest = async (slug: string, name: string): Promise<PluginManifest | undefined> => {
    const packageDir = join(pluginDir(slug), "node_modules", name)
    const candidates = [packageDir, join(pluginDir(slug), "node_modules", name.replace(/^@/, "").replace("/", "+"))]
    for (const candidate of candidates) {
      const file = join(candidate, "package.json")
      if (!existsSync(file)) continue
      try {
        const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
        if (typeof raw["name"] !== "string") continue
        return toManifest(raw, candidate)
      } catch {
        // 换下一个候选
      }
    }
    return undefined
  }

  return {
    pnpmBin() {
      return bin
    },

    pluginDir,

    async install(plan) {
      if (bin === undefined) {
        return {
          ok: false,
          code: null,
          log: "",
          error:
            "本程序未内置 pnpm，无法安装插件。请把 pnpm 放到 vendor/pnpm 后重新打包，或用 CODEARTS2API_PNPM_BIN 指定 pnpm 入口。",
        }
      }
      await mkdir(plan.dir, { recursive: true })
      await writeFile(join(plan.dir, ".npmrc"), PLUGIN_NPMRC, "utf8")

      // 先写一个「壳」package.json：pnpm add 在空目录里也能工作，但显式 private
      // 可以避免 pnpm 把它当待发布包做额外检查。
      const shell = join(plan.dir, "package.json")
      if (!existsSync(shell)) {
        await writeFile(
          shell,
          `${JSON.stringify(
            {
              name: `c2a-plugin-${plan.slug}`,
              private: true,
              version: "0.0.0",
              description: "codearts2api 插件安装壳（实际依赖见 dependencies）",
            },
            null,
            2,
          )}\n`,
          "utf8",
        )
      }

      const args = ["add", plan.spec, "--dir", plan.dir, "--config.node-linker=hoisted"]
      if (plan.registry !== undefined && plan.registry.trim() !== "") {
        args.push(`--registry=${plan.registry.trim()}`)
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        // 非交互才能在服务进程里跑；顺带关掉更新提示与审计，减少噪音输出。
        CI: "1",
        npm_config_update_notifier: "false",
        npm_config_fund: "false",
        npm_config_audit: "false",
      }
      // pnpm 读的是 npm 的代理变量名（`npm_config_proxy`），而用户环境里通常只有
      // `HTTPS_PROXY`。这里统一用「市场生效代理」：设置过就用设置里的，
      // 没设才回退环境变量 —— 否则界面上设了代理、装包却还是直连，最难排查。
      const proxy = (options.currentProxy?.() ?? "").trim()
      if (proxy !== "") {
        env["npm_config_proxy"] = proxy
        env["npm_config_https_proxy"] = proxy
        env["HTTP_PROXY"] = proxy
        env["HTTPS_PROXY"] = proxy
      }
      options.logger?.info?.(`[plugin-market] 安装 ${plan.spec} → ${plan.dir}`)
      return runProcess(process.execPath, [bin, ...args], { cwd: plan.dir, env })
    },

    async uninstall(slug) {
      const dir = pluginDir(slug)
      if (!existsSync(dir)) return { ok: true, trashPath: "", error: "" }
      await mkdir(trashDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, "-")
      const target = join(trashDir, `${slug}-${stamp}`)
      try {
        // 同盘 rename 是原子的，且**不删除**任何文件：符合「删除只进回收站」。
        await rename(dir, target)
        return { ok: true, trashPath: target, error: "" }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        // 文件被占用时 rename 会失败：如实上报，绝不递归删除用户数据。
        return { ok: false, trashPath: "", error: `移入回收站失败：${reason}` }
      }
    },

    async linkHostPackages(slug, manifest) {
      const targetModules = join(pluginDir(slug), "node_modules")
      if (!existsSync(targetModules)) return []
      // cordis 一定补：插件的客户端/SDK 运行时都要它，且必须与宿主同实例。
      const wanted = new Set<string>(["@deepseek-ai/cordis"])
      for (const name of manifest?.deps ?? []) {
        if (isHostSharedPackage(name)) wanted.add(name)
      }

      const linked: string[] = []
      for (const name of wanted) {
        const source = join(rootDir, "node_modules", name)
        if (!existsSync(source)) continue
        const dest = join(targetModules, name)
        if (existsSync(dest)) continue
        try {
          await mkdir(join(dest, ".."), { recursive: true })
          // Windows 上 junction 不需要管理员权限；其它平台退化为目录符号链接。
          await symlink(source, dest, process.platform === "win32" ? "junction" : "dir")
          linked.push(name)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          options.logger?.warn?.(`[plugin-market] 补链 ${name} 失败（插件可能装不上）：${reason}`)
        }
      }
      if (linked.length > 0) {
        options.logger?.info?.(`[plugin-market] 已为 ${slug} 补链宿主包：${linked.join(", ")}`)
      }
      return linked
    },

    readPluginManifest(slug, name) {
      return readManifest(slug, name)
    },
  }
}
