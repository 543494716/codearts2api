import { LX_DEFAULT_MODEL } from "../../shared/constants.ts"
import type { ModelInfo } from "../../shared/types.ts"

interface ChatMessage {
  role?: string
  content?: unknown
  [key: string]: unknown
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (typeof content !== "object" || content === null) return ""
  const node = content as Record<string, unknown>
  for (const key of ["text", "text2", "answer", "content"]) {
    const value = node[key]
    if (typeof value === "string" && value !== "") return value
  }
  return ""
}

/**
 * 上游 `chat` 接口的实际形态是 OpenAI 风格的一层包装：
 *
 * ```json
 * { "code": "Success", "usage": {...},
 *   "choices": [{ "index": 0, "finish_reason": "", "text": "2", "reasoning_content": "..." }] }
 * ```
 *
 * 且 SSE 行不带 `event:` 名 —— 所以正文/思考只能从 `choices[0]` 里取，
 * 老的事件名（`llm_text_delta` 等）仍保留兼容。
 */
function choiceOf(content: unknown): Record<string, unknown> | undefined {
  if (typeof content !== "object" || content === null) return undefined
  const list = (content as Record<string, unknown>)["choices"]
  if (!Array.isArray(list) || list.length === 0) return undefined
  const first = list[0]
  return typeof first === "object" && first !== null ? (first as Record<string, unknown>) : undefined
}

function strOf(node: Record<string, unknown>, key: string): string {
  const value = node[key]
  return typeof value === "string" ? value : ""
}

/** 把上游各类事件还原成 OpenAI delta。 */
export function deltaFor(event: string, content: unknown): Record<string, unknown> | undefined {
  const choice = choiceOf(content)
  if (choice !== undefined) {
    const inner =
      typeof choice["delta"] === "object" && choice["delta"] !== null
        ? (choice["delta"] as Record<string, unknown>)
        : undefined
    const text = strOf(inner ?? choice, "content") || strOf(choice, "text")
    const reasoning = strOf(inner ?? choice, "reasoning_content") || strOf(choice, "reasoning_content")
    const delta: Record<string, unknown> = {}
    if (text !== "") delta["content"] = text
    if (reasoning !== "") delta["reasoning_content"] = reasoning
    const tools = toolCallsOf(inner ?? choice)
    if (tools !== undefined) delta["tool_calls"] = tools
    return Object.keys(delta).length === 0 ? undefined : delta
  }
  switch (event) {
    case "llm_text_delta":
      return { content: textOf(content) }
    case "llm_reasoning_text_delta":
      return { reasoning_content: textOf(content) }
    case "llm_response":
    case "result":
      return { content: textOf(content) }
    default:
      break
  }
  const tools = toolCallsOf(content)
  if (tools !== undefined) return { tool_calls: tools }
  return undefined
}

/**
 * 上游的工具调用是**分片增量**：首块给 `type/id/name` 与空 `arguments`，
 * 之后每块只带一小段 `arguments` 字符串（`type`/`id`/`name` 是空串）。
 * 空字段必须省略，否则客户端会把首块的 name 覆盖成 ""。
 */
function toolCallsOf(content: unknown): unknown[] | undefined {
  if (typeof content !== "object" || content === null) return undefined
  const node = content as Record<string, unknown>
  const raw = node["tool_calls"] ?? (node["tool_call"] === undefined ? undefined : [node["tool_call"]])
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  return raw.map((item, index) => {
    const call = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>
    const fn = (typeof call["function"] === "object" && call["function"] !== null ? call["function"] : {}) as Record<
      string,
      unknown
    >
    const args = call["arguments"] ?? fn["arguments"]
    const name = typeof call["name"] === "string" ? call["name"] : typeof fn["name"] === "string" ? fn["name"] : ""
    const id = typeof call["id"] === "string" ? call["id"] : ""
    const out: Record<string, unknown> = {
      index: typeof call["index"] === "number" ? call["index"] : index,
      type: "function",
      function: { arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
    }
    if (id !== "") out["id"] = id
    if (name !== "") (out["function"] as Record<string, unknown>)["name"] = name
    return out
  })
}

/** 非流式聚合时按 index 拼装分片工具调用。 */
export interface ToolCallSlot {
  id: string
  name: string
  args: string
}

export function mergeToolDeltas(slots: ToolCallSlot[], delta: unknown): void {
  if (!Array.isArray(delta)) return
  for (const item of delta) {
    const call = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>
    const fn = (typeof call["function"] === "object" && call["function"] !== null ? call["function"] : {}) as Record<
      string,
      unknown
    >
    const index = typeof call["index"] === "number" ? call["index"] : slots.length
    let slot = slots[index]
    if (slot === undefined) {
      slot = { id: "", name: "", args: "" }
      slots[index] = slot
    }
    if (typeof call["id"] === "string" && call["id"] !== "") slot.id = call["id"]
    const name = typeof fn["name"] === "string" ? fn["name"] : ""
    if (name !== "") slot.name = name
    const args = typeof fn["arguments"] === "string" ? fn["arguments"] : ""
    if (args !== "") slot.args += args
  }
}

/** 拼装好的分片转成 OpenAI 的 `message.tool_calls`。 */
export function toolCallsFrom(slots: ToolCallSlot[]): unknown[] {
  return slots
    .filter((slot) => slot !== undefined && (slot.name !== "" || slot.args !== ""))
    .map((slot, index) => ({
      id: slot.id !== "" ? slot.id : `call_lingxi_${index}`,
      type: "function",
      function: { name: slot.name, arguments: slot.args === "" ? "{}" : slot.args },
    }))
}

/** 上游 SSE 里可能直接带 usage，原样转成 OpenAI chunk 的 usage。 */
export function usageOf(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const usage = payload["usage"] ?? (payload["data"] as Record<string, unknown> | undefined)?.["usage"]
  if (typeof usage !== "object" || usage === null) return undefined
  const node = usage as Record<string, unknown>
  const prompt = typeof node["prompt_tokens"] === "number" ? node["prompt_tokens"] : 0
  const completion = typeof node["completion_tokens"] === "number" ? node["completion_tokens"] : 0
  const total = typeof node["total_tokens"] === "number" ? node["total_tokens"] : prompt + completion
  if (prompt === 0 && completion === 0) return undefined
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total }
}

/** 从 OpenAI 请求体提取思考档位，兼容 `reasoning_effort` 与 `reasoning.effort`。 */
export function reasoningEffortOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined
  const node = body as Record<string, unknown>
  const direct = node["reasoning_effort"]
  if (typeof direct === "string" && direct !== "") return direct
  const reasoning = node["reasoning"]
  if (typeof reasoning === "object" && reasoning !== null) {
    const effort = (reasoning as Record<string, unknown>)["effort"]
    if (typeof effort === "string" && effort !== "") return effort
  }
  return undefined
}

/**
 * 把请求体改写成灵犀接口的形态。
 *
 * - `model` 必须是裸模型名（带 `lingxi/` 前缀上游不认）；
 * - `stream` 强制 true：灵犀只有 SSE，非流式由本模块自行聚合；
 * - 顶层 `max_tokens` / `reasoning_effort` 上游不认，要挪进 `base_llm_arguments` /
 *   `llm_arguments`，留在顶层会被静默忽略（表现为「思考档位调了没反应」）。
 * - 真正的思考档位同时在 `credits/runs` 的 `agent_input.reasoning_effort` 里决定
 *   （见 `chat.ts` 传给 `startRun`），这里写 `llm_arguments` 作为双保险。
 */
export function rewriteBody(body: unknown, model: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...(typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}),
  }
  const maxTokens = out["max_completion_tokens"] ?? out["max_tokens"]
  const effort = reasoningEffortOf(body)
  delete out["max_completion_tokens"]
  delete out["max_tokens"]
  delete out["reasoning_effort"]
  out["model"] = model
  out["stream"] = true

  const base: Record<string, unknown> = {}
  if (typeof maxTokens === "number" && maxTokens > 0) base["max_tokens"] = maxTokens
  if (typeof out["response_format"] === "object" && out["response_format"] !== null) {
    base["response_format"] = out["response_format"]
  }
  if (Object.keys(base).length > 0) out["base_llm_arguments"] = base

  if (effort !== undefined) out["llm_arguments"] = { reasoning_effort: effort }
  return out
}

/** 非流式聚合后的响应体。 */
export function completionOf(
  model: string,
  content: string,
  reasoning: string,
  usage: Record<string, unknown> | undefined,
  toolCalls: unknown[] = [],
): Record<string, unknown> {
  const hasTools = toolCalls.length > 0
  return {
    id: `chatcmpl-lingxi-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          // 带工具调用时正文依规范置 null，否则客户端会当成「已有答案」。
          content: hasTools ? null : content,
          ...(reasoning === "" ? {} : { reasoning_content: reasoning }),
          ...(hasTools ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: hasTools ? "tool_calls" : "stop",
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  }
}

export function chunkOf(
  id: string,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): string {
  return JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
}

export function defaultModel(): string {
  return LX_DEFAULT_MODEL
}

export type { ChatMessage, ModelInfo }
