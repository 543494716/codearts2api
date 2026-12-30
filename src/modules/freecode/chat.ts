/**
 * freecode 对话流水线（`freecode/<model>` 的 `/v1/chat/completions` 实现）。
 *
 * 流程：解析别名 → 每日模型校验 → 把 messages/tools 渲染成提示词（RELAY 工具桥接）
 * → 长文本分片/截断 → 选号（指定账号或轮换，跳过冷却/失效）→ 单账号 FIFO 排队 →
 * 建 WS 收快照/ready → REST 提交 prompt → reducer 解析事件（超时/断线回退 REST 快照轮询）
 * → 仅最终分片把增量文本/思考/工具调用写成 OpenAI SSE 或聚合为非流式 →
 * 失败按错误分类冷却并在尚未输出前切换账号重试。
 */
import type { ServerResponse } from "node:http"

import { channelErrorBody, completionId, fail, writeJson } from "../parallel-kit/http.ts"
import type { ParsedProxyUrl } from "../raccoon-proxy/proxy-transport.ts"
import { buildPromptChunks, FreecodePromptTooLongError, truncatePromptText } from "./conversation.ts"
import {
  classifyFreecodeError,
  errorPayloadFields,
  freecodeErrorFromPayload,
  FreecodeApiError,
  FREECODE_HARD_PROMPT_LIMIT,
  FREECODE_PREFIX,
  resolveRequestedModel,
  type FreecodeErrorInfo,
  type FreecodeModelInfo,
  type FreecodeSettings,
  type FreecodeUpstreamConfig,
} from "./protocol.ts"
import {
  buildPromptPayload,
  ToolCallStreamParser,
  type FreecodePromptPayload,
  type FreecodeToolCall,
} from "./prompt-bridge.ts"
import type { FreecodeClient } from "./upstream.ts"
import { FreecodeConversation, FreecodeFrameDecoder, FreecodeSocket, type FreecodeMessageState } from "./ws.ts"

export const WS_OPEN_TIMEOUT_MS = 20_000
export const WS_READY_TIMEOUT_MS = 12_000
export const WS_RECV_TIMEOUT_MS = 15_000
export const SNAPSHOT_POLL_INTERVAL_MS = 1_500
export const NON_FINAL_CHUNK_TIMEOUT_MS = 45_000
export const WS_PING_INTERVAL_MS = 20_000
/** 纯网络类失败时同一账号的即时重试次数（避免单账号被瞬时断连直接冷却）。 */
const SAME_ACCOUNT_NETWORK_RETRIES = 1
const SAME_ACCOUNT_RETRY_DELAY_MS = 400
/** 上游 workspace_turn_busy 等忙碌错误的同账号退避重试（参考实现为 4 次尝试）。 */
const BUSY_RETRIES = 3
const BUSY_RETRY_BASE_MS = 2500

/* ---------------------------------------------------------- 会话 SDK 依赖注入 */

export interface FreecodeChatAccount {
  id: string
  cookie: string
}

export interface FreecodeChatDeps {
  settings(): FreecodeSettings
  upstreamConfig: FreecodeUpstreamConfig
  /** 渠道级代理（每次调用读取最新设置；未启用返回 undefined）。 */
  proxy(): ParsedProxyUrl | undefined
  /** 选下一个可用账号（跳过已尝试/冷却/失效账号）。 */
  pickAccount(exclude: Set<string>): FreecodeChatAccount | undefined
  /** 构造账号客户端（注入 Cookie 续期回写）。 */
  clientFor(account: FreecodeChatAccount): FreecodeClient
  /** 对话失败回写（冷却、标记失效等）。 */
  reportError(accountId: string, info: FreecodeErrorInfo): void
  reportSuccess(accountId: string): void
  /** 取账号的暖项目/子对话管理器。 */
  conversationFor(accountId: string): {
    ensure(): Promise<{ projectId: string; chatId: string }>
    invalidate(): void
    resetChat?(): void
  }
  /** 当前模型目录（用于内置别名 / 标签匹配与默认模型）。 */
  models?(): FreecodeModelInfo[]
  defaultModel?(): string
  /** 每日模型名校验：不匹配时写 400 并返回 true。 */
  checkModel(res: any, requested: string): Promise<boolean>
  logger?: { warn?(message: string): void; info?(message: string): void }
}

export type FreecodeChatHandler = (
  res: ServerResponse,
  body: any,
  model: string,
  signal?: AbortSignal,
  headers?: Record<string, any>,
) => Promise<void>

class ClientAbortedError extends Error {
  constructor() {
    super("客户端已断开")
    this.name = "ClientAbortedError"
  }
}

function stripFreecodePrefix(model: string, prefix = FREECODE_PREFIX): string {
  return model.startsWith(`${prefix}/`) ? model.slice(prefix.length + 1) : model
}

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    timer.unref?.()
  })
}

/** 仅纯网络/连接类错误值得同账号立即重试；限流、鉴权、业务错误仍直接切换账号。 */
function isNetworkRetryable(info: FreecodeErrorInfo): boolean {
  return (
    info.retryable &&
    (info.code === "network_unavailable" ||
      info.code === "connection_timeout" ||
      info.code === "auth_network_unavailable")
  )
}

/* ---------------------------------------------------------- 账号排队 */

/**
 * 单账号 FIFO 串行队列：同一账号的对话请求顺序执行，等待超时直接返回 409（账号正忙）。
 * 队列挂在创建 chatHandler 的闭包里，同一渠道实例共享。
 */
export class AccountQueue {
  private tails = new Map<string, Promise<void>>()

  async run<T>(key: string, waitMs: number, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    this.tails.set(
      key,
      previous.then(() => gate),
    )
    try {
      await this.waitFor(previous, waitMs, signal)
    } catch (error) {
      release()
      throw error
    }
    try {
      return await task()
    } finally {
      release()
    }
  }

  private waitFor(previous: Promise<void>, waitMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new ClientAbortedError())
        return
      }
      if (waitMs <= 0) {
        resolve()
        return
      }
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        fn()
      }
      const onAbort = () => finish(() => reject(new ClientAbortedError()))
      const timer = setTimeout(() => finish(() => reject(fail("Freecode 账号正忙，排队等待超时", 409))), waitMs)
      timer.unref?.()
      signal?.addEventListener("abort", onAbort, { once: true })
      previous.then(
        () => finish(resolve),
        () => finish(resolve),
      )
    })
  }
}

/* ---------------------------------------------------------- 分片策略 */

export function preparePromptChunks(
  text: string,
  settings: Pick<FreecodeSettings, "longPromptMode" | "maxPromptChars" | "maxPromptChunks">,
): string[] {
  const limit = Math.min(FREECODE_HARD_PROMPT_LIMIT, Math.max(200, Math.floor(settings.maxPromptChars)))
  if (text.length <= limit) return [text]
  if (settings.longPromptMode === "reject") {
    throw new FreecodePromptTooLongError(
      `提示词长度 ${text.length} 字符超过上限 ${limit}（longPromptMode=reject）；请缩减对话历史或调整 maxPromptChars`,
    )
  }
  if (settings.longPromptMode === "truncate") return [truncatePromptText(text, limit)]
  return buildPromptChunks(text, limit, settings.maxPromptChunks)
}

/* ---------------------------------------------------------- 响应写出 */

export interface TurnUsage {
  promptTokens: number
  completionTokens: number
  reasoningTokens: number
  cachedTokens: number
}

function toOpenAiUsage(usage: TurnUsage): Record<string, unknown> {
  const prompt = Math.max(0, Math.round(usage.promptTokens))
  const completion = Math.max(0, Math.round(usage.completionTokens))
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: Math.max(0, Math.round(usage.cachedTokens)) },
    completion_tokens_details: { reasoning_tokens: Math.max(0, Math.round(usage.reasoningTokens)) },
  }
}

const EMPTY_USAGE: TurnUsage = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0 }

export interface CompletionResult {
  text: string
  reasoning: string
  calls: FreecodeToolCall[]
  usage: TurnUsage
  fallbackFrom?: string
}

/** 对话输出协议适配器：Chat Completions 与 Responses API 共用同一条上游流水线。 */
export interface CompletionSink {
  readonly stream: boolean
  readonly startedWriting: boolean
  readonly finished: boolean
  writeReasoning(delta: string): void
  writeText(delta: string): void
  writeToolCalls(calls: FreecodeToolCall[]): void
  finalize(result: CompletionResult): void
  failWith(info: FreecodeErrorInfo): void
}

/** 统一处理流式 SSE 与非流式 JSON 输出；记录是否已写出内容以决定能否换号。 */
export class OpenAiResponse implements CompletionSink {
  readonly id = completionId("chatcmpl")
  readonly created = Math.floor(Date.now() / 1000)
  private started = false
  private roleSent = false
  private toolCallIndex = 0
  private ended = false
  private readonly includeUsage: boolean

  constructor(
    private readonly res: any,
    private readonly model: string,
    readonly stream: boolean,
    streamOptions?: unknown,
  ) {
    this.includeUsage = stream && asRecord(streamOptions).include_usage === true
  }

  get startedWriting(): boolean {
    return this.started
  }

  get finished(): boolean {
    return this.ended
  }

  private startStream(): void {
    if (this.started) return
    this.started = true
    this.res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
  }

  private writeChunk(
    delta: Record<string, unknown>,
    finishReason: string | null,
    options: { usage?: Record<string, unknown>; fallbackFrom?: string; emptyChoices?: boolean } = {},
  ): void {
    const payload: Record<string, unknown> = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: options.emptyChoices === true ? [] : [{ index: 0, delta, finish_reason: finishReason }],
    }
    if (options.usage !== undefined) payload.usage = options.usage
    if (options.fallbackFrom !== undefined) payload.fallback_from = options.fallbackFrom
    this.res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }

  private withRole(delta: Record<string, unknown>): Record<string, unknown> {
    if (this.roleSent) return delta
    this.roleSent = true
    return { role: "assistant", ...delta }
  }

  writeReasoning(delta: string): void {
    if (delta === "" || this.ended) return
    if (!this.stream) return
    this.startStream()
    this.writeChunk(this.withRole({ reasoning_content: delta }), null)
  }

  writeText(delta: string): void {
    if (delta === "" || this.ended) return
    if (!this.stream) return
    this.startStream()
    this.writeChunk(this.withRole({ content: delta }), null)
  }

  writeToolCalls(calls: FreecodeToolCall[]): void {
    if (calls.length === 0 || this.ended) return
    if (!this.stream) return
    this.startStream()
    for (const call of calls) {
      const index = this.toolCallIndex
      this.toolCallIndex += 1
      const delta = this.withRole({
        tool_calls: [
          {
            index,
            id: call.id,
            type: "function",
            function: { name: call.function.name, arguments: call.function.arguments },
          },
        ],
      })
      this.writeChunk(delta, null)
    }
  }

  finalize(result: CompletionResult): void {
    if (this.ended) return
    const finishReason = result.calls.length > 0 ? "tool_calls" : "stop"
    const usage = toOpenAiUsage(result.usage)
    if (!this.stream) {
      const message: Record<string, unknown> = {
        role: "assistant",
        content: result.text === "" && result.calls.length > 0 ? null : result.text,
      }
      if (result.reasoning !== "") message.reasoning_content = result.reasoning
      if (result.calls.length > 0) message.tool_calls = result.calls
      const payload: Record<string, unknown> = {
        id: this.id,
        object: "chat.completion",
        created: this.created,
        model: this.model,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage,
      }
      if (result.fallbackFrom !== undefined) payload.fallback_from = result.fallbackFrom
      this.ended = true
      writeJson(this.res, 200, payload)
      return
    }
    this.startStream()
    if (!this.roleSent) this.writeChunk(this.withRole({ content: "" }), null)
    this.writeChunk({}, finishReason, { fallbackFrom: result.fallbackFrom })
    if (this.includeUsage) this.writeChunk({}, null, { usage, emptyChoices: true })
    this.res.write("data: [DONE]\n\n")
    this.ended = true
    try {
      this.res.end()
    } catch {
      /* 连接已关闭 */
    }
  }

  failWith(info: FreecodeErrorInfo): void {
    if (this.ended) return
    this.ended = true
    if (this.started) {
      if (this.stream) {
        try {
          this.res.write(
            `data: ${JSON.stringify({ error: { message: info.message, type: "upstream_error", code: info.code } })}\n\n`,
          )
          this.res.write("data: [DONE]\n\n")
          this.res.end()
        } catch {
          /* 连接已关闭 */
        }
      }
      return
    }
    writeJson(this.res, info.clientStatus, channelErrorBody(info.clientStatus, info.message, info.code))
  }
}

/** 单次尝试的输出缓冲：reasoning 原样累加；文本经过工具解析器拆出 tool_calls。 */
class AttemptWriter {
  reasoning = ""
  text = ""
  calls: FreecodeToolCall[] = []
  private parser: ToolCallStreamParser | undefined

  constructor(
    private readonly stream: boolean,
    private readonly sink: CompletionSink,
    toolsEnabled: boolean,
    aliasToOrig: Map<string, string>,
  ) {
    if (toolsEnabled) this.parser = new ToolCallStreamParser(aliasToOrig)
  }

  emitReasoning(delta: string): void {
    if (delta === "") return
    this.reasoning += delta
    if (this.stream) this.sink.writeReasoning(delta)
  }

  emitText(chunk: string): void {
    if (chunk === "") return
    if (this.parser === undefined) {
      this.text += chunk
      if (this.stream) this.sink.writeText(chunk)
      return
    }
    const out = this.parser.feed(chunk)
    if (out.text !== "") {
      this.text += out.text
      if (this.stream) this.sink.writeText(out.text)
    }
    if (out.calls.length > 0) {
      this.calls.push(...out.calls)
      if (this.stream) this.sink.writeToolCalls(out.calls)
    }
  }

  finishParser(): void {
    if (this.parser === undefined) return
    const out = this.parser.finalize()
    this.parser = undefined
    if (out.text !== "") {
      this.text += out.text
      if (this.stream) this.sink.writeText(out.text)
    }
    if (out.calls.length > 0) {
      this.calls.push(...out.calls)
      if (this.stream) this.sink.writeToolCalls(out.calls)
    }
  }
}

/* ---------------------------------------------------------- 事件流读取 */

type NextResult = { kind: "frame"; frame: any } | { kind: "timeout" } | { kind: "closed"; error?: Error }

/** 把 WS 文本块解码成事件帧队列，供 `next(timeoutMs)` 消费。 */
export class FrameQueue {
  private frames: any[] = []
  private waiters: Array<(result: NextResult) => void> = []
  private decoder = new FreecodeFrameDecoder()
  private closed = false
  private closeError: Error | undefined

  push(text: string): void {
    for (const frame of this.decoder.feed(text)) this.deliver(frame)
  }

  close(error?: Error): void {
    if (this.closed) return
    this.closed = true
    this.closeError = error
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter({ kind: "closed", error })
  }

  /** 取出当前已解码但尚未消费的帧（不等待）。 */
  drainFrames(): any[] {
    const frames = this.frames
    this.frames = []
    return frames
  }

  private deliver(frame: any): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ kind: "frame", frame })
    else this.frames.push(frame)
  }

  next(timeoutMs: number): Promise<NextResult> {
    if (this.frames.length > 0) return Promise.resolve({ kind: "frame", frame: this.frames.shift() })
    if (this.closed) return Promise.resolve({ kind: "closed", error: this.closeError })
    if (timeoutMs <= 0) return Promise.resolve({ kind: "timeout" })
    return new Promise<NextResult>((resolve) => {
      let settled = false
      let waiter: (result: NextResult) => void
      const done = (result: NextResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.waiters = this.waiters.filter((item) => item !== waiter)
        resolve(result)
      }
      const timer = setTimeout(() => done({ kind: "timeout" }), timeoutMs)
      timer.unref?.()
      waiter = (result: NextResult) => done(result)
      this.waiters.push(waiter)
    })
  }
}

async function openEventStream(
  client: FreecodeClient,
  url: string,
  queue: FrameQueue,
  options: { proxy?: ParsedProxyUrl; signal?: AbortSignal },
): Promise<FreecodeSocket> {
  return FreecodeSocket.connect(
    url,
    {
      onText: (data) => queue.push(data),
      onClose: (error) => queue.close(error),
    },
    {
      headers: client.wsHeaders(),
      timeoutMs: WS_OPEN_TIMEOUT_MS,
      proxy: options.proxy,
      signal: options.signal,
      pingIntervalMs: WS_PING_INTERVAL_MS,
    },
  )
}

/** 等待 `ready`（含初始快照）；超时/未收到时不报错（由调用方用 REST 快照补足旧消息集合）。 */
async function waitForReady(
  queue: FrameQueue,
  conversation: FreecodeConversation,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (signal.aborted) throw new ClientAbortedError()
    const remaining = timeoutMs - (Date.now() - startedAt)
    const result = await queue.next(Math.min(500, Math.max(1, remaining)))
    if (result.kind === "timeout") continue
    if (result.kind === "closed") {
      if (conversation.messages.length > 0 || conversation.isReady) return
      throw new FreecodeApiError(
        classifyFreecodeError({ code: "network_unavailable", message: "Freecode 事件流在握手后关闭", status: 0 }),
      )
    }
    conversation.applyFrame(result.frame)
    if (conversation.isReady) return
  }
}

/* ---------------------------------------------------------- 回合终态与错误 */

function turnErrorFromMessages(messages: FreecodeMessageState[]): Record<string, any> | undefined {
  for (const message of messages) {
    if (message.error !== undefined && (message.error["code"] || message.error["message"])) return message.error
  }
  return undefined
}

/** 提取本轮错误（idle 消息错误 / taskTurn / status / assistant 消息错误）。 */
export function extractTurnError(
  conversation: FreecodeConversation,
  submittedPromptId: string,
  preExisting: Set<string>,
): FreecodeApiError | undefined {
  const idle = conversation.idleMessagesAfter(submittedPromptId, preExisting)
  const assistants = conversation.assistantMessagesAfter(submittedPromptId, preExisting)
  const status = conversation.status
  const taskOutcome = typeof status.taskTurn?.outcome === "string" ? status.taskTurn.outcome : ""
  const idleFailed = idle.some((message) => message.outcome === "failed" || message.outcome === "error")
  const taskFailed = taskOutcome === "failed" || taskOutcome === "error"
  const errorObject =
    turnErrorFromMessages(idle) ??
    (asRecord(status.taskTurn?.["error"]).code || asRecord(status.taskTurn?.["error"]).message
      ? asRecord(status.taskTurn?.["error"])
      : undefined) ??
    (asRecord(status["error"]).code || asRecord(status["error"]).message ? asRecord(status["error"]) : undefined) ??
    turnErrorFromMessages(assistants)
  if (errorObject !== undefined) {
    const statusCode = typeof errorObject["status"] === "number" ? errorObject["status"] : 0
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 600) {
      return freecodeErrorFromPayload(errorObject, statusCode)
    }
    const fields = errorPayloadFields(errorObject)
    return new FreecodeApiError(
      classifyFreecodeError({
        code: fields.code || "TURN_FAILED",
        message: fields.message,
        resetsAt: fields.resetsAt,
        status: 0,
        now: Date.now(),
      }),
    )
  }
  if (taskFailed || idleFailed) {
    return new FreecodeApiError(
      classifyFreecodeError({
        code: "TURN_FAILED",
        message: idleFailed ? "Freecode 回合失败" : `Freecode 回合失败（${taskOutcome}）`,
        status: 0,
        now: Date.now(),
      }),
    )
  }
  return undefined
}

function turnTimeoutError(): FreecodeApiError {
  return new FreecodeApiError(
    classifyFreecodeError({ code: "TURN_TIMEOUT", message: "Freecode 回合等待超时（未收到完成事件）", status: 504 }),
  )
}

/* ---------------------------------------------------------- 驱动一轮回合 */

interface DriveTurnOptions {
  client: FreecodeClient
  queue: FrameQueue
  conversation: FreecodeConversation
  projectId: string
  chatId: string
  submittedPromptId: string
  preExisting: Set<string>
  signal: AbortSignal
  /** 绝对截止时间（毫秒时间戳）。 */
  deadline: number
  /** 是否把本轮输出写给客户端（仅最终分片为 true）。 */
  emit: boolean
  writer: AttemptWriter
}

async function driveTurn(options: DriveTurnOptions): Promise<void> {
  const {
    client,
    queue,
    conversation,
    projectId,
    chatId,
    submittedPromptId,
    preExisting,
    signal,
    deadline,
    emit,
    writer,
  } = options
  const emitted = new Map<string, { reasoning: number; text: number }>()
  let hasOutput = false
  let statusFrameSeen = false
  let closed = false
  let lastPollError: unknown

  const flush = (): void => {
    for (const entry of conversation.outputEntries(submittedPromptId, preExisting)) {
      const state = emitted.get(entry.messageId) ?? { reasoning: 0, text: 0 }
      if (entry.reasoning.length > state.reasoning) {
        const delta = entry.reasoning.slice(state.reasoning)
        state.reasoning = entry.reasoning.length
        if (delta !== "") {
          hasOutput = true
          if (emit) writer.emitReasoning(delta)
        }
      }
      if (entry.text.length > state.text) {
        const delta = entry.text.slice(state.text)
        state.text = entry.text.length
        if (delta !== "") {
          hasOutput = true
          if (emit) writer.emitText(delta)
        }
      }
      emitted.set(entry.messageId, state)
    }
  }

  const finishIfTerminal = (): boolean => {
    const idle = conversation.idleMessagesAfter(submittedPromptId, preExisting)
    const status = conversation.status
    const outcome = typeof status.taskTurn?.outcome === "string" ? status.taskTurn.outcome : ""
    if (outcome === "failed" || outcome === "error") return true
    if (idle.length > 0) return true
    const assistants = conversation.assistantMessagesAfter(submittedPromptId, preExisting)
    const turnStarted = assistants.length > 0 || status.busy === true
    if (statusFrameSeen && status.busy !== true && (turnStarted || hasOutput)) return true
    return false
  }

  const cancelQuietly = async (): Promise<void> => {
    try {
      await client.cancelConversation(projectId, chatId, AbortSignal.timeout(5000))
    } catch {
      /* 取消失败不影响已决定的错误 */
    }
  }

  const settleTerminal = async (): Promise<void> => {
    const error = extractTurnError(conversation, submittedPromptId, preExisting)
    if (error !== undefined) {
      await cancelQuietly()
      throw error
    }
  }

  for (;;) {
    if (signal.aborted) {
      await cancelQuietly()
      throw new ClientAbortedError()
    }
    if (Date.now() >= deadline) {
      await cancelQuietly()
      const error = extractTurnError(conversation, submittedPromptId, preExisting)
      throw error ?? turnTimeoutError()
    }
    if (closed) {
      // 事件流断开：改用 REST 快照轮询直到终态或超时。
      try {
        const snapshot = await client.getSnapshot(projectId, chatId, signal)
        conversation.applySnapshot(snapshot)
        statusFrameSeen = true
        flush()
        lastPollError = undefined
      } catch (error) {
        if (error instanceof FreecodeApiError && !error.info.retryable) {
          const existing = extractTurnError(conversation, submittedPromptId, preExisting)
          throw existing ?? error
        }
        lastPollError = error
      }
      if (finishIfTerminal()) {
        await settleTerminal()
        return
      }
      await sleep(Math.min(SNAPSHOT_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())))
      continue
    }
    const remaining = deadline - Date.now()
    const result = await queue.next(Math.min(WS_RECV_TIMEOUT_MS, remaining))
    if (result.kind === "frame") {
      const frame = asRecord(result.frame)
      const changed = conversation.applyFrame(result.frame)
      if (changed) flush()
      if (frame["type"] === "status" || frame["type"] === "snapshot") statusFrameSeen = true
      if (finishIfTerminal()) {
        await settleTerminal()
        return
      }
      continue
    }
    if (result.kind === "closed") {
      closed = true
      continue
    }
    // 单次 recv 超时：拉一次 REST 快照灌入 reducer。
    try {
      const snapshot = await client.getSnapshot(projectId, chatId, signal)
      conversation.applySnapshot(snapshot)
      statusFrameSeen = true
      flush()
      lastPollError = undefined
    } catch (error) {
      if (error instanceof FreecodeApiError && !error.info.retryable && error.info.kind !== "project_not_found") {
        throw error
      }
      lastPollError = error
    }
    if (finishIfTerminal()) {
      await settleTerminal()
      return
    }
    if (Date.now() >= deadline) {
      await cancelQuietly()
      const existing = extractTurnError(conversation, submittedPromptId, preExisting)
      if (existing !== undefined) throw existing
      if (lastPollError instanceof FreecodeApiError) throw lastPollError
      throw turnTimeoutError()
    }
  }
}

/* ---------------------------------------------------------- 单账号尝试 */

interface AttemptRunOptions {
  sink: CompletionSink
  controller: AbortController
  account: FreecodeChatAccount
  client: FreecodeClient
  manager: {
    ensure(): Promise<{ projectId: string; chatId: string }>
    invalidate(): void
    resetChat?(): void
  }
  proxy: ParsedProxyUrl | undefined
  prompt: FreecodePromptPayload
  resolvedModel: string
  chunks: string[]
  stream: boolean
  settings: FreecodeSettings
}

async function runAccountAttempt(options: AttemptRunOptions): Promise<void> {
  const { sink, controller, client, manager, proxy, prompt, resolvedModel, chunks, stream, settings } = options
  const writer = new AttemptWriter(stream, sink, prompt.toolsEnabled, prompt.aliasToOrig)
  const overallDeadline = Date.now() + settings.generationTimeoutSeconds * 1000
  let projectRetried = false
  let usage: TurnUsage = { ...EMPTY_USAGE }
  let finalStatus: FreecodeConversation["status"] = {}

  for (;;) {
    const target = await manager.ensure()
    try {
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        const isFinal = chunkIndex === chunks.length - 1
        if (controller.signal.aborted) throw new ClientAbortedError()
        if (Date.now() >= overallDeadline) throw turnTimeoutError()
        // 每个分片单独建一条事件流并配独立 reducer，避免上一片的遗留帧（如 idle）干扰下一片。
        const queue = new FrameQueue()
        const socket = await openEventStream(client, client.wsUrl(target.projectId, target.chatId), queue, {
          proxy,
          signal: controller.signal,
        })
        try {
          const conversation = new FreecodeConversation("")
          const readyDeadline = Math.min(overallDeadline, Date.now() + WS_READY_TIMEOUT_MS)
          await waitForReady(queue, conversation, controller.signal, Math.max(1, readyDeadline - Date.now()))
          if (!conversation.isReady && conversation.messages.length === 0) {
            try {
              conversation.applySnapshot(await client.getSnapshot(target.projectId, target.chatId, controller.signal))
            } catch {
              /* 旧消息集合补不上时依赖 submittedPromptId 的消息定位 */
            }
          }
          const preExisting = new Set(conversation.messages.map((message) => message.id))
          const submitted = await client.submitPrompt(
            target.projectId,
            target.chatId,
            {
              text: chunks[chunkIndex]!,
              fundedModel: resolvedModel,
              pluginsMode: settings.pluginsMode,
              files: isFinal ? prompt.files : undefined,
            },
            controller.signal,
          )
          const chunkDeadline = Math.min(
            overallDeadline,
            isFinal ? overallDeadline : Date.now() + NON_FINAL_CHUNK_TIMEOUT_MS,
          )
          await driveTurn({
            client,
            queue,
            conversation,
            projectId: target.projectId,
            chatId: target.chatId,
            submittedPromptId: submitted.submittedPromptId,
            preExisting,
            signal: controller.signal,
            deadline: chunkDeadline,
            emit: isFinal,
            writer,
          })
          // 终态可能先于同一批后续帧（idle / usage 更新）到达：先吸收已入队的剩余帧再聚合。
          for (const frame of queue.drainFrames()) conversation.applyFrame(frame)
          const chunkUsage = conversation.aggregateUsage(submitted.submittedPromptId, preExisting)
          usage = {
            promptTokens: usage.promptTokens + chunkUsage.promptTokens,
            completionTokens: usage.completionTokens + chunkUsage.completionTokens,
            reasoningTokens: usage.reasoningTokens + chunkUsage.reasoningTokens,
            cachedTokens: usage.cachedTokens + chunkUsage.cachedTokens,
          }
          finalStatus = conversation.status
        } finally {
          socket.close()
        }
      }
      writer.finishParser()
      const fallbackRequested = finalStatus.modelFallback?.["requested"]
      const fallbackFrom =
        typeof fallbackRequested === "string" && fallbackRequested !== "" && fallbackRequested !== resolvedModel
          ? fallbackRequested
          : undefined
      sink.finalize({
        text: writer.text,
        reasoning: writer.reasoning,
        calls: writer.calls,
        usage,
        fallbackFrom,
      })
      return
    } catch (error) {
      if (error instanceof FreecodeApiError && error.info.recreateProject && !projectRetried) {
        projectRetried = true
        manager.invalidate()
        continue
      }
      throw error
    }
  }
}

/* ---------------------------------------------------------- 通用请求准备 */

/** Chat Completions 兼容旧版 functions / function_call 转 tools。 */
function chatToolsFromBody(body: any): { tools: unknown[] | undefined; tool_choice: unknown } {
  let tools: unknown[] | undefined = Array.isArray(body?.tools) ? (body.tools as unknown[]) : undefined
  let toolChoice: unknown = body?.tool_choice
  if ((!Array.isArray(tools) || tools.length === 0) && Array.isArray(body?.functions)) {
    const mapped = body.functions
      .filter(
        (fn: any) => fn !== null && typeof fn === "object" && typeof fn.name === "string" && fn.name.trim() !== "",
      )
      .map((fn: any) => ({ type: "function", function: fn }))
    if (mapped.length > 0) {
      tools = mapped
      const fc = body.function_call
      if (fc !== null && typeof fc === "object" && typeof fc.name === "string" && fc.name.trim() !== "") {
        toolChoice = { type: "function", function: { name: fc.name } }
      } else if (fc === "none" || fc === "auto") {
        toolChoice = fc
      }
    }
  }
  return { tools, tool_choice: toolChoice }
}

export interface PreparedCompletion {
  requested: string
  resolvedModel: string
  prompt: FreecodePromptPayload
  chunks: string[]
  stream: boolean
  settings: FreecodeSettings
  displayModel: string
}

/**
 * 模型校验 + 提示词/工具桥接渲染 + 长文本分片（Chat 与 Responses 共用）。
 * 校验失败或输入为空时直接写错误响应并返回 undefined。
 */
export async function prepareFreecodeCompletion(
  deps: FreecodeChatDeps,
  res: ServerResponse,
  model: string,
  chatBody: any,
  emptyMessage: string,
  options: { displayModel?: string } = {},
): Promise<PreparedCompletion | undefined> {
  const settings = deps.settings()
  const rawBare = stripFreecodePrefix(model, `${FREECODE_PREFIX}`).trim()
  const requested = rawBare === "" ? "auto" : rawBare
  const resolvedModel = resolveRequestedModel(
    requested,
    settings.modelAliases,
    deps.models?.() ?? [],
    deps.defaultModel?.() ?? "",
  )
  try {
    if (await deps.checkModel(res, requested)) return undefined
  } catch (error) {
    writeJson(
      res,
      502,
      channelErrorBody(
        502,
        `校验模型目录失败：${error instanceof Error ? error.message : String(error)}`,
        "upstream_error",
      ),
    )
    return undefined
  }
  const messages = Array.isArray(chatBody?.messages) ? chatBody.messages : []
  const { tools, tool_choice } = chatToolsFromBody(chatBody)
  const prompt = buildPromptPayload(messages, { tools, tool_choice })
  if (prompt.text.trim() === "" && prompt.files.length === 0) {
    writeJson(res, 400, channelErrorBody(400, emptyMessage, "invalid_request"))
    return undefined
  }
  let chunks: string[]
  try {
    chunks = preparePromptChunks(prompt.text, settings)
  } catch (error) {
    if (error instanceof FreecodePromptTooLongError) {
      writeJson(res, 400, channelErrorBody(400, error.message, "prompt_too_long"))
      return undefined
    }
    throw error
  }
  const displayModel =
    options.displayModel ??
    (rawBare === "" ? `${FREECODE_PREFIX}/${resolvedModel}` : model.trim() === "" ? resolvedModel : model)
  return {
    requested,
    resolvedModel,
    prompt,
    chunks,
    stream: chatBody?.stream === true,
    settings,
    displayModel,
  }
}

/* ---------------------------------------------------------- 账号执行循环 */

export interface RunCompletionRequest extends PreparedCompletion {
  res: ServerResponse
  sink: CompletionSink
  signal?: AbortSignal
}

/** Chat / Responses 共用的账号选择、排队、重试与错误回写。 */
export async function runFreecodeCompletion(
  deps: FreecodeChatDeps,
  accountQueue: AccountQueue,
  request: RunCompletionRequest,
): Promise<void> {
  const { res, sink, prompt, resolvedModel, chunks, stream, settings, signal } = request
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  if (signal !== undefined) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener("abort", onExternalAbort, { once: true })
  }
  const resAny = res as any
  const onResClose = () => {
    if (!sink.finished && resAny.writableEnded !== true) controller.abort()
  }
  if (typeof resAny.once === "function") resAny.once("close", onResClose)

  try {
    const proxy = deps.proxy()
    const tried = new Set<string>()
    let lastError: FreecodeErrorInfo | undefined
    const maxAttempts = 1 + Math.max(0, settings.maxAccountRetries)
    for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex += 1) {
      if (controller.signal.aborted) return
      const account = deps.pickAccount(tried)
      if (account === undefined) break
      tried.add(account.id)
      const client = deps.clientFor(account)
      const manager = deps.conversationFor(account.id)
      const attempt = async (): Promise<void> => {
        await runAccountAttempt({
          sink,
          controller,
          account,
          client,
          manager,
          proxy,
          prompt,
          resolvedModel,
          chunks,
          stream,
          settings,
        })
      }
      let networkRetriesLeft = SAME_ACCOUNT_NETWORK_RETRIES
      let busyRetriesLeft = BUSY_RETRIES
      let busyAttempt = 0
      for (;;) {
        try {
          if (settings.serializePerAccount) {
            await accountQueue.run(account.id, settings.queueWaitSeconds * 1000, controller.signal, attempt)
          } else {
            await attempt()
          }
          deps.reportSuccess(account.id)
          return
        } catch (error) {
          if (error instanceof ClientAbortedError || controller.signal.aborted) return
          const info =
            error instanceof FreecodeApiError
              ? error.info
              : classifyFreecodeError({
                  code: "network_unavailable",
                  message: error instanceof Error ? error.message : String(error),
                  status: 0,
                })
          if (sink.startedWriting) {
            deps.reportError(account.id, info)
            lastError = info
            sink.failWith(info)
            return
          }
          if (!info.retryable) {
            deps.reportError(account.id, info)
            lastError = info
            sink.failWith(info)
            return
          }
          if (info.kind === "busy" && busyRetriesLeft > 0) {
            busyRetriesLeft -= 1
            busyAttempt += 1
            deps.logger?.warn?.(
              `[freecode] 账号 ${account.id} 正忙（${info.code}：${info.message}），${busyAttempt}/${BUSY_RETRIES} 次退避重试`,
            )
            await sleep(BUSY_RETRY_BASE_MS * busyAttempt)
            if (controller.signal.aborted) return
            manager.resetChat?.()
            continue
          }
          if (isNetworkRetryable(info) && networkRetriesLeft > 0) {
            networkRetriesLeft -= 1
            deps.logger?.warn?.(
              `[freecode] 账号 ${account.id} 网络请求失败（${info.code}：${info.message}），重试同一账号`,
            )
            await sleep(SAME_ACCOUNT_RETRY_DELAY_MS)
            if (controller.signal.aborted) return
            continue
          }
          deps.reportError(account.id, info)
          lastError = info
          deps.logger?.warn?.(
            `[freecode] 账号 ${account.id} 请求失败（${info.code}：${info.message}），尝试切换下一个账号`,
          )
          break
        }
      }
    }
    if (lastError !== undefined) {
      sink.failWith(lastError)
      return
    }
    sink.failWith({
      kind: "unknown",
      code: "no_available_account",
      message: "没有可用的 Freecode 账号：请先登录或导入账号，或等待冷却结束 / 重新登录失效账号",
      clientStatus: 503,
      cooldownMs: 0,
      retryable: false,
      disableAccount: false,
      recreateProject: false,
      resetsAt: 0,
    })
    return
  } finally {
    signal?.removeEventListener("abort", onExternalAbort)
    if (typeof resAny.removeListener === "function") resAny.removeListener("close", onResClose)
  }
}

/* ---------------------------------------------------------- Chat 入口 */

export function createChatHandler(
  deps: FreecodeChatDeps,
  accountQueue: AccountQueue = new AccountQueue(),
): FreecodeChatHandler {
  return async function handleChat(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    _headers?: Record<string, any>,
  ): Promise<void> {
    const prepared = await prepareFreecodeCompletion(deps, res, model, body, "messages 为空或没有可发送的文本/图片内容")
    if (prepared === undefined) return
    const sink = new OpenAiResponse(res, prepared.displayModel, prepared.stream, body?.stream_options)
    await runFreecodeCompletion(deps, accountQueue, {
      ...prepared,
      res,
      sink,
      signal,
    })
  }
}

export { stripFreecodePrefix }
