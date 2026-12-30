/**
 * 早期流式合并器（port 自参考项目 `internal/server/early_stream.go`）。
 *
 * 同时消费 realtime WebSocket delta 与公开 SSE 增量：
 * - realtime 提供 reasoning / message_user 终态文本 / 原生 tool_use / run-end / turn-end；
 * - 公开 SSE 提供权威 transcript 增量（realtime 不可用或滞后时仍可流式）；
 * - 两路文本按已下发字节前缀合并，重复部分不重发，分歧的一路自动停用；
 * - terminalOnly 模型（默认 deepseek/）不下发 tentative text-delta，只下发终态 message_user。
 */
import { nativeCallsEnvelope, type NativeToolResolver, type OpenAiToolCall } from "./chat.ts"
import { FinalTextTracker, type RealtimeDelta } from "./realtime.ts"

export interface EarlyStreamOptions {
  /** 只流式下发终态 message_user 文本（跳过 provisional text-delta）。 */
  terminalOnly?: boolean
  resolver?: NativeToolResolver | null
  emitText: (text: string) => void
  emitReasoning: (text: string) => void
}

export interface RealtimeApplyResult {
  chunk: string
  reasoning: string
  runEnded: boolean
  finalMsgSeen: boolean
}

function asRecord(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

export class EarlyStream {
  private readonly tracker = new FinalTextTracker()
  private clientText = ""
  private reasoningText = ""
  private rtOffset = 0
  private pubOffset = 0
  private rtStopped = false
  private pubStopped = false
  private readonly nativeKeys = new Set<string>()
  private readonly nativeSigs = new Set<string>()
  private nativeList: OpenAiToolCall[] = []
  private terminalEventId = ""
  private turnOutcome = ""
  private runEndedFlag = false
  private finalSeen = false
  private readonly terminalOnly: boolean
  private readonly resolver: NativeToolResolver | null
  private readonly emitText: (text: string) => void
  private readonly emitReasoning: (text: string) => void

  constructor(options: EarlyStreamOptions) {
    this.terminalOnly = options.terminalOnly === true
    this.resolver = options.resolver ?? null
    this.emitText = options.emitText
    this.emitReasoning = options.emitReasoning
  }

  /** 已实际下发给客户端的正文。 */
  text(): string {
    return this.clientText
  }

  reasoning(): string {
    return this.reasoningText
  }

  hasContent(): boolean {
    return this.clientText.length > 0
  }

  runEnded(): boolean {
    return this.runEndedFlag
  }

  finalMsgSeen(): boolean {
    return this.finalSeen
  }

  terminalEvent(): { id: string; outcome: string } {
    return { id: this.terminalEventId, outcome: this.turnOutcome }
  }

  nativeCalls(): OpenAiToolCall[] {
    return [...this.nativeList]
  }

  nativeEnvelope(): string {
    return nativeCallsEnvelope(this.nativeList)
  }

  /** 记录原生 tool_use（realtime tool-call 或轮询 assistant 块）。 */
  noteNativeToolCall(eventKey: string, name: string, input: unknown): boolean {
    if (this.resolver === null) return false
    const call = this.resolver.resolve(name, input)
    if (call === null) return false
    const sig = `s:${call.function.name}\u0000${call.function.arguments}`
    if (this.nativeSigs.has(sig)) return false
    if (eventKey !== "" && this.nativeKeys.has(`k:${eventKey}`)) return false
    this.nativeSigs.add(sig)
    if (eventKey !== "") this.nativeKeys.add(`k:${eventKey}`)
    this.nativeList.push(call)
    return true
  }

  /** 把合成 envelope 直接交给底层 sink（ToolGate），不计入已下发正文。 */
  deliverEnvelope(text: string): void {
    if (text === "") return
    this.emitText(text)
  }

  /** 消费一个 realtime delta。 */
  applyRealtimeDelta(d: RealtimeDelta): RealtimeApplyResult {
    const result: RealtimeApplyResult = {
      chunk: "",
      reasoning: "",
      runEnded: false,
      finalMsgSeen: this.finalSeen,
    }
    if (d.type === "run-end") {
      this.runEndedFlag = true
      result.runEnded = true
      return result
    }
    if (d.type === "turn-end") {
      if (d.eventId !== "") {
        this.terminalEventId = d.eventId
        this.turnOutcome = d.outcome
      }
      return result
    }
    if (d.type !== "llm-event") return result
    const ev = d.event
    if (this.terminalOnly && ev.type === "text-delta") {
      return result
    }
    if (ev.type === "tool-call" && ev.name !== "" && ev.name !== "message_user") {
      this.noteNativeToolCall(ev.id, ev.name, ev.input)
    }
    if (ev.type === "reasoning-delta" && ev.text !== "") {
      this.reasoningText += ev.text
      this.emitReasoning(ev.text)
      result.reasoning = ev.text
    }
    if (ev.type === "tool-call" && ev.name === "message_user") {
      const input =
        typeof ev.input === "string"
          ? (() => {
              try {
                return asRecord(JSON.parse(ev.input))
              } catch {
                return {}
              }
            })()
          : asRecord(ev.input)
      const state = typeof input["state"] === "string" ? input["state"] : ""
      if (state === "final" || state === "needs_you") {
        this.finalSeen = true
        result.finalMsgSeen = true
      }
    }
    const chunk = this.tracker.apply(d)
    if (chunk !== "") {
      this.append("rt", chunk)
      result.chunk = chunk
    }
    return result
  }

  /** 消费公开 SSE 文本增量（权威 transcript）。 */
  applyPublicDelta(chunk: string): void {
    if (chunk === "") return
    this.append("pub", chunk)
  }

  private append(source: "rt" | "pub", chunk: string): void {
    if (chunk === "") return
    const stopped = source === "rt" ? this.rtStopped : this.pubStopped
    if (stopped) return
    let offset = source === "rt" ? this.rtOffset : this.pubOffset
    const delivered = this.clientText
    const avail = delivered.length - offset
    if (avail < 0) {
      if (source === "rt") this.rtStopped = true
      else this.pubStopped = true
      return
    }
    const n = Math.min(chunk.length, avail)
    if (chunk.slice(0, n) !== delivered.slice(offset, offset + n)) {
      if (source === "rt") this.rtStopped = true
      else this.pubStopped = true
      return
    }
    offset += chunk.length
    if (source === "rt") this.rtOffset = offset
    else this.pubOffset = offset
    const rest = chunk.slice(n)
    if (rest === "") return
    this.clientText += rest
    this.emitText(rest)
  }
}
