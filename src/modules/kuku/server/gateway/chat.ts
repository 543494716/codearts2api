import type { ServerResponse } from "node:http"
import type { AccountService } from "../accounts.ts"
import type { CatalogService } from "../catalog.ts"
import type { Logger } from "../logger.ts"
import type { StateStore } from "../store/state.ts"
import { KukuClient, KukuError } from "../upstream/client.ts"
import { collectStream, readChatStream } from "../upstream/sse.ts"
import { isRecord } from "../util.ts"
import { buildPrompt } from "./prompt.ts"
import { normalizeTools, parseToolCalls, renderToolProtocol, TC_START } from "./toolcall.ts"
import {
  completion,
  contentChunk,
  errorBody,
  estimateUsage,
  finishChunk,
  roleChunk,
  sseLine,
  SSE_DONE,
  toolCallsChunk,
  type ResponseIds,
} from "./translate.ts"

export interface GatewayDeps {
  client: KukuClient
  accounts: AccountService
  catalog: CatalogService
  store: StateStore
  log: Logger
  /** 单次请求最多跨几个账号重试。 */
  maxAttempts?: number
}

interface PreparedChat {
  ids: ResponseIds
  prompt: string
  upstreamModel: string
  stream: boolean
  withTools: boolean
}

/**
 * `/v1/chat/completions` 的酷酷实现。
 *
 * 每次请求都新建上游会话，因此没有任何服务端会话状态；失败时换号重试是安全的
 * （唯一代价是重新建会话）。
 */
export class KukuGateway {
  private readonly log: Logger

  constructor(private readonly deps: GatewayDeps) {
    this.log = deps.log
  }

  async handleChat(res: ServerResponse, body: unknown, model: string, signal?: AbortSignal): Promise<void> {
    const payload = isRecord(body) ? body : {}
    const prepared = this.prepare(payload, model)
    let lastError = ""
    const tried = new Set<string>()
    const maxAttempts = Math.max(1, this.deps.maxAttempts ?? 2)

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const account = this.deps.accounts.pick(tried)
      if (account === undefined) break
      tried.add(account.id)
      try {
        const auth = this.deps.accounts.authOf(account)
        this.deps.accounts.markUsed(account.id)
        const session = await this.deps.client.createSession(auth, prepared.prompt, prepared.upstreamModel, signal)
        const upstream = await this.deps.client.stream(auth, session, prepared.prompt, prepared.upstreamModel, signal)
        await this.respond(res, upstream.body as ReadableStream<Uint8Array>, prepared)
        this.deps.accounts.markSuccess(account.id)
        return
      } catch (error) {
        if (signal?.aborted === true) {
          this.safeEnd(res)
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        // 已经往客户端写过字节就不能换号重试：第二个流会接在同一份响应后面，
        // 客户端会看到两段 role/正文，比直接报错更难排查。
        if (res.headersSent) {
          this.deps.accounts.markFailure(account.id, message, {
            invalid: error instanceof KukuError && error.code === "auth_invalid",
          })
          this.log.warn("流已开始，放弃换号重试", { account: account.id, message })
          this.writeStreamError(res, message)
          return
        }
        const invalid = error instanceof KukuError && error.code === "auth_invalid"
        lastError = message
        this.deps.accounts.markFailure(account.id, message, { invalid })
        this.log.warn("聊天失败，尝试下一个账号", { account: account.id, message })
      }
    }

    const reason = lastError === "" ? "没有可用账号：请先在「酷酷」面板里完成浏览器登录" : `上游请求失败：${lastError}`
    this.writeError(res, 502, reason, lastError === "" ? "no_account" : "upstream_error")
  }

  private prepare(payload: Record<string, unknown>, model: string): PreparedChat {
    const upstreamModel = this.deps.catalog.resolve(model)
    const withTools = payload["tool_choice"] !== "none"
    const tools = withTools ? normalizeTools(payload["tools"]) : []
    const protocol = renderToolProtocol(tools)
    const base = buildPrompt(payload["messages"])
    const prompt = protocol === "" ? base : `${protocol}\n\n${base}`
    const requested = typeof model === "string" && model.trim() !== "" ? model.trim() : upstreamModel
    return {
      ids: {
        id: `chatcmpl-${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
        model: requested,
        created: Math.floor(Date.now() / 1000),
      },
      prompt,
      upstreamModel,
      stream: payload["stream"] === true,
      withTools: protocol !== "",
    }
  }

  private async respond(res: ServerResponse, body: ReadableStream<Uint8Array>, prepared: PreparedChat): Promise<void> {
    if (!prepared.stream) {
      const { text, error } = await collectStream(body)
      if (error !== "" && text === "") throw new KukuError(error, 502, "upstream_error")
      const parsed = prepared.withTools ? parseToolCalls(text) : { content: text, calls: [] }
      this.writeJson(
        res,
        200,
        completion(prepared.ids, parsed.content, parsed.calls, estimateUsage(prepared.prompt, text)),
      )
      return
    }
    if (!prepared.withTools) {
      await this.pipeStream(res, body, prepared)
      return
    }
    await this.toolStream(res, body, prepared)
  }

  /** 无工具：逐增量透传，保持低延迟。 */
  private async pipeStream(
    res: ServerResponse,
    body: ReadableStream<Uint8Array>,
    prepared: PreparedChat,
  ): Promise<void> {
    this.openStream(res)
    res.write(sseLine(roleChunk(prepared.ids)))
    const heartbeat = this.heartbeat(res)
    let text = ""
    let failed = ""
    try {
      for await (const event of readChatStream(body)) {
        if (event.kind === "delta") {
          text += event.text
          res.write(sseLine(contentChunk(prepared.ids, event.text)))
        } else if (event.kind === "error") {
          failed = event.message
        }
      }
    } catch (caught) {
      if (failed === "") failed = caught instanceof Error ? caught.message : String(caught)
    } finally {
      clearInterval(heartbeat)
    }
    if (failed !== "") res.write(sseLine(errorBody(failed)))
    res.write(sseLine(finishChunk(prepared.ids, "stop", estimateUsage(prepared.prompt, text))))
    res.write(SSE_DONE)
    this.safeEnd(res)
  }

  /**
   * 带工具：**尾部缓冲**，正文照常实时转发。
   *
   * 定界符是三字符不可见序列，可能被切在多个 delta 的边界上，所以最多回退
   * `TC_START.length - 1` 个字符不发出；一旦在缓冲里命中 `TC_START`，就停发正文、
   * 转入收集，等流结束后统一解析成 `tool_calls`。
   *
   * 旧实现是「先缓冲全文再吐」，模型不调用工具时首字节延迟等于整段生成时间，
   * 客户端会判定为卡死；尾部缓冲把它降到与无工具一致。
   */
  private async toolStream(
    res: ServerResponse,
    body: ReadableStream<Uint8Array>,
    prepared: PreparedChat,
  ): Promise<void> {
    this.openStream(res)
    res.write(sseLine(roleChunk(prepared.ids)))
    const heartbeat = this.heartbeat(res)
    const keep = TC_START.length - 1
    let full = ""
    let carry = ""
    let toolAt = -1
    let failed = ""
    try {
      for await (const event of readChatStream(body)) {
        if (event.kind === "delta") {
          full += event.text
          if (toolAt !== -1) continue
          const pending = carry + event.text
          const index = pending.indexOf(TC_START)
          if (index !== -1) {
            toolAt = full.length - pending.length + index
            const before = pending.slice(0, index)
            if (before !== "") res.write(sseLine(contentChunk(prepared.ids, before)))
            carry = ""
            continue
          }
          if (pending.length > keep) {
            res.write(sseLine(contentChunk(prepared.ids, pending.slice(0, pending.length - keep))))
            carry = pending.slice(pending.length - keep)
          } else {
            carry = pending
          }
        } else if (event.kind === "error") {
          failed = event.message
        }
      }
    } catch (caught) {
      if (failed === "") failed = caught instanceof Error ? caught.message : String(caught)
    } finally {
      clearInterval(heartbeat)
    }

    if (toolAt === -1) {
      if (carry !== "") res.write(sseLine(contentChunk(prepared.ids, carry)))
      res.write(sseLine(finishChunk(prepared.ids, "stop", estimateUsage(prepared.prompt, full))))
    } else {
      const parsed = parseToolCalls(full.slice(toolAt))
      if (parsed.calls.length > 0) {
        res.write(sseLine(toolCallsChunk(prepared.ids, parsed.calls)))
        res.write(sseLine(finishChunk(prepared.ids, "tool_calls", estimateUsage(prepared.prompt, full))))
      } else {
        // 命中定界符但参数不是合法 JSON：按正文原样补发，不要静默吞掉。
        res.write(sseLine(contentChunk(prepared.ids, full.slice(toolAt))))
        res.write(sseLine(finishChunk(prepared.ids, "stop", estimateUsage(prepared.prompt, full))))
      }
    }
    if (failed !== "") res.write(sseLine(errorBody(failed)))
    res.write(SSE_DONE)
    this.safeEnd(res)
  }

  /** SSE 注释行保活（客户端普遍忽略 `:` 开头的行），避免长时间静默被判超时。 */
  private heartbeat(res: ServerResponse): NodeJS.Timeout {
    const timer = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n")
    }, 15_000)
    timer.unref?.()
    return timer
  }

  private openStream(res: ServerResponse): void {
    if (res.headersSent) return
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
  }

  writeJson(res: ServerResponse, status: number, payload: unknown): void {
    if (res.headersSent) {
      this.safeEnd(res)
      return
    }
    const text = JSON.stringify(payload)
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    })
    res.end(text)
  }

  writeError(res: ServerResponse, status: number, message: string, code: string): void {
    this.writeJson(res, status, errorBody(message, code, status))
  }

  /** 流已经开写之后出错：用 SSE error 帧收尾，别让客户端等到读超时。 */
  private writeStreamError(res: ServerResponse, message: string): void {
    if (res.writableEnded) return
    if (!res.headersSent) {
      this.writeError(res, 502, message, "upstream_error")
      return
    }
    res.write(sseLine(errorBody(message)))
    res.write(SSE_DONE)
    this.safeEnd(res)
  }

  private safeEnd(res: ServerResponse): void {
    if (!res.writableEnded) res.end()
  }
}
