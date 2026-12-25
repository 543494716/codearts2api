/**
 * CatPaw（妙手）OpenAI 兼容对话：/v1/chat/completions 的请求整形、
 * 流式/非流式响应输出。协议实现见 conversation.ts。
 */
import { createHash, randomBytes } from "node:crypto"
import type { ServerResponse } from "node:http"

import { channelErrorBody } from "../parallel-kit/http.ts"
import { converse, UpstreamError, type TurnAnswer } from "./conversation.ts"
import { DEFAULT_MODEL, gatewayClient, isExpiredError } from "./protocol.ts"
import type { Registry } from "./registry.ts"
import { RequestError } from "./shape.ts"

export interface CatpawChatAccount {
  id: string
  token: string
  uid: string
}

export interface CatpawChatContext {
  registry: Registry
  hostSession?: string
  signal?: AbortSignal
  onUnauthorized?: (reason: string) => void | Promise<void>
}

const completionId = () => `chatcmpl-${randomBytes(12).toString("hex")}`

function sendJson(res: ServerResponse, status: number, payload: any): void {
  if (res.headersSent) return
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(payload))
}

function sendSse(res: ServerResponse, payload: any): void {
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`)
  } catch {
    /* client gone */
  }
}

function errorResponse(res: ServerResponse, status: number, message: string, type = "upstream_error"): void {
  sendJson(res, status, channelErrorBody(status, message, type))
}

function chatModelOf(requestedModel: string): string {
  const trimmed = requestedModel.trim()
  if (!trimmed || trimmed === "catpaw" || trimmed === "catpaw/") return DEFAULT_MODEL
  return trimmed.startsWith("catpaw/") ? trimmed.slice("catpaw/".length) : trimmed
}

/** 未显式传入会话标识时，用「账号 + 第一条 user 消息」稳定生成会话 id，供多轮续接。 */
function deriveSessionId(accountId: string, messages: any[]): string | undefined {
  const firstUser = messages.find((message) => message?.role === "user")
  if (!firstUser) return undefined
  return createHash("sha256")
    .update(`${accountId}\n${JSON.stringify(firstUser)}`, "utf8")
    .digest("hex")
    .slice(0, 32)
}

/**
 * 执行一次妙手对话并把 OpenAI 兼容结果写给客户端。
 * 上游始终走 SSE；客户端请求流式则逐帧转写，非流式则收齐后返回标准 JSON。
 */
export async function handleCatpawChat(
  res: ServerResponse,
  body: Record<string, any>,
  requestedModel: string,
  account: CatpawChatAccount,
  ctx: CatpawChatContext,
): Promise<void> {
  if (!account.token) {
    errorResponse(res, 401, "CatPaw 账号缺少 accessToken，请重新登录", "login_required")
    return
  }
  const model = chatModelOf(requestedModel || (typeof body.model === "string" ? body.model : ""))
  const messages = body.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    errorResponse(res, 400, "请求缺少 messages 字段", "invalid_request_error")
    return
  }

  const wantStream = body.stream === true
  const created = Math.floor(Date.now() / 1000)
  const id = completionId()
  const client = gatewayClient(account.token, account.uid, account.id, {
    onUnauthorized: ctx.onUnauthorized,
  })

  let streamStarted = false
  const ensureStreamHead = () => {
    if (streamStarted) return
    streamStarted = true
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
    sendSse(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model: requestedModel,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    })
  }

  let answer: TurnAnswer
  try {
    const outcome = await converse(
      client,
      { messages, tools: body.tools, tool_choice: body.tool_choice, model },
      ctx.registry,
      account.id,
      account.uid,
      ctx.hostSession || deriveSessionId(account.id, messages) || null,
      ctx.signal,
      (delta) => {
        if (!wantStream) return
        ensureStreamHead()
        const payload: any = { content: delta.text }
        if (delta.reasoning) payload.reasoning_content = delta.reasoning
        if (delta.toolCalls) payload.tool_calls = delta.toolCalls
        sendSse(res, {
          id,
          object: "chat.completion.chunk",
          created,
          model: requestedModel,
          choices: [{ index: 0, delta: payload, finish_reason: null }],
        })
      },
    )
    answer = outcome.answer
  } catch (error: any) {
    if (ctx.signal?.aborted) {
      if (streamStarted) res.end()
      return
    }
    const message = String(error?.message ?? error)
    const expiredNow = isExpiredError(error)
    if (expiredNow) void ctx.onUnauthorized?.(message)
    const status = expiredNow
      ? 401
      : error instanceof RequestError
        ? error.status
        : error instanceof UpstreamError
          ? error.status >= 400 && error.status < 500
            ? error.status
            : 502
          : Number.isInteger(error?.status) && error.status >= 400 && error.status < 500
            ? error.status
            : 502
    if (streamStarted) {
      sendSse(res, channelErrorBody(status, message, expiredNow ? "login_required" : "upstream_error"))
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    errorResponse(
      res,
      status,
      message,
      expiredNow ? "login_required" : error instanceof RequestError ? "invalid_request_error" : "upstream_error",
    )
    return
  }

  const calls = answer.calls
  const finishReason = calls.length > 0 ? "tool_calls" : "stop"
  if (!wantStream) {
    const message: Record<string, any> = {
      role: "assistant",
      content: answer.text || (calls.length > 0 ? null : ""),
    }
    if (answer.reasoning) message.reasoning_content = answer.reasoning
    if (calls.length > 0) {
      message.tool_calls = calls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }))
    }
    sendJson(res, 200, {
      id,
      object: "chat.completion",
      created,
      model: requestedModel,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      ...(answer.usage ? { usage: answer.usage } : {}),
    })
    return
  }

  ensureStreamHead()
  sendSse(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model: requestedModel,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    ...(answer.usage ? { usage: answer.usage } : {}),
  })
  res.write("data: [DONE]\n\n")
  res.end()
}
