/**
 * 插件 Web 面板装载。
 *
 * 插件 bundle 与上游 jet-hub 是**同一种东西**：`__ModuleLoader__.load({id, factory})`
 * 的 CJS 包，`factory(require)` 的 externals 由宿主提供。所以这里复用
 * `./module-loader` 的注册表与 `hostRequire`，不另造一套。
 *
 * ## 为什么先「下载后再看注册表」而不是直接执行
 *
 * `instantiateModule` 要求 bundle 已经登记。因此顺序固定为
 * `loadScriptOnce(addr)` → 轮询注册表新增的 id → 执行。用「执行前后 id 差集」
 * 而不是让插件在 `package.json` 里声明 bundle id，是因为官方插件并不声明
 * 浏览器侧的模块 id，硬要求它填会直接排除掉所有现成插件。
 *
 * ## 桩 ctx 的取舍
 *
 * 面板只能拿本宿主真有的能力：`connection.rpc`（走宿主 RPC）、`slots`（收集
 * 组件）、`effect` / `inject`（生命周期）、`sidebarRight` / `sidebarRightTabs`
 * （只为让插件走过「右侧栏装好了没」的判断，见下）。**不提供**
 * `modelDirectories` 等会话级服务 —— 访问到它们会抛出带名字的错误，面板上直接
 * 显示「本宿主不提供 ctx.xxx」，而不是白屏。
 *
 * ## 为什么要假装有「右侧栏」
 *
 * 有些插件把界面分成两档：**完整面板**注册在会话右侧栏的槽位上，设置页里只放
 * 一个精简版（状态 + 两个按钮 + 一段说明）。它的 `apply()` 形如
 *
 * ```js
 * ctx.inject(['sidebarRight', 'sidebarRightTabs'], (scope) => {
 *   const tabs = scope.get('sidebarRightTabs')
 *   if (!tabs) return          // ← 没有右侧栏就整段跳过
 *   tabs.register({ ... }); slots.register({ name: 'sidebar.right.pane.tab' }, FullPanel)
 * })
 * ctx.slots.register({ name: 'settings.section' }, SettingsOnly)
 * ```
 *
 * 于是不提供这两个服务时，抽屉里永远只有**精简版** —— 用户看到的是「一段说明
 * 文字 + 一个开关」，而不是插件真正的面板（`dsh-checkin-all` 就是这种）。
 * 抽屉本身是给「看面板」用的，所以这里把右侧栏登记表做成空壳：`register` 收下
 * 参数、不渲染任何 tab（/admin 没有对话页的侧栏），只为让那段代码跑完。
 */
import * as React from "react"

import { hostRpcCall } from "./rpc"
import { instantiateModule, loadScriptOnce, moduleIds } from "./module-loader"

/** 从 bundle 里捞出来的可渲染内容。 */
export interface LoadedPanel {
  component: React.ComponentType<any>
  /** 命中的 slot 名（`main` / `settings.section` / `panel` …），用于诊断。 */
  slot: string
  /**
   * 宿主要传给组件的 props。DSH 的 slots 契约是 `options.inject?.()` 在渲染时
   * 产出 props（`t` / `ctx` / `settingsScope` …），插件组件直接解构它们。旧桩
   * 只保留 component、不传 props，于是 `dsh-codearts` 报 `t is not a function`、
   * `dsh-get-it-for-free` 报 `props.t is not a function`。这里在收集阶段就把
   * inject 结果取出来，渲染时展开即可。
   */
  props: Record<string, any>
}

/**
 * `ctx.locale` 的最小可用桩。
 *
 * 现成插件几乎都在 `apply()` 第一行做 `const t = ctx.locale.bind(ns)`（或直接
 * `ctx.locale.register(...)`）。旧桩没提供 `locale`，于是 `dsh-get-it-for-free`
 * 报 `Cannot read properties of undefined (reading 'bind')`，`dsh-codearts` 则在
 * 外层 try 里被吞掉、后面所有 `slots.register` 都跳过 —— 面板只剩「没有注册
 * 可显示的组件」。这里给出 dict 查询 + 简单插值，足以让界面文案正常显示。
 */
function createLocaleStub() {
  const dictionaries = new Map<string, Record<string, string>>()
  const read = (ns: string) => dictionaries.get(ns) ?? {}
  const translate =
    (ns: string) =>
    (key: string, ...args: unknown[]): string => {
      const raw = read(ns)[key] ?? key
      if (args.length === 0) return raw
      return String(raw).replace(/\{(\d+|[A-Za-z_$][\w$]*)\}/g, (match, token: string) => {
        if (/^\d+$/.test(token)) return String(args[Number(token)] ?? match)
        const first = args[0]
        if (first !== null && typeof first === "object" && token in first) {
          return String((first as Record<string, unknown>)[token] ?? match)
        }
        return match
      })
    }
  return {
    locale: "zh",
    getLocale: () => ({ active: "zh" }),
    getSnapshot: () => ({ active: "zh" }),
    bind: (ns: string) => translate(ns),
    t: (ns: string, key: string, ...args: unknown[]) => translate(ns)(key, ...args),
    register: (ns: string, dict: any) => {
      if (dict !== null && typeof dict === "object") {
        dictionaries.set(ns, { ...read(ns), ...(dict.zh ?? {}), ...(dict.en ?? {}) })
      }
      return () => {}
    },
  }
}

/** 每个面板 URL 首次加载时新登记的模块 id（重复打开面板时脚本不会重新执行）。 */
const panelModuleIds = new Map<string, string[]>()

/**
 * 装载一个插件面板。
 *
 * @param url     `/admin/plugins/client/<slug>`
 * @param pluginName 仅用于错误文案
 */
export async function loadPluginPanel(url: string, pluginName: string): Promise<LoadedPanel> {
  const before = new Set(moduleIds())
  await loadScriptOnce(url)

  let known = panelModuleIds.get(url)
  if (known === undefined) {
    known = moduleIds().filter((id) => !before.has(id))
    panelModuleIds.set(url, known)
  }
  if (known.length === 0) {
    // 脚本执行完却没登记任何模块：要么不是 DSH 插件包，要么它的浏览器产物
    // 不是 ModuleLoader 形态。如实说明「插件能用，只是没有面板」。
    throw new Error(
      `插件 ${pluginName} 的界面脚本没有注册任何模块（可能不是 DSH 插件包，或没有浏览器产物）。` +
        "该插件仍然可以正常工作，只是没有可显示的面板。",
    )
  }

  // 一个 bundle 正常只登记一行；多行时优先挑 id 里带插件名的那个。
  const id =
    known.find((candidate) => candidate.includes(pluginName) || pluginName.includes(candidate)) ??
    known[known.length - 1]

  const exported: any = instantiateModule(id)
  const found = collectSlots(exported, pluginName)
  if (found === null) {
    throw new Error(
      `插件 ${pluginName} 的界面没有注册可显示的组件（apply() 里没有 ctx.slots.register）。` +
        "这类插件通常只在会话/聊天界面里生效。",
    )
  }
  return found
}

/**
 * 用桩 ctx 执行插件的 `apply()`，收集它注册的组件。
 *
 * 顺序与上游一致：`main` 优先（整页），否则 `panel` / `settings.section`，
 * 再否则取第一个注册的组件 —— 宁可显示「某个」组件，也不要把已注册的面板藏起来。
 */
function collectSlots(exported: any, pluginName: string): LoadedPanel | null {
  const registered: { slot: string; component: React.ComponentType<any>; props: Record<string, any> }[] = []
  // 每个插件独立一份，避免 A 插件注册的文案被 B 插件读走。
  const localeStub = createLocaleStub()

  /**
   * 右侧栏登记表的空壳：收下参数、什么都不渲染。
   *
   * 只为了让插件那段 `ctx.inject(['sidebarRight','sidebarRightTabs'], …)` 里的
   * `if (!tabs) return` 不成立 —— 否则它注册在侧栏槽位上的**完整面板**根本不会
   * 被登记，抽屉里只剩设置页的精简版。详见文件头的说明。
   */
  const sidebarRightTabs = {
    register: () => () => {},
    unregister: () => {},
    open: () => {},
    list: () => [],
    get: () => undefined,
  }

  const ctx: any = {
    effect: (body: () => unknown) => {
      // apply 期间的 effect 立即执行并忽略清理函数：面板是只读展示，
      // 卸载由 React 侧的 ErrorBoundary / 抽屉关闭负责。
      body()
      return () => {}
    },
    inject: (deps: any, callback: any) => {
      // 把「请求的服务」摆进 scope，与 cordis 的 inject 回调同形：
      // 插件既可能写 `scope.get('x')`，也可能写 `scope.x` / `scope.effect(...)`，
      // 三种都要能用（`dsh-checkin-all` 就是 `scope.effect(() => tabs.register(...))`）。
      const scope: any = {
        get: (name: string) => (Array.isArray(deps) && deps.includes(name) ? services[name] : undefined),
        effect: ctx.effect,
        on: ctx.on,
      }
      for (const name of Array.isArray(deps) ? deps : []) {
        if (services[name] !== undefined) scope[name] = services[name]
      }
      callback(scope)
      return () => {}
    },
    on: () => () => {},
    emit: () => {},
    get: (name: string) => {
      // 与 cordis 语义一致：取不到的服务返回 undefined，**不抛错**。
      //
      // 第一版在这里抛错，结果把整个面板干掉了：插件的 `apply()` 形如
      // `try { ctx.get('locale') ... /* 注册 slot */ } catch { /* 吞掉 */ }`，
      // 抛错会让它跳过后面所有 `ctx.slots.register`，界面上只剩
      // 「界面没有注册可显示的组件」—— 明明是宿主不给服务，却看起来像插件的错。
      // 插件对可选服务（locale / credentials …）本来就有 undefined 分支。
      return services[name]
    },
    locale: localeStub,
    modelDirectories: {
      directoryFor() {
        throw new Error("本宿主不提供 ctx.modelDirectories（/admin 不渲染会话槽位）")
      },
    },
    slots: {
      inject: (_name: any, callback: any) => {
        callback()
        return () => {}
      },
      register: (options: any, component: any) => {
        if (typeof component === "function" || (component !== null && typeof component === "object")) {
          // DSH 在渲染 slot 时会把 `options.inject?.()` 的返回值摊成组件 props；
          // 这里在收集阶段就取一次，渲染时由 PluginPanel 展开。插件在 inject 里
          // 常会软取可选服务（configForms / credentials …），失败只影响它自己。
          let props: Record<string, any> = {}
          try {
            const injected = typeof options?.inject === "function" ? options.inject() : undefined
            if (injected !== null && typeof injected === "object") props = injected
          } catch {
            // 单个 slot 的 inject 失败不该干掉整个面板。
          }
          // 没显式 inject 的插件（dsh-get-it-for-free）靠宿主给 t：按它声明的
          // locale 命名空间补一份，至少不会让 `props.t(...)` 抛错。
          if (typeof props.t !== "function") {
            const ns = typeof options?.locale === "string" ? options.locale : ""
            props = { ...props, t: localeStub.bind(ns) }
          }
          registered.push({
            slot: typeof options?.name === "string" ? options.name : "unknown",
            component,
            props,
          })
        }
        return () => {}
      },
    },
    connection: {
      rpc: {
        async call(_channel: any, _endpoint: any, request: any, signal: any) {
          return hostRpcCall(request?.method, request?.payload, signal)
        },
      },
    },
  }

  /** `ctx.get(name)` / `inject([...])` 能拿到的服务表（只放真能用的）。 */
  const services: Record<string, any> = {
    connection: ctx.connection,
    slots: ctx.slots,
    locale: localeStub,
    sidebarRight: { openTab: () => {} },
    sidebarRightTabs,
    // 面板里 `ctx.get('notifications')` 之类的可选服务：给个空壳即可，
    // 插件通常只用它弹一句提示（真缺了它会走 undefined 分支，功能不受影响）。
    notifications: { notify: () => {} },
  }

  const apply = typeof exported?.apply === "function" ? exported.apply : exported?.default?.apply
  if (typeof apply !== "function") {
    throw new Error(`插件 ${pluginName} 的界面没有导出 apply(ctx) 方法，无法渲染面板。`)
  }
  apply.call(exported?.default ?? exported, ctx)

  if (registered.length === 0) return null
  /**
   * 优先级：越靠前越「像完整面板」。
   *
   * `sidebar.right.pane.tab` 排在 `settings.section` 之前是刻意的：插件把**真正的
   * 面板**注册在会话右侧栏，设置页里只有一个精简版（`dsh-checkin-all` 的设置页
   * 就是「一段说明 + 一个开关」）。抽屉的用途是看面板，拿精简版等于白开。
   */
  const priority = ["main", "panel", "sidebar.right.pane.tab", "page", "settings.section"]
  for (const name of priority) {
    const hit = registered.find((item) => item.slot === name)
    if (hit !== undefined) return { component: hit.component, slot: hit.slot, props: hit.props }
  }
  const first = registered[0]
  return { component: first.component, slot: first.slot, props: first.props }
}
