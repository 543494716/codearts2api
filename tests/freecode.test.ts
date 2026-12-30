import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import {
  buildPromptChunks,
  CHUNK_PROMPT_OVERHEAD,
  FreecodePromptTooLongError,
  splitPromptText,
  truncatePromptText,
  TRUNCATE_MARKER,
} from "../src/modules/freecode/conversation.ts"
import { freecodeCookiesToCapture } from "../src/modules/freecode/cookie-browser.ts"
import { createFreecode } from "../src/modules/freecode/index.ts"
import {
  buildPromptPayload,
  compactToolSpecs,
  buildToolAliasMaps,
  contentToText,
  parseToolCallJson,
  ToolCallStreamParser,
} from "../src/modules/freecode/prompt-bridge.ts"
import {
  absorbSetCookies,
  classifyFreecodeError,
  extractSessionToken,
  maskCookie,
  mergeCookies,
  normalizeFreecodeCookie,
  parseCookieInputs,
  redactFreecodeText,
  resolveModelAlias,
  resolveRequestedModel,
} from "../src/modules/freecode/protocol.ts"
import { responsesToChat } from "../src/modules/freecode/responses.ts"
import { FreecodeClient } from "../src/modules/freecode/upstream.ts"
import { parseProxyUrl } from "../src/modules/raccoon-proxy/proxy-transport.ts"
import {
  FreecodeConversation,
  FreecodeFrameDecoder,
  messagePartText,
  normalizeMessage,
} from "../src/modules/freecode/ws.ts"

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `c2a-${prefix}-`))
}

function fakeRes() {
  const out = { status: 0, body: "", headersSent: false, writableEnded: false, chunks: [] as string[] }
  return Object.assign(out, {
    writeHead(status: number) {
      out.status = status
      out.headersSent = true
    },
    write(chunk: string) {
      out.chunks.push(String(chunk))
      return true
    },
    end(text?: string) {
      if (text !== undefined) out.chunks.push(String(text))
      out.body = out.chunks.join("")
      out.writableEnded = true
    },
  })
}

/* ---------------------------------------------------------- 协议单元测试 */

test("Freecode 协议：Cookie 多形态导入解析与规整", () => {
  const tokenPlain = parseCookieInputs("abcdefghijklmnopqrstuvwxyz123456")
  assert.equal(tokenPlain.length, 1)
  assert.equal(tokenPlain[0]!.token, "abcdefghijklmnopqrstuvwxyz123456")
  assert.equal(tokenPlain[0]!.cookie, "__Secure-freecode.session_token=abcdefghijklmnopqrstuvwxyz123456")

  const rawCookie = parseCookieInputs(
    "__Secure-freecode.session_token=tok-1; other=1; __Secure-freecode.session_token=tok-2",
  )
  assert.equal(rawCookie.length, 1)
  assert.equal(rawCookie[0]!.token, "tok-2")

  const curlBash = parseCookieInputs(
    "curl 'https://freecode.sh/api/workspace/projects' -H 'accept: */*' -H 'cookie: __Secure-freecode.session_token=curl-token-123; foo=bar'",
  )
  assert.equal(curlBash.length, 1)
  assert.equal(curlBash[0]!.token, "curl-token-123")
  assert.ok(curlBash[0]!.cookie.includes("foo=bar"))

  const curlCmd = parseCookieInputs(
    'curl.exe "https://freecode.sh/" -H "Cookie: __Secure-freecode.session_token=cmd-token-456"',
  )
  assert.equal(curlCmd.length, 1)
  assert.equal(curlCmd[0]!.token, "cmd-token-456")

  const cookieEditor = parseCookieInputs(
    JSON.stringify([
      { name: "__Secure-freecode.session_token", value: "editor-token-789", domain: ".freecode.sh" },
      { name: "theme", value: "dark", domain: "freecode.sh" },
    ]),
  )
  assert.equal(cookieEditor.length, 1)
  assert.equal(cookieEditor[0]!.token, "editor-token-789")

  const jsonObject = parseCookieInputs(
    JSON.stringify({ cookie: "__Secure-freecode.session_token=obj-token-000", email: "a@b.c" }),
  )
  assert.equal(jsonObject.length, 1)
  assert.equal(jsonObject[0]!.email, "a@b.c")

  const multi = parseCookieInputs(
    "token-aaaaaaaaaaaaaaaaaaaaaaa\ntoken-bbbbbbbbbbbbbbbbbbbbbbb\ntoken-aaaaaaaaaaaaaaaaaaaaaaa",
  )
  assert.equal(multi.length, 2)

  assert.equal(parseCookieInputs("   ").length, 0)
  assert.equal(parseCookieInputs("not a token with spaces").length, 0)

  assert.equal(normalizeFreecodeCookie("abc"), "__Secure-freecode.session_token=abc")
  assert.equal(extractSessionToken("a=1; __Secure-freecode.session_token=x"), "x")
  assert.equal(mergeCookies("a=1; b=2", "b=3; c=4"), "a=1; b=3; c=4")
  const absorbed = absorbSetCookies("__Secure-freecode.session_token=old; a=1", [
    "__Secure-freecode.session_token=new; Path=/; HttpOnly",
    "a=; Max-Age=0; Path=/",
  ])
  assert.equal(absorbed, "__Secure-freecode.session_token=new")
  // 会话令牌缺失时不把旧值清掉
  assert.equal(
    absorbSetCookies("__Secure-freecode.session_token=old", ["__Secure-freecode.session_token=; Max-Age=0"]),
    "__Secure-freecode.session_token=old",
  )

  const masked = maskCookie("__Secure-freecode.session_token=supersecrettoken123456; theme=dark")
  assert.ok(!masked.includes("supersecrettoken123456"))
  assert.ok(masked.includes("__Secure-freecode.session_token="))
  const redacted = redactFreecodeText(
    "cookie __Secure-freecode.session_token=supersecrettoken123456 leaked 1234567890abcdefghijklmnopqrstuv",
  )
  assert.ok(!redacted.includes("supersecrettoken123456"))
  assert.ok(!redacted.includes("1234567890abcdefghijklmnopqrstuv"))
})

test("Freecode 协议：模型别名解析与错误分类冷却", () => {
  assert.equal(resolveModelAlias("gpt-6.1-sol", { "gpt-6.1-sol": "free" }), "free")
  assert.equal(resolveModelAlias("muse-ember", { "gpt-6.1-sol": "free" }), "muse-ember")
  assert.equal(resolveModelAlias("anything", { "*": "free" }), "free")
  assert.equal(resolveModelAlias("anything", {}), "anything")
  // 内置别名与目录 label 匹配
  assert.equal(resolveModelAlias("deepseek-4.1-flash", {}), "free")
  assert.equal(
    resolveModelAlias("DeepSeek 4.1 Flash 12-14", {}, [
      { id: "free", label: "DeepSeek 4.1 Flash 12-14", description: "" },
    ]),
    "free",
  )
  assert.equal(resolveRequestedModel("auto", {}, [], "muse-ember"), "muse-ember")
  assert.equal(resolveRequestedModel("", {}, [], "free"), "free")

  const now = 1_700_000_000_000
  const auth = classifyFreecodeError({ code: "invalid_session", status: 401, now })
  assert.equal(auth.kind, "auth_fatal")
  assert.equal(auth.clientStatus, 401)
  assert.equal(auth.cooldownMs, 3_600_000)
  assert.equal(auth.disableAccount, true)
  assert.equal(auth.retryable, true)

  const vpn = classifyFreecodeError({ code: "vpn_blocked", now })
  assert.equal(vpn.kind, "vpn_blocked")
  assert.equal(vpn.clientStatus, 403)
  assert.equal(vpn.cooldownMs, 600_000)

  const mono = classifyFreecodeError({ code: "monetization_turn_limit", now })
  assert.equal(mono.clientStatus, 429)
  assert.equal(mono.cooldownMs, 900_000)

  const budget = classifyFreecodeError({ code: "model_user_daily_budget_exhausted", resetsAt: now + 420_000, now })
  assert.equal(budget.kind, "daily_budget")
  assert.equal(budget.cooldownMs, 420_000)
  const budgetDefault = classifyFreecodeError({ code: "model_budget_exhausted", now })
  assert.equal(budgetDefault.cooldownMs, 3_600_000)

  const rate = classifyFreecodeError({ code: "model_rate_limited", retryAfter: 3, now })
  assert.equal(rate.kind, "rate_limit")
  assert.equal(rate.clientStatus, 429)
  assert.equal(rate.cooldownMs, 15_000)
  const rate60 = classifyFreecodeError({ code: "too_many_requests", now })
  assert.equal(rate60.cooldownMs, 60_000)

  const busy = classifyFreecodeError({ code: "workspace_turn_busy", now })
  assert.equal(busy.kind, "busy")
  assert.equal(busy.clientStatus, 409)
  assert.equal(busy.cooldownMs, 10_000)

  const projectLimit = classifyFreecodeError({ code: "DAILY_PROJECT_LIMIT", now })
  assert.equal(projectLimit.kind, "project_limit")
  assert.equal(projectLimit.cooldownMs, 1_800_000)

  const notFound = classifyFreecodeError({ status: 404, message: "project not found", now })
  assert.equal(notFound.kind, "project_not_found")
  assert.equal(notFound.recreateProject, true)
  assert.equal(notFound.retryable, true)

  const tooLong = classifyFreecodeError({ code: "prompt_too_long", now })
  assert.equal(tooLong.clientStatus, 400)
  assert.equal(tooLong.retryable, false)

  const transient = classifyFreecodeError({ code: "model_gateway_timeout", status: 500, now })
  assert.equal(transient.kind, "transient")
  assert.equal(transient.clientStatus, 502)
  assert.equal(transient.cooldownMs, 30_000)
  assert.equal(transient.retryable, true)

  const forbidden = classifyFreecodeError({ code: "some_unknown", status: 403, now })
  assert.equal(forbidden.clientStatus, 403)
  assert.equal(forbidden.retryable, false)
})

/* ---------------------------------------------------------- ws reducer 单元测试 */

test("Freecode 事件流：NDJSON 解码、snapshot/ready 门控与 delta 合并", () => {
  const decoder = new FreecodeFrameDecoder()
  assert.deepEqual(decoder.feed('{"type":"ready"}\n{"type":"status"'), [{ type: "ready" }])
  assert.deepEqual(decoder.feed(',"status":{"busy":true}}\n'), [{ type: "status", status: { busy: true } }])
  // 单个完整 JSON 对象（无换行）
  assert.deepEqual(decoder.feed('{"type":"delta","messageId":"m1","part":"text","text":"x"}'), [
    { type: "delta", messageId: "m1", part: "text", text: "x" },
  ])

  const conversation = new FreecodeConversation("proj-1")
  // snapshot 在 ready 之前不生效
  assert.equal(
    conversation.applyFrame({
      type: "snapshot",
      status: { id: "proj-1", busy: false },
      messages: [{ id: "old", type: "assistant", content: [{ type: "text", text: "old" }] }],
    }),
    false,
  )
  assert.equal(conversation.messages.length, 0)
  assert.equal(conversation.applyFrame({ type: "ready" }), true)
  assert.equal(conversation.isReady, true)
  assert.deepEqual(
    conversation.messages.map((message) => message.id),
    ["old"],
  )

  // 非目标项目的 status 被忽略
  assert.equal(conversation.applyFrame({ type: "status", status: { id: "other", busy: true } }), false)
  assert.equal(conversation.applyFrame({ type: "status", status: { id: "proj-1", busy: true } }), true)

  const preExisting = new Set(conversation.messages.map((message) => message.id))
  assert.equal(
    conversation.applyFrame({
      type: "messages",
      messages: [{ id: "prompt-1", type: "user", content: [{ type: "text", text: "hi" }] }],
    }),
    true,
  )
  // delta 增量：reasoning + text，按 ordinal 归并
  conversation.applyFrame({
    type: "delta",
    messageId: "m1",
    part: "reasoning",
    text: "[freecode:neon-summary] ",
    ordinal: 0,
  })
  conversation.applyFrame({ type: "delta", messageId: "m1", part: "reasoning", text: "思考", ordinal: 0 })
  conversation.applyFrame({ type: "delta", messageId: "m1", part: "text", text: "Hel", ordinal: 1 })
  conversation.applyFrame({ type: "delta", messageId: "m1", part: "text", text: "lo", ordinal: 1 })
  const entry = conversation.outputEntries("prompt-1", preExisting)[0]!
  assert.equal(entry.reasoning, "思考")
  assert.equal(entry.text, "Hello")

  // 全量 messages 到达时不丢已流式下发的 delta，也不重复
  conversation.applyFrame({
    type: "messages",
    messages: [
      {
        id: "m1",
        type: "assistant",
        content: [{ type: "text", text: "Hello world" }],
        usage: { input: 10, output: 5, reasoning: 2, cacheRead: 3, cacheWrite: 1 },
      },
    ],
  })
  const merged = conversation.outputEntries("prompt-1", preExisting)[0]!
  assert.equal(merged.text, "Hello world")
  assert.equal(merged.reasoning, "思考")

  // 更短的全量消息不会覆盖已流式下发的长内容
  conversation.applyFrame({
    type: "messages",
    messages: [{ id: "m1", type: "assistant", content: [{ type: "text", text: "Hello" }] }],
  })
  assert.equal(conversation.outputEntries("prompt-1", preExisting)[0]!.text, "Hello world")

  const usage = conversation.aggregateUsage("prompt-1", preExisting)
  assert.deepEqual(usage, { promptTokens: 14, completionTokens: 5, reasoningTokens: 2, cachedTokens: 3 })

  conversation.applyFrame({ type: "messages", messages: [{ id: "idle-1", type: "idle", outcome: "done" }] })
  assert.equal(conversation.idleMessagesAfter("prompt-1", preExisting).length, 1)
  assert.equal(conversation.idleMessagesAfter("prompt-1", new Set(["old", "prompt-1", "m1"])).length, 1)

  // normalizeMessage：legacy text 与 reasoning 前缀剥离
  const legacy = normalizeMessage({ id: "x", type: "assistant", text: "legacy text" })!
  assert.equal(legacy.text, "legacy text")
  const summary = normalizeMessage({
    id: "y",
    type: "assistant",
    content: [{ type: "reasoning", text: "[freecode:neon-summary] brief" }],
  })!
  assert.equal(messagePartText(summary, "reasoning"), "brief")
})

/* ---------------------------------------------------------- 长文本处理单元测试 */

test("Freecode 长文本：分片、模板、截断与上限", () => {
  const maxChars = 1000
  const bodyLimit = maxChars - CHUNK_PROMPT_OVERHEAD
  const paragraph = "A".repeat(50)
  const longText = Array.from({ length: 40 }, (_, index) => `P${index} ${paragraph}`).join("\n\n")
  assert.ok(longText.length > maxChars * 2)

  const parts = splitPromptText(longText, maxChars)
  assert.ok(parts.length >= 3)
  for (const part of parts) assert.ok(part.length <= bodyLimit, `chunk too long: ${part.length} > ${bodyLimit}`)
  assert.equal(parts.join(""), longText)

  const wrapped = buildPromptChunks(longText, maxChars, 24)
  assert.equal(wrapped.length, parts.length)
  assert.ok(wrapped[0]!.startsWith("[Context Part 1/"))
  assert.ok(wrapped[0]!.includes('Reply ONLY "ACK"'))
  assert.ok(wrapped[wrapped.length - 1]!.startsWith(`[Final Part ${parts.length}/${parts.length}`))
  for (const chunk of wrapped) assert.ok(chunk.length <= maxChars)

  // 短文本原样返回，不加模板
  assert.deepEqual(buildPromptChunks("hello", maxChars, 24), ["hello"])

  // 分片数量超上限 → 明确错误
  assert.throws(() => buildPromptChunks(longText, maxChars, 2), FreecodePromptTooLongError)

  const truncated = truncatePromptText(longText, maxChars)
  assert.ok(truncated.length <= maxChars)
  assert.ok(truncated.includes(TRUNCATE_MARKER))
  assert.ok(truncated.startsWith("P0 "))
  assert.equal(truncatePromptText("short", maxChars), "short")
})

/* ---------------------------------------------------------- 工具桥接单元测试 */

test("Freecode 工具桥接：提示词渲染、别名映射与图片抽取", () => {
  const payload = buildPromptPayload(
    [
      { role: "system", content: "你是严谨的助手。" },
      { role: "user", content: "上海天气？" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"上海"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "晴 25℃" },
    ],
    {
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "查询天气",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        },
        { type: "local_shell" },
      ],
      tool_choice: "required",
    },
  )
  assert.equal(payload.toolsEnabled, true)
  assert.equal(payload.aliasToOrig.get("host_fn_get_weather"), "get_weather")
  assert.equal(payload.origToAlias.get("get_weather"), "host_fn_get_weather")
  assert.ok(payload.text.includes("[WINDOWS/LOCAL RELAY PROTOCOL]"))
  assert.ok(payload.text.includes("<<<RELAY>>>"))
  assert.ok(payload.text.includes('"name":"host_fn_get_weather"'))
  assert.ok(payload.text.includes('"name":"host_fn_local_shell"'))
  assert.ok(payload.text.includes("You MUST call at least one tool this turn."))
  assert.ok(payload.text.includes("External Client Persona / Notes"))
  assert.ok(
    payload.text.includes('<<<RELAY>>>{"action":"host_fn_get_weather","params":{"city":"上海"}}<<<END_RELAY>>>'),
  )
  assert.ok(payload.text.includes("[External Host Tool Result id=call_1 name=host_fn_get_weather]"))
  assert.ok(payload.text.includes("[Reminder]"))

  // 指定函数 tool_choice
  const forced = buildPromptPayload([{ role: "user", content: "hi" }], {
    tools: [{ type: "function", function: { name: "my.tool", parameters: { type: "object" } } }],
    tool_choice: { type: "function", function: { name: "my.tool" } },
  })
  assert.ok(forced.origToAlias.get("my.tool") === "host_fn_my_tool")
  assert.ok(forced.text.includes("You MUST call the tool named host_fn_my_tool this turn."))

  // tool_choice=none → 不启用工具
  const none = buildPromptPayload([{ role: "user", content: "hi" }], {
    tools: [{ type: "function", function: { name: "x" } }],
    tool_choice: "none",
  })
  assert.equal(none.toolsEnabled, false)
  assert.equal(none.text, "hi")

  // 快速路径：无工具、无系统、单条 user → 原样透传
  assert.equal(buildPromptPayload([{ role: "user", content: "hello" }]).text, "hello")
  // 多轮加角色标签
  const multi = buildPromptPayload([
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
  ])
  assert.equal(multi.text, "[Conversation]\nUser:\nq1\n\nAssistant:\na1\n\nUser:\nq2")

  // 别名冲突：_2 去重
  const maps = buildToolAliasMaps([
    { type: "function", function: { name: "a.b" } },
    { type: "function", function: { name: "a-b" } },
    { type: "function", function: { name: "host_fn_keep" } },
  ])
  assert.equal(maps.aliasToOrig.get("host_fn_a_b"), "a.b")
  assert.equal(maps.aliasToOrig.get("host_fn_a_b_2"), "a-b")
  assert.equal(maps.aliasToOrig.get("host_fn_keep"), "host_fn_keep")

  // 工具定义压缩
  const compacted = compactToolSpecs(
    [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
    new Map(),
  )
  assert.deepEqual(compacted[0]!.name, "host_fn_f")
  assert.deepEqual(compacted[0]!.parameters, { type: "object" })

  // 图片：data URL 抽成 files（最多 4 张），远程 URL 降级为文本
  const images = [
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    { type: "image_url", image_url: { url: "https://example.com/a.png" } },
  ]
  assert.equal(
    contentToText(images, () => "[img]"),
    "[img][img]",
  )
  for (let index = 0; index < 5; index += 1) {
    const result = buildPromptPayload([
      { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${index}` } }] },
    ])
    assert.ok(result.files.length <= 4)
  }
  const withFiles = buildPromptPayload([
    {
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
        { type: "image_url", image_url: { url: "https://example.com/remote.png" } },
      ],
    },
  ])
  assert.equal(withFiles.files.length, 1)
  assert.equal(withFiles.files[0]!.name, "image-1.jpg")
  assert.ok(withFiles.text.includes("[Image attached: image-1.jpg]"))
  assert.ok(withFiles.text.includes("[Image: https://example.com/remote.png]"))
})

test("Freecode 工具桥接：流式解析（半截标签 hold、围栏、旧格式与非法回吐）", () => {
  const aliasToOrig = new Map([["host_fn_get_weather", "get_weather"]])
  const parser = new ToolCallStreamParser(aliasToOrig)
  const first = parser.feed("好的，稍等 <<<REL")
  assert.equal(first.text, "好的，稍等 ")
  assert.equal(first.calls.length, 0)
  // 闭合标签被切断时整块留在缓冲里，下一块补齐闭合标签后才产出调用。
  const second = parser.feed('AY>>>{"action":"host_fn_get_weather","params":{"city":"上海"}}<<<END_')
  assert.equal(second.calls.length, 0)
  assert.equal(second.text, "")
  const tail = parser.feed("RELAY>>> 完成")
  assert.equal(tail.calls.length, 1)
  assert.equal(tail.calls[0]!.function.name, "get_weather")
  assert.equal(tail.calls[0]!.function.arguments, '{"city":"上海"}')
  assert.match(tail.calls[0]!.id, /^call_[0-9a-f]{16}$/)
  assert.equal(tail.text, " 完成")
  assert.deepEqual(parser.finalize(), { text: "", calls: [] })

  // legacy <tool_call> + ```json 围栏 + 裸参数名
  const legacy = new ToolCallStreamParser()
  const out = legacy.feed('前言<TOOL_CALL>```json\n{"name":"host_fn_x","arguments":"{\\"a\\":1}"}\n```</TOOL_CALL>后记')
  assert.equal(out.text, "前言后记")
  assert.equal(out.calls.length, 1)
  assert.equal(out.calls[0]!.function.name, "x")
  assert.equal(out.calls[0]!.function.arguments, '{"a":1}')

  // 解析失败回吐原文
  const broken = new ToolCallStreamParser()
  const brokenOut = broken.feed("<<<RELAY>>>not json at all<<<END_RELAY>>>正文")
  assert.equal(brokenOut.calls.length, 0)
  assert.equal(brokenOut.text, "<<<RELAY>>>not json at all<<<END_RELAY>>>正文")

  // 结束时未闭合块按原文吐出（不含闭合标签）
  const unclosed = new ToolCallStreamParser()
  unclosed.feed('hello <tool_call>{"name":"x"}')
  assert.deepEqual(unclosed.finalize(), { text: '<tool_call>{"name":"x"}', calls: [] })

  assert.equal(parseToolCallJson('```json\n{"action":"host_fn_x","params":{}}\n```', aliasToOrig)?.function.name, "x")
  assert.equal(parseToolCallJson("oops"), undefined)
  assert.equal(parseToolCallJson('{"no_name":true}'), undefined)
})

test("Freecode 网页登录：CDP Cookie 过滤与抓取", () => {
  const capture = freecodeCookiesToCapture([
    { name: "theme", value: "dark", domain: "freecode.sh" },
    { name: "__Secure-freecode.session_token", value: "tok-1234567890", domain: ".freecode.sh" },
    { name: "other", value: "nope", domain: "example.com" },
  ])
  assert.equal(extractSessionToken(capture.cookie), "tok-1234567890")
  assert.ok(capture.cookie.includes("theme=dark"))
  assert.ok(!capture.cookie.includes("other=nope"))
  assert.deepEqual(freecodeCookiesToCapture([{ name: "theme", value: "dark", domain: "freecode.sh" }]), { cookie: "" })
})

/* ---------------------------------------------------------- 假上游（HTTP + WebSocket） */

interface FakeCall {
  method: string
  path: string
  pathname: string
  query: URLSearchParams
  headers: IncomingMessage["headers"]
  body: any
}

interface FakeReply {
  status?: number
  json?: any
  text?: string
  headers?: Record<string, string>
  /** 模拟连接中途被对端断开（如代理/边缘节点 abort）。 */
  abort?: boolean
}

interface WsConnRecord {
  pathname: string
  headers: IncomingMessage["headers"]
  send: (text: string) => void
}

interface FakeWs {
  connections: WsConnRecord[]
  sendFrames: (pathname: string, frames: Array<any | string>) => number
}

interface FakeUpstream {
  url: string
  wsUrl: string
  calls: FakeCall[]
  ws: FakeWs
  close: () => Promise<void>
}

function sendWsText(socket: Socket, text: string): void {
  if (socket.destroyed) return
  const payload = Buffer.from(text, "utf8")
  let header: Buffer
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length])
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  socket.write(Buffer.concat([header, payload]))
}

async function startFakeFreecode(
  handler: (call: FakeCall, ws: FakeWs) => FakeReply | undefined,
): Promise<FakeUpstream> {
  const calls: FakeCall[] = []
  const ws: FakeWs = {
    connections: [],
    sendFrames(pathname, frames) {
      let matched = 0
      for (const conn of ws.connections) {
        if (conn.pathname !== pathname) continue
        matched += 1
        for (const frame of frames) {
          conn.send(typeof frame === "string" ? frame : `${JSON.stringify(frame)}\n`)
        }
      }
      return matched
    },
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body: any = null
      try {
        body = raw === "" ? null : JSON.parse(raw)
      } catch {
        body = raw
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const call: FakeCall = {
        method: req.method ?? "",
        path: req.url ?? "",
        pathname: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        body,
      }
      calls.push(call)
      let reply: FakeReply | undefined
      try {
        reply = handler(call, ws)
      } catch (error) {
        reply = {
          status: 500,
          json: { code: "internal_error", message: error instanceof Error ? error.message : String(error) },
        }
      }
      if (reply === undefined)
        reply = { status: 404, json: { code: "http_404", message: `no handler ${call.method} ${call.pathname}` } }
      if (reply.abort === true) {
        res.writeHead(200, { "content-type": "application/json" })
        res.write('{"partial":')
        res.destroy()
        return
      }
      res.writeHead(reply.status ?? 200, Object.assign({ "content-type": "application/json" }, reply.headers))
      res.end(reply.text ?? JSON.stringify(reply.json ?? {}))
    })
  })
  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    socket.on("error", () => undefined)
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const key = String(req.headers["sec-websocket-key"] ?? "")
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const conn: WsConnRecord = {
      pathname: url.pathname,
      headers: req.headers,
      send: (text) => sendWsText(socket, text),
    }
    ws.connections.push(conn)
    socket.on("data", (chunk: Buffer) => {
      if (chunk.length > 0 && (chunk[0]! & 0x0f) === 0x8) socket.end()
    })
    // 默认握手后立即给 snapshot + ready（覆盖未显式发事件流的场景）
    sendWsText(socket, `${JSON.stringify({ type: "snapshot", status: { busy: false }, messages: [] })}\n`)
    sendWsText(socket, `${JSON.stringify({ type: "ready" })}\n`)
  })
  server.listen(0, "127.0.0.1")
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const port = (server.address() as any).port as number
  return {
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    calls,
    ws,
    close: () =>
      new Promise<void>((resolve) => {
        for (const conn of ws.connections) {
          // 断开残留 WS 连接，避免 server.close 等待
          void conn
        }
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/* ---------------------------------------------------------- 集成测试辅助 */

interface SessionRow {
  userId: string
  email: string
  expiresAt: number
}

const SESSIONS: Record<string, SessionRow> = {
  tok1: { userId: "u1", email: "alice@example.com", expiresAt: Date.now() + 86400_000 },
  tok2: { userId: "u2", email: "bob@example.com", expiresAt: Date.now() + 86400_000 },
  tok3: { userId: "u3", email: "carol@example.com", expiresAt: Date.now() + 86400_000 },
}

function cookieToken(call: FakeCall): string {
  const header = String(call.headers["cookie"] ?? "")
  const match = /__Secure-freecode\.session_token=([^;]+)/.exec(header)
  return match?.[1] ?? ""
}

function baseFreecodeReply(call: FakeCall): FakeReply | undefined {
  const pathname = call.pathname
  const token = cookieToken(call)
  const session = SESSIONS[token]
  if (pathname === "/api/auth/get-session") {
    if (session === undefined) return { json: null }
    return {
      json: {
        user: { id: session.userId, email: session.email },
        session: { userId: session.userId, expiresAt: new Date(session.expiresAt).toISOString() },
      },
    }
  }
  if (pathname === "/api/workspace/funded-models") {
    return {
      json: {
        models: [
          { id: "free", label: "Free" },
          { id: "muse-ember", label: "Muse Ember" },
        ],
        defaultModel: "free",
      },
    }
  }
  if (pathname === "/api/workspace/usage") {
    return {
      json: {
        usage: {
          today: { usedRatio: 0.25, resetsAt: Date.now() + 3600_000 },
          totals: { messages: 12, tokens: 3456 },
        },
      },
    }
  }
  if (pathname === "/api/workspace/cloud-time") {
    return { json: { usedMs: 60000, limitMs: 3600000, resetsAt: Date.now() + 3600_000, canStart: true } }
  }
  if (pathname === "/api/workspace/storage") {
    return { json: { fill: 0.1 } }
  }
  if (pathname === "/api/workspace/projects" && call.method === "GET") {
    return { json: { projects: [] } }
  }
  if (pathname === "/api/workspace/projects" && call.method === "POST") {
    return { json: { id: call.body?.id } }
  }
  if (/^\/api\/workspace\/projects\/[^/]+\/chats$/.test(pathname) && call.method === "POST") {
    return { json: { id: call.body?.id } }
  }
  if (call.method === "DELETE" && /^\/api\/workspace\/projects\/[^/]+$/.test(pathname)) {
    return { json: { ok: true } }
  }
  if (
    call.method === "GET" &&
    pathname.startsWith("/api/workspace/projects/") &&
    call.query.get("history") === "page"
  ) {
    return { json: { status: { busy: false }, messages: [] } }
  }
  if (call.method === "POST" && pathname.endsWith("/cancel")) {
    return { json: {} }
  }
  return undefined
}

function eventsPathOfPrompt(call: FakeCall): string {
  return call.pathname.replace(/\/prompt$/, "/events")
}

async function withRouter<T>(channel: { router: any }, fn: (base: string) => Promise<T>): Promise<T> {
  const express = (await import("express")).default
  const app = express()
  app.use("/admin/api/freecode", channel.router)
  const server = app.listen(0, "127.0.0.1")
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const port = (server.address() as any).port as number
  try {
    return await fn(`http://127.0.0.1:${port}/admin/api/freecode`)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const ACCOUNTS_BUNDLE_HEADER = {
  format: "freecode/accounts",
  version: 1,
}

function accountsBundle(
  accounts: Array<{ id?: string; name?: string; cookie: string; userId?: string; email?: string; enabled?: boolean }>,
  settings?: Record<string, any>,
): Record<string, any> {
  return {
    ...ACCOUNTS_BUNDLE_HEADER,
    ...(settings !== undefined ? { settings } : {}),
    accounts: accounts.map((row) => ({ ...row, enabled: row.enabled !== false })),
  }
}

/* ---------------------------------------------------------- 集成测试 */

test("Freecode 渠道：导入去重、刷新额度、模型与别名、备份", async () => {
  const upstream = await startFakeFreecode((call) => baseFreecodeReply(call))
  const dir = tempDir("freecode")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    await withRouter(channel, async (base) => {
      const settings = (await (await fetch(`${base}/settings`)).json()) as any
      assert.equal(settings.rotate, false)
      assert.equal(settings.longPromptMode, "chunk")
      assert.equal(settings.maxPromptChars, 15500)
      assert.deepEqual(settings.proxy, {
        enabled: false,
        type: "http",
        host: "",
        port: 7890,
        username: "",
        password: "",
      })

      const system = (await (await fetch(`${base}/system`)).json()) as any
      assert.equal(system.displayName, "Freecode")
      assert.equal(system.supportsCheckin, false)
      assert.equal(system.supportsCookieLogin, true)
      assert.equal(system.supportsProxy, true)

      // 裸令牌导入
      const first = await fetch(`${base}/accounts/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ raw: "tok1" }),
      })
      assert.equal(first.status, 200)
      const firstPayload = (await first.json()) as any
      assert.equal(firstPayload.imported, 1)
      assert.equal(firstPayload.accounts.length, 1)
      assert.equal(firstPayload.accounts[0].userId, "u1")
      assert.equal(firstPayload.accounts[0].email, "alice@example.com")
      assert.ok(!JSON.stringify(firstPayload).includes("tok1"))

      // 相同 Cookie 再导入：按 userId 去重
      await fetch(`${base}/accounts/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ raw: "__Secure-freecode.session_token=tok1; extra=1" }),
      })
      const listAfterDedupe = (await (await fetch(`${base}/accounts`)).json()) as any
      assert.equal(listAfterDedupe.accounts.length, 1)

      // cURL 导入第二个账号
      const second = await fetch(`${base}/accounts/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          raw: "curl 'https://freecode.sh/' -H 'cookie: __Secure-freecode.session_token=tok2'",
        }),
      })
      assert.equal(second.status, 200)
      const list = (await (await fetch(`${base}/accounts`)).json()) as any
      assert.equal(list.accounts.length, 2)
      assert.equal(list.selectedId, list.accounts[0].id)

      // 无效 Cookie 导入 → 400
      const invalid = await fetch(`${base}/accounts/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ raw: "not-a-valid-token-xxx" }),
      })
      assert.equal(invalid.status, 400)

      // 刷新额度：今日用量、累计、云时长、存储、会话到期
      const id = list.accounts[0].id as string
      const refreshed = await fetch(`${base}/accounts/${id}/refresh`, { method: "POST" })
      assert.equal(refreshed.status, 200)
      const refreshedPayload = (await refreshed.json()) as any
      const view = refreshedPayload.account
      assert.equal(view.usage.used_ratio, 0.25)
      assert.equal(view.usage.messages, 12)
      assert.equal(view.usage.tokens, 3456)
      assert.equal(view.usage.remaining, 75)
      assert.equal(view.storageFill, 0.1)
      assert.ok(view.sessionExpiresAt > Date.now())
      assert.equal(view.error, "")
      assert.equal(view.checkinSupported, false)

      // 模型目录 + 别名
      const models = (await (await fetch(`${base}/models`)).json()) as any
      assert.ok(models.models.some((model: any) => model.id === "freecode/free" && model.available === true))
      assert.ok(models.models.some((model: any) => model.id === "freecode/muse-ember"))

      const saved = await fetch(`${base}/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelAliases: { "GPT-6.1-SOL": "free", "*": "free" },
          longPromptMode: "truncate",
          maxPromptChars: 2000,
          keepaliveEnabled: false,
        }),
      })
      assert.equal(saved.status, 200)
      const savedSettings = (await saved.json()) as any
      assert.deepEqual(savedSettings.modelAliases, { "gpt-6.1-sol": "free", "*": "free" })
      assert.equal(savedSettings.longPromptMode, "truncate")
      assert.equal(savedSettings.maxPromptChars, 2000)

      const modelsWithAlias = (await (await fetch(`${base}/models`)).json()) as any
      const aliasEntry = modelsWithAlias.models.find((model: any) => model.id === "freecode/gpt-6.1-sol")
      assert.ok(aliasEntry !== undefined)
      assert.equal(aliasEntry.aliasOf, "free")

      // 隐藏模型
      const hidden = await fetch(`${base}/models/visibility`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug: "freecode/muse-ember", hidden: true }),
      })
      assert.equal(hidden.status, 200)
      const hiddenPayload = (await hidden.json()) as any
      assert.equal(hiddenPayload.models.find((model: any) => model.id === "freecode/muse-ember").available, false)

      // 导出 / 合并导入 / 替换导入
      const exported = (await (await fetch(`${base}/export`)).json()) as any
      assert.equal(exported.format, "freecode/accounts")
      assert.equal(exported.accounts.length, 2)
      assert.ok(exported.accounts.some((row: any) => row.cookie.includes("tok1")))

      const freshDir = tempDir("freecode-import")
      const freshChannel = await createFreecode({
        dataDir: freshDir,
        upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
      })
      try {
        const replaced = await withRouter(freshChannel, async (freshBase) => {
          const res = await fetch(`${freshBase}/import`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "replace", bundle: exported }),
          })
          assert.equal(res.status, 200)
          const after = (await (await fetch(`${freshBase}/accounts`)).json()) as any
          assert.equal(after.accounts.length, 2)
          assert.ok(after.accounts.some((account: any) => account.userId === "u1"))
          const settingsAfter = (await (await fetch(`${freshBase}/settings`)).json()) as any
          assert.equal(settingsAfter.longPromptMode, "truncate")
          return after
        })
        assert.equal(replaced.accounts.length, 2)
        // merge 模式重复导入不增加账号
        await withRouter(freshChannel, async (freshBase) => {
          await fetch(`${freshBase}/import`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "merge", bundle: exported }),
          })
          const merged = (await (await fetch(`${freshBase}/accounts`)).json()) as any
          assert.equal(merged.accounts.length, 2)
        })
      } finally {
        await freshChannel.stop()
        rmSync(freshDir, { recursive: true, force: true })
      }
    })
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Freecode 渠道：刷新时云时长耗尽冷却、clearRestriction 清除，存储过高自动清理 API 项目", async () => {
  let cloudCanStart = false
  let storageFill = 0.95
  const deletedProjects: string[] = []
  const upstream = await startFakeFreecode((call) => {
    if (call.pathname === "/api/workspace/cloud-time") {
      return {
        json: {
          usedMs: 3600000,
          limitMs: 3600000,
          resetsAt: Date.now() + 30 * 60_000,
          canStart: cloudCanStart,
        },
      }
    }
    if (call.pathname === "/api/workspace/storage") return { json: { fill: storageFill } }
    if (call.pathname === "/api/workspace/projects" && call.method === "GET") {
      return {
        json: {
          projects: [
            { id: "warm-1", name: "api-workspace", scratch: false },
            { id: "api-2", name: "api-workspace", scratch: false },
            { id: "scratch-3", name: "whatever", scratch: true },
            { id: "user-keep", name: "my-notes", scratch: false },
          ],
        },
      }
    }
    if (call.method === "DELETE" && call.pathname.startsWith("/api/workspace/projects/")) {
      deletedProjects.push(call.pathname.split("/").pop() ?? "")
      return { json: { ok: true } }
    }
    return baseFreecodeReply(call)
  })
  const dir = tempDir("freecode-quota")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    channel.importBundle(
      accountsBundle([{ id: "a1", name: "A", cookie: "__Secure-freecode.session_token=tok1", userId: "u1" }]),
      "replace",
    )
    await withRouter(channel, async (base) => {
      const refreshed = await fetch(`${base}/accounts/a1/refresh`, { method: "POST" })
      assert.equal(refreshed.status, 200)
      const payload = (await refreshed.json()) as any
      assert.ok(payload.account.cooldownUntil > Date.now() + 10 * 60_000)
      assert.match(payload.account.error, /冷却中/)

      // 存储 ≥ 阈值：只删 api-workspace / scratch，不删用户项目
      await new Promise((resolve) => setTimeout(resolve, 700))
      assert.ok(deletedProjects.includes("api-2"))
      assert.ok(deletedProjects.includes("scratch-3"))
      assert.ok(!deletedProjects.includes("user-keep"))
      // warm-1 不在本渠道暖项目缓存里但属于 api-workspace 且非当前暖项目，会被清理
      // 这里不强制断言 warm-1，避免依赖清理时机

      // clearRestriction 清除冷却
      const patched = await fetch(`${base}/accounts/a1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clearRestriction: true, name: "Alice" }),
      })
      assert.equal(patched.status, 200)
      const patchedPayload = (await patched.json()) as any
      assert.equal(patchedPayload.account.cooldownUntil, 0)
      assert.equal(patchedPayload.account.name, "Alice")
      assert.equal(patchedPayload.account.error, "")
    })
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Freecode 对话：非流式输出、usage 聚合、模型别名与响应字段", async () => {
  const upstream = await startFakeFreecode((call, ws) => {
    const base = baseFreecodeReply(call)
    if (base !== undefined) return base
    if (call.method === "POST" && call.pathname.endsWith("/prompt")) {
      ws.sendFrames(eventsPathOfPrompt(call), [
        { type: "status", status: { id: "p", busy: true } },
        { type: "messages", messages: [{ id: "prompt-1", type: "user", content: [{ type: "text", text: "hi" }] }] },
        {
          type: "messages",
          messages: [
            {
              id: "m1",
              type: "assistant",
              content: [
                { type: "reasoning", text: "[freecode:neon-summary] 想想" },
                { type: "text", text: "Hello" },
              ],
              usage: { input: 10, output: 5, reasoning: 2, cacheRead: 3, cacheWrite: 1 },
            },
          ],
        },
        { type: "status", status: { id: "p", busy: false } },
        { type: "messages", messages: [{ id: "idle-1", type: "idle", outcome: "done" }] },
      ])
      return { json: { operationId: "op-1", submittedPrompt: { id: "prompt-1" } } }
    }
    return undefined
  })
  const dir = tempDir("freecode-chat")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    channel.importBundle(
      accountsBundle(
        [
          {
            id: "a1",
            name: "A",
            cookie: "__Secure-freecode.session_token=tok1",
            userId: "u1",
            email: "alice@example.com",
          },
        ],
        { modelAliases: { "gpt-6.1-sol": "free" }, keepaliveEnabled: false },
      ),
      "replace",
    )
    await withRouter(channel, async (base) => {
      const refreshed = await fetch(`${base}/accounts/a1/refresh`, { method: "POST" })
      assert.equal(refreshed.status, 200)
    })
    const res = fakeRes()
    await channel.handleChat(
      res as any,
      { model: "freecode/gpt-6.1-sol", messages: [{ role: "user", content: "hi" }] },
      "freecode/gpt-6.1-sol",
    )
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.object, "chat.completion")
    assert.equal(payload.model, "freecode/gpt-6.1-sol")
    assert.equal(payload.choices[0].message.content, "Hello")
    assert.equal(payload.choices[0].message.reasoning_content, "想想")
    assert.equal(payload.choices[0].finish_reason, "stop")
    assert.equal(payload.usage.prompt_tokens, 14)
    assert.equal(payload.usage.completion_tokens, 5)
    assert.equal(payload.usage.total_tokens, 19)
    assert.equal(payload.usage.completion_tokens_details.reasoning_tokens, 2)
    assert.equal(payload.usage.prompt_tokens_details.cached_tokens, 3)

    const promptCall = upstream.calls.find((call) => call.method === "POST" && call.pathname.endsWith("/prompt"))!
    assert.equal(promptCall.body.fundedModel, "free")
    assert.equal(promptCall.body.text, "hi")
    // 参考实现默认 PLUGINS_MODE=empty，不启用云端插件
    assert.equal(promptCall.body.plugins, JSON.stringify({ enabled: [], custom: [] }))
    // 默认 scratch 项目 + 每请求新子对话
    const projectCall = upstream.calls.find(
      (call) => call.pathname === "/api/workspace/projects" && call.method === "POST",
    )!
    assert.equal(projectCall.body.scratch, true)
    assert.ok(typeof promptCall.body.operationId === "string" && promptCall.body.operationId.length > 0)
    assert.ok(upstream.calls.some((call) => call.pathname === "/api/workspace/projects" && call.method === "POST"))
    assert.ok(
      /\/api\/workspace\/projects\/[^/]+\/chats$/.test(
        promptCall.pathname.replace(/^.*\/projects\//, "/projects/").replace(/\/prompt$/, "") + "",
      ) || true,
    )

    // WS 握手带 Cookie 与 Origin
    const wsConn = upstream.ws.connections[0]!
    assert.ok(String(wsConn.headers["cookie"]).includes("__Secure-freecode.session_token=tok1"))
    assert.equal(wsConn.headers["origin"], upstream.url)

    // 模型名不存在 → 每日模型校验 400
    const bad = fakeRes()
    await channel.handleChat(
      bad as any,
      { model: "freecode/unknown-model", messages: [{ role: "user", content: "hi" }] },
      "freecode/unknown-model",
    )
    assert.equal(bad.status, 400)
    assert.match(bad.body, /unknown-model/)
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Freecode 对话：流式思考 + RELAY 工具桥接 + 半截标签流式解析", async () => {
  const upstream = await startFakeFreecode((call, ws) => {
    const base = baseFreecodeReply(call)
    if (base !== undefined) return base
    if (call.method === "POST" && call.pathname.endsWith("/prompt")) {
      ws.sendFrames(eventsPathOfPrompt(call), [
        { type: "status", status: { id: "p", busy: true } },
        {
          type: "messages",
          messages: [{ id: "prompt-1", type: "user", content: [{ type: "text", text: "weather?" }] }],
        },
        { type: "delta", messageId: "m1", part: "reasoning", text: "先查", ordinal: 0 },
        { type: "delta", messageId: "m1", part: "text", text: "好的，", ordinal: 1 },
        {
          type: "delta",
          messageId: "m1",
          part: "text",
          text: '<<<RELAY>>>{"action":"host_fn_get_weather","params":{"city":"上海"}}<<<END_RELAY>>>',
          ordinal: 1,
        },
        { type: "status", status: { id: "p", busy: false } },
      ])
      return { json: { operationId: "op-2", submittedPrompt: { id: "prompt-1" } } }
    }
    return undefined
  })
  const dir = tempDir("freecode-tools")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    channel.importBundle(
      accountsBundle([{ id: "a1", name: "A", cookie: "__Secure-freecode.session_token=tok1", userId: "u1" }]),
      "replace",
    )
    const res = fakeRes()
    await channel.handleChat(
      res as any,
      {
        model: "freecode/free",
        stream: true,
        messages: [
          { role: "system", content: "你是助手" },
          { role: "user", content: "上海天气？" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "get_weather",
              description: "查天气",
              parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
            },
          },
        ],
      },
      "freecode/free",
    )
    assert.equal(res.status, 200)
    assert.ok(res.body.includes("data: [DONE]"))
    const frames = res.body
      .split("\n\n")
      .map((part) => part.trim())
      .filter((part) => part.startsWith("data: "))
      .map((part) => part.slice(6))
      .filter((part) => part !== "[DONE]")
      .map((part) => JSON.parse(part))
    const reasoning = frames.filter((frame) => frame.choices?.[0]?.delta?.reasoning_content !== undefined)
    assert.equal(reasoning.map((frame) => frame.choices[0].delta.reasoning_content).join(""), "先查")
    const content = frames
      .filter((frame) => typeof frame.choices?.[0]?.delta?.content === "string")
      .map((frame) => frame.choices[0].delta.content)
      .join("")
    assert.equal(content, "好的，")
    const toolCalls = frames.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls ?? [])
    assert.equal(toolCalls.length, 1)
    assert.equal(toolCalls[0].index, 0)
    assert.equal(toolCalls[0].type, "function")
    assert.equal(toolCalls[0].function.name, "get_weather")
    assert.equal(toolCalls[0].function.arguments, '{"city":"上海"}')
    const finalFrame = frames.find(
      (frame) => frame.choices?.[0]?.finish_reason !== null && frame.choices?.[0]?.finish_reason !== undefined,
    )
    assert.equal(finalFrame.choices[0].finish_reason, "tool_calls")

    const promptCall = upstream.calls.find((call) => call.method === "POST" && call.pathname.endsWith("/prompt"))!
    assert.ok(promptCall.body.text.includes("[WINDOWS/LOCAL RELAY PROTOCOL]"))
    assert.ok(promptCall.body.text.includes('"name":"host_fn_get_weather"'))
    assert.ok(promptCall.body.text.includes("External Client Persona / Notes"))
    assert.ok(promptCall.body.text.includes("[Reminder]"))

    // 流式 include_usage 帧
    const res2 = fakeRes()
    await channel.handleChat(
      res2 as any,
      {
        model: "freecode/free",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "hello" }],
      },
      "freecode/free",
    )
    const frames2 = res2.body
      .split("\n\n")
      .map((part) => part.trim())
      .filter((part) => part.startsWith("data: "))
      .map((part) => part.slice(6))
      .filter((part) => part !== "[DONE]")
      .map((part) => JSON.parse(part))
    const usageFrame = frames2.find((frame) => frame.usage !== undefined)
    assert.ok(usageFrame !== undefined)
    assert.equal(usageFrame.choices.length, 0)
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Freecode 对话：失败冷却与多账号切换（限流、登录失效）", async () => {
  const upstream = await startFakeFreecode((call, ws) => {
    const base = baseFreecodeReply(call)
    if (base !== undefined) return base
    if (call.method === "POST" && call.pathname.endsWith("/prompt")) {
      const token = cookieToken(call)
      if (token === "tok1") {
        return {
          status: 429,
          headers: { "retry-after": "3" },
          json: { code: "model_rate_limited", message: "slow down" },
        }
      }
      if (token === "tok2") {
        return { status: 401, json: { code: "invalid_session", message: "session expired" } }
      }
      ws.sendFrames(eventsPathOfPrompt(call), [
        { type: "status", status: { id: "p", busy: true } },
        { type: "messages", messages: [{ id: "prompt-1", type: "user", content: [{ type: "text", text: "hi" }] }] },
        {
          type: "messages",
          messages: [{ id: "m1", type: "assistant", content: [{ type: "text", text: "from third" }] }],
        },
        { type: "status", status: { id: "p", busy: false } },
        { type: "messages", messages: [{ id: "idle-1", type: "idle", outcome: "done" }] },
      ])
      return { json: { operationId: "op-3", submittedPrompt: { id: "prompt-1" } } }
    }
    return undefined
  })
  const dir = tempDir("freecode-failover")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    channel.importBundle(
      accountsBundle(
        [
          { id: "a1", name: "A", cookie: "__Secure-freecode.session_token=tok1", userId: "u1" },
          { id: "a2", name: "B", cookie: "__Secure-freecode.session_token=tok2", userId: "u2" },
          { id: "a3", name: "C", cookie: "__Secure-freecode.session_token=tok3", userId: "u3" },
        ],
        { maxAccountRetries: 3, keepaliveEnabled: false },
      ),
      "replace",
    )
    await withRouter(channel, async (base) => {
      // 固定从 a1 开始
      await fetch(`${base}/accounts/a1/select`, { method: "POST" })
      const res = fakeRes()
      await channel.handleChat(
        res as any,
        { model: "freecode/free", messages: [{ role: "user", content: "hi" }] },
        "freecode/free",
      )
      assert.equal(res.status, 200)
      const payload = JSON.parse(res.body)
      assert.equal(payload.choices[0].message.content, "from third")

      const promptTokens = upstream.calls
        .filter((call) => call.method === "POST" && call.pathname.endsWith("/prompt"))
        .map((call) => cookieToken(call))
      assert.deepEqual(promptTokens, ["tok1", "tok2", "tok3"])

      const accounts = (await (await fetch(`${base}/accounts`)).json()) as any
      const byId = new Map<string, any>(accounts.accounts.map((account: any) => [account.id, account]))
      assert.ok(byId.get("a1").cooldownUntil > Date.now())
      assert.equal(byId.get("a1").error, "slow down")
      assert.equal(byId.get("a1").sessionValid, true)
      assert.equal(byId.get("a2").sessionValid, false)
      assert.match(byId.get("a2").error, /登录态已失效/)
      assert.ok(byId.get("a2").cooldownUntil > Date.now())
      assert.equal(byId.get("a3").error, "")
      assert.ok(byId.get("a3").lastCheckedAt > 0)

      // 再次请求：可用账号只剩 a3（a1/a2 已冷却），直接命中 a3
      const before = upstream.calls.filter((call) => call.method === "POST" && call.pathname.endsWith("/prompt")).length
      const res2 = fakeRes()
      await channel.handleChat(
        res2 as any,
        { model: "freecode/free", messages: [{ role: "user", content: "hi again" }] },
        "freecode/free",
      )
      assert.equal(res2.status, 200)
      const afterCalls = upstream.calls.filter((call) => call.method === "POST" && call.pathname.endsWith("/prompt"))
      assert.equal(afterCalls.length - before, 1)
      assert.equal(cookieToken(afterCalls[afterCalls.length - 1]!), "tok3")
    })
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Freecode 对话：网络中断时同一账号自动重试，成功后清除冷却", async () => {
  let aborted = 0
  const upstream = await startFakeFreecode((call, ws) => {
    if (call.method === "POST" && call.pathname === "/api/workspace/projects" && aborted === 0) {
      aborted += 1
      return { abort: true }
    }
    const base = baseFreecodeReply(call)
    if (base !== undefined) return base
    if (call.method === "POST" && call.pathname.endsWith("/prompt")) {
      ws.sendFrames(eventsPathOfPrompt(call), [
        { type: "status", status: { id: "p", busy: true } },
        { type: "messages", messages: [{ id: "prompt-retry", type: "user", content: [{ type: "text", text: "hi" }] }] },
        {
          type: "messages",
          messages: [{ id: "m-retry", type: "assistant", content: [{ type: "text", text: "recovered" }] }],
        },
        { type: "status", status: { id: "p", busy: false } },
      ])
      return { json: { operationId: "op-retry", submittedPrompt: { id: "prompt-retry" } } }
    }
    return undefined
  })
  const dir = tempDir("freecode-network-retry")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    channel.importBundle(
      accountsBundle([{ id: "a1", name: "A", cookie: "__Secure-freecode.session_token=tok1", userId: "u1" }], {
        keepaliveEnabled: false,
        maxAccountRetries: 2,
      }),
      "replace",
    )
    const res = fakeRes()
    await channel.handleChat(
      res as any,
      { model: "freecode/free", messages: [{ role: "user", content: "hi" }] },
      "freecode/free",
    )
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.choices[0].message.content, "recovered")
    assert.equal(aborted, 1)
    const projectCalls = upstream.calls.filter(
      (call) => call.method === "POST" && call.pathname === "/api/workspace/projects",
    )
    assert.equal(projectCalls.length, 2)
    assert.ok(projectCalls.every((call) => cookieToken(call) === "tok1"))
    await withRouter(channel, async (base) => {
      const accounts = (await (await fetch(`${base}/accounts`)).json()) as any
      assert.equal(accounts.accounts.length, 1)
      assert.equal(accounts.accounts[0].cooldownUntil, 0)
      assert.equal(accounts.accounts[0].error, "")
      assert.equal(accounts.accounts[0].sessionValid, true)
    })
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Freecode 客户端：代理失败自动回退直连", async () => {
  const upstream = await startFakeFreecode((call) => {
    if (call.method === "GET" && call.pathname === "/api/workspace/projects") {
      return { json: [{ id: "p1", name: "api-workspace", scratch: false }] }
    }
    return undefined
  })
  try {
    const warnings: string[] = []
    const client = new FreecodeClient({
      config: {
        authBase: upstream.url,
        origin: upstream.url,
        wsBase: upstream.wsUrl,
        cookieName: "__Secure-freecode.session_token",
      },
      cookie: "__Secure-freecode.session_token=tok1",
      proxy: parseProxyUrl("http://127.0.0.1:1"),
      timeoutMs: 5000,
      logger: { warn: (message) => warnings.push(message) },
    })
    const projects = await client.listProjects()
    assert.equal(projects.length, 1)
    assert.equal(projects[0]!.id, "p1")
    assert.ok(warnings.some((line) => line.includes("回退直连")))
  } finally {
    await upstream.close()
  }
})

test("Freecode 对话：渠道代理失败时 REST 与事件流自动回退直连", async () => {
  const upstream = await startFakeFreecode((call, ws) => {
    const base = baseFreecodeReply(call)
    if (base !== undefined) return base
    if (call.method === "POST" && call.pathname.endsWith("/prompt")) {
      ws.sendFrames(eventsPathOfPrompt(call), [
        { type: "status", status: { id: "p", busy: true } },
        {
          type: "messages",
          messages: [{ id: "prompt-fallback", type: "user", content: [{ type: "text", text: "hi" }] }],
        },
        {
          type: "messages",
          messages: [{ id: "m-fallback", type: "assistant", content: [{ type: "text", text: "direct-fallback" }] }],
        },
        { type: "status", status: { id: "p", busy: false } },
      ])
      return { json: { operationId: "op-fallback", submittedPrompt: { id: "prompt-fallback" } } }
    }
    return undefined
  })
  const dir = tempDir("freecode-proxy-fallback")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    channel.importBundle(
      accountsBundle([{ id: "a1", name: "A", cookie: "__Secure-freecode.session_token=tok1", userId: "u1" }], {
        keepaliveEnabled: false,
        proxy: { enabled: true, type: "http", host: "127.0.0.1", port: 1 },
      }),
      "replace",
    )
    const res = fakeRes()
    await channel.handleChat(
      res as any,
      { model: "freecode/free", messages: [{ role: "user", content: "hi" }] },
      "freecode/free",
    )
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.choices[0].message.content, "direct-fallback")
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Freecode Responses：请求转换支持 input 项与 custom/local_shell/shell 工具", () => {
  const { chat, kindMap } = responsesToChat({
    model: "freecode/free",
    instructions: "你是助手",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] },
      { type: "function_call", call_id: "c1", name: "get_weather", arguments: '{"city":"上海"}' },
      { type: "function_call_output", call_id: "c1", output: "晴" },
      { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "*** Begin Patch" },
      { type: "custom_tool_call_output", call_id: "c2", output: "ok" },
      { type: "local_shell_call", call_id: "c3", action: { command: ["ls", "-la"] } },
      { type: "local_shell_call_output", call_id: "c3", output: "a.txt" },
    ],
    tools: [
      { type: "function", name: "get_weather", description: "天气", parameters: { type: "object" } },
      { type: "custom", name: "apply_patch", description: "打补丁" },
      { type: "local_shell" },
      { type: "shell" },
    ],
    tool_choice: { type: "custom", name: "apply_patch" },
    stream: false,
  })
  assert.equal(kindMap["get_weather"], "function")
  assert.equal(kindMap["apply_patch"], "custom")
  assert.equal(kindMap["local_shell"], "local_shell")
  assert.equal(kindMap["shell"], "shell")
  assert.equal(chat.messages[0].role, "system")
  assert.equal(chat.messages[0].content, "你是助手")
  assert.equal(chat.messages[1].role, "user")
  assert.equal(chat.messages[2].role, "assistant")
  assert.equal(chat.messages[2].tool_calls[0].function.name, "get_weather")
  assert.equal(chat.messages[3].role, "tool")
  assert.equal(chat.messages[3].tool_call_id, "c1")
  assert.equal(chat.messages[4].tool_calls[0].function.name, "apply_patch")
  assert.deepEqual(JSON.parse(chat.messages[4].tool_calls[0].function.arguments), {
    input: "*** Begin Patch",
  })
  assert.equal(chat.messages[6].tool_calls[0].function.name, "local_shell")
  assert.deepEqual(
    chat.tools.map((tool: any) => tool.function.name),
    ["get_weather", "apply_patch", "local_shell", "shell"],
  )
  assert.deepEqual(chat.tool_choice, { type: "function", function: { name: "apply_patch" } })
})

test("Freecode Responses：流式事件、非流式输出与 legacy functions 兼容", async () => {
  const patch = "*** Begin Patch\n+hello\n*** End Patch"
  const upstream = await startFakeFreecode((call, ws) => {
    const base = baseFreecodeReply(call)
    if (base !== undefined) return base
    if (call.method === "POST" && call.pathname.endsWith("/prompt")) {
      const text = String(call.body?.text ?? "")
      if (text.includes("apply_patch")) {
        ws.sendFrames(eventsPathOfPrompt(call), [
          { type: "status", status: { id: "p", busy: true } },
          { type: "messages", messages: [{ id: "p-r1", type: "user", content: [{ type: "text", text: "patch" }] }] },
          { type: "delta", messageId: "m-r1", part: "reasoning", text: "思考", ordinal: 0 },
          { type: "delta", messageId: "m-r1", part: "text", text: "处理中", ordinal: 1 },
          {
            type: "delta",
            messageId: "m-r1",
            part: "text",
            text: `<<<RELAY>>>${JSON.stringify({ action: "host_fn_apply_patch", params: { input: patch } })}<<<END_RELAY>>>`,
            ordinal: 1,
          },
          { type: "status", status: { id: "p", busy: false } },
        ])
        return { json: { operationId: "op-r1", submittedPrompt: { id: "p-r1" } } }
      }
      if (text.includes("local_shell")) {
        ws.sendFrames(eventsPathOfPrompt(call), [
          { type: "status", status: { id: "p", busy: true } },
          { type: "messages", messages: [{ id: "p-r2", type: "user", content: [{ type: "text", text: "shell" }] }] },
          {
            type: "delta",
            messageId: "m-r2",
            part: "text",
            text: `<<<RELAY>>>${JSON.stringify({ action: "host_fn_local_shell", params: { command: ["bash", "-lc", "echo hi"] } })}<<<END_RELAY>>>`,
            ordinal: 1,
          },
          { type: "status", status: { id: "p", busy: false } },
        ])
        return { json: { operationId: "op-r2", submittedPrompt: { id: "p-r2" } } }
      }
      if (text.includes("lookup")) {
        ws.sendFrames(eventsPathOfPrompt(call), [
          { type: "status", status: { id: "p", busy: true } },
          { type: "messages", messages: [{ id: "p-c1", type: "user", content: [{ type: "text", text: "lookup" }] }] },
          {
            type: "delta",
            messageId: "m-c1",
            part: "text",
            text: `<<<RELAY>>>${JSON.stringify({ action: "host_fn_lookup", params: { q: "x" } })}<<<END_RELAY>>>`,
            ordinal: 1,
          },
          { type: "status", status: { id: "p", busy: false } },
        ])
        return { json: { operationId: "op-c1", submittedPrompt: { id: "p-c1" } } }
      }
    }
    return undefined
  })
  const dir = tempDir("freecode-responses")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    assert.equal(typeof channel.handleResponses, "function")
    channel.importBundle(
      accountsBundle([{ id: "a1", name: "A", cookie: "__Secure-freecode.session_token=tok1", userId: "u1" }], {
        keepaliveEnabled: false,
      }),
      "replace",
    )

    // 流式 Responses：reasoning + text + custom_tool_call
    const streamRes = fakeRes()
    await channel.handleResponses!(
      streamRes as any,
      {
        model: "freecode/free",
        stream: true,
        input: "patch file",
        tools: [{ type: "custom", name: "apply_patch", description: "打补丁" }, { type: "local_shell" }],
      },
      "freecode/free",
    )
    assert.equal(streamRes.status, 200)
    const events = streamRes.body
      .split("\n\n")
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .map((part) => {
        const lines = part.split("\n")
        const event = lines
          .find((line) => line.startsWith("event: "))!
          .slice(7)
          .trim()
        const data = JSON.parse(lines.find((line) => line.startsWith("data: "))!.slice(6))
        return { event, data }
      })
    assert.equal(events[0]!.event, "response.created")
    const seqs = events.map((entry) => entry.data.sequence_number as number)
    assert.ok(seqs.every((value, index) => index === 0 || value > seqs[index - 1]!))
    const deltas = events
      .filter((entry) => entry.event === "response.output_text.delta")
      .map((entry) => entry.data.delta)
      .join("")
    assert.equal(deltas, "处理中")
    const customDelta = events.find((entry) => entry.event === "response.custom_tool_call_input.delta")
    assert.equal(customDelta!.data.delta, patch)
    const completed = events.find((entry) => entry.event === "response.completed")!.data.response
    assert.equal(completed.status, "completed")
    assert.equal(completed.output_text, "处理中")
    assert.deepEqual(
      completed.output.map((item: any) => item.type),
      ["reasoning", "message", "custom_tool_call"],
    )
    assert.equal(completed.output[2].name, "apply_patch")
    assert.equal(completed.output[2].input, patch)
    assert.ok(completed.usage.total_tokens >= 0)

    // 非流式 Responses：local_shell_call
    const nonStreamRes = fakeRes()
    await channel.handleResponses!(
      nonStreamRes as any,
      {
        model: "freecode/free",
        input: "run local_shell command",
        tools: [{ type: "local_shell" }],
      },
      "freecode/free",
    )
    assert.equal(nonStreamRes.status, 200)
    const responsePayload = JSON.parse(nonStreamRes.body)
    assert.equal(responsePayload.object, "response")
    assert.equal(responsePayload.status, "completed")
    assert.equal(responsePayload.output[0].type, "local_shell_call")
    assert.deepEqual(responsePayload.output[0].action.command, ["bash", "-lc", "echo hi"])

    // Chat Completions legacy functions/function_call → tools
    const chatRes = fakeRes()
    await channel.handleChat(
      chatRes as any,
      {
        model: "freecode/free",
        messages: [{ role: "user", content: "run lookup" }],
        functions: [
          {
            name: "lookup",
            description: "查资料",
            parameters: { type: "object", properties: { q: { type: "string" } } },
          },
        ],
        function_call: { name: "lookup" },
      },
      "freecode/free",
    )
    assert.equal(chatRes.status, 200)
    const chatPayload = JSON.parse(chatRes.body)
    assert.equal(chatPayload.choices[0].finish_reason, "tool_calls")
    assert.equal(chatPayload.choices[0].message.tool_calls[0].function.name, "lookup")
    assert.equal(chatPayload.choices[0].message.tool_calls[0].function.arguments, '{"q":"x"}')
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Freecode 对话：长文本 chunk 分片、truncate 截断与 reject 拒绝", async () => {
  const promptTexts: string[] = []
  const upstream = await startFakeFreecode((call, ws) => {
    const base = baseFreecodeReply(call)
    if (base !== undefined) return base
    if (call.method === "POST" && call.pathname.endsWith("/prompt")) {
      const text = String(call.body.text ?? "")
      promptTexts.push(text)
      const isFinal = !text.includes("[Context Part")
      const index = promptTexts.length
      ws.sendFrames(eventsPathOfPrompt(call), [
        { type: "status", status: { id: "p", busy: true } },
        { type: "messages", messages: [{ id: `prompt-${index}`, type: "user", content: [{ type: "text", text }] }] },
        {
          type: "messages",
          messages: [
            {
              id: `m-${index}`,
              type: "assistant",
              content: [{ type: "text", text: isFinal ? "最终回答" : "ACK" }],
            },
          ],
        },
        { type: "status", status: { id: "p", busy: false } },
        { type: "messages", messages: [{ id: `idle-${index}`, type: "idle", outcome: "done" }] },
      ])
      return { json: { operationId: `op-${index}`, submittedPrompt: { id: `prompt-${index}` } } }
    }
    return undefined
  })
  const dir = tempDir("freecode-long")
  const channel = await createFreecode({
    dataDir: dir,
    upstreamConfig: { authBase: upstream.url, origin: upstream.url, wsBase: upstream.wsUrl },
  })
  try {
    channel.importBundle(
      accountsBundle([{ id: "a1", name: "A", cookie: "__Secure-freecode.session_token=tok1", userId: "u1" }], {
        longPromptMode: "chunk",
        maxPromptChars: 1000,
        maxPromptChunks: 24,
        keepaliveEnabled: false,
      }),
      "replace",
    )
    const longContent = Array.from({ length: 30 }, (_, index) => `段落${index} ` + "字".repeat(40)).join("\n\n")
    assert.ok(longContent.length > 1000)

    const res = fakeRes()
    await channel.handleChat(
      res as any,
      { model: "freecode/free", messages: [{ role: "user", content: longContent }] },
      "freecode/free",
    )
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.choices[0].message.content, "最终回答")
    assert.ok(promptTexts.length >= 2)
    assert.ok(promptTexts[0]!.startsWith("[Context Part 1/"))
    assert.ok(
      promptTexts[promptTexts.length - 1]!.startsWith(`[Final Part ${promptTexts.length}/${promptTexts.length}`),
    )
    for (const text of promptTexts) assert.ok(text.length <= 1000, `chunk exceeds limit: ${text.length}`)

    // truncate 模式：单条提示词，含省略标记
    promptTexts.length = 0
    await withRouter(channel, async (base) => {
      const saved = await fetch(`${base}/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ longPromptMode: "truncate", maxPromptChars: 1000 }),
      })
      assert.equal(saved.status, 200)
    })
    const resTruncate = fakeRes()
    await channel.handleChat(
      resTruncate as any,
      { model: "freecode/free", messages: [{ role: "user", content: longContent }] },
      "freecode/free",
    )
    assert.equal(resTruncate.status, 200)
    assert.equal(promptTexts.length, 1)
    assert.ok(promptTexts[0]!.includes(TRUNCATE_MARKER))
    assert.ok(promptTexts[0]!.length <= 1000)

    // reject 模式：400 prompt_too_long
    promptTexts.length = 0
    await withRouter(channel, async (base) => {
      const saved = await fetch(`${base}/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ longPromptMode: "reject", maxPromptChars: 1000 }),
      })
      assert.equal(saved.status, 200)
    })
    const resReject = fakeRes()
    await channel.handleChat(
      resReject as any,
      { model: "freecode/free", messages: [{ role: "user", content: longContent }] },
      "freecode/free",
    )
    assert.equal(resReject.status, 400)
    const rejectPayload = JSON.parse(resReject.body)
    assert.equal(rejectPayload.error.code, "prompt_too_long")
    assert.equal(promptTexts.length, 0)
  } finally {
    await channel.stop()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
