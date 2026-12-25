/** OpenAI 响应组装：chunk / completion / usage。全部是纯函数，便于单测。 */
import type { ToolCall } from "./toolcall.ts"

export interface ResponseIds {
  id: string
  /** 回给客户端的模型名（带 `kuku/` 前缀）。 */
  model: string
  created: number
}

export interface Usage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}

export type FinishReason = "stop" | "tool_calls" | "length"

export function roleChunk(ids: ResponseIds): Record<string, unknown> {
  return {
    id: ids.id,
    object: "chat.completion.chunk",
    created: ids.created,
    model: ids.model,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  }
}

export function contentChunk(ids: ResponseIds, text: string): Record<string, unknown> {
  return {
    id: ids.id,
    object: "chat.completion.chunk",
    created: ids.created,
    model: ids.model,
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  }
}

/** 工具调用整体一次性下发（上游是纯文本流，无法增量识别定界符）。 */
export function toolCallsChunk(ids: ResponseIds, calls: ToolCall[]): Record<string, unknown> {
  return {
    id: ids.id,
    object: "chat.completion.chunk",
    created: ids.created,
    model: ids.model,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: call.function,
          })),
        },
        finish_reason: null,
      },
    ],
  }
}

export function finishChunk(ids: ResponseIds, reason: FinishReason, usage?: Usage): Record<string, unknown> {
  const chunk: Record<string, unknown> = {
    id: ids.id,
    object: "chat.completion.chunk",
    created: ids.created,
    model: ids.model,
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  }
  if (usage !== undefined) chunk["usage"] = usage
  return chunk
}

export function completion(
  ids: ResponseIds,
  content: string,
  calls: ToolCall[],
  usage: Usage,
): Record<string, unknown> {
  const message: Record<string, unknown> = {
    role: "assistant",
    // 有工具调用时正文必须为 null，否则客户端会当成「既说话又调用」。
    content: calls.length > 0 ? (content === "" ? null : content) : content,
  }
  if (calls.length > 0) message["tool_calls"] = calls
  return {
    id: ids.id,
    object: "chat.completion",
    created: ids.created,
    model: ids.model,
    choices: [{ index: 0, message, finish_reason: calls.length > 0 ? "tool_calls" : "stop" }],
    usage,
  }
}

import { channelErrorBody } from "../../../parallel-kit/http.ts"

export function errorBody(message: string, code = "upstream_error", status = 502): Record<string, unknown> {
  return channelErrorBody(status, message, code)
}

export function sseLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

export const SSE_DONE = "data: [DONE]\n\n"

/**
 * 粗估 token：中英混排约 3 字符/token。
 * 上游不返回 usage，这里只保证字段齐全、量级合理，**不是精确计费值**。
 */
export function estimateTokens(text: string): number {
  const chars = [...text].length
  return chars === 0 ? 0 : Math.max(1, Math.ceil(chars / 3))
}

export function estimateUsage(prompt: string, completionText: string): Usage {
  const promptTokens = estimateTokens(prompt)
  const completionTokens = estimateTokens(completionText)
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
}
