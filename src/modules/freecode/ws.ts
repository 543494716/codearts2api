/**
 * freecode 事件流客户端与对话 reducer。
 *
 * - 上游 WebSocket **只收不发**（prompt 提交与取消全走 REST），握手需要自定义
 *   `Cookie` / `Origin` / `User-Agent` 头，因此不能用浏览器风格的全局 WebSocket；
 *   这里实现一份最小 RFC 6455 客户端（直连 node:http(s) upgrade，代理走 `openProxyTunnel`）。
 * - 上层事件是 NDJSON（或单个 JSON 对象），按 `type` 分为 snapshot / ready / status /
 *   messages / delta；reducer 把它们还原成有顺序的消息列表（含流式增量）。
 */
import { createHash, randomBytes } from "node:crypto"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import type { Socket } from "node:net"

import { openProxyTunnel, type ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
const MAX_MESSAGE_BYTES = 4 << 20

export interface FreecodeSocketHandlers {
  onText: (data: string) => void
  onClose: (error?: Error) => void
}

export interface FreecodeSocketOptions {
  /** 额外握手头（Cookie / Origin / User-Agent）。 */
  headers?: Record<string, string>
  /** 握手超时（毫秒），默认 20s。 */
  timeoutMs?: number
  /** 渠道级代理；不传则直连。 */
  proxy?: ParsedProxyUrl
  signal?: AbortSignal
  /** 定时发 ping 的间隔（毫秒），0/不传关闭。 */
  pingIntervalMs?: number
}

function parseTarget(url: string): URL {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    throw new Error(`无效的 freecode 事件地址：${url}`)
  }
  if (target.protocol !== "wss:" && target.protocol !== "ws:") {
    throw new Error(`不支持的 freecode 事件协议：${target.protocol}`)
  }
  return target
}

function truncateText(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}…`
}

/** 最小 RFC 6455 客户端（服务端帧解析、ping/pong、close、分片、掩码）。 */
export class FreecodeSocket {
  private buffer: Buffer = Buffer.alloc(0)
  private fragOpcode = -1
  private fragChunks: Buffer[] = []
  private closed = false
  private pingTimer: NodeJS.Timeout | undefined

  private constructor(
    private readonly socket: Socket,
    private readonly handlers: FreecodeSocketHandlers,
    private readonly pingIntervalMs: number,
  ) {
    socket.on("data", (chunk: Buffer) => this.onData(chunk))
    socket.on("close", () => this.finish())
    socket.on("end", () => this.finish())
    socket.on("error", (error: Error) => this.finish(error))
    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => this.sendPing(), pingIntervalMs)
      this.pingTimer.unref?.()
    }
  }

  get isClosed(): boolean {
    return this.closed
  }

  static connect(
    url: string,
    handlers: FreecodeSocketHandlers,
    options: FreecodeSocketOptions = {},
  ): Promise<FreecodeSocket> {
    const target = parseTarget(url)
    const secure = target.protocol === "wss:"
    const defaultPort = secure ? 443 : 80
    const port = target.port === "" ? defaultPort : Number(target.port)
    const timeoutMs = options.timeoutMs ?? 20_000
    const pingIntervalMs = options.pingIntervalMs ?? 0
    const headers = options.headers ?? {}
    if (options.proxy !== undefined) {
      return FreecodeSocket.connectViaProxy(
        target,
        port,
        secure,
        headers,
        timeoutMs,
        options,
        handlers,
        pingIntervalMs,
      ).catch((error: unknown) => {
        if (options.signal?.aborted === true) throw error
        const message = error instanceof Error ? error.message : String(error)
        // 上游明确拒绝握手（Cookie/鉴权/协议错误）不重试直连；仅网络/隧道失败回退直连。
        if (message.includes("请求已取消") || message.includes("握手被拒") || message.includes("握手校验失败")) {
          throw error
        }
        return FreecodeSocket.connect(url, handlers, { ...options, proxy: undefined })
      })
    }
    return new Promise<FreecodeSocket>((resolvePromise, rejectPromise) => {
      if (options.signal?.aborted === true) {
        rejectPromise(new Error("请求已取消"))
        return
      }
      const key = randomBytes(16).toString("base64")
      const requestFn = secure ? httpsRequest : httpRequest
      let settled = false
      let socketRef: Socket | undefined
      const cleanup = () => {
        options.signal?.removeEventListener("abort", onAbort)
      }
      const onAbort = () => {
        try {
          req.destroy(new Error("请求已取消"))
        } catch {
          /* ignore */
        }
        socketRef?.destroy()
        if (!settled) {
          settled = true
          cleanup()
          rejectPromise(new Error("请求已取消"))
        }
      }
      const req = requestFn(
        {
          host: target.hostname,
          port,
          path: `${target.pathname}${target.search}`,
          method: "GET",
          agent: false,
          headers: {
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-key": key,
            "sec-websocket-version": "13",
            ...headers,
          },
        } as any,
        (response: IncomingMessage) => {
          if (settled) return
          let detail = ""
          response.on("data", (chunk: Buffer) => {
            detail += chunk.toString("utf8")
          })
          response.on("end", () => {
            if (settled) return
            settled = true
            cleanup()
            rejectPromise(new Error(`事件流握手被拒：HTTP ${response.statusCode ?? 0} ${truncateText(detail, 200)}`))
          })
        },
      )
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error("事件流握手超时"))
      })
      req.on("error", (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(error)
      })
      req.on("upgrade", (res: IncomingMessage, socket: Socket, head: Buffer) => {
        if (settled) {
          socket.destroy()
          return
        }
        const accept = String(res.headers["sec-websocket-accept"] ?? "")
        const expected = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64")
        if (accept !== expected) {
          socket.destroy()
          settled = true
          cleanup()
          rejectPromise(new Error("事件流握手校验失败（Sec-WebSocket-Accept 不匹配）"))
          return
        }
        settled = true
        cleanup()
        socketRef = socket
        socket.setNoDelay(true)
        const conn = new FreecodeSocket(socket, handlers, pingIntervalMs)
        if (head.length > 0) conn.onData(head)
        resolvePromise(conn)
      })
      options.signal?.addEventListener("abort", onAbort, { once: true })
      req.end()
    })
  }

  private static connectViaProxy(
    target: URL,
    port: number,
    secure: boolean,
    headers: Record<string, string>,
    timeoutMs: number,
    options: FreecodeSocketOptions,
    handlers: FreecodeSocketHandlers,
    pingIntervalMs: number,
  ): Promise<FreecodeSocket> {
    return new Promise<FreecodeSocket>((resolvePromise, rejectPromise) => {
      if (options.signal?.aborted === true) {
        rejectPromise(new Error("请求已取消"))
        return
      }
      const host = target.hostname.replace(/^\[|\]$/g, "")
      void openProxyTunnel(options.proxy!, host, port, secure, { connectTimeoutMs: timeoutMs, signal: options.signal })
        .then((socket) => {
          FreecodeSocket.handshakeOverSocket(socket, target, headers, timeoutMs, handlers, pingIntervalMs).then(
            resolvePromise,
            rejectPromise,
          )
        })
        .catch((error: unknown) => {
          rejectPromise(error instanceof Error ? error : new Error(String(error)))
        })
    })
  }

  private static handshakeOverSocket(
    socket: Socket,
    target: URL,
    headers: Record<string, string>,
    timeoutMs: number,
    handlers: FreecodeSocketHandlers,
    pingIntervalMs: number,
  ): Promise<FreecodeSocket> {
    return new Promise<FreecodeSocket>((resolvePromise, rejectPromise) => {
      const key = randomBytes(16).toString("base64")
      let buffer: Buffer = Buffer.alloc(0)
      let settled = false
      const cleanup = () => {
        socket.removeListener("data", onData)
        socket.removeListener("error", onError)
        socket.removeListener("close", onClose)
        clearTimeout(timer)
      }
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        socket.destroy()
        rejectPromise(error)
      }
      const timer = setTimeout(() => fail(new Error("事件流握手超时")), timeoutMs)
      timer.unref?.()
      const onError = (error: Error) => fail(error)
      const onClose = () => fail(new Error("事件流连接在握手阶段被关闭"))
      const onData = (chunk: Buffer) => {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
        const sep = buffer.indexOf("\r\n\r\n")
        if (sep < 0) {
          if (buffer.length > 64 * 1024) fail(new Error("事件流握手响应头过大"))
          return
        }
        const head = buffer.subarray(0, sep).toString("latin1")
        const rest = buffer.subarray(sep + 4)
        const lines = head.split("\r\n")
        const status = lines[0] ?? ""
        const statusCode = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(status)?.[1] ?? 0)
        let accept = ""
        for (const line of lines.slice(1)) {
          const idx = line.indexOf(":")
          if (idx <= 0) continue
          if (line.slice(0, idx).trim().toLowerCase() === "sec-websocket-accept") {
            accept = line.slice(idx + 1).trim()
            break
          }
        }
        const expected = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64")
        if (statusCode !== 101) {
          fail(new Error(`事件流握手被拒：${status || "HTTP 响应异常"}`))
          return
        }
        if (accept !== expected) {
          fail(new Error("事件流握手校验失败（Sec-WebSocket-Accept 不匹配）"))
          return
        }
        settled = true
        cleanup()
        socket.setNoDelay(true)
        const conn = new FreecodeSocket(socket, handlers, pingIntervalMs)
        if (rest.length > 0) conn.onData(rest)
        resolvePromise(conn)
      }
      socket.on("data", onData)
      socket.once("error", onError)
      socket.once("close", onClose)
      const lines = [
        `GET ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        "",
        "",
      ]
      try {
        socket.write(lines.join("\r\n"))
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** 协议上客户端不需要发文本帧，仅保留给测试与控制用途。 */
  sendText(text: string): void {
    this.writeFrame(0x1, Buffer.from(text, "utf8"))
  }

  sendPing(): void {
    this.writeFrame(0x9, Buffer.alloc(0))
  }

  close(): void {
    if (this.closed) return
    try {
      this.writeFrame(0x8, Buffer.alloc(0))
    } catch {
      /* 已断开 */
    }
    this.finish()
    try {
      this.socket.destroy()
    } catch {
      /* 已关闭 */
    }
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    if (this.closed) return
    const length = payload.length
    const header: Buffer[] = []
    const first = Buffer.alloc(2)
    first[0] = 0x80 | opcode
    if (length < 126) {
      first[1] = 0x80 | length
      header.push(first)
    } else if (length <= 0xffff) {
      first[1] = 0x80 | 126
      const ext = Buffer.alloc(2)
      ext.writeUInt16BE(length, 0)
      header.push(first, ext)
    } else {
      first[1] = 0x80 | 127
      const ext = Buffer.alloc(8)
      ext.writeBigUInt64BE(BigInt(length), 0)
      header.push(first, ext)
    }
    const mask = randomBytes(4)
    header.push(mask)
    const masked = Buffer.allocUnsafe(length)
    for (let i = 0; i < length; i += 1) masked[i] = payload[i]! ^ mask[i & 3]!
    try {
      this.socket.write(Buffer.concat([...header, masked]))
    } catch {
      /* 写入失败按断开处理 */
    }
  }

  private finish(error?: Error): void {
    if (this.closed) return
    this.closed = true
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
    this.handlers.onClose(error)
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      const frame = this.parseFrame()
      if (frame === null) break
      this.handleFrame(frame.fin, frame.opcode, frame.payload)
    }
  }

  private parseFrame(): { fin: boolean; opcode: number; payload: Buffer } | null {
    const buf = this.buffer
    if (buf.length < 2) return null
    const fin = (buf[0]! & 0x80) !== 0
    const opcode = buf[0]! & 0x0f
    const masked = (buf[1]! & 0x80) !== 0
    let length = buf[1]! & 0x7f
    let offset = 2
    if (length === 126) {
      if (buf.length < offset + 2) return null
      length = buf.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buf.length < offset + 8) return null
      const big = buf.readBigUInt64BE(offset)
      if (big > BigInt(MAX_MESSAGE_BYTES)) {
        this.finish(new Error("事件流消息超出上限"))
        return null
      }
      length = Number(big)
      offset += 8
    }
    if (length > MAX_MESSAGE_BYTES) {
      this.finish(new Error("事件流消息超出上限"))
      return null
    }
    let maskKey: Buffer | null = null
    if (masked) {
      if (buf.length < offset + 4) return null
      maskKey = buf.subarray(offset, offset + 4)
      offset += 4
    }
    if (buf.length < offset + length) return null
    const payload = Buffer.from(buf.subarray(offset, offset + length))
    if (maskKey !== null) {
      for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ maskKey[i & 3]!
    }
    this.buffer = buf.subarray(offset + length)
    return { fin, opcode, payload }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x9) {
      this.writeFrame(0xa, payload)
      return
    }
    if (opcode === 0xa) return
    if (opcode === 0x8) {
      this.close()
      return
    }
    if (opcode === 0x0) {
      if (this.fragOpcode < 0) return
      this.fragChunks.push(payload)
    } else if (opcode === 0x1 || opcode === 0x2) {
      this.fragOpcode = opcode
      this.fragChunks = [payload]
    } else {
      return
    }
    if (!fin) return
    const full = this.fragChunks.length === 1 ? this.fragChunks[0]! : Buffer.concat(this.fragChunks)
    const kind = this.fragOpcode
    this.fragOpcode = -1
    this.fragChunks = []
    if (kind === 0x1) this.handlers.onText(full.toString("utf8"))
  }
}

/* ---------------------------------------------------------- 事件流解码与 reducer */

/** NDJSON 解码器：兼容按行分隔与整段单个 JSON 对象。 */
export class FreecodeFrameDecoder {
  private buffer = ""

  feed(chunk: string): any[] {
    this.buffer += chunk
    const out: any[] = []
    for (;;) {
      const index = this.buffer.indexOf("\n")
      if (index < 0) break
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line === "") continue
      try {
        out.push(JSON.parse(line))
      } catch {
        /* 单行坏帧忽略 */
      }
    }
    const rest = this.buffer.trim()
    if (rest !== "") {
      try {
        const parsed = JSON.parse(rest)
        out.push(parsed)
        this.buffer = ""
      } catch {
        /* 等下一块拼完整 */
        if (this.buffer.length > MAX_MESSAGE_BYTES) this.buffer = this.buffer.slice(-MAX_MESSAGE_BYTES)
      }
    }
    return out
  }
}

export interface FreecodeMessagePart {
  id?: string
  type: string
  text: string
}

export interface FreecodeMessageState {
  id: string
  type: string
  parts: FreecodeMessagePart[]
  text: string
  usage?: Record<string, any>
  error?: Record<string, any>
  outcome?: string
}

export interface FreecodeTurnStatus {
  id?: string
  busy?: boolean
  taskTurn?: { outcome?: string; [key: string]: any }
  modelFallback?: { requested?: string; [key: string]: any }
  [key: string]: any
}

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function partType(raw: unknown): string {
  return raw === "reasoning" || raw === "thinking" ? "reasoning" : "text"
}

function stripNeonSummary(text: string): string {
  return text.replace(/^\s*\[freecode:neon-summary\]\s*/i, "")
}

/** 规范化单条上游消息（兼容 content 数组、legacy text 与 part id）。 */
export function normalizeMessage(raw: unknown, fallbackId = ""): FreecodeMessageState | undefined {
  const body = asRecord(raw)
  const id = typeof body["id"] === "string" && body["id"] !== "" ? body["id"] : fallbackId
  if (id === "") return undefined
  const type = typeof body["type"] === "string" ? body["type"] : ""
  const parts: FreecodeMessagePart[] = []
  const content = body["content"]
  if (Array.isArray(content)) {
    for (const item of content) {
      if (typeof item === "string") {
        parts.push({ type: "text", text: item })
        continue
      }
      const part = asRecord(item)
      const text =
        typeof part["text"] === "string" ? part["text"] : typeof part["content"] === "string" ? part["content"] : ""
      const entry: FreecodeMessagePart = { type: partType(part["type"]), text }
      if (typeof part["id"] === "string" && part["id"] !== "") entry.id = part["id"]
      parts.push(entry)
    }
  }
  if (parts.length === 0 && typeof body["text"] === "string" && body["text"] !== "") {
    parts.push({ type: "text", text: body["text"] })
  }
  const state: FreecodeMessageState = {
    id,
    type,
    parts,
    text: parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join(""),
  }
  if (body["usage"] !== null && typeof body["usage"] === "object") state.usage = asRecord(body["usage"])
  if (body["error"] !== null && typeof body["error"] === "object") state.error = asRecord(body["error"])
  if (typeof body["outcome"] === "string") state.outcome = body["outcome"]
  return state
}

function joinPartsText(parts: FreecodeMessagePart[], type: string): string {
  return parts
    .filter((part) => part.type === type)
    .map((part) => part.text)
    .join("")
}

function mergeParts(existing: FreecodeMessageState | undefined, incoming: FreecodeMessageState): FreecodeMessagePart[] {
  if (existing === undefined) return incoming.parts
  let parts = incoming.parts.map((part) => ({ ...part }))
  const types = new Set<string>([...existing.parts, ...incoming.parts].map((part) => part.type))
  for (const type of types) {
    const existingParts = existing.parts.filter((part) => part.type === type)
    const existingText = joinPartsText(existingParts, type)
    const incomingText = joinPartsText(parts, type)
    if (existingText === "" || incomingText.includes(existingText)) continue
    if (incomingText === "" || existingText.startsWith(incomingText)) {
      // 全量消息比已流式下发的内容更短（或缺失该类型）：保留已有内容，避免丢字/截断。
      const firstIndex = parts.findIndex((part) => part.type === type)
      const copies = existingParts.map((part) => ({ ...part }))
      if (firstIndex < 0) {
        parts.push(...copies)
      } else {
        const before = parts.slice(0, firstIndex)
        const after = parts.slice(firstIndex).filter((part) => part.type !== type)
        parts = [...before, ...copies, ...after]
      }
      continue
    }
    // 全量消息与已流式内容存在差异：保留尚未被覆盖的增量分片，避免重复。
    for (const old of existingParts) {
      if (old.id === undefined || !old.id.startsWith("delta:")) continue
      if (parts.some((part) => part.id === old.id)) continue
      if (incomingText.includes(old.text)) continue
      const copy = { ...old }
      const firstIndex = parts.findIndex((part) => part.type === old.type)
      if (firstIndex < 0) parts.push(copy)
      else parts.splice(firstIndex + 1, 0, copy)
    }
  }
  return parts
}

/** 从一条消息里按类型取出文本（reasoning 会剥离 neon 摘要前缀）。 */
export function messagePartText(message: FreecodeMessageState, type: "text" | "reasoning"): string {
  const joined = message.parts
    .filter((part) => part.type === type)
    .map((part) => part.text)
    .join("")
  if (type === "reasoning") return stripNeonSummary(joined)
  return joined
}

export interface FreecodeOutputEntry {
  messageId: string
  reasoning: string
  text: string
}

/** /events 事件 reducer：持有 status 与有序消息，支持按 id 合并与增量补全。 */
export class FreecodeConversation {
  status: FreecodeTurnStatus = {}
  messages: FreecodeMessageState[] = []
  epoch = 0
  seq = 0
  private index = new Map<string, number>()
  private pendingSnapshot: any = null
  private ready = false
  private expectedId = ""

  constructor(expectedId = "") {
    this.expectedId = expectedId
  }

  get isReady(): boolean {
    return this.ready
  }

  private matchesExpected(status: unknown): boolean {
    if (this.expectedId === "") return true
    const id = asRecord(status)["id"]
    if (typeof id !== "string" || id === "") return true
    return id === this.expectedId
  }

  private upsertMessage(message: FreecodeMessageState): void {
    const existingIndex = this.index.get(message.id)
    if (existingIndex === undefined) {
      this.messages.push(message)
      this.index.set(message.id, this.messages.length - 1)
      return
    }
    const existing = this.messages[existingIndex]!
    const merged: FreecodeMessageState = {
      id: message.id,
      type: message.type || existing.type,
      parts: mergeParts(existing, message),
      text: "",
      usage: message.usage ?? existing.usage,
      error: message.error ?? existing.error,
      outcome: message.outcome ?? existing.outcome,
    }
    merged.text = merged.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("")
    this.messages[existingIndex] = merged
  }

  private applyMessageList(list: unknown[]): boolean {
    let changed = false
    for (const raw of list) {
      const message = normalizeMessage(raw, "")
      if (message === undefined) continue
      this.upsertMessage(message)
      changed = true
    }
    return changed
  }

  private applyDeltaBody(raw: Record<string, any>): boolean {
    const messageId =
      typeof raw["messageId"] === "string"
        ? raw["messageId"]
        : typeof raw["message_id"] === "string"
          ? raw["message_id"]
          : ""
    const text = typeof raw["text"] === "string" ? raw["text"] : ""
    if (messageId === "" || text === "") return false
    const type = partType(raw["part"])
    const ordinal = typeof raw["ordinal"] === "number" && Number.isFinite(raw["ordinal"]) ? raw["ordinal"] : undefined
    const partId = ordinal !== undefined ? `delta:${type}:${ordinal}` : `delta:${type}`
    let message = this.index.has(messageId) ? this.messages[this.index.get(messageId)!]! : undefined
    if (message === undefined) {
      message = { id: messageId, type: "assistant", parts: [], text: "" }
      this.messages.push(message)
      this.index.set(messageId, this.messages.length - 1)
    }
    let target = message.parts.find((part) => part.id === partId)
    if (target === undefined) {
      const typeJoined = message.parts
        .filter((part) => part.type === type)
        .map((part) => part.text)
        .join("")
      // 全量消息已包含该增量后缀：不重复追加。
      if (typeJoined !== "" && typeJoined.endsWith(text)) return false
      target = { id: partId, type, text: "" }
      const firstOfType = message.parts.findIndex((part) => part.type === type)
      if (firstOfType < 0) message.parts.push(target)
      else message.parts.splice(firstOfType + 1, 0, target)
    }
    target.text += text
    message.text = message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("")
    return true
  }

  private applySnapshotObject(raw: Record<string, any>): boolean {
    let changed = false
    if (raw["status"] !== null && typeof raw["status"] === "object") {
      const status = asRecord(raw["status"])
      if (this.matchesExpected(status)) {
        this.status = status as FreecodeTurnStatus
        changed = true
      }
    }
    if (Array.isArray(raw["messages"])) {
      if (this.applyMessageList(raw["messages"])) changed = true
    }
    if (typeof raw["epoch"] === "number") this.epoch = raw["epoch"]
    if (typeof raw["seq"] === "number") this.seq = raw["seq"]
    return changed
  }

  /** 应用 REST snapshot（主动轮询回退用）。 */
  applySnapshot(snapshot: { status?: Record<string, any>; messages?: any[]; epoch?: number; seq?: number }): boolean {
    return this.applySnapshotObject(snapshot as Record<string, any>)
  }

  /** 应用一条 WS 事件帧；返回是否有状态变化。 */
  applyFrame(frame: unknown): boolean {
    const body = asRecord(frame)
    const type = typeof body["type"] === "string" ? body["type"] : ""
    if (type === "snapshot") {
      if (!this.matchesExpected(body["status"])) return false
      if (!this.ready) {
        this.pendingSnapshot = body
        return false
      }
      return this.applySnapshotObject(body)
    }
    if (type === "ready") {
      this.ready = true
      if (this.pendingSnapshot !== null) {
        const snapshot = asRecord(this.pendingSnapshot)
        this.pendingSnapshot = null
        return this.applySnapshotObject(snapshot)
      }
      return true
    }
    // 其它帧到达时若还没收到 ready：宽松处理，先灌入快照。
    if (this.pendingSnapshot !== null) {
      const snapshot = asRecord(this.pendingSnapshot)
      this.pendingSnapshot = null
      this.applySnapshotObject(snapshot)
    }
    if (type === "status") {
      const status = asRecord(body["status"])
      if (!this.matchesExpected(status)) return false
      this.status = status as FreecodeTurnStatus
      return true
    }
    if (type === "messages") {
      const list = Array.isArray(body["messages"]) ? (body["messages"] as unknown[]) : []
      return this.applyMessageList(list)
    }
    if (type === "delta") {
      return this.applyDeltaBody(body)
    }
    return false
  }

  /**
   * 取本轮提交后的 assistant 消息（按顺序）。
   * 优先以 `submittedPromptId` 在消息序列里的位置为起点；找不到时退化为「不在旧消息集合里」。
   */
  assistantMessagesAfter(submittedPromptId: string, preExisting: Set<string>): FreecodeMessageState[] {
    const startIndex =
      submittedPromptId === "" ? -1 : this.messages.findIndex((message) => message.id === submittedPromptId)
    const out: FreecodeMessageState[] = []
    for (let index = 0; index < this.messages.length; index += 1) {
      const message = this.messages[index]!
      if (message.type !== "assistant") continue
      if (startIndex >= 0) {
        if (index > startIndex) out.push(message)
      } else if (!preExisting.has(message.id)) {
        out.push(message)
      }
    }
    return out
  }

  /** 本轮可下发的增量文本快照（每个 assistant 消息的完整 reasoning/text）。 */
  outputEntries(submittedPromptId: string, preExisting: Set<string>): FreecodeOutputEntry[] {
    return this.assistantMessagesAfter(submittedPromptId, preExisting).map((message) => ({
      messageId: message.id,
      reasoning: messagePartText(message, "reasoning"),
      text: messagePartText(message, "text"),
    }))
  }

  /** 本轮是否已出现终态 idle 消息。 */
  idleMessagesAfter(submittedPromptId: string, preExisting: Set<string>): FreecodeMessageState[] {
    const startIndex =
      submittedPromptId === "" ? -1 : this.messages.findIndex((message) => message.id === submittedPromptId)
    const out: FreecodeMessageState[] = []
    for (let index = 0; index < this.messages.length; index += 1) {
      const message = this.messages[index]!
      if (message.type !== "idle") continue
      if (startIndex >= 0) {
        if (index > startIndex) out.push(message)
      } else if (!preExisting.has(message.id)) {
        out.push(message)
      }
    }
    return out
  }

  /** 聚合本轮 usage（submittedPromptId 之后所有 assistant 消息）。 */
  aggregateUsage(
    submittedPromptId: string,
    preExisting: Set<string>,
  ): { promptTokens: number; completionTokens: number; reasoningTokens: number; cachedTokens: number } {
    let input = 0
    let output = 0
    let reasoning = 0
    let cacheRead = 0
    let cacheWrite = 0
    for (const message of this.assistantMessagesAfter(submittedPromptId, preExisting)) {
      const usage = asRecord(message.usage)
      input += Number(usage["input"] ?? 0) || 0
      output += Number(usage["output"] ?? 0) || 0
      reasoning += Number(usage["reasoning"] ?? 0) || 0
      cacheRead += Number(usage["cacheRead"] ?? usage["cache_read"] ?? 0) || 0
      cacheWrite += Number(usage["cacheWrite"] ?? usage["cache_write"] ?? 0) || 0
    }
    return {
      promptTokens: input + cacheRead + cacheWrite,
      completionTokens: output,
      reasoningTokens: reasoning,
      cachedTokens: cacheRead,
    }
  }
}
