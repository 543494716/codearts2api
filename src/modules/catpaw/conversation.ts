/**
 * CatPaw（妙手）对话转发：决定请求是新会话、会话续接还是工具结果续接，
 * 按网关状态机发请求，并把累计的 SSE 帧转成 OpenAI delta。
 *
 * 请求序列：
 *   new conversation     round(全量历史) → event(running) → turn → terminal
 *   session continuation round(新消息)   → event(running) → turn → terminal
 *   tool continuation    turn(工具结果)  → terminal（无 round、无 running）
 *
 * 移植自 magpie-catpaw-auth 的 conversation.mjs。
 */
import { randomUUID } from "node:crypto"

import { buildToolConfigs, fingerprintOf, prepareMessages, RequestError, type ToolChoice } from "./shape.ts"
import type { ConversationRecord, Registry } from "./registry.ts"

const REQUEST_TIMEOUT_MS = 30 * 1000
const STOP_TIMEOUT_MS = 3 * 1000

const SOURCE = "CatX"
const MODE = "CATX_APP"
const TOOL_VERSION = "2.0.2"
const PERMISSION_MODE = "unsafeBypassPermissions"
const ROUND_PATH = "/api/agent/conversation/round"
const EVENT_PATH = "/api/agent/conversation/event"
const TURN_PATH = "/api/agent/conversation/turn"
const STOP_PATH = "/api/agent/conversation/turn/stop"

export class UpstreamError extends Error {
  status: number
  code: any
  constructor(status: number, message: string, code?: any) {
    super(message)
    this.status = status
    this.code = code
  }
}

const isUpstreamError = (error: unknown) => error instanceof UpstreamError || error instanceof RequestError

const errorStatus = (status: any): number => (Number.isInteger(status) && status >= 100 && status < 600 ? status : 502)

const textOf = (value: any): string => (typeof value === "string" ? value.trim() : "")

export interface GatewayClient {
  request(path: string, body: any, accept: string, timeout: number): Promise<{ status: number; text: string }>
  stream(path: string, body: any, signal?: AbortSignal): Promise<Response>
  modelTypeOf(model: string): number
}

export interface TurnDelta {
  text?: string
  reasoning?: string
  toolCalls?: any[]
}

export interface ToolCallAnswer {
  index: number
  id: string
  name: string
  arguments: string
}

export interface TurnAnswer {
  text: string
  reasoning: string
  calls: ToolCallAnswer[]
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null
}

// ── the gateway calls ───────────────────────────────────────────────────────

async function postJson(client: GatewayClient, path: string, body: any, timeout = REQUEST_TIMEOUT_MS): Promise<any> {
  const { status, text } = await client.request(path, body, "application/json", timeout)
  let payload: any
  try {
    payload = JSON.parse(text || "{}")
  } catch {
    throw new UpstreamError(502, `妙手 ${path} 返回了无法解析的内容（HTTP ${status}）`)
  }
  const message = textOf(payload?.msg) || textOf(payload?.message) || textOf(payload?.error?.message)
  if (status < 200 || status >= 300)
    throw new UpstreamError(
      status >= 400 && status < 500 ? status : 502,
      `妙手 ${path} 失败：HTTP ${status}${message ? ` ${message}` : ""}`,
      payload?.code,
    )
  const code = payload?.code
  if (typeof code === "number" && code !== 0 && code !== 200)
    throw new UpstreamError(errorStatus(payload.httpStatus), `妙手 ${path} 失败：${message || `code=${code}`}`, code)
  return payload
}

async function reportTerminal(
  client: GatewayClient,
  conversationId: string,
  status: string,
  extra: Record<string, any> = {},
): Promise<void> {
  if (!conversationId) return
  try {
    await client.request(
      EVENT_PATH,
      { conversationId, eventType: "conversation", data: { status, ...extra } },
      "application/json",
      REQUEST_TIMEOUT_MS,
    )
  } catch {
    /* a report the gateway does not take must not fail an answer that is already made */
  }
}

async function stopTurn(client: GatewayClient, conversationId: string, turnRequestId: string): Promise<void> {
  if (!conversationId || !turnRequestId) return
  try {
    await client.request(STOP_PATH, { conversationId, turnRequestId }, "application/json", STOP_TIMEOUT_MS)
  } catch {
    /* ignore */
  }
}

// ── deciding what this request is ───────────────────────────────────────────

export function continuationOf(
  history: any[],
  registry: Registry,
  accountId: string,
): { record: ConversationRecord; callIds: string[]; assistantAt: number } | null {
  let assistantAt = -1
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]
    if (message.role === "tool") continue
    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      assistantAt = index
      break
    }
    return null
  }
  if (assistantAt < 0) return null
  const callIds = history[assistantAt].tool_calls.map((call: any) => String(call.id ?? ""))
  const answered = new Set(history.slice(assistantAt + 1).map((message: any) => String(message.tool_call_id ?? "")))
  if (callIds.some((callId: string) => !answered.has(callId))) return null
  const record = registry.byToolCallIds(callIds, accountId)
  if (!record) return null
  const pending = callIds.filter((callId: string) => record.pendingCallIds.includes(callId))
  return pending.length > 0 ? { record, callIds: pending, assistantAt } : null
}

// ── reading one turn's stream ───────────────────────────────────────────────

function deltaSince(previous: string, current: string): string | null {
  if (current === previous) return null
  return current.startsWith(previous) ? current.slice(previous.length) : current
}

function usageOf(frame: any): TurnAnswer["usage"] {
  const raw = frame?.usage ?? frame?.contextInfo?.usage
  if (!raw || typeof raw !== "object") return null
  const count = (...keys: string[]): number => {
    for (const key of keys) if (typeof raw[key] === "number") return Math.round(raw[key])
    return 0
  }
  const completion = count("completion_tokens", "completionTokens")
  const reported = count("prompt_tokens", "promptTokens")
  const reportedTotal = count("total_tokens", "totalTokens")
  const prompt = reportedTotal > 0 ? Math.max(reported, reportedTotal - completion) : reported
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

export async function* readTurn(stream: Response): AsyncGenerator<TurnDelta, TurnAnswer, void> {
  const reader = stream.body!.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  let text = ""
  let reasoning = ""
  let sawMessage = false
  let finished = false
  let latest: any = null
  const callIndex = new Map<string, number>()
  const callArguments = new Map<string, string>()
  const callNames = new Map<string, string>()

  const unwrap = (frame: any): any => {
    for (const source of [frame, frame?.data, frame?.result]) {
      const error = source?.error
      if (error && typeof error === "object") {
        const message = textOf(error.message) || textOf(error.msg) || `上游返回错误 code=${error.code ?? "?"}`
        throw new UpstreamError(errorStatus(error.httpStatus), `妙手 SSE 错误：${message}`, error.code)
      }
    }
    const code = frame?.code
    if (typeof code === "number" && code !== 0 && code !== 200)
      throw new UpstreamError(
        errorStatus(frame.httpStatus),
        `妙手 SSE 错误：${textOf(frame.msg) || textOf(frame.message) || `code=${code}`}`,
        code,
      )
    for (const source of [frame, frame?.data, frame?.result])
      if (source?.message && typeof source.message === "object") return source.message
    return null
  }

  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffered += decoder.decode(value, { stream: true })
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (!data || data === "[DONE]") continue
      let frame: any
      try {
        frame = JSON.parse(data)
      } catch {
        continue
      }
      latest = frame
      const message = unwrap(frame)
      if (!message || !Array.isArray(message.content)) continue
      sawMessage = true
      if (message.finished === true) finished = true
      let textNow = ""
      let reasoningNow = ""
      for (const block of message.content) {
        if (block.type === "text") {
          textNow += block.text ?? ""
          reasoningNow += block.reasoningContent ?? block.reasoning_content ?? ""
        } else if (
          block.type === "tool_use" &&
          typeof block.toolCallId === "string" &&
          typeof block.toolName === "string"
        ) {
          const callId = block.toolCallId
          const argumentsText =
            typeof block.toolParams === "string" ? block.toolParams : JSON.stringify(block.toolParams ?? {})
          if (!callIndex.has(callId)) {
            callIndex.set(callId, callIndex.size)
            callNames.set(callId, block.toolName)
            yield {
              toolCalls: [
                {
                  index: callIndex.get(callId),
                  id: callId,
                  type: "function",
                  function: { name: block.toolName, arguments: "" },
                },
              ],
            }
          }
          const added = deltaSince(callArguments.get(callId) ?? "", argumentsText)
          if (added !== null) {
            callArguments.set(callId, argumentsText)
            if (added) yield { toolCalls: [{ index: callIndex.get(callId), function: { arguments: added } }] }
          }
        }
      }
      const textDelta = deltaSince(text, textNow)
      const reasoningDelta = deltaSince(reasoning, reasoningNow)
      text = textNow
      reasoning = reasoningNow
      if (textDelta) yield { text: textDelta }
      if (reasoningDelta) yield { reasoning: reasoningDelta }
    }
  }
  if (!sawMessage) throw new UpstreamError(502, "妙手上游没有返回消息")
  if (!finished) throw new UpstreamError(502, "妙手上游 SSE 在消息完成前结束")
  return {
    text,
    reasoning,
    calls: [...callIndex].map(([id, index]) => ({
      index,
      id,
      name: callNames.get(id) ?? "",
      arguments: callArguments.get(id) ?? "",
    })),
    usage: usageOf(latest),
  }
}

// ── running a turn and closing the conversation state ───────────────────────

async function runTurn(
  client: GatewayClient,
  turn: any,
  signal: AbortSignal | undefined,
  onDelta: (delta: TurnDelta) => Promise<void> | void,
  record: ConversationRecord,
  registry: Registry,
  choice: ToolChoice,
): Promise<TurnAnswer> {
  let stream: Response
  try {
    stream = await client.stream(TURN_PATH, turn, signal)
  } catch (error: any) {
    await reportTerminal(client, turn.conversationId, "failed", { failReason: String(error?.message ?? error) })
    throw isUpstreamError(error) ? error : new UpstreamError(502, String(error?.message ?? error))
  }
  const iterator = readTurn(stream)
  let answer: TurnAnswer
  try {
    for (;;) {
      const { value, done } = await iterator.next()
      if (done) {
        answer = value as TurnAnswer
        break
      }
      await onDelta(value)
    }
  } catch (error: any) {
    await reportTerminal(client, turn.conversationId, "failed", { failReason: String(error?.message ?? error) })
    throw isUpstreamError(error) ? error : new UpstreamError(502, String(error?.message ?? error))
  }
  const calls = answer.calls
  if (choice.kind === "none" && calls.length > 0) {
    await reportTerminal(client, turn.conversationId, "failed", {
      failReason: "tool_choice=none 时上游仍返回了 tool_call",
    })
    throw new UpstreamError(502, "tool_choice=none 时上游仍返回了 tool_call")
  }
  if (choice.kind === "required" && calls.length === 0)
    throw new UpstreamError(502, "tool_choice=required 时上游未返回 tool_call")
  if (choice.kind === "function" && calls.some((call) => call.name !== choice.name))
    throw new UpstreamError(502, `tool_choice 指定了 ${choice.name}，上游却返回了其它工具`)
  if (calls.length > 0) {
    registry.setPending(
      record,
      calls.map((call) => call.id),
    )
  } else {
    registry.setPending(record, [])
    await reportTerminal(client, turn.conversationId, "completed")
  }
  return answer
}

// ── the request body shapes ─────────────────────────────────────────────────

const lifted = (prepared: ReturnType<typeof prepareMessages>) => ({
  ...(prepared.system ? { systemPromptContext: { systemPromptOverride: prepared.system } } : {}),
  ...(prepared.rules ? { rulesMessage: prepared.rules } : {}),
})

function roundBody(
  conversationId: string,
  messages: any[],
  modelType: number,
  prepared: ReturnType<typeof prepareMessages>,
) {
  return {
    conversationId,
    source: SOURCE,
    messages,
    modelType,
    mode: MODE,
    permissionMode: PERMISSION_MODE,
    toolVersion: TOOL_VERSION,
    ...lifted(prepared),
  }
}

const TOOL_CONTINUATION_PROMPT =
  "以上是本轮工具调用的结果。请根据这些结果继续回答用户最初的问题；如果需要继续调用工具，请直接调用。"

function roundPlan(conversation: any[], start = 0) {
  const messages = conversation.slice(start)
  const selected = messages.length > 0 ? messages : [conversation.at(-1)]
  if (selected.at(-1)?.type === "tool") {
    const prompt = {
      type: "user",
      messageId: randomUUID(),
      content: [{ type: "text", text: TOOL_CONTINUATION_PROMPT }],
      finished: true,
    }
    return { messages: [...selected, prompt], finalMessage: prompt }
  }
  return { messages: selected, finalMessage: selected.at(-1) }
}

function turnBody(
  conversationId: string,
  turnRequestId: string,
  message: any,
  modelType: number,
  configs: any[],
  prepared: ReturnType<typeof prepareMessages>,
) {
  return {
    conversationId,
    turnRequestId,
    source: SOURCE,
    action: "turn",
    message,
    modelType,
    mode: MODE,
    permissionMode: PERMISSION_MODE,
    toolVersion: TOOL_VERSION,
    toolConfigs: configs,
    availableTools: configs.map((config) => config.name),
    ...lifted(prepared),
  }
}

// ── one request ─────────────────────────────────────────────────────────────

function answerMessage(answer: TurnAnswer) {
  const content: any[] = []
  if (answer.text !== "" || answer.reasoning)
    content.push({
      type: "text",
      text: answer.text,
      ...(answer.reasoning ? { reasoningContent: answer.reasoning } : {}),
    })
  for (const call of answer.calls)
    content.push({ type: "tool_use", toolCallId: call.id, toolName: call.name, toolParams: call.arguments })
  return { type: "assistant", content, finished: true }
}

export interface ConverseOutcome {
  answer: TurnAnswer
  mode: "new" | "session" | "tool-continuation"
}

export async function converse(
  client: GatewayClient,
  chat: { messages: any; tools?: any; tool_choice?: any; model?: any },
  registry: Registry,
  accountId: string,
  uid: string,
  sessionHeader: string | null,
  signal?: AbortSignal,
  onDelta: (delta: TurnDelta) => Promise<void> | void = async () => {},
): Promise<ConverseOutcome> {
  const prepared = prepareMessages(chat.messages)
  const { configs, choice } = buildToolConfigs(chat.tools, chat.tool_choice)
  const modelType = client.modelTypeOf(String(chat.model ?? ""))
  const sessionId = registry.normalizeSessionId(sessionHeader)
  registry.reconcile(accountId, uid)

  const persistent = registry.claim(sessionId)
  try {
    const continuation = continuationOf(chat.messages, registry, accountId)
    if (continuation) {
      const record = continuation.record
      const toolMessages = prepared.conversation.filter(
        (message) =>
          message.type === "tool" &&
          message.content.some((block: any) => continuation.callIds.includes(block.toolCallId)),
      )
      if (toolMessages.length === 0) throw new UpstreamError(502, "工具续接没有找到对应的工具结果")
      record.pendingCallIds = record.pendingCallIds.filter((callId) => !continuation.callIds.includes(callId))
      registry.setPending(record, record.pendingCallIds)
      const turn = turnBody(record.conversationId, randomUUID(), toolMessages.at(-1), modelType, configs, prepared)
      const answer = await runTurn(client, turn, signal, onDelta, record, registry, choice)
      return { answer, mode: "tool-continuation" }
    }

    let record = registry.resolve(sessionId, accountId, uid, modelType)
    if (record?.pendingCallIds.length) {
      await stopTurn(client, record.conversationId, record.turnRequestId)
      await reportTerminal(client, record.conversationId, "canceled")
      registry.forget(record)
      record = null
    }
    let start = 0
    if (record) {
      const last = record.fingerprints.at(-1)
      if (last) {
        const chain = prepared.conversation.map(fingerprintOf)
        const found = chain.lastIndexOf(last)
        if (found < 0) {
          registry.forget(record)
          record = null
        } else {
          start = found + 1
        }
      }
    }
    const conversationId = record?.conversationId ?? randomUUID()
    const plan = roundPlan(prepared.conversation, record ? start : 0)
    let round: any
    let retryAfterRunning = false
    let retryPlan: ReturnType<typeof roundPlan> | null = null
    let retryId = ""
    try {
      round = await postJson(client, ROUND_PATH, roundBody(conversationId, plan.messages, modelType, prepared))
    } catch (error: any) {
      if (!record || !String(error?.message ?? "").includes("执行中")) throw error
      registry.forget(record)
      retryAfterRunning = true
      retryId = randomUUID()
      retryPlan = roundPlan(prepared.conversation)
      round = await postJson(client, ROUND_PATH, roundBody(retryId, retryPlan.messages, modelType, prepared))
      record = null
    }
    const finalMessage = retryAfterRunning ? retryPlan?.finalMessage : plan.finalMessage
    const activeId = retryAfterRunning ? retryId : conversationId
    void round

    await postJson(client, EVENT_PATH, {
      conversationId: activeId,
      eventType: "conversation",
      data: { status: "running" },
    })
    const stored = record ?? registry.remember(persistent ? sessionId : null, activeId, accountId, uid, modelType)
    const turnRequestId = randomUUID()
    stored.turnRequestId = turnRequestId
    const turn = turnBody(activeId, turnRequestId, finalMessage, modelType, configs, prepared)
    const answer = await runTurn(client, turn, signal, onDelta, stored, registry, choice)
    stored.fingerprints = [...prepared.conversation.map(fingerprintOf), fingerprintOf(answerMessage(answer))]
    return { answer, mode: record ? "session" : "new" }
  } finally {
    registry.release(sessionId)
  }
}
