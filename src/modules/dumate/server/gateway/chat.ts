import type { ServerResponse } from "node:http"

import type { AccountService } from "../accounts.ts"
import type { CatalogService } from "../catalog.ts"
import type { Logger } from "../logger.ts"
import { DumateClient, DumateError } from "../upstream/client.ts"
import { isRecord, truncate } from "../util.ts"
import { errorBody } from "./translate.ts"

export interface GatewayDeps {
  client: DumateClient
  accounts: AccountService
  catalog: CatalogService
  log: Logger
  /** 单次请求最多跨几个账号重试。 */
  maxAttempts?: number
}

/**
 * `/v1/chat/completions` 的百度搭子实现。
 *
 * 与酷酷渠道最大的区别：上游网关本身就是**标准 OpenAI 协议**
 * （`/gateway/apis/v1/chat/completions`），所以这里只做「换模型名 + 带 token +
 * 原样转发」。不需要压平 prompt，也不需要把工具调用编码进正文 —— 上游原生
 * 支持 `tool_calls`、图片输入与思考强度。
 */
export class DumateGateway {
  private readonly log: Logger

  constructor(private readonly deps: GatewayDeps) {
    this.log = deps.log
  }

  async handleChat(res: ServerResponse, body: unknown, model: string, signal?: AbortSignal): Promise<void> {
    const payload = isRecord(body) ? body : {}
    const upstreamModel = this.deps.catalog.resolve(model)
    // 只改 model，其余字段原样上行：透传是这里唯一正确的策略，少一层翻译就少一类偏差。
    const forward: Record<string, unknown> = { ...payload, model: upstreamModel }
    const stream = forward["stream"] === true
    const tried = new Set<string>()
    const maxAttempts = Math.max(1, this.deps.maxAttempts ?? 2)
    let lastError = ""

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const account = this.deps.accounts.pick(tried)
      if (account === undefined) break
      tried.add(account.id)
      const auth = this.deps.accounts.authOf(account)
      this.deps.accounts.markUsed(account.id)
      try {
        let upstream = await this.deps.client.chat(auth, forward, signal)
        if (upstream.status === 401) {
          // token 被同账号在别处登录顶掉了：强刷一张再看一次，仍 401 才算 Cookie 失效。
          this.deps.client.forget(account.id)
          upstream = await this.deps.client.chat(auth, forward, signal, true)
        }
        if (upstream.status === 401 || upstream.status === 403) {
          const message = await this.readError(upstream)
          this.deps.accounts.markFailure(account.id, message, { invalid: true })
          lastError = message
          continue
        }
        if (!upstream.ok) {
          const message = await this.readError(upstream)
          lastError = message
          // 4xx（限流 429 除外）是这次请求本身的问题，换账号不会变好，直接回给客户端。
          if (upstream.status < 500 && upstream.status !== 429) {
            this.log.warn("上游拒绝请求，停止换号", { account: account.id, status: upstream.status, message })
            this.writeError(res, upstream.status, message, "upstream_error")
            return
          }
          this.deps.accounts.markFailure(account.id, message)
          this.log.warn("上游失败，尝试下一个账号", { account: account.id, status: upstream.status, message })
          continue
        }
        await this.relay(res, upstream, stream)
        this.deps.accounts.markSuccess(account.id)
        return
      } catch (error) {
        if (signal?.aborted === true) {
          this.safeEnd(res)
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        // 已经往客户端写过字节就不能换号重试：第二个流会接在同一份响应后面。
        if (res.headersSent) {
          this.deps.accounts.markFailure(account.id, message)
          this.log.warn("流已开始，放弃换号重试", { account: account.id, message })
          this.writeStreamError(res, message)
          return
        }
        lastError = message
        this.deps.accounts.markFailure(account.id, message, {
          invalid: error instanceof DumateError && error.code === "auth_invalid",
        })
        this.log.warn("聊天失败，尝试下一个账号", { account: account.id, message })
      }
    }

    const reason =
      lastError === "" ? "没有可用账号：请先在「百度搭子」面板里完成浏览器登录" : `上游请求失败：${lastError}`
    this.writeError(res, 502, reason, lastError === "" ? "no_account" : "upstream_error")
  }

  /** 把上游响应原样交给客户端（流式按块转发，非流式整包转发）。 */
  private async relay(res: ServerResponse, upstream: Response, stream: boolean): Promise<void> {
    if (!stream) {
      const text = await upstream.text()
      if (res.headersSent) {
        this.safeEnd(res)
        return
      }
      res.writeHead(200, {
        "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(text),
      })
      res.end(text)
      return
    }

    const body = upstream.body as unknown as AsyncIterable<Uint8Array> | null
    if (body === null) throw new DumateError("上游未返回响应体", 502, "upstream_error")
    this.openStream(res)
    const heartbeat = this.heartbeat(res)
    try {
      for await (const chunk of body) {
        if (res.writableEnded || res.destroyed) break
        res.write(chunk)
      }
    } finally {
      clearInterval(heartbeat)
    }
    // 不再补 `[DONE]`：上游是标准实现，自己会发；重复发会让部分客户端提前结束。
    this.safeEnd(res)
  }

  /** 把上游错误体尽量折成一句可读的话（优先 `error.message`）。 */
  private async readError(upstream: Response): Promise<string> {
    let text = ""
    try {
      text = await upstream.text()
    } catch {
      return `上游返回 HTTP ${upstream.status}`
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) {
        const error = parsed["error"]
        if (isRecord(error)) {
          const message = error["message"]
          if (typeof message === "string" && message !== "") return message
        }
        const message = parsed["message"] ?? parsed["errmsg"]
        if (typeof message === "string" && message !== "") return message
      }
    } catch {
      // 非 JSON（网关风控页等），走截断文本。
    }
    const trimmed = text.trim()
    return trimmed === "" ? `上游返回 HTTP ${upstream.status}` : `HTTP ${upstream.status}：${truncate(trimmed, 200)}`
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
    res.write(`data: ${JSON.stringify(errorBody(message))}\n\n`)
    res.write("data: [DONE]\n\n")
    this.safeEnd(res)
  }

  private safeEnd(res: ServerResponse): void {
    if (!res.writableEnded) res.end()
  }
}
