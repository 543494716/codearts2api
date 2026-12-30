/**
 * Capy realtime WebSocket 客户端（wss://realtime-production.cloud.capy.ai/realtime）。
 *
 * 为什么需要：公开 REST/SSE API 只在**整轮生成完**后才给出 assistant 消息帧；
 * 桌面端走 realtime 网关，能实时拿到 LLM delta（含 `message_user` 的流式 JSON 参数、
 * reasoning-delta 与原生 tool-call）。参考 capy2api `internal/realtime`：
 * - 连上后发送 `{"type":"auth","token":<session JWT>}`；
 * - `{"type":"subscribe","scopes":["jam:<jamId>"]}` 订阅线程；
 * - 服务端推 `{"type":"delta","jamId":"...","delta":{...}}`，delta.type 含
 *   `llm-event`（event.type: text-delta / reasoning-delta / tool-input-start/delta / tool-call）、
 *   `run-end`、`turn-end` 等。
 *
 * 每个账号复用一个 Hub（懒拨号 + 30s ping 保活），多个 jam 订阅共享同一连接；
 * 失败不致命：调用方同时保留公开 SSE / 轮询作为权威路径。
 */
import { openProxyTunnel, type ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"
import { MiniWebSocket } from "./tunnel.ts"

export interface RealtimeEvent {
  type: string
  id: string
  name: string
  text: string
  input: any
}

export interface RealtimeDelta {
  jamId: string
  type: string
  event: RealtimeEvent
  outcome: string
  eventId: string
  status: string
}

function strField(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : ""
}

export function parseRealtimeDelta(raw: unknown): RealtimeDelta | null {
  if (raw === null || typeof raw !== "object") return null
  const d = raw as Record<string, any>
  const ev = d["event"] && typeof d["event"] === "object" ? (d["event"] as Record<string, any>) : {}
  let input: any = ev["input"]
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        input = JSON.parse(trimmed)
      } catch {
        /* 保留原始字符串 */
      }
    }
  }
  return {
    jamId: strField(d["jamId"]),
    type: strField(d["type"]),
    event: {
      type: strField(ev["type"]),
      id: strField(ev["id"]),
      name: strField(ev["name"]),
      text: strField(ev["text"]),
      input,
    },
    outcome: strField(d["outcome"]),
    eventId: strField(d["eventId"]),
    status: strField(d["status"]),
  }
}

/* ---------------------------------------------------------- FinalTextTracker */

interface CallState {
  id: string
  raw: string
  state: string
  stateDone: boolean
  hasFull: boolean
  fullText: string
  complete: boolean
}

/**
 * 把 realtime `llm-event` delta 还原成最终答案文本（port 自 capy2api tracker.go）。
 *
 * 答案可能来自两条通道：直接 text-delta 正文（部分模型先发正文再用 message_user 重发），
 * 或 `message_user` 工具参数 `{"state":"final","text":"..."}` 的流式 JSON 片段。
 * 只返回「同一逻辑答案流」尚未见过的后缀，因此两条通道重放同一文本不会重复下发；
 * 一旦看到终态 message_user，它成为权威通道，之前已下发的正文按前缀对齐。
 */
export class FinalTextTracker {
  private readonly calls = new Map<string, CallState>()
  private chosenId = ""
  private proseText = ""
  private muText = ""
  private muChosen = false
  private emitted = ""

  private call(id: string): CallState {
    let st = this.calls.get(id)
    if (st === undefined) {
      st = { id, raw: "", state: "", stateDone: false, hasFull: false, fullText: "", complete: false }
      this.calls.set(id, st)
    }
    return st
  }

  /** 消费一个 delta，返回新可用的答案后缀（可能为空串）。 */
  apply(d: RealtimeDelta): string {
    if (d.type !== "llm-event") return ""
    const ev = d.event
    switch (ev.type) {
      case "text-delta":
        if (ev.text === "" || this.muChosen) return ""
        this.proseText += ev.text
        this.emitted = this.proseText
        return ev.text
      case "tool-input-start":
        if (ev.name === "message_user") this.call(ev.id)
        return ""
      case "tool-input-delta": {
        if (ev.name !== "message_user") return ""
        const st = this.call(ev.id)
        st.raw += ev.text
        return this.advanceCall(st)
      }
      case "tool-call": {
        if (ev.name !== "message_user") return ""
        const st = this.call(ev.id)
        const input = ev.input
        if (input !== null && typeof input === "object" && !Array.isArray(input)) {
          const rec = input as Record<string, any>
          st.state = typeof rec["state"] === "string" ? rec["state"] : ""
          st.stateDone = true
          st.fullText = typeof rec["text"] === "string" ? rec["text"] : ""
          st.hasFull = true
        } else if (typeof input === "string") {
          try {
            const rec = JSON.parse(input) as Record<string, any>
            st.state = typeof rec?.["state"] === "string" ? rec["state"] : ""
            st.stateDone = true
            st.fullText = typeof rec?.["text"] === "string" ? rec["text"] : ""
            st.hasFull = true
          } catch {
            /* 非法 JSON：留给 raw 前缀解析 */
          }
        }
        st.complete = true
        return this.advanceCall(st)
      }
      default:
        return ""
    }
  }

  /** 已交付给客户端的文本（用于与权威路径对齐）。 */
  delivered(): string {
    return this.emitted
  }

  /** 当前已解析出的完整答案候选（不含未收齐的 JSON 串）。 */
  bestText(): string {
    if (this.muChosen) return this.muText
    return this.proseText
  }

  /** 已看到终态 message_user（state=final / needs_you）。 */
  sawFinalMessage(): boolean {
    for (const st of this.calls.values()) {
      if (st.stateDone && (st.state === "final" || st.state === "needs_you")) return true
    }
    return false
  }

  private advance(): string {
    const candidate = this.muChosen ? this.muText : this.proseText
    if (candidate === "" || candidate.length <= this.emitted.length) return ""
    if (!candidate.startsWith(this.emitted)) return ""
    const chunk = candidate.slice(this.emitted.length)
    this.emitted = candidate
    return chunk
  }

  private advanceCall(st: CallState): string {
    let state = st.state
    if (!st.stateDone) {
      const parsed = fieldStringPrefix(st.raw, "state")
      if (!parsed.closed) return ""
      state = parsed.value
      st.state = state
      st.stateDone = true
    }
    if (state !== "final" && state !== "needs_you") return ""
    if (this.chosenId === "") this.chosenId = st.id
    if (this.chosenId !== st.id) return ""
    let text = st.fullText
    if (!st.hasFull) {
      const parsed = fieldStringPrefix(st.raw, "text")
      text = parsed.value
    }
    if (text.length < this.muText.length || !text.startsWith(this.muText)) return ""
    this.muText = text
    this.muChosen = true
    return this.advance()
  }
}

/** 在（可能不完整的）JSON 对象里找顶层 `"key":"value"` 并解码当前可用的字符串前缀。 */
function fieldStringPrefix(raw: string, key: string): { value: string; closed: boolean } {
  const needle = `"${key}"`
  let from = 0
  for (;;) {
    const idx = raw.indexOf(needle, from)
    if (idx < 0) return { value: "", closed: false }
    let pos = idx + needle.length
    while (pos < raw.length && /\s/.test(raw[pos]!)) pos++
    if (pos >= raw.length || raw[pos] !== ":") {
      from = idx + needle.length
      continue
    }
    pos++
    while (pos < raw.length && /\s/.test(raw[pos]!)) pos++
    if (pos >= raw.length || raw[pos] !== '"') return { value: "", closed: false }
    return decodeJsonStringPrefix(raw, pos)
  }
}

function decodeJsonStringPrefix(raw: string, start: number): { value: string; closed: boolean } {
  let out = ""
  for (let i = start + 1; i < raw.length;) {
    const ch = raw[i]!
    if (ch === '"') return { value: out, closed: true }
    if (ch !== "\\") {
      out += ch
      i++
      continue
    }
    if (i + 1 >= raw.length) return { value: out, closed: false }
    const esc = raw[i + 1]!
    switch (esc) {
      case '"':
      case "\\":
      case "/":
        out += esc
        i += 2
        break
      case "b":
        out += "\b"
        i += 2
        break
      case "f":
        out += "\f"
        i += 2
        break
      case "n":
        out += "\n"
        i += 2
        break
      case "r":
        out += "\r"
        i += 2
        break
      case "t":
        out += "\t"
        i += 2
        break
      case "u": {
        if (i + 6 > raw.length) return { value: out, closed: false }
        const code = parseInt(raw.slice(i + 2, i + 6), 16)
        if (!Number.isFinite(code)) return { value: out, closed: false }
        i += 6
        // 代理对：等待另一半出现，调用方下次用更长的 raw 重算前缀。
        if (code >= 0xd800 && code <= 0xdbff) {
          if (i + 6 > raw.length) return { value: out, closed: false }
          if (raw[i] === "\\" && raw[i + 1] === "u") {
            const low = parseInt(raw.slice(i + 2, i + 6), 16)
            if (!Number.isFinite(low)) return { value: out, closed: false }
            out += String.fromCharCode(code, low)
            i += 6
          } else {
            out += "\ufffd"
          }
        } else {
          out += String.fromCharCode(code)
        }
        break
      }
      default:
        return { value: out, closed: false }
    }
  }
  return { value: out, closed: false }
}

/* ---------------------------------------------------------- 订阅与 Hub */

export class RealtimeSubscription {
  private readonly queue: RealtimeDelta[] = []
  private wake: (() => void) | null = null
  private ended = false

  constructor(
    readonly jamId: string,
    private readonly onCancel: () => void,
  ) {}

  get lost(): boolean {
    return this.ended
  }

  push(delta: RealtimeDelta): void {
    if (this.ended) return
    if (this.queue.length >= 512) {
      this.fail()
      return
    }
    this.queue.push(delta)
    this.wake?.()
  }

  fail(): void {
    if (this.ended) return
    this.ended = true
    this.wake?.()
  }

  async *deltas(): AsyncGenerator<RealtimeDelta> {
    for (;;) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!
        continue
      }
      if (this.ended) return
      await new Promise<void>((resolvePromise) => {
        this.wake = resolvePromise
      })
      this.wake = null
    }
  }

  cancel(): void {
    if (this.ended) return
    this.ended = true
    this.wake?.()
    this.onCancel()
  }
}

export interface RealtimeHubOptions {
  url: string
  /** 每次（重）拨号时取一把新的 Clerk session JWT。 */
  token: () => Promise<string>
  proxy?: ParsedProxyUrl
  log?: (line: string) => void
  /** 订阅后等待 subscribed ack 的最长时间；0 表示不等待。默认 1500ms。 */
  subscribeWaitMs?: number
  /** 未订阅清理延迟（毫秒），默认 5 分钟。 */
  unsubscribeDelayMs?: number
  /** ping 保活间隔（毫秒），0 关闭；默认 30s。 */
  keepaliveIntervalMs?: number
}

const DEFAULT_SUBSCRIBE_WAIT_MS = 1_500
const DEFAULT_UNSUBSCRIBE_DELAY_MS = 5 * 60_000
const DEFAULT_KEEPALIVE_INTERVAL_MS = 30_000
const DIAL_TIMEOUT_MS = 10_000
const MAX_SUBS_PER_JAM = 32
const MAX_SUBS_TOTAL = 1024

/** 每个账号复用的 realtime Hub：懒拨号、共享连接、按 jam 分发 delta。 */
export class RealtimeHub {
  private conn: MiniWebSocket | null = null
  private dialing: Promise<MiniWebSocket> | null = null
  private readonly subscribed = new Set<string>()
  private readonly subs = new Map<string, Set<RealtimeSubscription>>()
  private readonly acks = new Map<string, Array<() => void>>()
  private readonly unsubTimers = new Map<string, NodeJS.Timeout>()
  private pingTimer: NodeJS.Timeout | undefined
  private closed = false

  constructor(private readonly options: RealtimeHubOptions) {}

  get connected(): boolean {
    return this.conn !== null && !this.conn.isClosed
  }

  private log(line: string): void {
    try {
      this.options.log?.(line)
    } catch {
      /* 忽略日志失败 */
    }
  }

  private totalSubs(): number {
    let n = 0
    for (const set of this.subs.values()) n += set.size
    return n
  }

  private sendJson(payload: unknown): boolean {
    const conn = this.conn
    if (conn === null || conn.isClosed) return false
    try {
      conn.sendText(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  private async ensureConn(): Promise<MiniWebSocket> {
    if (this.closed) throw new Error("realtime hub closed")
    if (this.conn !== null && !this.conn.isClosed) return this.conn
    if (this.dialing !== null) return this.dialing
    const task = (async () => {
      const token = await this.options.token()
      const handlers = {
        onText: (raw: string) => this.onMessage(raw),
        onBinary: () => undefined,
        onClose: (error?: Error) => {
          if (this.conn === conn) {
            this.conn = null
            this.log(`[capy] realtime 连接断开：${error?.message || "closed"}`)
          }
          this.onConnLost()
        },
      }
      // 延迟引用 conn 变量：connect 回调在赋值前不会触发 onClose 之外的访问。
      let conn: MiniWebSocket
      const target = new URL(this.options.url)
      const secure = target.protocol === "wss:"
      const proxy = this.options.proxy
      if (proxy !== undefined) {
        const host = target.hostname.replace(/^\[|\]$/g, "")
        const port = target.port === "" ? (secure ? 443 : 80) : Number(target.port)
        const hostHeader = target.port === "" ? target.hostname : `${target.hostname}:${target.port}`
        const socket = await openProxyTunnel(proxy, host, port, secure, { connectTimeoutMs: DIAL_TIMEOUT_MS })
        conn = await MiniWebSocket.connectOverSocket(
          socket,
          hostHeader,
          `${target.pathname}${target.search}`,
          {},
          DIAL_TIMEOUT_MS,
          handlers,
        )
      } else {
        conn = await MiniWebSocket.connect(this.options.url, {}, DIAL_TIMEOUT_MS, handlers)
      }
      this.conn = conn
      this.subscribed.clear()
      conn.sendText(JSON.stringify({ type: "auth", token }))
      const interval = this.options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS
      if (interval > 0) {
        this.pingTimer = setInterval(() => {
          const current = this.conn
          if (current === null || current.isClosed) return
          try {
            current.sendPing()
          } catch {
            /* 忽略 */
          }
        }, interval)
        this.pingTimer.unref?.()
      }
      return conn
    })()
    this.dialing = task
    try {
      return await task
    } finally {
      this.dialing = null
    }
  }

  private onConnLost(): void {
    this.subscribed.clear()
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
    for (const timer of this.unsubTimers.values()) clearTimeout(timer)
    this.unsubTimers.clear()
    // 监听者停止接收（本轮回退公开 SSE / 轮询），下一次 subscribe 会重新拨号。
    for (const set of this.subs.values()) {
      for (const sub of set) sub.fail()
    }
    for (const waiters of this.acks.values()) {
      for (const resolvePromise of waiters) resolvePromise()
    }
    this.acks.clear()
  }

  private markSubscribed(jamId: string): void {
    this.subscribed.add(jamId)
    const waiters = this.acks.get(jamId)
    if (waiters !== undefined) {
      this.acks.delete(jamId)
      for (const resolvePromise of waiters) resolvePromise()
    }
  }

  private onMessage(raw: string): void {
    let msg: Record<string, any>
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    const type = typeof msg?.["type"] === "string" ? msg["type"] : ""
    if (type === "subscribed") {
      const scopes = Array.isArray(msg["scopes"]) ? (msg["scopes"] as unknown[]) : []
      for (const scope of scopes) {
        const value = typeof scope === "string" ? scope : ""
        if (value.startsWith("jam:") && value.length > 4) this.markSubscribed(value.slice(4))
      }
      return
    }
    if (type !== "delta") return
    const jamId = typeof msg["jamId"] === "string" ? msg["jamId"] : ""
    if (jamId === "") return
    const rawDelta = msg["delta"]
    if (rawDelta === null || typeof rawDelta !== "object") return
    const delta = parseRealtimeDelta({ ...(rawDelta as Record<string, any>), jamId })
    if (delta === null) return
    delta.jamId = jamId
    // 收到该 jam 的 delta 也说明订阅已生效。
    if (!this.subscribed.has(jamId)) this.markSubscribed(jamId)
    const set = this.subs.get(jamId)
    if (set !== undefined) {
      for (const sub of set) sub.push(delta)
    }
  }

  private waitAck(jamId: string, timeoutMs: number): Promise<void> {
    if (timeoutMs <= 0 || this.subscribed.has(jamId)) return Promise.resolve()
    return new Promise<void>((resolvePromise) => {
      const list = this.acks.get(jamId) ?? []
      list.push(resolvePromise)
      this.acks.set(jamId, list)
      const timer = setTimeout(() => {
        const waiters = this.acks.get(jamId)
        if (waiters !== undefined) {
          const index = waiters.indexOf(resolvePromise)
          if (index >= 0) waiters.splice(index, 1)
          if (waiters.length === 0) this.acks.delete(jamId)
        }
        resolvePromise()
      }, timeoutMs)
      timer.unref?.()
    })
  }

  /** 订阅一个 jam 的 delta 流（等待 subscribed ack 最多 subscribeWaitMs，避免丢首帧）。 */
  async subscribe(jamId: string): Promise<RealtimeSubscription> {
    if (jamId === "") throw new Error("realtime: empty jam id")
    let lastError: Error | null = null
    for (let attempt = 0; attempt < 3; attempt++) {
      const conn = await this.ensureConn()
      if (this.closed || this.conn !== conn) {
        lastError = new Error("realtime: connection changed")
        continue
      }
      const existing = this.subs.get(jamId)
      if ((existing?.size ?? 0) >= MAX_SUBS_PER_JAM || this.totalSubs() >= MAX_SUBS_TOTAL) {
        throw new Error("realtime: subscription limit reached")
      }
      const timer = this.unsubTimers.get(jamId)
      if (timer !== undefined) {
        clearTimeout(timer)
        this.unsubTimers.delete(jamId)
      }
      const sub = new RealtimeSubscription(jamId, () => this.unsubscribe(sub, jamId))
      const set = existing ?? new Set<RealtimeSubscription>()
      set.add(sub)
      this.subs.set(jamId, set)
      if (this.subscribed.has(jamId)) return sub

      const wrote = this.sendJson({ type: "subscribe", scopes: [`jam:${jamId}`] })
      if (!wrote) {
        set.delete(sub)
        if (set.size === 0) this.subs.delete(jamId)
        sub.fail()
        if (this.conn === conn) {
          this.conn = null
          try {
            conn.close()
          } catch {
            /* 已断开 */
          }
        }
        lastError = new Error("realtime: subscribe write failed")
        continue
      }
      // 新分配的 jam 首次订阅可能 upstream 还没建好：1.3s 后未收到 ack 再补发一次。
      const retryTimer = setTimeout(() => {
        if (this.closed || this.conn !== conn || this.subscribed.has(jamId)) return
        this.sendJson({ type: "subscribe", scopes: [`jam:${jamId}`] })
      }, 1_300)
      retryTimer.unref?.()
      try {
        await this.waitAck(jamId, this.options.subscribeWaitMs ?? DEFAULT_SUBSCRIBE_WAIT_MS)
      } finally {
        clearTimeout(retryTimer)
      }
      if (sub.lost && !this.subscribed.has(jamId)) {
        lastError = new Error("realtime: subscription lost")
        continue
      }
      return sub
    }
    throw lastError ?? new Error("realtime: subscribe failed")
  }

  private unsubscribe(sub: RealtimeSubscription, jamId: string): void {
    const set = this.subs.get(jamId)
    if (set !== undefined) {
      set.delete(sub)
      if (set.size === 0) this.subs.delete(jamId)
    }
    if ((this.subs.get(jamId)?.size ?? 0) === 0 && this.subscribed.has(jamId) && this.conn !== null && !this.closed) {
      const delay = this.options.unsubscribeDelayMs ?? DEFAULT_UNSUBSCRIBE_DELAY_MS
      if (delay <= 0) {
        this.sendUnsubscribe(jamId)
        return
      }
      const timer = setTimeout(() => {
        this.unsubTimers.delete(jamId)
        if (
          (this.subs.get(jamId)?.size ?? 0) === 0 &&
          this.subscribed.has(jamId) &&
          this.conn !== null &&
          !this.closed
        ) {
          this.sendUnsubscribe(jamId)
        }
      }, delay)
      timer.unref?.()
      this.unsubTimers.set(jamId, timer)
    }
  }

  private sendUnsubscribe(jamId: string): void {
    this.subscribed.delete(jamId)
    this.sendJson({ type: "unsubscribe", scopes: [`jam:${jamId}`] })
  }

  /** 主动 ping 一次（保活循环或维护任务用）。 */
  ping(): void {
    const conn = this.conn
    if (conn === null || conn.isClosed) return
    try {
      conn.sendPing()
    } catch {
      /* 忽略 */
    }
  }

  close(): void {
    this.closed = true
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
    for (const timer of this.unsubTimers.values()) clearTimeout(timer)
    this.unsubTimers.clear()
    for (const set of this.subs.values()) {
      for (const sub of set) sub.fail()
    }
    this.subs.clear()
    this.subscribed.clear()
    for (const waiters of this.acks.values()) {
      for (const resolvePromise of waiters) resolvePromise()
    }
    this.acks.clear()
    const conn = this.conn
    this.conn = null
    if (conn !== null) conn.close()
  }
}
