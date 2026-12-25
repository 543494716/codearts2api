/**
 * TeleAgent 云端 sapi 对话（`/api/v1/chat/completions`）。
 *
 * 对齐 3.3.0-rc.3 Go runtime：两步 HMAC `superagent-auth-v1` + 官方内置网关 apiKey +
 * 对话前内容预检 + 稳定复话 sessionId + SSE 中继。
 * 参考 teleagent-agent2api-main/src/{chat,client}.rs。
 */
import type { ServerResponse } from "node:http"

import { checkContentHeaders } from "./cloud.ts"
import {
  CHAT_URL,
  CHECK_CONTENT_PATH,
  SAPI_BASE,
  BUILTIN_GATEWAY_KEY,
  CHAT_TIMEOUT_MS,
  DEFAULT_MODEL,
  accountAnchor,
  canonicalModel,
  chatHeaders,
  deriveSessionId,
  isBannedPayload,
  isKnownModel,
  isVisionModel,
  looksBanned,
  outputOf,
  randomHex,
  sanitizeBody,
  sha256Hex,
  uuidV4,
  uuidV7,
} from "./protocol.ts"
import { contextWindowErrorBody } from "../parallel-kit/http.ts"

export interface ChatAccount {
  id: string
  token: string
  identity?: string
  deviceId: string
  installId: string
  appVersion?: string
  gatewayRelayKey?: string
  reasoningDefault?: string
}

export interface ChatContext {
  hostSession?: string
  signal?: AbortSignal
  onUnauthorized?: (reason: string) => void | Promise<void>
}

function latestUserText(messages: any): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.role !== "user") continue
    const content = message.content
    if (typeof content === "string") return content
    if (Array.isArray(content)) {
      let out = ""
      for (const part of content) {
        if (typeof part === "string") out += part
        else if (typeof part?.text === "string") out += part.text
      }
      if (out.trim() !== "") return out
    }
  }
  return ""
}

function checkPassedState(value: any): boolean | undefined {
  if (typeof value?.passed === "boolean") return value.passed
  if (typeof value?.data?.passed === "boolean") return value.data.passed
  if (typeof value?.passed === "string") return value.passed.trim().toLowerCase() === "true"
  if (typeof value?.data?.passed === "string") return value.data.passed.trim().toLowerCase() === "true"
  return undefined
}

/** 对话前内容预检（强制门禁）：明确 passed=true 才允许发对话请求。 */
async function preflightUserQuery(token: string, messages: any, signal?: AbortSignal): Promise<void> {
  const text = Array.from(latestUserText(messages)).slice(0, 20_000).join("")
  const content = `[${new Date().toISOString()}] user: ${text}`
  const body = JSON.stringify({ content, checkType: "text", contentType: "userQuery" })
  const res = await fetch(`${SAPI_BASE}${CHECK_CONTENT_PATH}`, {
    method: "POST",
    headers: checkContentHeaders(token),
    body,
    signal,
  })
  if (!res.ok) throw Object.assign(new Error(`TeleAgent 内容预检 HTTP ${res.status}`), { status: 502 })
  let parsed: any
  try {
    parsed = await res.json()
  } catch {
    throw Object.assign(new Error("TeleAgent 内容预检返回非 JSON"), { status: 502 })
  }
  const passed = checkPassedState(parsed)
  if (passed === false) {
    const detail = parsed?.message || parsed?.data?.message || parsed?.reason || "内容未通过安全预检"
    throw Object.assign(new Error(`TeleAgent 内容预检未通过：${detail}`), { status: 400 })
  }
  if (passed !== true) {
    throw Object.assign(new Error("TeleAgent 内容预检未返回明确的 passed=true，已阻止对话"), { status: 502 })
  }
}

/** 图片归一：非视觉模型降级为文本占位；视觉模型仅保留 text 与合规图片 data URI / http(s) URL。 */
function prepareMessages(messages: any[], vision: boolean): any[] {
  const out: any[] = []
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const content = message.content
    if (Array.isArray(content)) {
      const parts: any[] = []
      for (const part of content) {
        if (typeof part === "string") {
          parts.push({ type: "text", text: part })
          continue
        }
        if (!part || typeof part !== "object") continue
        if (part.type === "text" && typeof part.text === "string") {
          parts.push({ type: "text", text: part.text })
          continue
        }
        if (part.type === "image_url" || part.type === "image") {
          const url = typeof part.url === "string" ? part.url : part.image_url?.url
          if (typeof url !== "string" || url === "") continue
          const safe = /^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(url) || /^https?:\/\//i.test(url)
          if (!safe) continue
          if (vision) parts.push({ type: "image_url", image_url: { url } })
          else parts.push({ type: "text", text: "[图片输入（当前模型不支持图片，已忽略）]" })
        }
      }
      out.push({ ...message, content: parts.length > 0 ? parts : "" })
    } else {
      out.push(message)
    }
  }
  return out
}

function isStreamIncomplete(value: any): boolean {
  return value?.error?.code === "stream_incomplete" || String(value?.error?.message ?? "").includes("流提前")
}

function sendSse(res: ServerResponse, data: string): void {
  try {
    res.write(`data: ${data}\n\n`)
  } catch {
    /* 客户端已断开 */
  }
}

function completionId(): string {
  return `chatcmpl-${randomHex(12)}`
}

/**
 * 执行一次云端对话并把 OpenAI 兼容结果写给客户端。
 * 上游强制 stream=true；客户端请求流式则逐帧透传，非流式则收集正文后返回标准 JSON。
 */
export async function handleTeleagentChat(
  res: ServerResponse,
  body: Record<string, any>,
  requestedModel: string,
  account: ChatAccount,
  ctx: ChatContext = {},
): Promise<void> {
  const { token } = account
  if (!token) {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8" })
    res.end(
      JSON.stringify({ error: { message: "TeleAgent 账号缺少 operationToken，请重新登录", type: "login_required" } }),
    )
    return
  }
  const rawModel = typeof body.model === "string" && body.model.trim() !== "" ? body.model.trim() : DEFAULT_MODEL
  const model = canonicalModel(rawModel)
  if (!isKnownModel(model)) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" })
    res.end(
      JSON.stringify({ error: { message: `模型 ${rawModel} 不在 TeleAgent 模型目录中`, type: "model_not_found" } }),
    )
    return
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  if (messages.length === 0) {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify({ error: { message: "请求缺少 messages 字段", type: "invalid_request_error" } }))
    return
  }

  const vision = isVisionModel(model)
  const clean = sanitizeBody(body, account.reasoningDefault ?? "", outputOf(model))
  clean.model = model
  clean.stream = true
  clean.messages = prepareMessages(messages, vision)

  const firstUser = messages.find((m: any) => m?.role === "user")
  const firstUserDigest = firstUser ? sha256Hex(JSON.stringify(firstUser)) : undefined
  const sessionId = deriveSessionId({
    recordId: account.id,
    identity: account.identity ?? "",
    account: accountAnchor(token),
    hostSession: ctx.hostSession,
    firstUserDigest,
  })
  const bodyText = JSON.stringify(clean)
  const nowSec = Math.floor(Date.now() / 1000)
  const nonce = uuidV4()
  const headers = chatHeaders(
    token,
    account.deviceId,
    account.installId,
    String(account.gatewayRelayKey || BUILTIN_GATEWAY_KEY),
    bodyText,
    nowSec,
    nonce,
    {
      messageId: randomHex(16),
      requestId: uuidV7(),
      upstreamRequestId: uuidV4(),
      queryId: randomHex(16),
      sessionId,
    },
    account.appVersion,
  )

  try {
    await preflightUserQuery(token, clean.messages, ctx.signal)
  } catch (error: any) {
    if (error?.status === 401) void ctx.onUnauthorized?.("内容预检 401")
    const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 502
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify({ error: { message: String(error?.message ?? "内容预检失败"), type: "upstream_error" } }))
    return
  }

  let upstream: Response
  try {
    upstream = await fetch(CHAT_URL, {
      method: "POST",
      headers,
      body: bodyText,
      signal: ctx.signal
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(CHAT_TIMEOUT_MS)])
        : AbortSignal.timeout(CHAT_TIMEOUT_MS),
    })
  } catch (error: any) {
    if (error?.name === "AbortError" && ctx.signal?.aborted) return
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" })
    res.end(
      JSON.stringify({
        error: { message: `连接 TeleAgent 上游失败：${String(error?.message ?? error)}`, type: "upstream_error" },
      }),
    )
    return
  }

  const contentType = upstream.headers.get("content-type") ?? ""
  if (upstream.status === 401) {
    const text = await upstream.text().catch(() => "")
    let payload: unknown = null
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
    // 账号被封禁与登录态失效是两回事：明确告知并避免触发自动重登。
    if (isBannedPayload(payload)) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" })
      res.end(
        JSON.stringify({
          error: {
            message: "TeleAgent 账号已被上游封禁（current user is banned），请更换账号",
            type: "account_banned",
          },
        }),
      )
      return
    }
    void ctx.onUnauthorized?.(`对话 HTTP ${upstream.status}`)
    res.writeHead(401, { "content-type": "application/json; charset=utf-8" })
    res.end(
      JSON.stringify({ error: { message: "TeleAgent 登录态已失效，请重新登录或刷新凭据", type: "login_required" } }),
    )
    return
  }
  if (contentType.includes("text/html")) {
    void ctx.onUnauthorized?.(`对话返回 HTML（HTTP ${upstream.status}）`)
    res.writeHead(401, { "content-type": "application/json; charset=utf-8" })
    res.end(
      JSON.stringify({ error: { message: "TeleAgent 登录态已失效，请重新登录或刷新凭据", type: "login_required" } }),
    )
    return
  }
  if (!upstream.ok) {
    const text = await upstream.text().catch(() => "")
    const safeText = text.replaceAll(token, "[redacted]")
    let payload: any = null
    try {
      payload = JSON.parse(safeText)
    } catch {
      payload = safeText === "" ? { error: { message: `上游返回 HTTP ${upstream.status}` } } : null
    }
    const classified = contextWindowErrorBody(upstream.status, payload ?? safeText)
    res.writeHead(upstream.status, { "content-type": "application/json; charset=utf-8" })
    res.end(classified ? JSON.stringify(classified) : safeText)
    return
  }

  const wantStream = body.stream === true
  const created = Math.floor(Date.now() / 1000)

  // 整段 JSON 返回（上游偶发非流式响应）
  if (contentType.includes("application/json")) {
    let payload: any
    try {
      payload = await upstream.json()
    } catch {
      payload = null
    }
    const rawError = payload?.error
    if (rawError && (!payload?.choices || payload.choices.length === 0)) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" })
      const message = typeof rawError === "string" ? rawError : rawError.message || "上游返回错误"
      res.end(
        JSON.stringify({ error: { message: String(message).replaceAll(token, "[redacted]"), type: "upstream_error" } }),
      )
      return
    }
    if (!wantStream) {
      if (payload && typeof payload === "object") payload.model = requestedModel
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(payload))
      return
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
    const content = payload?.choices?.[0]?.message?.content
    if (typeof content === "string" && content !== "") {
      sendSse(
        res,
        JSON.stringify({
          id: completionId(),
          object: "chat.completion.chunk",
          created,
          model: requestedModel,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
        }),
      )
    }
    sendSse(
      res,
      JSON.stringify({
        id: completionId(),
        object: "chat.completion.chunk",
        created,
        model: requestedModel,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        ...(payload?.usage ? { usage: payload.usage } : {}),
      }),
    )
    res.write("data: [DONE]\n\n")
    res.end()
    return
  }

  // SSE 流：逐帧解析，脱敏 + 改写 model + 累积正文（非流式时收齐后输出 JSON）
  if (wantStream) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
  }
  const reader = upstream.body?.getReader()
  if (!reader) {
    res.write("data: [DONE]\n\n")
    res.end()
    return
  }
  const decoder = new TextDecoder()
  let buffer = ""
  let fullContent = ""
  let fullReasoning = ""
  let usage: any = null
  let finishReason: string | null = null
  let sawDone = false
  let streamStarted = false
  const redact = (text: string) => text.replaceAll(token, "[redacted]")

  const handleEvent = (raw: string): boolean => {
    const trimmed = raw.trim()
    if (trimmed === "") return false
    if (trimmed === "[DONE]") {
      sawDone = true
      if (wantStream) {
        if (!streamStarted) {
          streamStarted = true
          sendSse(
            res,
            JSON.stringify({
              id: completionId(),
              object: "chat.completion.chunk",
              created,
              model: requestedModel,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: fullContent || fullReasoning },
                  finish_reason: "stop",
                },
              ],
            }),
          )
        }
        res.write("data: [DONE]\n\n")
      }
      return true
    }
    let parsed: any
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return false
    }
    if (parsed?.error) {
      const detail = typeof parsed.error === "string" ? parsed.error : parsed.error.message || "上游对话错误"
      if (!looksBanned(detail)) void ctx.onUnauthorized?.(`对话错误：${detail}`)
      const safe = `\n[TeleAgent 错误：${redact(String(detail)).slice(0, 200)}]`
      if (wantStream) {
        sendSse(
          res,
          JSON.stringify({
            id: completionId(),
            object: "chat.completion.chunk",
            created,
            model: requestedModel,
            choices: [{ index: 0, delta: { content: safe }, finish_reason: "stop" }],
          }),
        )
        res.write("data: [DONE]\n\n")
      } else {
        fullContent += safe
      }
      return true
    }
    for (const choice of parsed?.choices ?? []) {
      if (choice?.finish_reason) finishReason = choice.finish_reason
      const delta = choice?.delta ?? {}
      if (typeof delta.content === "string") fullContent += delta.content
      if (typeof delta.reasoning_content === "string") fullReasoning += delta.reasoning_content
    }
    if (parsed?.usage) usage = parsed.usage
    if (wantStream) {
      parsed.model = requestedModel
      sendSse(res, redact(JSON.stringify(parsed)))
    }
    if (finishReason && parsed?.choices?.some((c: any) => c?.finish_reason)) streamStarted = true
    return false
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "")
        buffer = buffer.slice(idx + 1)
        if (line.startsWith("data:")) {
          const finished = handleEvent(line.slice(5))
          if (finished) {
            reader.cancel().catch(() => undefined)
            res.end()
            return
          }
        }
      }
    }
    if (buffer.trim() !== "" && buffer.startsWith("data:")) handleEvent(buffer.slice(5).trim())
  } catch (error: any) {
    if (ctx.signal?.aborted) {
      res.end()
      return
    }
    const safe = `\n[TeleAgent 流中断：${String(error?.message ?? error).slice(0, 120)}]`
    if (wantStream) {
      sendSse(
        res,
        JSON.stringify({
          id: completionId(),
          object: "chat.completion.chunk",
          created,
          model: requestedModel,
          choices: [{ index: 0, delta: { content: safe }, finish_reason: "stop" }],
        }),
      )
    } else {
      fullContent += safe
    }
  }

  if (!wantStream) {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    res.end(
      JSON.stringify({
        id: completionId(),
        object: "chat.completion",
        created,
        model: requestedModel,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: redact(fullContent || fullReasoning) },
            finish_reason: finishReason ?? "stop",
          },
        ],
        ...(usage ? { usage } : {}),
      }),
    )
    return
  }
  if (!sawDone) {
    if (!streamStarted) {
      streamStarted = true
      sendSse(
        res,
        JSON.stringify({
          id: completionId(),
          object: "chat.completion.chunk",
          created,
          model: requestedModel,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: fullContent || fullReasoning },
              finish_reason: finishReason ?? "stop",
            },
          ],
        }),
      )
    }
    res.write("data: [DONE]\n\n")
  }
  res.end()
}

/** 供测试与非流式桥接使用：把上游 JSON/SSE 收集成完整文本。 */
export function sseLinesToChunks(text: string): string[] {
  const out: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) out.push(line.slice(5).trim())
  }
  return out
}
