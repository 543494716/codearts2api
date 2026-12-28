import { randomUUID } from "node:crypto"
import type { ServerResponse } from "node:http"
import type { Settings } from "../../shared/types.ts"
import type { AccountService } from "../accounts.ts"
import { LingxiError, bareModel, lastUserText, type LingxiClient, type LingxiRun } from "../upstream/client.ts"
import {
  chunkOf,
  completionOf,
  deltaFor,
  mergeToolDeltas,
  reasoningEffortOf,
  rewriteBody,
  toolCallsFrom,
  usageOf,
  type ToolCallSlot,
} from "./translate.ts"

export interface ChatDeps {
  accounts: AccountService
  client: LingxiClient
  settings: () => Settings
}

interface SseEvent {
  event: string
  data: Record<string, unknown>
}

async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let event = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index = buffer.indexOf("\n")
    while (index >= 0) {
      let line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      if (line === "") {
        event = ""
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim()
      } else if (line.startsWith("data:")) {
        const payload = line.slice(5).trim()
        if (payload !== "" && payload !== "[DONE]") {
          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>
            const named = typeof parsed["event"] === "string" && parsed["event"] !== "" ? parsed["event"] : event
            // 上游事件没有 `event:` 名、字段还换过形态；排查「有 usage 没正文」时开这个开关。
            if (process.env["LINGXI_SSE_DEBUG"] === "1") {
              process.stderr.write(`[lingxi-sse] ${named} ${payload.slice(0, 400)}\n`)
            }
            yield { event: named, data: parsed }
          } catch {
            // 忽略半包与非 JSON 行。
          }
        }
      }
      index = buffer.indexOf("\n")
    }
  }
}

function subOf(data: Record<string, unknown>): unknown {
  return data["data"] ?? data
}

/**
 * 处理一次灵犀对话。
 *
 * 上游只有 SSE，这里既能在客户端要流式时直接透传，也能在要非流式时聚合成单条 JSON。
 * 无论哪种，都用同一个翻译层，避免两条路径的语义漂移。
 */
export async function handleChat(
  res: ServerResponse,
  deps: ChatDeps,
  body: unknown,
  requestedModel: string,
  signal?: AbortSignal,
): Promise<void> {
  const account = deps.accounts.pick()
  if (account === undefined)
    throw new LingxiError("没有可用的灵犀账号，请先在「灵犀」页导入 wps_sid", 503, "no_account")
  const auth = deps.accounts.authFor(account)
  const slug = bareModel(requestedModel)
  const wantStream = (body as { stream?: unknown } | null)?.stream === true
  const id = `chatcmpl-lingxi-${randomUUID().replaceAll("-", "").slice(0, 16)}`

  let run: LingxiRun
  try {
    run = await deps.client.startRun(auth, slug, lastUserText(body), signal)
  } catch (error) {
    deps.accounts.markUsed(account.id, false)
    if (error instanceof LingxiError && error.code === "auth_invalid") {
      deps.accounts.markInvalid(account.id, error.message)
    }
    throw error
  }

  let upstream: Response
  try {
    upstream = await deps.client.chatOnce(auth, run, JSON.stringify(rewriteBody(body, slug)), signal)
  } catch (error) {
    deps.accounts.markUsed(account.id, false)
    deps.client.reportStatus(auth, run, "completed", "upstream_error")
    throw error
  }
  if (upstream.body === null) throw new LingxiError("上游未返回数据流", 502, "bad_response")

  let usage: Record<string, unknown> | undefined
  let finished = false
  const includeUsage = deps.settings().includeUsage

  if (wantStream) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
    let emittedText = false
    let sawTools = false
    try {
      for await (const { event, data } of parseSse(upstream.body)) {
        const found = usageOf(data)
        if (found !== undefined) usage = found
        if (event === "llm_text_delta") emittedText = true
        const delta = deltaFor(event, subOf(data))
        if (delta !== undefined && Object.keys(delta).length > 0) {
          if (Array.isArray(delta["tool_calls"])) sawTools = true
          if ((event === "llm_response" || event === "result") && emittedText) {
            // 已逐字推送过，终态不再重复整段文本。
            const { content, ...rest } = delta as { content?: string }
            if (content === undefined || Object.keys(rest).length > 0) {
              res.write(`data: ${chunkOf(id, requestedModel, rest as Record<string, unknown>)}\n\n`)
            }
          } else {
            res.write(`data: ${chunkOf(id, requestedModel, delta)}\n\n`)
          }
        }
        if (event === "run_finished" || event === "done") {
          finished = true
          break
        }
      }
      // 流自然结束也算正常收尾（上游不一定补 run_finished）。
      finished = true
      res.write(`data: ${chunkOf(id, requestedModel, {}, sawTools ? "tool_calls" : "stop")}\n\n`)
      if (includeUsage && usage !== undefined) {
        res.write(
          `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: requestedModel, choices: [], usage })}\n\n`,
        )
      }
      res.write("data: [DONE]\n\n")
    } catch (error) {
      // 响应头已发出，不能再回 JSON 错误体；追加一条 error 事件后正常收尾。
      const message = error instanceof Error ? error.message : String(error)
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\n`)
        res.write("data: [DONE]\n\n")
      }
    } finally {
      res.end()
      deps.accounts.markUsed(account.id, finished || res.writableFinished)
      deps.client.reportStatus(auth, run, "completed", finished ? "success" : "client_closed")
    }
    return
  }

  let content = ""
  let reasoning = ""
  const slots: ToolCallSlot[] = []
  for await (const { event, data } of parseSse(upstream.body)) {
    const found = usageOf(data)
    if (found !== undefined) usage = found
    const delta = deltaFor(event, subOf(data))
    if (delta !== undefined) {
      if (typeof delta["content"] === "string") content += delta["content"]
      if (typeof delta["reasoning_content"] === "string") reasoning += delta["reasoning_content"]
      mergeToolDeltas(slots, delta["tool_calls"])
    }
    if (event === "run_finished" || event === "done") {
      finished = true
      break
    }
  }
  deps.accounts.markUsed(account.id, true)
  deps.client.reportStatus(auth, run, "completed", "success")
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(completionOf(requestedModel, content, reasoning, usage, toolCallsFrom(slots))))
}

export type { LingxiClient }
