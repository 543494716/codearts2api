/**
 * 浏览器端「模块装载器」：宿主与所有插件 bundle 共享同一套 externals。
 *
 * 上游与插件的浏览器产物都是 CJS 形态，被包成
 * `window.__ModuleLoader__.load({ id, factory })`，`factory(require)` 拿到的
 * `require` 由**宿主**提供。所以这里必须集中定义「哪些模块可以 require」：
 *
 * - 不一致的 `persist` 会让 `React` 出现两份实例，hooks 直接报
 *   `Invalid hook call`（症状对排查者极不友好）；
 * - 一个 `require` 实现散落在多个文件里，加一个模块就得改多处，迟早漏。
 *
 * ## 为什么 `main.tsx` 只做「登记」，解析放在这里
 *
 * `main.tsx` 在首屏渲染前执行，不能有重依赖；它只把 `load()` 收到的行放进
 * 注册表，真正调用 `factory` 的时机由各消费者决定（上游 jet-hub 在登录后、
 * 插件在打开面板时）。同时继续写 `__JET_HUB_ROW__`，保证现有渠道页零改动。
 */
import * as React from "react"
import { createPortal } from "react-dom"

/** 上游 UI 原子库的名字（插件也可能用它）。 */
export const UI_PRIMITIVES = "@deepseek-ai/dsh-client-ui-primitives"

export interface ModuleRow {
  id: string
  factory: (require: (name: string) => unknown) => unknown
}

/** 已登记的模块行。键是 bundle 自报的 `id`。 */
const registry = new Map<string, ModuleRow>()
/** 已执行过的 factory（同一 bundle 只 apply 一次）。 */
const instantiated = new Map<string, unknown>()

/** `main.tsx` 的垫片调用这里登记一行（并保留 `__JET_HUB_ROW__` 兼容）。 */
export function registerModule(row: ModuleRow): void {
  if (row === null || typeof row !== "object") return
  const id = typeof row.id === "string" && row.id !== "" ? row.id : `anonymous-${registry.size}`
  registry.set(id, { id, factory: row.factory })
}

export function hasModule(id: string): boolean {
  return registry.has(id)
}

/** 供诊断：当前登记了哪些 bundle。 */
export function moduleIds(): string[] {
  return [...registry.keys()]
}

/**
 * 执行（并缓存）某个 bundle 的 factory，返回它导出的东西。
 *
 * 未知 external 一律抛出**带模块名**的可读错误 —— 面板上会直接显示
 * 「本宿主不提供模块 X」，而不是白屏或一句 `undefined is not a function`。
 */
export function instantiateModule(id: string): unknown {
  const cached = instantiated.get(id)
  if (cached !== undefined) return cached
  const row = registry.get(id)
  if (row === undefined) {
    throw new Error(`模块 ${id} 尚未登记（对应脚本未加载或加载失败）`)
  }
  const exports = row.factory(hostRequire)
  instantiated.set(id, exports)
  return exports
}

/* ── 宿主提供的 externals ─────────────────────────────────────────────── */

function IconChevronDownOutlineRegular({ className, size = 14 }: { className?: string; size?: number }) {
  return React.createElement(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 16 16",
      fill: "none",
      "aria-hidden": "true",
      className,
      style: { flex: "0 0 auto" },
    },
    React.createElement("path", {
      d: "M4 6l4 4 4-4",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
  )
}

/**
 * 上游 `Menu` 的最小替身。
 *
 * props 面覆盖上游实际用到的部分（open/anchor/items/selectedId/onSelect/
 * onClose/align/side/portal）。`portal` 时用 fixed 定位并跟随滚动，避免被
 * 表格的 `overflow: hidden` 裁掉。
 */
export function Menu({
  open,
  anchor,
  items = [],
  selectedId,
  onSelect,
  onClose,
  align = "start",
  side = "bottom",
  portal = false,
  className,
}: any) {
  const rootRef = React.useRef<HTMLSpanElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = React.useState<{ left: number; top: number } | null>(null)

  React.useLayoutEffect(() => {
    if (!open || !portal) {
      setPosition(null)
      return
    }
    const place = () => {
      const rect = rootRef.current?.getBoundingClientRect()
      if (!rect) return
      const margin = 12
      const width = listRef.current?.offsetWidth ?? 0
      const height = listRef.current?.offsetHeight ?? 0
      const left = align === "end" ? rect.right - width : rect.left
      const top = side === "top" ? rect.top - height - 4 : rect.bottom + 4
      setPosition({
        left: Math.min(Math.max(left, margin), Math.max(margin, window.innerWidth - width - margin)),
        top: Math.min(Math.max(top, margin), Math.max(margin, window.innerHeight - height - margin)),
      })
    }
    place()
    window.addEventListener("scroll", place, true)
    window.addEventListener("resize", place)
    return () => {
      window.removeEventListener("scroll", place, true)
      window.removeEventListener("resize", place)
    }
  }, [open, portal, align, side])

  React.useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (rootRef.current?.contains(target)) return
      if (listRef.current?.contains(target)) return
      onClose?.()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose?.()
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open, onClose])

  const listStyle: React.CSSProperties = {
    minWidth: 140,
    padding: 4,
    margin: 0,
    borderRadius: 8,
    border: "1px solid var(--c2a-border, rgba(0,0,0,.12))",
    background: "var(--c2a-surface, #fff)",
    boxShadow: "0 8px 24px rgba(0,0,0,.16)",
    zIndex: 2147483000,
    ...(portal
      ? { position: "fixed", ...(position ?? { left: 0, top: 0, visibility: "hidden" }) }
      : {
          position: "absolute",
          top: side === "top" ? undefined : "calc(100% + 4px)",
          bottom: side === "top" ? "calc(100% + 4px)" : undefined,
          [align === "end" ? "right" : "left"]: 0,
        }),
  }

  const list = open
    ? React.createElement(
        "div",
        {
          ref: listRef,
          role: "menu",
          className,
          style: listStyle,
          onClick: (e: React.MouseEvent) => e.stopPropagation(),
        },
        items.map((item: any) =>
          React.createElement(
            "button",
            {
              key: item.id,
              type: "button",
              role: "menuitem",
              disabled: item.disabled,
              onClick: () => {
                if (item.disabled) return
                onSelect?.(item.id)
              },
              style: {
                display: "flex",
                alignItems: "center",
                gap: 8,
                width: "100%",
                padding: "6px 10px",
                border: 0,
                borderRadius: 6,
                background: item.id === selectedId ? "var(--c2a-hover, rgba(0,0,0,.06))" : "transparent",
                color: "inherit",
                font: "inherit",
                textAlign: "left",
                cursor: item.disabled ? "not-allowed" : "pointer",
              },
            },
            React.createElement("span", { style: { flex: 1 } }, item.label),
            item.id === selectedId ? React.createElement("span", { "aria-hidden": "true" }, "✓") : null,
          ),
        ),
      )
    : null

  return React.createElement(
    "span",
    { ref: rootRef, style: { position: "relative", display: "inline-flex" } },
    anchor,
    portal && list ? createPortal(list, document.body) : list,
  )
}

/**
 * `react/jsx-runtime` 桩：**签名与 React.createElement 不同**。
 *
 * 自动 JSX 运行时是 `jsx(type, props, key)` / `jsxs(type, props, key)`，第三参数
 * 是 key；而 `React.createElement(type, props, ...children)` 的第三参数是
 * children。旧桩直接把 `createElement` 塞进来，于是插件写成
 * `jsx("input", { ... }, baseUrl)` 时，key 被当成 children 传给 void 元素
 * `<input>` —— React 报错 #137（void 元素不能有 children），整个面板崩掉。
 */
function jsxRuntime(type: any, props: any, key?: any): React.ReactElement {
  const config: Record<string, any> = props === null || props === undefined ? {} : { ...props }
  if (key !== undefined) config.key = key
  return React.createElement(type, config)
}

/* ── 上游 UI 原子库（`@deepseek-ai/dsh-client-ui-primitives`）的最小替身 ── */

function Button({ variant: _variant, size: _size, type = "button", ...rest }: any) {
  return React.createElement("button", { type, ...rest })
}

function Tag({ tone: _tone, ...rest }: any) {
  return React.createElement("span", rest)
}

function Input(props: any) {
  return React.createElement("input", props)
}

function Checkbox({ checked, disabled, onChange, label, className, ...rest }: any) {
  return React.createElement(
    "label",
    { className },
    React.createElement("input", {
      ...rest,
      type: "checkbox",
      checked: Boolean(checked),
      disabled: Boolean(disabled),
      onChange: (event: any) => onChange?.(event.target.checked),
    }),
    label !== undefined ? React.createElement("span", null, label) : null,
  )
}

function Switch({ checked, disabled, onChange, label, className, ...rest }: any) {
  return React.createElement("button", {
    ...rest,
    type: "button",
    role: "switch",
    "aria-checked": Boolean(checked),
    "aria-label": typeof label === "string" ? label : undefined,
    className,
    disabled: Boolean(disabled),
    onClick: () => onChange?.(!checked),
  })
}

function SegmentedTabs({ items, value, onChange, className, label }: any) {
  return React.createElement(
    "div",
    { className, role: "tablist", "aria-label": label },
    (Array.isArray(items) ? items : []).map((item: any) =>
      React.createElement(
        "button",
        {
          key: item?.value ?? item?.id ?? item?.label,
          type: "button",
          role: "tab",
          "aria-selected": item?.value === value,
          onClick: () => onChange?.(item?.value),
        },
        item?.label,
      ),
    ),
  )
}

function StateDot({ state }: any) {
  return React.createElement("span", { className: "c2a-state-dot", "data-state": state, "aria-hidden": "true" })
}

/** 宿主能提供给 bundle 的全部模块。新增能力只改这一张表。 */
const EXTERNALS: Record<string, unknown> = {
  react: React,
  "react/jsx-runtime": { jsx: jsxRuntime, jsxs: jsxRuntime, Fragment: React.Fragment },
  "react-dom": { createPortal },
  "react-dom/client": {},
  [UI_PRIMITIVES]: {
    Menu,
    IconChevronDownOutlineRegular,
    Button,
    Tag,
    Input,
    Checkbox,
    Switch,
    SegmentedTabs,
    StateDot,
  },
}

/**
 * 交给 bundle 的 `require`。
 *
 * 未知模块抛错（而不是返回 `undefined`）：让「缺哪个模块」一眼可见。
 * `__esModule` / `default` 两个常见探测保持透明，否则 CJS bundle 会走错分支。
 */
export function hostRequire(name: string): unknown {
  const found = EXTERNALS[name]
  if (found !== undefined) return found
  throw new Error(`本宿主不提供模块 ${name}（插件依赖了未内置的前端库）`)
}

/** 按 URL 加载脚本，全局只注入一次（失败也缓存，避免并发重复插标签）。 */
const scriptPromises = new Map<string, Promise<void>>()

export function loadScriptOnce(url: string): Promise<void> {
  const cached = scriptPromises.get(url)
  if (cached !== undefined) return cached
  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = url
    script.async = false
    script.onload = () => resolve()
    script.onerror = () => reject(new Error(`脚本加载失败：${url}`))
    document.head.appendChild(script)
  })
  scriptPromises.set(url, promise)
  return promise
}
