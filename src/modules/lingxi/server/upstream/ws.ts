/**
 * 极简 WebSocket 客户端（RFC 6455 客户端侧）。
 *
 * 为什么不用全局 `WebSocket`：它按 WHATWG 规范**不支持自定义请求头**，而灵犀的
 * completions 通道靠 `Cookie` 头认人（只带 subprotocol 没用）。这里只实现任务链路
 * 需要的最小子集：握手、文本帧收发（含分片累积）、ping/pong、close。
 */
import { createHash, randomBytes } from "node:crypto"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import type { Socket } from "node:net"

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
const OPCODE_TEXT = 0x1
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

export interface WsConnectOptions {
  url: string
  headers?: Record<string, string>
  /** 建连超时。 */
  timeoutMs?: number
}

function encodeFrame(opcode: number, text: string): Buffer {
  const payload = Buffer.from(text, "utf8")
  const length = payload.length
  let head: Buffer
  let maskOffset: number
  if (length < 126) {
    head = Buffer.alloc(6)
    head[1] = 0x80 | length
    maskOffset = 2
  } else if (length < 65_536) {
    head = Buffer.alloc(8)
    head[1] = 0x80 | 126
    head.writeUInt16BE(length, 2)
    maskOffset = 4
  } else {
    head = Buffer.alloc(14)
    head[1] = 0x80 | 127
    head.writeUInt32BE(Math.floor(length / 2 ** 32), 2)
    head.writeUInt32BE(length >>> 0, 6)
    maskOffset = 10
  }
  head[0] = 0x80 | opcode
  const mask = randomBytes(4)
  mask.copy(head, maskOffset)
  const masked = Buffer.alloc(length)
  for (let i = 0; i < length; i += 1) {
    masked[i] = payload[i]! ^ mask[i % 4]!
  }
  return Buffer.concat([head, masked])
}

interface Frame {
  fin: boolean
  opcode: number
  payload: Buffer
}

function readFrame(buffer: Buffer): { frame: Frame; rest: Buffer } | undefined {
  if (buffer.length < 2) return undefined
  const fin = (buffer[0]! & 0x80) !== 0
  const opcode = buffer[0]! & 0x0f
  const masked = (buffer[1]! & 0x80) !== 0
  let length = buffer[1]! & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return undefined
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return undefined
    const high = buffer.readUInt32BE(2)
    const low = buffer.readUInt32BE(6)
    length = high * 2 ** 32 + low
    offset = 10
  }
  let mask: Buffer | undefined
  if (masked) {
    if (buffer.length < offset + 4) return undefined
    mask = buffer.subarray(offset, offset + 4)
    offset += 4
  }
  if (buffer.length < offset + length) return undefined
  const raw = buffer.subarray(offset, offset + length)
  let payload = Buffer.from(raw)
  if (mask !== undefined) {
    for (let i = 0; i < length; i += 1) {
      payload[i] = raw[i]! ^ mask[i % 4]!
    }
  }
  return { frame: { fin, opcode, payload }, rest: buffer.subarray(offset + length) }
}

/** 事件名：上游帧形如 `{"event":"run.end",...}`，兼容 `type` 字段。 */
function eventOf(message: string): string {
  try {
    const parsed = JSON.parse(message) as { event?: unknown; type?: unknown }
    if (typeof parsed.event === "string") return parsed.event
    if (typeof parsed.type === "string") return parsed.type
  } catch {
    // 非 JSON 帧（心跳文本），忽略。
  }
  return ""
}

export class WsClient {
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private closed = false
  private readonly messages: string[] = []
  private waiter: ((message: string) => void) | undefined

  private constructor(
    private readonly socket: Socket,
    head: Buffer,
  ) {
    if (head.length > 0) this.consume(head)
    socket.on("data", (chunk) => {
      this.consume(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    socket.on("close", () => {
      this.closed = true
    })
    socket.on("error", () => {
      this.closed = true
    })
  }

  static connect(options: WsConnectOptions): Promise<WsClient> {
    const url = new URL(options.url)
    const secure = url.protocol === "wss:"
    const key = randomBytes(16).toString("base64")
    const request = secure ? httpsRequest : httpRequest
    const headers: Record<string, string> = {
      ...options.headers,
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Key": key,
      "Sec-WebSocket-Version": "13",
    }
    return new Promise((resolve, reject) => {
      const req = request({
        host: url.hostname,
        port: url.port === "" ? (secure ? 443 : 80) : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
        timeout: options.timeoutMs ?? 15_000,
      })
      req.on("error", reject)
      req.on("timeout", () => {
        req.destroy()
        reject(new Error("连接通道超时"))
      })
      req.on("response", (response) => {
        let body = ""
        response.setEncoding("utf8")
        response.on("data", (chunk) => {
          body += String(chunk)
        })
        response.on("end", () => {
          reject(new Error(`通道拒绝连接（HTTP ${response.statusCode}）${body.slice(0, 200)}`))
        })
      })
      req.on("upgrade", (response, socket, head) => {
        const expected = createHash("sha1")
          .update(key + WS_GUID)
          .digest("base64")
        if (response.headers["sec-websocket-accept"] !== expected) {
          socket.destroy()
          reject(new Error("WebSocket 握手校验失败"))
          return
        }
        resolve(new WsClient(socket, head))
      })
      req.end()
    })
  }

  /** 发一帧文本。 */
  send(text: string): void {
    if (this.closed) throw new Error("通道已关闭")
    this.socket.write(encodeFrame(OPCODE_TEXT, text))
  }

  /** 等到约定的事件名出现；超时或通道关闭抛错。 */
  waitForEvent(names: readonly string[], timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timer)
        clearInterval(poll)
        this.waiter = undefined
      }
      const timer = setTimeout(() => {
        finish()
        reject(new Error("等待通道结束超时"))
      }, timeoutMs)
      // 事件可能在 waitFor 之前就已经到达，先扫一遍缓冲。
      const scan = (): string => {
        for (const message of this.messages) {
          const event = eventOf(message)
          if (names.includes(event)) return event
        }
        return ""
      }
      const poll = setInterval(() => {
        const hit = scan()
        if (hit !== "") {
          finish()
          resolve(hit)
          return
        }
        if (this.closed) {
          finish()
          reject(new Error("通道已关闭，未收到结束事件"))
        }
      }, 120)
      this.waiter = (message) => {
        const event = eventOf(message)
        if (names.includes(event)) {
          finish()
          resolve(event)
        }
      }
      const immediate = scan()
      if (immediate !== "") {
        finish()
        resolve(immediate)
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.socket.write(encodeFrame(OPCODE_CLOSE, ""))
    } catch {
      // 已经断了。
    }
    this.socket.end()
    this.socket.destroy()
  }

  private consume(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const parsed = readFrame(this.buffer)
      if (parsed === undefined) return
      const { frame, rest } = parsed
      this.buffer = rest
      if (frame.opcode === OPCODE_PING) {
        try {
          this.socket.write(encodeFrame(OPCODE_PONG, frame.payload.toString("utf8")))
        } catch {
          // 忽略。
        }
        continue
      }
      if (frame.opcode === OPCODE_PONG) continue
      if (frame.opcode === OPCODE_CLOSE) {
        this.closed = true
        this.socket.end()
        return
      }
      if (frame.opcode !== OPCODE_TEXT && frame.opcode !== 0x2) continue
      this.fragments.push(frame.payload)
      if (!frame.fin) continue
      const merged = Buffer.concat(this.fragments).toString("utf8")
      this.fragments = []
      this.messages.push(merged)
      if (this.messages.length > 64) this.messages.shift()
      this.waiter?.(merged)
      if (this.closed) return
    }
  }
}
