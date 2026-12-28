import type { ServerResponse } from "node:http"
import { channelErrorBody } from "../../../parallel-kit/http.ts"
import type { StoredAccount, StoredApiKey } from "../store/schema.ts"
import type { CatalogService } from "../astron/catalog.ts"
import type { GatewayEngine } from "./engine.ts"
import { readTextLimited, usageFrom, type CallResult } from "./engine.ts"
import {
  dropUnsupportedEffort,
  repairChatBody,
  sanitizeBody,
  SHAPE_FALLBACKS,
  type GatewayShape,
  isRecord,
} from "./repair.ts"
import { relayChatStream, relayResponsesToChatStream, type RelayMeta } from "./relay.ts"
import { GatewayError } from "./select.ts"
import { buildResponsesRequest, responsesJsonToChat } from "./responses.ts"
import { logger as rootLogger } from "../logger.ts"
import { truncate } from "../util.ts"
import type { UsageService } from "./usage.ts"

const MAX_BUFFER_BYTES = 32 * 1024 * 1024

export interface ChatInput {
  key: StoredApiKey
  body: unknown
  requestedModel: string
  upstreamModel: string
  signal: AbortSignal
  requestId: string
  idleMs: number
}

type PathAttempt =
  | { kind: "ok"; result: CallResult; shape: GatewayShape }
  | { kind: "error"; error: unknown }
  | { kind: "failed"; result: CallResult; shape: GatewayShape }

/** Orchestrates chat-completions requests: repair, protocol translation, relay, logging. */
export class ChatGateway {
  private readonly log = rootLogger.child({ module: "chat" })
  private learnedShape: GatewayShape = "as-is"
  private diagnosed = false
  private learnedFix: ((body: unknown) => unknown) | undefined

  constructor(
    private readonly engine: GatewayEngine,
    private readonly catalog: CatalogService,
    private readonly usage: UsageService,
  ) {}

  async handle(res: ServerResponse, input: ChatInput): Promise<void> {
    const startedAt = Date.now()
    const repaired = repairChatBody(input.body)
    let body = repaired.body
    const guarded = dropUnsupportedEffort(body, this.catalog.models)
    if (guarded.dropped !== undefined) this.log.warn("dropped reasoning_effort", { reason: guarded.dropped })
    body = guarded.body
    if (isRecord(body) && body["stream"] === true && body["stream_options"] === undefined) {
      body = { ...body, stream_options: { include_usage: true } }
    }
    if (this.learnedFix !== undefined) body = this.learnedFix(body)
    const stream = isRecord(body) && body["stream"] === true
    const includeUsage =
      isRecord(body) && isRecord(body["stream_options"]) && body["stream_options"]["include_usage"] === true
    const meta: RelayMeta = {
      requestId: input.requestId,
      key: input.key,
      model: input.requestedModel,
      upstreamModel: input.upstreamModel,
      startedAt,
      idleMs: input.idleMs,
    }

    // 主路径：桌面端模型网关 Responses 协议（/model-gateway/v1/responses）。
    const primary = await this.attempt("responses", body, input, stream)
    if (primary.kind === "error") {
      const error = primary.error
      const status = error instanceof GatewayError ? error.status : 502
      const code = error instanceof GatewayError ? error.code : "upstream_unavailable"
      await this.writeError(
        res,
        status,
        code,
        error instanceof Error ? error.message : String(error),
        input,
        startedAt,
      )
      return
    }
    if (primary.kind === "ok") {
      await this.relaySuccess(res, primary.result, input, meta, startedAt, "responses", stream, includeUsage)
      return
    }

    // 回退路径：旧版 Chat Completions（非推理模型走 configs 行内 base_url 或旧地址）。
    const primaryStatus = primary.result.response.status
    const info = this.catalog.resolve(input.upstreamModel)
    const nonReasoning = info === undefined || (info.reasoningEfforts.length === 0 && !info.canDisableThinking)
    const shouldFallback =
      !input.signal.aborted &&
      (primaryStatus === 404 || primaryStatus === 405 || (primaryStatus === 400 && nonReasoning))
    if (shouldFallback) {
      await primary.result.response.body?.cancel().catch(() => undefined)
      const legacy = await this.attempt("chat/completions", body, input, stream)
      if (legacy.kind === "error") {
        const error = legacy.error
        const status = error instanceof GatewayError ? error.status : 502
        const code = error instanceof GatewayError ? error.code : "upstream_unavailable"
        await this.writeError(res, status, code, error instanceof Error ? error.message : String(error), input, startedAt)
        return
      }
      if (legacy.kind === "ok") {
        await this.relaySuccess(res, legacy.result, input, meta, startedAt, "chat/completions", stream, includeUsage)
        return
      }
      await this.relayUpstreamError(res, legacy.result.response, input, startedAt, legacy.result.account)
      return
    }
    await this.relayUpstreamError(res, primary.result.response, input, startedAt, primary.result.account)
  }

  /** 依次尝试请求形状（宽→窄），仅在同形状 400 时继续收窄。 */
  private async attempt(
    path: "responses" | "chat/completions",
    body: unknown,
    input: ChatInput,
    stream: boolean,
  ): Promise<PathAttempt> {
    const shapes: GatewayShape[] = [
      this.learnedShape,
      ...SHAPE_FALLBACKS.filter((shape) => shape !== this.learnedShape),
    ]
    let last: { result: CallResult; shape: GatewayShape } | undefined
    for (const shape of shapes) {
      const shapedChat = sanitizeBody(body, shape)
      const shapedBody = path === "responses" ? buildResponsesRequest(shapedChat, input.upstreamModel) : shapedChat
      let result: CallResult
      try {
        result = await this.engine.call({
          key: input.key,
          requestedModel: input.requestedModel,
          upstreamModel: input.upstreamModel,
          path,
          body: shapedBody,
          stream,
          signal: input.signal,
          idleMs: input.idleMs,
        })
      } catch (error: unknown) {
        return { kind: "error", error }
      }
      if (result.response.ok) {
        if (shape !== this.learnedShape) {
          this.learnedShape = shape
          this.log.warn("gateway accepted a narrower request shape", { path, shape })
        }
        return { kind: "ok", result, shape }
      }
      last = { result, shape }
      if (result.response.status !== 400 || input.signal.aborted) break
      await result.response.body?.cancel().catch(() => undefined)
    }
    if (last === undefined) {
      return { kind: "error", error: new GatewayError(502, "upstream_unavailable", "上游请求失败") }
    }
    if (
      last.result.response.status === 400 &&
      !this.diagnosed &&
      !input.signal.aborted
    ) {
      await last.result.response.body?.cancel().catch(() => undefined)
      const fix = await this.diagnose(path, body, input, stream)
      if (fix !== undefined) {
        this.diagnosed = true
        this.learnedFix = fix.apply
        this.log.warn("diagnosed a refused request", { path, fix: fix.label })
        const shapedChat = sanitizeBody(fix.apply(body), this.learnedShape)
        const shaped = path === "responses" ? buildResponsesRequest(shapedChat, input.upstreamModel) : shapedChat
        try {
          const result = await this.engine.call({
            key: input.key,
            requestedModel: input.requestedModel,
            upstreamModel: input.upstreamModel,
            path,
            body: shaped,
            stream,
            signal: input.signal,
            idleMs: input.idleMs,
          })
          if (result.response.ok) return { kind: "ok", result, shape: this.learnedShape }
          await result.response.body?.cancel().catch(() => undefined)
        } catch {
          // Fall back to the original refusal.
        }
      }
    }
    return { kind: "failed", result: last.result, shape: last.shape }
  }

  /** 探明上游 400 的常见原因（max_tokens 过大 / 带 tools / 带 reasoning_effort）。 */
  private async diagnose(
    path: "responses" | "chat/completions",
    body: unknown,
    input: ChatInput,
    stream: boolean,
  ): Promise<{ label: string; apply: (value: unknown) => unknown } | undefined> {
    if (!isRecord(body)) return undefined
    const candidates: Array<{ label: string; body: unknown; apply: (value: unknown) => unknown }> = []
    const maxTokens = typeof body["max_tokens"] === "number" ? body["max_tokens"] : undefined
    const maxCompletion = typeof body["max_completion_tokens"] === "number" ? body["max_completion_tokens"] : undefined
    if ((maxTokens ?? maxCompletion ?? 0) > 8192) {
      const key = maxTokens !== undefined ? "max_tokens" : "max_completion_tokens"
      candidates.push({
        label: `${key} clamp`,
        body: { ...body, [key]: 8192 },
        apply: (value: unknown) => {
          if (!isRecord(value)) return value
          const current = typeof value[key] === "number" ? value[key] : 8192
          return current > 8192 ? { ...value, [key]: 8192 } : value
        },
      })
    }
    if (Array.isArray(body["tools"]) && body["tools"].length > 0) {
      const next = { ...body }
      delete next["tools"]
      delete next["tool_choice"]
      candidates.push({
        label: "remove tools",
        body: next,
        apply: (value: unknown) => {
          if (!isRecord(value)) return value
          const copy = { ...value }
          delete copy["tools"]
          delete copy["tool_choice"]
          return copy
        },
      })
    }
    if (body["reasoning_effort"] !== undefined) {
      const next = { ...body }
      delete next["reasoning_effort"]
      candidates.push({
        label: "remove reasoning_effort",
        body: next,
        apply: (value: unknown) => {
          if (!isRecord(value)) return value
          const copy = { ...value }
          delete copy["reasoning_effort"]
          return copy
        },
      })
    }
    for (const candidate of candidates) {
      try {
        const shapedChat = sanitizeBody(candidate.body, this.learnedShape)
        const shaped = path === "responses" ? buildResponsesRequest(shapedChat, input.upstreamModel) : shapedChat
        const result = await this.engine.call({
          key: input.key,
          requestedModel: input.requestedModel,
          upstreamModel: input.upstreamModel,
          path,
          body: shaped,
          stream,
          signal: input.signal,
          idleMs: input.idleMs,
        })
        await result.response.body?.cancel().catch(() => undefined)
        if (result.response.ok) return { label: candidate.label, apply: candidate.apply }
      } catch {
        // Try the next dimension.
      }
    }
    return undefined
  }

  private async relaySuccess(
    res: ServerResponse,
    result: CallResult,
    input: ChatInput,
    meta: RelayMeta,
    startedAt: number,
    path: "responses" | "chat/completions",
    stream: boolean,
    includeUsage: boolean,
  ): Promise<void> {
    meta.account = result.account
    if (path === "responses") {
      if (stream) {
        this.usage.record(await relayResponsesToChatStream(res, result, meta, { includeUsage }))
        return
      }
      await this.relayResponsesBuffered(res, result.response, input, startedAt, result.account)
      return
    }
    if (stream) {
      this.usage.record(await relayChatStream(res, result, meta))
      return
    }
    await this.relayBuffered(res, result.response, input, startedAt, result.account)
  }

  private async relayResponsesBuffered(
    res: ServerResponse,
    response: Response,
    input: ChatInput,
    startedAt: number,
    account: StoredAccount,
  ): Promise<void> {
    const text = await readTextLimited(response, MAX_BUFFER_BYTES)
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      payload = undefined
    }
    const record = isRecord(payload) ? payload : undefined
    if (record === undefined || (record["error"] !== undefined && record["output"] === undefined)) {
      const out =
        record !== undefined && record["error"] !== undefined
          ? JSON.stringify({ error: record["error"] })
          : JSON.stringify({ error: { message: "上游返回了无法解析的响应", type: "upstream_error" } })
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" })
      res.end(out)
      this.usage.record({
        time: startedAt,
        requestId: input.requestId,
        model: input.requestedModel,
        upstreamModel: input.upstreamModel,
        keyId: input.key.id,
        keyPrefix: input.key.prefix,
        accountId: account.id,
        accountName: account.nickname || account.name || account.accountId,
        stream: false,
        status: 502,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        firstTokenMs: 0,
        durationMs: Date.now() - startedAt,
        error: truncate(out, 300),
      })
      return
    }
    const chat = Array.isArray(record["choices"])
      ? record
      : responsesJsonToChat(record, input.requestedModel, `chatcmpl-${input.requestId}`)
    if (typeof chat["model"] === "string") chat["model"] = input.requestedModel
    const out = JSON.stringify(chat)
    const usage = usageFrom(chat)
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
    res.end(out)
    this.usage.record({
      time: startedAt,
      requestId: input.requestId,
      model: input.requestedModel,
      upstreamModel: input.upstreamModel,
      keyId: input.key.id,
      keyPrefix: input.key.prefix,
      accountId: account.id,
      accountName: account.nickname || account.name || account.accountId,
      stream: false,
      status: 200,
      promptTokens: usage?.prompt ?? 0,
      completionTokens: usage?.completion ?? 0,
      cachedTokens: usage?.cached ?? 0,
      reasoningTokens: usage?.reasoning ?? 0,
      firstTokenMs: 0,
      durationMs: Date.now() - startedAt,
      error: "",
    })
  }

  private async relayBuffered(
    res: ServerResponse,
    response: Response,
    input: ChatInput,
    startedAt: number,
    account: StoredAccount,
  ): Promise<void> {
    const text = await readTextLimited(response, MAX_BUFFER_BYTES)
    let payload: unknown = text
    let usage
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (typeof parsed["model"] === "string") parsed["model"] = input.requestedModel
      usage = usageFrom(parsed)
      payload = parsed
    } catch {
      payload = text
    }
    const out = typeof payload === "string" ? payload : JSON.stringify(payload)
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
    res.end(out)
    this.usage.record({
      time: startedAt,
      requestId: input.requestId,
      model: input.requestedModel,
      upstreamModel: input.upstreamModel,
      keyId: input.key.id,
      keyPrefix: input.key.prefix,
      accountId: account.id,
      accountName: account.nickname || account.name || account.accountId,
      stream: false,
      status: 200,
      promptTokens: usage?.prompt ?? 0,
      completionTokens: usage?.completion ?? 0,
      cachedTokens: usage?.cached ?? 0,
      reasoningTokens: usage?.reasoning ?? 0,
      firstTokenMs: 0,
      durationMs: Date.now() - startedAt,
      error: "",
    })
  }

  private async relayUpstreamError(
    res: ServerResponse,
    response: Response,
    input: ChatInput,
    startedAt: number,
    account: StoredAccount | undefined,
  ): Promise<void> {
    const text = await readTextLimited(response)
    const contentType = response.headers.get("content-type") ?? "application/json; charset=utf-8"
    const out =
      text === ""
        ? JSON.stringify({ error: { message: `上游 HTTP ${response.status}`, type: "upstream_error" } })
        : text
    res.writeHead(response.status, { "Content-Type": contentType })
    res.end(out)
    this.usage.record({
      time: startedAt,
      requestId: input.requestId,
      model: input.requestedModel,
      upstreamModel: input.upstreamModel,
      keyId: input.key.id,
      keyPrefix: input.key.prefix,
      accountId: account?.id ?? "",
      accountName: account === undefined ? "" : account.nickname || account.name || account.accountId,
      stream: false,
      status: response.status,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      firstTokenMs: 0,
      durationMs: Date.now() - startedAt,
      error: truncate(text, 300),
    })
  }

  private async writeError(
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    input: ChatInput,
    startedAt: number,
  ): Promise<void> {
    const out = JSON.stringify(
      channelErrorBody(status, message, code === "model_not_allowed" ? "invalid_request_error" : "upstream_error"),
    )
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
    res.end(out)
    this.usage.record({
      time: startedAt,
      requestId: input.requestId,
      model: input.requestedModel,
      upstreamModel: input.upstreamModel,
      keyId: input.key.id,
      keyPrefix: input.key.prefix,
      accountId: "",
      accountName: "",
      stream: false,
      status,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      firstTokenMs: 0,
      durationMs: Date.now() - startedAt,
      error: truncate(message, 300),
    })
  }
}
