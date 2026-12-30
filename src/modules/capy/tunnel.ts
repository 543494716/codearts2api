/**
 * Capy 设备隧道客户端（WebSocket）—— 让本服务自己成为一台「在线 Capy 设备」。
 *
 * 为什么需要：Capy 的线程跑在**设备**上，设备记录存在 ≠ 设备可用；没有客户端连在隧道上时
 * 建线程会 400 `This device is offline`。隧道握手用设备令牌 `capyd_...` 走 HTTP Authorization 头，
 * 因此不能用浏览器风格的全局 WebSocket（无法自定义请求头），这里用 node:https 的 upgrade
 * 事件实现一份最小 RFC 6455 客户端（文本/二进制帧、ping/pong、close、分片与掩码）。
 *
 * 线协议（参考 docs/PROTOCOL.md §10）：
 *   → {"type":"hello","contractVersion":2,"deviceId",...}
 *   ← {"type":"session-config"}   → workspaces-changed + ready
 *   ← {"type":"ping"}             → {"type":"pong"}
 *   ← {"type":"open","streamId","path","headers"}
 *   ← 二进制帧：4 字节大端 streamId + body
 *   ← {"type":"close","streamId"} → response 帧 + 二进制 body + close 帧
 */
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { Socket } from "node:net"

import { truncateText } from "./protocol.ts"
import { openProxyTunnel, type ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
const HELLO_CONTRACT_VERSION = 2
const MAX_MESSAGE_BYTES = 8 << 20

/* ---------------------------------------------------------- 最小 WebSocket 客户端 */

export class MiniWebSocket {
  private buffer: Buffer = Buffer.alloc(0)
  private fragOpcode = -1
  private fragChunks: Buffer[] = []
  private closed = false

  private constructor(
    private readonly socket: Socket,
    private readonly handlers: {
      onText: (data: string) => void
      onBinary: (data: Buffer) => void
      onClose: (error?: Error) => void
    },
  ) {
    socket.on("data", (chunk: Buffer) => this.onData(chunk))
    socket.on("close", () => this.finish())
    socket.on("end", () => this.finish())
    socket.on("error", (error: Error) => this.finish(error))
  }

  static connect(
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
    handlers: {
      onText: (data: string) => void
      onBinary: (data: Buffer) => void
      onClose: (error?: Error) => void
    },
  ): Promise<MiniWebSocket> {
    return new Promise((resolvePromise, rejectPromise) => {
      let target: URL
      try {
        target = new URL(url)
      } catch {
        rejectPromise(new Error(`无效的隧道地址：${url}`))
        return
      }
      const secure = target.protocol === "wss:"
      if (!secure && target.protocol !== "ws:") {
        rejectPromise(new Error(`不支持的隧道协议：${target.protocol}`))
        return
      }
      const key = randomBytes(16).toString("base64")
      const requestFn = secure ? httpsRequest : httpRequest
      const req = requestFn(
        {
          host: target.hostname,
          port: target.port === "" ? (secure ? 443 : 80) : Number(target.port),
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
          // 非 101 响应：收集状态后拒绝。
          let detail = ""
          response.on("data", (chunk: Buffer) => {
            detail += chunk.toString("utf8")
          })
          response.on("end", () => {
            rejectPromise(new Error(`隧道握手被拒：HTTP ${response.statusCode ?? 0} ${truncateText(detail, 200)}`))
          })
        },
      )
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error("隧道握手超时"))
      })
      req.on("error", (error: Error) => rejectPromise(error))
      req.on("upgrade", (res: IncomingMessage, socket: Socket, head: Buffer) => {
        const accept = String(res.headers["sec-websocket-accept"] ?? "")
        const expected = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64")
        if (accept !== expected) {
          socket.destroy()
          rejectPromise(new Error("隧道握手校验失败（Sec-WebSocket-Accept 不匹配）"))
          return
        }
        socket.setNoDelay(true)
        const conn = new MiniWebSocket(socket, handlers)
        if (head.length > 0) conn.onData(head)
        resolvePromise(conn)
      })
      req.end()
    })
  }

  /**
   * 在已建立的连接（代理隧道 + 可选 TLS）上完成 WebSocket 握手。
   * 走代理时由 `openProxyTunnel` 给出底层 socket，这里手工发 HTTP/1.1 Upgrade 请求并校验 101。
   */
  static connectOverSocket(
    socket: Socket,
    hostHeader: string,
    path: string,
    headers: Record<string, string>,
    timeoutMs: number,
    handlers: {
      onText: (data: string) => void
      onBinary: (data: Buffer) => void
      onClose: (error?: Error) => void
    },
  ): Promise<MiniWebSocket> {
    return new Promise((resolvePromise, rejectPromise) => {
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
      const timer = setTimeout(() => fail(new Error("隧道握手超时")), timeoutMs)
      timer.unref?.()
      const onError = (error: Error) => fail(error)
      const onClose = () => fail(new Error("隧道连接在握手阶段被关闭"))
      const onData = (chunk: Buffer) => {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
        const sep = buffer.indexOf("\r\n\r\n")
        if (sep < 0) {
          if (buffer.length > 64 * 1024) fail(new Error("隧道握手响应头过大"))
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
          fail(new Error(`隧道握手被拒：${status || "HTTP 响应异常"}`))
          return
        }
        if (accept !== expected) {
          fail(new Error("隧道握手校验失败（Sec-WebSocket-Accept 不匹配）"))
          return
        }
        settled = true
        cleanup()
        socket.setNoDelay(true)
        const conn = new MiniWebSocket(socket, handlers)
        if (rest.length > 0) conn.onData(rest)
        resolvePromise(conn)
      }
      socket.on("data", onData)
      socket.once("error", onError)
      socket.once("close", onClose)
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${hostHeader}`,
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

  get isClosed(): boolean {
    return this.closed
  }

  sendText(text: string): void {
    this.writeFrame(0x1, Buffer.from(text, "utf8"))
  }

  /** 发送客户端 ping 帧（服务端会回 pong），用于保活探测半开连接。 */
  sendPing(payload: Buffer = Buffer.alloc(0)): void {
    this.writeFrame(0x9, payload)
  }

  sendBinary(data: Buffer): void {
    this.writeFrame(0x2, data)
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
    // 客户端帧必须掩码。
    const mask = randomBytes(4)
    header.push(mask)
    const masked = Buffer.allocUnsafe(length)
    for (let i = 0; i < length; i++) masked[i] = payload[i]! ^ mask[i & 3]!
    try {
      this.socket.write(Buffer.concat([...header, masked]))
    } catch {
      /* 写入失败按断开处理 */
    }
  }

  private finish(error?: Error): void {
    if (this.closed) return
    this.closed = true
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
        this.finish(new Error("隧道消息超出上限"))
        return null
      }
      length = Number(big)
      offset += 8
    }
    if (length > MAX_MESSAGE_BYTES) {
      this.finish(new Error("隧道消息超出上限"))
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
      for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ maskKey[i & 3]!
    }
    this.buffer = buf.subarray(offset + length)
    return { fin, opcode, payload }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    // 控制帧（close/ping/pong）可以直接夹在分片中间。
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
    else if (kind === 0x2) this.handlers.onBinary(full)
  }
}

/** bash 单路输出捕捉上限（参考 capy2api maxBashOutputBytes = 1 MiB）。 */
const MAX_BASH_OUTPUT_BYTES = 1 << 20

class CappedBuffer {
  private chunks: Buffer[] = []
  private size = 0
  private truncated = false

  constructor(private readonly limit: number) {}

  write(chunk: Buffer): void {
    const remaining = this.limit - this.size
    if (remaining <= 0) {
      if (chunk.length > 0) this.truncated = true
      return
    }
    if (chunk.length > remaining) {
      this.chunks.push(chunk.subarray(0, remaining))
      this.size += remaining
      this.truncated = true
      return
    }
    this.chunks.push(chunk)
    this.size += chunk.length
  }

  text(): string {
    const body = Buffer.concat(this.chunks).toString("utf8")
    return this.truncated ? `${body}\n… (output truncated)` : body
  }
}

/* ---------------------------------------------------------- 设备隧道运行时 */

export interface DeviceTunnelOptions {
  url: string
  deviceId: string
  token: string
  hostname: string
  os: string
  arch: string
  worktreeBase: string
  clientVersion?: string
  allowBash?: boolean
  /** bash 单条命令最大超时（秒），默认 120（参考 capy2api 上限 10 分钟）。 */
  bashTimeoutSeconds?: number
  /** 经代理建立隧道（与 KroWork 国际版一致的渠道级代理）；不传则直连。 */
  proxy?: ParsedProxyUrl
  onState?: (online: boolean, error: string) => void
  log?: (line: string) => void
}

interface TunnelStream {
  path: string
  headers: Record<string, string>
  chunks: Buffer[]
}

function ok(result: unknown): Record<string, any> {
  return { status: "succeeded", result }
}

function failed(code: string, message: string): Record<string, any> {
  return { status: "failed", error: { code, message } }
}

function fileFailure(error: unknown): Record<string, any> {
  const code = String((error as { code?: unknown } | null)?.code ?? "")
  const message = error instanceof Error ? error.message : String(error)
  if (code === "ENOENT") return failed("MachineServer.FileError", `not-found: ${message}`)
  if (code === "EACCES" || code === "EPERM") return failed("MachineServer.FileError", `permission-denied: ${message}`)
  return failed("MachineServer.FileError", message)
}

/** 解析并解析符号链接，得到「最近存在祖先」的真实路径（保留不存在的尾段）。 */
function realPathOfNearest(target: string): string {
  let current = resolve(target)
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "ENOENT") throw error
      const parent = dirname(current)
      if (parent === current) return join(current, ...tail.reverse())
      tail.push(current.slice(parent.length).replace(/^[\\/]+/, ""))
      current = parent
    }
  }
}

/** 把参数路径解析到 worktreeBase 之内（拒绝逃逸与符号链接逃逸）。 */
function resolveIn(base: string, p: string): string {
  if (String(p ?? "").trim() === "") throw new Error("path is required")
  const rootReal = realPathOfNearest(base)
  const target = realPathOfNearest(isAbsolute(p) ? resolve(p) : resolve(base, p))
  const rel = relative(rootReal, target)
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path outside workspace: ${p}`)
  return target
}

function strOf(params: Record<string, any>, key: string): string {
  const value = params[key]
  return typeof value === "string" ? value : ""
}

function numOf(params: Record<string, any>, key: string, fallback: number): number {
  const value = params[key]
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function stringSet(value: unknown): { set: Set<string>; filtered: boolean } {
  if (!Array.isArray(value)) return { set: new Set(), filtered: false }
  const set = new Set<string>()
  for (const item of value) {
    if (typeof item === "string" && item !== "") set.add(item)
  }
  return { set, filtered: true }
}

export class DeviceTunnel {
  private conn: MiniWebSocket | null = null
  private wanted = false
  private running = false
  private online = false
  private lastErrorText = ""
  private backoffMs = 1_000
  private reconnectTimer: NodeJS.Timeout | undefined
  private readonly streams = new Map<number, TunnelStream>()
  private readonly worktrees = new Map<string, { createdJamId: string }>()

  constructor(private readonly options: DeviceTunnelOptions) {}

  get deviceId(): string {
    return this.options.deviceId
  }

  isOnline(): boolean {
    return this.online
  }

  lastError(): string {
    return this.lastErrorText
  }

  start(): void {
    if (this.wanted) return
    this.wanted = true
    if (this.options.token === "" || this.options.deviceId === "") {
      this.setOnline(false, "缺少设备令牌，无法启动隧道")
      return
    }
    void this.loop()
  }

  stop(): void {
    this.wanted = false
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    const conn = this.conn
    this.conn = null
    if (conn !== null) conn.close()
    this.streams.clear()
    this.setOnline(false, "")
  }

  /** 等待隧道上线（最多 timeoutMs）；返回是否在线。 */
  async waitOnline(timeoutMs: number): Promise<boolean> {
    if (this.online) return true
    if (!this.wanted) this.start()
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (this.online) return true
      if (Date.now() >= deadline) return false
      await new Promise((resolvePromise) => {
        const timer = setTimeout(resolvePromise, 250)
        timer.unref?.()
      })
    }
  }

  private setOnline(online: boolean, error: string): void {
    const changed = online !== this.online || error !== this.lastErrorText
    this.online = online
    if (error !== "") this.lastErrorText = error
    else if (online) this.lastErrorText = ""
    if (changed) {
      try {
        this.options.onState?.(online, this.lastErrorText)
      } catch {
        /* 回调失败不影响隧道 */
      }
    }
  }

  private log(line: string): void {
    try {
      this.options.log?.(line)
    } catch {
      /* 忽略日志失败 */
    }
  }

  private async loop(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.wanted) {
        try {
          await this.serveOnce()
        } catch (error) {
          if (!this.wanted) break
          const message = error instanceof Error ? error.message : String(error)
          this.setOnline(false, message)
          this.log(`[capy] 设备隧道 ${this.options.deviceId} 断开：${message}`)
        }
        if (!this.wanted) break
        await new Promise<void>((resolvePromise) => {
          this.reconnectTimer = setTimeout(resolvePromise, this.backoffMs)
          this.reconnectTimer.unref?.()
        })
        this.reconnectTimer = undefined
        this.backoffMs = Math.min(30_000, this.backoffMs * 2)
      }
    } finally {
      this.running = false
      this.wanted = false
      this.online = false
    }
  }

  private async serveOnce(): Promise<void> {
    this.streams.clear()
    this.backoffMs = 1_000
    const { url, token } = this.options
    const handlers = {
      onText: (data: string) => this.onControl(data),
      onBinary: (data: Buffer) => this.onData(data),
      onClose: () => {
        this.conn = null
      },
    }
    let conn: MiniWebSocket
    if (this.options.proxy !== undefined) {
      const target = new URL(url)
      const secure = target.protocol === "wss:"
      const host = target.hostname.replace(/^\[|\]$/g, "")
      const port = target.port === "" ? (secure ? 443 : 80) : Number(target.port)
      const hostHeader = target.port === "" ? target.hostname : `${target.hostname}:${target.port}`
      const socket = await openProxyTunnel(this.options.proxy, host, port, secure, { connectTimeoutMs: 30_000 })
      conn = await MiniWebSocket.connectOverSocket(
        socket,
        hostHeader,
        `${target.pathname}${target.search}`,
        { authorization: `Bearer ${token}` },
        30_000,
        handlers,
      )
    } else {
      conn = await MiniWebSocket.connect(url, { authorization: `Bearer ${token}` }, 30_000, handlers)
    }
    if (!this.wanted) {
      conn.close()
      return
    }
    this.conn = conn
    this.sendHello(conn)
    // 等待连接关闭（read 循环由事件驱动，这里等 onClose 触发的 promise 即可）。
    await new Promise<void>((resolvePromise) => {
      const timer = setInterval(() => {
        if (!this.wanted || conn.isClosed) {
          clearInterval(timer)
          resolvePromise()
        }
      }, 250)
      timer.unref?.()
    })
    this.conn = null
    conn.close()
  }

  private sendHello(conn: MiniWebSocket): void {
    conn.sendText(
      JSON.stringify({
        type: "hello",
        contractVersion: HELLO_CONTRACT_VERSION,
        deviceId: this.options.deviceId,
        hostname: this.options.hostname || "capy2api",
        os: this.options.os || "linux",
        arch: this.options.arch || "x86_64",
        workspaces: [],
        worktreeBase: this.options.worktreeBase,
        clientVersion: this.options.clientVersion || "codearts2api-capy",
      }),
    )
  }

  private sendJson(payload: Record<string, any>): void {
    const conn = this.conn
    if (conn === null || conn.isClosed) return
    conn.sendText(JSON.stringify(payload))
  }

  private onControl(raw: string): void {
    let frame: Record<string, any>
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    const type = String(frame?.type ?? "")
    switch (type) {
      case "ping":
        this.sendJson({ type: "pong" })
        return
      case "session-config":
        this.sendJson({ type: "workspaces-changed", workspaces: [] })
        this.sendJson({ type: "ready" })
        this.setOnline(true, "")
        this.log(`[capy] 设备隧道上线：${this.options.hostname}（${this.options.deviceId}）`)
        return
      case "open": {
        const streamId = Number(frame?.streamId) || 0
        this.streams.set(streamId, {
          path: String(frame?.path ?? ""),
          headers: (frame?.headers && typeof frame.headers === "object" ? frame.headers : {}) as Record<string, string>,
          chunks: [],
        })
        return
      }
      case "close": {
        const streamId = Number(frame?.streamId) || 0
        const stream = this.streams.get(streamId)
        this.streams.delete(streamId)
        if (stream !== undefined) {
          void this.answer(streamId, stream)
        }
        return
      }
      default:
        return
    }
  }

  private onData(data: Buffer): void {
    if (data.length < 4) return
    const streamId = data.readUInt32BE(0)
    const body = data.subarray(4)
    const stream = this.streams.get(streamId)
    if (stream !== undefined) stream.chunks.push(Buffer.from(body))
  }

  private async answer(streamId: number, stream: TunnelStream): Promise<void> {
    const bodyText = stream.chunks.length === 0 ? "" : Buffer.concat(stream.chunks).toString("utf8")
    let outcome: Record<string, any>
    try {
      outcome = await this.dispatch(stream.path, bodyText)
    } catch (error) {
      outcome = failed("MachineServer.Invalid", error instanceof Error ? error.message : String(error))
    }
    const body = Buffer.from(JSON.stringify(outcome), "utf8")
    const conn = this.conn
    if (conn === null || conn.isClosed) return
    conn.sendText(
      JSON.stringify({
        type: "response",
        streamId,
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
        },
      }),
    )
    const framed = Buffer.allocUnsafe(4 + body.length)
    framed.writeUInt32BE(streamId, 0)
    body.copy(framed, 4)
    conn.sendBinary(framed)
    conn.sendText(JSON.stringify({ type: "close", streamId }))
  }

  /* ------------------------------------------------ 机器 RPC 分发 */

  private async dispatch(path: string, bodyText: string): Promise<Record<string, any>> {
    if (!path.startsWith("/v1/invocations")) {
      if (path.startsWith("/v1/git/capture")) return ok({ repos: [] })
      return ok({ kind: "ignored", path })
    }
    let invocation: { handler?: string; params?: Record<string, any> } = {}
    if (bodyText.trim() !== "") {
      try {
        invocation = JSON.parse(bodyText)
      } catch (error) {
        return failed(
          "MachineServer.Invalid",
          `cannot parse invocation: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    const handler = String(invocation.handler ?? "")
    const params = invocation.params && typeof invocation.params === "object" ? invocation.params : {}
    const base = this.options.worktreeBase
    switch (handler) {
      case "worktree_ensure":
        return this.worktreeEnsure(params, base)
      case "worktree_list":
        return this.worktreeList(params, base)
      case "volume_landed":
        return this.volumeLanded(params)
      case "volume_probe":
        return this.volumeProbe(params, base)
      case "bash":
        return this.bashHandler(params, base)
      case "bash_output":
        return ok({ kind: "not-running" })
      case "read":
        return this.readHandler(params, base)
      case "write":
        return this.writeHandler(params, base)
      case "edit":
        return this.editHandler(params, base)
      case "file_read":
        return this.fileReadHandler(params, base)
      case "file_write":
        return this.fileWriteHandler(params, base)
      default:
        return failed("MachineServer.Unavailable", `unsupported handler: ${handler}`)
    }
  }

  /**
   * 在 worktreeBase 内执行 Capy agent 的 bash 本地工具调用（参考 capy2api machine.go）：
   * - 仅在 allowBash=true 时可用（默认关闭，命令会以本服务进程权限执行）；
   * - 工作目录限制在 worktreeBase 内；stdout/stderr 各截断到 1 MiB；
   * - 超时后杀掉进程并返回 timedOut=true、exitCode=-1。
   */
  private bashHandler(params: Record<string, any>, base: string): Promise<Record<string, any>> {
    if (this.options.allowBash !== true) {
      return Promise.resolve(
        failed("MachineServer.Unavailable", "bash is disabled on this device (allow_bash is false)"),
      )
    }
    const command = strOf(params, "command")
    if (command.trim() === "") return Promise.resolve(failed("MachineServer.Bash", "bash command is empty"))
    const requested = Math.floor(numOf(params, "timeoutSeconds", 120))
    const maxTimeout = Math.max(1, Math.floor(this.options.bashTimeoutSeconds ?? 120))
    const timeoutSeconds = Math.min(maxTimeout, Math.max(1, requested > 0 ? requested : 120))
    let dir: string
    try {
      mkdirSync(base, { recursive: true, mode: 0o755 })
      dir = resolveIn(base, ".")
    } catch (error) {
      return Promise.resolve(fileFailure(error))
    }
    const isWin = process.platform === "win32"
    const shell = isWin ? process.env.ComSpec || "cmd.exe" : "bash"
    const args = isWin ? ["/d", "/s", "/c", command] : ["-lc", command]
    const started = Date.now()
    return new Promise<Record<string, any>>((resolvePromise) => {
      let settled = false
      const finish = (outcome: Record<string, any>) => {
        if (settled) return
        settled = true
        resolvePromise(outcome)
      }
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(shell, args, {
          cwd: dir,
          env: {
            ...process.env,
            PS1: "",
            NO_COLOR: "1",
            TERM: "dumb",
            LANG: "C.UTF-8",
            LC_ALL: "C.UTF-8",
            PAGER: "cat",
            GIT_PAGER: "cat",
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
      } catch (error) {
        finish(
          failed("MachineServer.Bash", `cannot run command: ${error instanceof Error ? error.message : String(error)}`),
        )
        return
      }
      const stdout = new CappedBuffer(MAX_BASH_OUTPUT_BYTES)
      const stderr = new CappedBuffer(MAX_BASH_OUTPUT_BYTES)
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill("SIGKILL")
        } catch {
          /* 已退出 */
        }
      }, timeoutSeconds * 1000)
      timer.unref?.()
      child.stdout?.on("data", (chunk: Buffer) => stdout.write(chunk))
      child.stderr?.on("data", (chunk: Buffer) => stderr.write(chunk))
      child.once("error", (error: Error) => {
        clearTimeout(timer)
        if (timedOut) return
        finish(failed("MachineServer.Bash", `cannot run command: ${error.message}`))
      })
      child.once("close", (code) => {
        clearTimeout(timer)
        const exitCode = timedOut ? -1 : typeof code === "number" ? code : 1
        const result: Record<string, any> = {
          kind: "bash",
          stdout: stdout.text(),
          stderr: stderr.text(),
          exitCode,
          durationMs: Date.now() - started,
          timedOut,
          isError: timedOut,
        }
        if (timedOut) result.landingNote = "Command timed out and was stopped."
        finish(ok(result))
      })
    })
  }

  private worktreeEnsure(params: Record<string, any>, base: string): Record<string, any> {
    const root = strOf(params, "root")
    if (root === "") return ok({ root: "", created: false, checkouts: [] })
    try {
      const resolved = resolveIn(base, root)
      let created = false
      try {
        statSync(resolved)
      } catch (error) {
        if ((error as { code?: unknown })?.code !== "ENOENT") return fileFailure(error)
        created = true
      }
      mkdirSync(resolved, { recursive: true, mode: 0o755 })
      this.worktrees.set(resolved, { createdJamId: strOf(params, "createdJamId") })
      return ok({ root: resolved, created, checkouts: [] })
    } catch (error) {
      return failed("MachineServer.Refused", error instanceof Error ? error.message : String(error))
    }
  }

  private worktreeList(params: Record<string, any>, base: string): Record<string, any> {
    const roots = stringSet(params.roots)
    const activeRoots = stringSet(params.activeRoots)
    const dirty = typeof params.dirty === "boolean" ? params.dirty : true
    const candidates = new Map<string, { createdJamId: string }>()
    for (const [root, record] of this.worktrees) {
      if (roots.filtered && !roots.set.has(root)) continue
      candidates.set(root, record)
    }
    if (roots.filtered) {
      for (const root of roots.set) {
        if (candidates.has(root)) continue
        try {
          const resolved = resolveIn(base, root)
          if (statSync(resolved).isDirectory()) candidates.set(resolved, { createdJamId: "" })
        } catch {
          /* 不在工作区 / 不存在 */
        }
      }
    }
    const entries: Record<string, any>[] = []
    for (const root of [...candidates.keys()].sort()) {
      const record = candidates.get(root)!
      let state = "missing"
      try {
        if (statSync(root).isDirectory()) state = activeRoots.set.has(root) ? "active" : "unused"
      } catch {
        state = "missing"
      }
      const entry: Record<string, any> = {
        root,
        state,
        commit: "",
        dirty: { modified: 0, untracked: 0 },
        checkouts: [],
      }
      if (record.createdJamId !== "") entry.createdJamId = record.createdJamId
      entries.push(entry)
    }
    const result: Record<string, any> = { kind: "worktree_list", entries }
    if (!dirty) result.dirtySkipped = true
    return ok(result)
  }

  private volumeLanded(params: Record<string, any>): Record<string, any> {
    const mounts = Array.isArray(params.mounts) ? params.mounts : []
    return ok({
      kind: "volume_landed",
      mounts: mounts.map((item: any) => ({
        mountPath: typeof item?.mountPath === "string" ? item.mountPath : "",
        current: true,
      })),
      landing: false,
      checkpoints: false,
      directories: [],
      unretained: [],
      handback: true,
    })
  }

  private volumeProbe(params: Record<string, any>, base: string): Record<string, any> {
    const mounts = Array.isArray(params.mounts) ? params.mounts : []
    const out = mounts.map((item: any) => {
      const mountPath = typeof item?.mountPath === "string" ? item.mountPath : ""
      let exists = false
      if (mountPath !== "") {
        try {
          statSync(resolveIn(base, mountPath))
          exists = true
        } catch {
          exists = false
        }
      }
      return { mountPath, exists }
    })
    return ok({ mounts: out })
  }

  private readHandler(params: Record<string, any>, base: string): Record<string, any> {
    let file: string
    try {
      file = resolveIn(base, strOf(params, "path"))
    } catch (error) {
      return failed("MachineServer.Refused", error instanceof Error ? error.message : String(error))
    }
    try {
      const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n")
      const lines = text.split("\n")
      const offset = Math.max(1, Math.floor(numOf(params, "offset", 1)))
      const limit = Math.min(10_000, Math.max(1, Math.floor(numOf(params, "limit", 2000))))
      const start = Math.min(lines.length, offset - 1)
      const end = Math.min(lines.length, start + limit)
      return ok({
        kind: "read",
        content: lines.slice(start, end).join("\n"),
        offset,
        totalLines: lines.length,
        isError: false,
      })
    } catch (error) {
      return fileFailure(error)
    }
  }

  private writeHandler(params: Record<string, any>, base: string): Record<string, any> {
    let file: string
    try {
      file = resolveIn(base, strOf(params, "path"))
    } catch (error) {
      return failed("MachineServer.Refused", error instanceof Error ? error.message : String(error))
    }
    try {
      const content = strOf(params, "content")
      mkdirSync(dirname(file), { recursive: true, mode: 0o755 })
      writeFileSync(file, content, { encoding: "utf8", mode: 0o644 })
      return ok({ kind: "write", path: file, bytes: Buffer.byteLength(content, "utf8"), isError: false })
    } catch (error) {
      return fileFailure(error)
    }
  }

  private editHandler(params: Record<string, any>, base: string): Record<string, any> {
    let file: string
    try {
      file = resolveIn(base, strOf(params, "path"))
    } catch (error) {
      return failed("MachineServer.Refused", error instanceof Error ? error.message : String(error))
    }
    const oldStr = strOf(params, "oldString")
    const newStr = strOf(params, "newString")
    if (oldStr === "" || oldStr === newStr) {
      return failed("MachineServer.FileError", "oldString must be non-empty and differ from newString")
    }
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch (error) {
      return fileFailure(error)
    }
    const count = text.split(oldStr).length - 1
    if (count === 0) return failed("MachineServer.FileError", `the text was not found in ${strOf(params, "path")}`)
    const replaceAll = params.replaceAll === true
    if (count > 1 && !replaceAll) {
      return failed("MachineServer.FileError", `found ${count} occurrences; provide more context or replaceAll`)
    }
    const updated = replaceAll ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr)
    try {
      writeFileSync(file, updated, { encoding: "utf8", mode: 0o644 })
    } catch (error) {
      return fileFailure(error)
    }
    return ok({ kind: "edit", path: file, occurrences: count, isError: false })
  }

  private fileReadHandler(params: Record<string, any>, base: string): Record<string, any> {
    let file: string
    try {
      file = resolveIn(base, strOf(params, "path"))
    } catch (error) {
      return failed("MachineServer.Refused", error instanceof Error ? error.message : String(error))
    }
    try {
      const bytes = readFileSync(file)
      return ok({
        kind: "read",
        path: file,
        content: { text: bytes.toString("utf8") },
        sha: createHash("sha256").update(bytes).digest("hex"),
        isError: false,
      })
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") return ok({ kind: "missing", isError: false })
      return fileFailure(error)
    }
  }

  private fileWriteHandler(params: Record<string, any>, base: string): Record<string, any> {
    let file: string
    try {
      file = resolveIn(base, strOf(params, "path"))
    } catch (error) {
      return failed("MachineServer.Refused", error instanceof Error ? error.message : String(error))
    }
    const content = strOf(params, "content")
    let currentSha = ""
    try {
      currentSha = createHash("sha256").update(readFileSync(file)).digest("hex")
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "ENOENT") return fileFailure(error)
    }
    const baseSha = strOf(params, "baseSha")
    if (baseSha !== "" && baseSha !== currentSha) return ok({ kind: "conflict", currentSha, isError: false })
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o755 })
      writeFileSync(file, content, { encoding: "utf8", mode: 0o644 })
    } catch (error) {
      return fileFailure(error)
    }
    return ok({
      kind: "written",
      sha: createHash("sha256").update(content, "utf8").digest("hex"),
      bytes: Buffer.byteLength(content, "utf8"),
      isError: false,
    })
  }
}

/** 生成一个随机的、不可识别的设备名（如 `srv-4f8a1c9d`）。 */
export function randomDeviceName(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
  const bytes = randomBytes(8)
  let out = "srv-"
  for (const byte of bytes) out += alphabet[byte % alphabet.length]
  return out
}

/** 清理调用方传入的设备名（只保留常见安全字符，最长 60 字符）。 */
export function sanitizeDeviceName(name: string): string {
  let out = ""
  for (const ch of String(name ?? "").trim()) {
    if (/[a-zA-Z0-9._-]/.test(ch)) out += ch
    if (out.length >= 60) break
  }
  return out === "" ? randomDeviceName() : out
}

/** 当前平台的 os / arch 描述（与参考实现一致：amd64 → x86_64）。 */
export function devicePlatform(): { os: string; arch: string } {
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "ia32" ? "x86" : process.arch
  return { os: process.platform, arch }
}
