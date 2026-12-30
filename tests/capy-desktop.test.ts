import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import {
  AnthropicChatStream,
  anthropicToOpenAi,
  estimateAnthropicInputTokens,
  sendAnthropicMessage,
} from "../src/modules/capy/anthropic.ts"
import {
  NativeToolResolver,
  OpenAiChatStream,
  ToolGate,
  nativeCallsEnvelope,
  toolCallPrefixState,
  validateToolArguments,
} from "../src/modules/capy/chat.ts"
import { normalizeToolsMode, clampBashTimeoutSeconds } from "../src/modules/capy/protocol.ts"
import { FinalTextTracker, parseRealtimeDelta } from "../src/modules/capy/realtime.ts"
import { EarlyStream } from "../src/modules/capy/early-stream.ts"
import { ResponsesChatStream, responsesMessageResponse, responsesToChat } from "../src/modules/capy/responses.ts"
import {
  attachmentSummary,
  messageAttachments,
  parseOpenAIContentParts,
  turnAttachments,
} from "../src/modules/capy/media.ts"
import { buildTranscriptForLimit, latestInput } from "../src/modules/capy/chat.ts"

function fakeStreamRes() {
  const out = {
    status: 0,
    headers: {} as Record<string, string>,
    body: "",
    headersSent: false,
    writableEnded: false,
    chunks: [] as string[],
  }
  return Object.assign(out, {
    once() {
      return this
    },
    writeHead(status: number, headers?: Record<string, string>) {
      out.status = status
      out.headers = headers ?? {}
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

function sseEvents(body: string): Array<{ event: string; data: any }> {
  const events: Array<{ event: string; data: any }> = []
  for (const block of body.split("\n\n")) {
    const lines = block.split("\n").filter((line) => line !== "")
    if (lines.length === 0) continue
    let event = "message"
    let dataLine = ""
    for (const line of lines) {
      if (line.startsWith("event: ")) event = line.slice(7)
      else if (line.startsWith("data: ")) dataLine = line.slice(6)
    }
    if (dataLine !== "" && dataLine !== "[DONE]") events.push({ event, data: JSON.parse(dataLine) })
  }
  return events
}

test("FinalTextTracker：realtime text-delta 与 message_user 流式 JSON 去重输出", () => {
  const tracker = new FinalTextTracker()
  const delta = (event: Record<string, any>) => parseRealtimeDelta({ type: "llm-event", jamId: "jam_1", event })!

  assert.equal(tracker.delivered(), "")
  assert.equal(tracker.apply(delta({ type: "text-delta", id: "e1", text: "Hello" })), "Hello")
  assert.equal(tracker.bestText(), "Hello")

  // 重放同一文本的終态 message_user（state=final/text 逐字到达）：与前缀对齐后不重复下发。
  const raw = '{"state":"final","text":"Hello world"}'
  for (let i = 0; i < raw.length; i += 7) {
    tracker.apply(delta({ type: "tool-input-delta", id: "m1", name: "message_user", text: raw.slice(i, i + 7) }))
  }
  assert.equal(tracker.bestText(), "Hello world")
  assert.equal(tracker.sawFinalMessage(), true)
  // 前缀一致的文本已经以增量方式交付过。
  assert.equal(tracker.delivered(), "Hello world")

  // 仅 message_user 通道：直接交付完整答案。
  const tracker2 = new FinalTextTracker()
  const delta2 = (event: Record<string, any>) => parseRealtimeDelta({ type: "llm-event", jamId: "jam_2", event })!
  const raw2 = '{"state":"final","text":"Answer 42"}'
  let out = ""
  for (let i = 0; i < raw2.length; i += 5) {
    out += tracker2.apply(
      delta2({ type: "tool-input-delta", id: "m2", name: "message_user", text: raw2.slice(i, i + 5) }),
    )
  }
  assert.equal(out, "Answer 42")
  assert.equal(tracker2.sawFinalMessage(), true)
})

test("FinalTextTracker：非 message_user 工具与普通工具参数不进入正文", () => {
  const tracker = new FinalTextTracker()
  const delta = (event: Record<string, any>) => parseRealtimeDelta({ type: "llm-event", jamId: "jam_3", event })!
  assert.equal(tracker.apply(delta({ type: "tool-input-delta", id: "x", name: "bash", text: '{"command":"ls"}' })), "")
  assert.equal(tracker.apply(delta({ type: "reasoning-delta", id: "r", text: "thinking" })), "")
  assert.equal(
    tracker.apply(
      delta({ type: "tool-call", id: "m3", name: "message_user", input: { state: "progress", text: "working" } }),
    ),
    "",
  )
  assert.equal(tracker.bestText(), "")
  assert.equal(tracker.sawFinalMessage(), false)
})

test("ToolGate：普通文本首块立即放行，工具 envelope 缓冲后产出 tool_calls", () => {
  const specs = [
    {
      name: "ping",
      description: "ping tool",
      parameters: { type: "object", properties: { host: { type: "string" } }, required: ["host"] },
    },
  ]
  const policy = { mode: "auto" as const, name: "", parallel: true }

  const plain: string[] = []
  const plainGate = new ToolGate(specs, policy, (text) => plain.push(text))
  plainGate.write("Hello ")
  assert.deepEqual(plain, ["Hello "])
  plainGate.write("world")
  assert.deepEqual(plain, ["Hello ", "world"])
  assert.deepEqual(plainGate.finish(), { error: "", calls: [], matched: false })

  const text2: string[] = []
  const tools: any[] = []
  const toolGate = new ToolGate(
    specs,
    policy,
    (chunk) => text2.push(chunk),
    (calls) => tools.push(...calls),
  )
  const envelope = '{"capy_tool_call":{"name":"ping","arguments":{"host":"127.0.0.1"}}}'
  toolGate.write(envelope.slice(0, 8))
  assert.deepEqual(text2, [])
  toolGate.write(envelope.slice(8))
  const verdict = toolGate.finish()
  assert.equal(verdict.error, "")
  assert.equal(verdict.calls.length, 1)
  assert.equal(verdict.calls[0]!.function.name, "ping")
  assert.deepEqual(JSON.parse(verdict.calls[0]!.function.arguments), { host: "127.0.0.1" })
  assert.equal(tools.length, 1)
  assert.deepEqual(text2, [])
})

test("ToolGate：tool_choice=required 时普通文本不泄漏并报无效工具调用", () => {
  const specs = [
    {
      name: "ping",
      description: "ping",
      parameters: { type: "object", properties: { host: { type: "string" } }, required: ["host"] },
    },
  ]
  const emitted: string[] = []
  const gate = new ToolGate(specs, { mode: "required", name: "", parallel: false }, (text) => emitted.push(text))
  gate.write("I cannot call tools")
  const verdict = gate.finish()
  assert.match(verdict.error, /tool_choice requires a tool call/)
  assert.equal(verdict.matched, false)
  assert.deepEqual(emitted, [])
})

test("toolCallPrefixState：空白→0，疑似工具 JSON→1，普通文本→2", () => {
  assert.equal(toolCallPrefixState("  \n"), 0)
  assert.equal(toolCallPrefixState('{"capy_tool_call":'), 1)
  assert.equal(toolCallPrefixState('{"capy_tool_calls":'), 1)
  assert.equal(toolCallPrefixState('```json\n{"capy_tool_call":'), 1)
  assert.equal(toolCallPrefixState("Hello"), 2)
  assert.equal(toolCallPrefixState('{"name":"x"}'), 2)
})

test("NativeToolResolver：原生工具名/参数别名映射到客户端声明工具", () => {
  const specs = [
    {
      name: "bash",
      description: "run command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
    {
      name: "read_file",
      description: "read file",
      parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
    },
  ]
  const resolver = new NativeToolResolver(specs)
  // shell → bash 族映射；字符串入参绑定到唯一必填参数 command。
  const shell = resolver.resolve("shell", "echo hello")
  assert.equal(shell?.function.name, "bash")
  assert.deepEqual(JSON.parse(shell!.function.arguments), { command: "echo hello" })

  // path → file_path 别名键。
  const view = resolver.resolve("view", { path: "README.md" })
  assert.equal(view?.function.name, "read_file")
  assert.deepEqual(JSON.parse(view!.function.arguments), { file_path: "README.md" })

  // 保留内部工具与未知工具不映射；缺少必填参数返回 null。
  assert.equal(resolver.resolve("message_user", { text: "hi" }), null)
  assert.equal(resolver.resolve("nonexistent_tool_xyz", {}), null)
  assert.equal(resolver.resolve("bash", { other: "x" }), null)

  // 原生调用合成 envelope 后能被统一解析为多 tool_calls。
  const env = JSON.parse(nativeCallsEnvelope([shell!]))
  assert.equal(env.capy_tool_call.name, "bash")
  assert.equal(env.capy_tool_call.arguments.command, "echo hello")
})

test("validateToolArguments：递归校验嵌套对象/数组与枚举", () => {
  const schema = {
    type: "object",
    properties: {
      files: { type: "array", items: { type: "string" } },
      options: {
        type: "object",
        properties: { mode: { type: "string", enum: ["fast", "safe"] } },
        required: ["mode"],
        additionalProperties: false,
      },
    },
    required: ["files"],
    additionalProperties: false,
  }
  assert.equal(validateToolArguments(schema, { files: ["a", "b"], options: { mode: "fast" } }), "")
  assert.match(validateToolArguments(schema, { files: [1] }), /must be of type string/)
  assert.match(validateToolArguments(schema, { files: [], options: {} }), /missing required field "mode"/)
  assert.match(validateToolArguments(schema, { files: [], options: { mode: "slow" } }), /enum/)
  assert.match(validateToolArguments(schema, { files: [], options: { mode: "fast", x: 1 } }), /unexpected field "x"/)
})

test("设置归一化：toolsMode 与 bash 超时", () => {
  assert.equal(normalizeToolsMode("native"), "native")
  assert.equal(normalizeToolsMode("NATIVE"), "native")
  assert.equal(normalizeToolsMode("bogus"), "envelope")
  assert.equal(clampBashTimeoutSeconds(30), 30)
  assert.equal(clampBashTimeoutSeconds(0), 120)
  assert.equal(clampBashTimeoutSeconds(9999), 600)
})

test("Anthropic 请求转换：system / tool_use / tool_result / tools / thinking", () => {
  const converted = anthropicToOpenAi({
    model: "capy/claude-sonnet-4-6",
    system: [{ type: "text", text: "You are helpful." }],
    messages: [
      { role: "user", content: "read a file" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Sure." },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { file_path: "a.txt" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file body" }],
      },
    ],
    tools: [
      {
        name: "read_file",
        description: "read file",
        input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
      },
    ],
    tool_choice: { type: "any" },
    thinking: { type: "enabled", budget_tokens: 2048 },
    stream: true,
  })
  assert.equal(converted["stream"], true)
  assert.equal(converted["messages"][0].role, "system")
  assert.equal(converted["messages"][0].content, "You are helpful.")
  const assistant = converted["messages"][2]
  assert.equal(assistant.role, "assistant")
  assert.equal(assistant.content, "Sure.")
  assert.equal(assistant.tool_calls[0].function.name, "read_file")
  const toolMsg = converted["messages"][3]
  assert.equal(toolMsg.role, "tool")
  assert.equal(toolMsg.tool_call_id, "toolu_1")
  assert.equal(toolMsg.content, "file body")
  assert.equal(converted["tools"][0].function.parameters.required[0], "file_path")
  assert.equal(converted["tool_choice"], "required")
  assert.equal(converted["reasoning_effort"], "low")
  assert.ok(estimateAnthropicInputTokens({ messages: [{ role: "user", content: "hi" }] }) > 0)
})

test("Anthropic 非流式响应与流式 SSE 协议事件", () => {
  const res = fakeStreamRes()
  sendAnthropicMessage(
    res as any,
    {
      text: "done",
      reasoning: "thought",
      toolCalls: [{ id: "call_1", type: "function", function: { name: "ping", arguments: '{"host":"x"}' } }],
      finishReason: "tool_calls",
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
    "capy/claude-sonnet-4-6",
    "msg_abc",
  )
  const payload = JSON.parse(res.body)
  assert.equal(payload.type, "message")
  assert.equal(payload.id, "msg_abc")
  assert.equal(payload.stop_reason, "tool_use")
  assert.deepEqual(payload.usage, { input_tokens: 10, output_tokens: 5 })
  assert.equal(payload.content[0].type, "thinking")
  assert.equal(payload.content[1].type, "text")
  assert.equal(payload.content[2].type, "tool_use")
  assert.deepEqual(payload.content[2].input, { host: "x" })

  const streamRes = fakeStreamRes()
  const stream = new AnthropicChatStream(streamRes as any, { id: "msg_stream", model: "capy/m" })
  assert.equal(stream.started, false)
  stream.emitReasoning("thinking")
  stream.emitContent("Hel")
  stream.emitContent("lo")
  stream.emitToolCalls([{ id: "call_2", type: "function", function: { name: "ping", arguments: '{"host":"y"}' } }])
  stream.finish("tool_calls", { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 })
  assert.equal(stream.started, true)
  const events = sseEvents(streamRes.body)
  const names = events.map((entry) => entry.event)
  assert.ok(names.includes("message_start"))
  assert.ok(names.includes("content_block_start"))
  assert.ok(names.includes("content_block_delta"))
  assert.ok(names.includes("content_block_stop"))
  assert.ok(names.includes("message_delta"))
  assert.ok(names.includes("message_stop"))
  const deltas = events.filter((entry) => entry.event === "content_block_delta").map((entry) => entry.data.delta)
  assert.ok(deltas.some((delta) => delta.type === "thinking_delta" && delta.thinking === "thinking"))
  assert.equal(
    deltas
      .filter((delta) => delta.type === "text_delta")
      .map((delta) => delta.text)
      .join(""),
    "Hello",
  )
  assert.ok(deltas.some((delta) => delta.type === "input_json_delta" && delta.partial_json === '{"host":"y"}'))
  const messageDelta = events.find((entry) => entry.event === "message_delta")!
  assert.equal(messageDelta.data.delta.stop_reason, "tool_use")
  assert.deepEqual(messageDelta.data.usage, { input_tokens: 3, output_tokens: 4 })
})

test("OpenAiChatStream：增量 chunk、usage 与流内错误", () => {
  const res = fakeStreamRes()
  const stream = new OpenAiChatStream(res as any, {
    id: "chatcmpl-1",
    model: "capy/m",
    includeUsage: true,
  })
  assert.equal(stream.started, false)
  stream.emitReasoning("think")
  stream.emitContent("Hi")
  stream.finish("stop", { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
  assert.equal(res.status, 200)
  assert.match(res.headers["content-type"], /text\/event-stream/)
  const events = sseEvents(res.body)
  assert.ok(events.some((entry) => entry.data.choices?.[0]?.delta?.reasoning_content === "think"))
  assert.ok(events.some((entry) => entry.data.choices?.[0]?.delta?.content === "Hi"))
  const last = events[events.length - 1]!
  assert.equal(last.data.choices[0].finish_reason, "stop")
  assert.deepEqual(last.data.usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
  assert.match(res.body, /data: \[DONE\]/)

  // 未开始流式前 fail 不写响应（调用方可换号重试或回退 JSON 错误）。
  const res2 = fakeStreamRes()
  const stream2 = new OpenAiChatStream(res2 as any, { id: "chatcmpl-2", model: "capy/m", includeUsage: false })
  stream2.fail("boom", "upstream_error")
  assert.equal(res2.headersSent, false)
  assert.equal(res2.writableEnded, false)
})

test("EarlyStream：realtime 与公开 SSE 双路合并去重，分歧自动停用", () => {
  const chunks: string[] = []
  const reasons: string[] = []
  const early = new EarlyStream({
    emitText: (text) => chunks.push(text),
    emitReasoning: (text) => reasons.push(text),
  })
  const rt = (event: Record<string, any>) => parseRealtimeDelta({ type: "llm-event", jamId: "jam_1", event })!
  early.applyRealtimeDelta(rt({ type: "reasoning-delta", id: "r1", text: "think" }))
  early.applyRealtimeDelta(rt({ type: "text-delta", id: "t1", text: "Hel" }))
  early.applyPublicDelta("Hello")
  early.applyRealtimeDelta(rt({ type: "text-delta", id: "t2", text: "lo world" }))
  assert.equal(chunks.join(""), "Hello world")
  assert.equal(early.text(), "Hello world")
  assert.equal(reasons.join(""), "think")
  // 公开 SSE 落后于已下发内容且内容分歧：停用该路，不再追加。
  early.applyPublicDelta("XYZ")
  assert.equal(early.text(), "Hello world")
})

test("EarlyStream：terminalOnly 跳过 provisional text-delta，只下发 message_user 终态", () => {
  const chunks: string[] = []
  const early = new EarlyStream({
    terminalOnly: true,
    emitText: (text) => chunks.push(text),
    emitReasoning: () => undefined,
  })
  const rt = (event: Record<string, any>) => parseRealtimeDelta({ type: "llm-event", jamId: "jam_1", event })!
  early.applyRealtimeDelta(rt({ type: "text-delta", id: "t1", text: "provisional" }))
  assert.equal(early.text(), "")
  const raw = '{"state":"final","text":"final answer"}'
  for (let i = 0; i < raw.length; i += 6) {
    early.applyRealtimeDelta(
      rt({ type: "tool-input-delta", id: "m1", name: "message_user", text: raw.slice(i, i + 6) }),
    )
  }
  early.applyRealtimeDelta(
    rt({ type: "tool-call", id: "m1", name: "message_user", input: { state: "final", text: "final answer" } }),
  )
  assert.equal(early.text(), "final answer")
  assert.equal(early.finalMsgSeen(), true)
  assert.equal(chunks.join(""), "final answer")
})

test("Responses 请求转换：input 项 / function_call / function_call_output / tools / reasoning", () => {
  const conversion = responsesToChat({
    model: "capy/gpt-5",
    instructions: "be concise",
    input: [
      { role: "user", content: [{ type: "input_text", text: "read a.txt" }] },
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"file_path":"a.txt"}' },
      { type: "function_call_output", call_id: "call_1", output: "file body" },
    ],
    tools: [
      { type: "function", name: "read_file", description: "read", parameters: { type: "object", properties: {} } },
    ],
    tool_choice: "auto",
    parallel_tool_calls: false,
    reasoning: { effort: "medium" },
    stream: true,
  })
  assert.equal(conversion.chat["stream"], true)
  assert.equal(conversion.chat["reasoning_effort"], "medium")
  assert.equal(conversion.parallelToolCalls, false)
  const messages = conversion.chat["messages"]
  assert.equal(messages[0].role, "system")
  assert.equal(messages[1].role, "user")
  assert.equal(messages[2].role, "assistant")
  assert.equal(messages[2].tool_calls[0].id, "call_1")
  assert.equal(messages[2].tool_calls[0].function.name, "read_file")
  assert.equal(messages[3].role, "tool")
  assert.equal(messages[3].tool_call_id, "call_1")
  assert.equal(messages[3].content, "file body")
  assert.equal(conversion.chat["tools"][0].function.name, "read_file")
  assert.equal(conversion.chat["tool_choice"], "auto")
})

test("Responses 非流式响应与流式 SSE 事件序列", () => {
  const payload = responsesMessageResponse(
    "capy/gpt-5",
    {
      text: "hello",
      reasoning: "thinking",
      toolCalls: [{ id: "call_1", type: "function", function: { name: "ping", arguments: '{"host":"x"}' } }],
      finishReason: "tool_calls",
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    },
    "resp_abc",
    false,
  )
  assert.equal(payload.object, "response")
  assert.equal(payload.id, "resp_abc")
  assert.equal(payload.status, "completed")
  assert.equal(payload.parallel_tool_calls, false)
  assert.equal(payload.output[0].type, "reasoning")
  assert.equal(payload.output[1].type, "message")
  assert.equal(payload.output[2].type, "function_call")
  assert.equal(payload.output[2].call_id, "call_1")
  assert.equal(payload.usage.total_tokens, 6)

  const res = fakeStreamRes()
  const stream = new ResponsesChatStream(res as any, { model: "capy/gpt-5", parallelToolCalls: true })
  assert.equal(stream.started, false)
  stream.emitReasoning("think")
  stream.emitContent("Hi")
  stream.emitToolCalls([{ id: "call_2", type: "function", function: { name: "ping", arguments: '{"host":"y"}' } }])
  stream.finish("tool_calls", { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 })
  assert.equal(stream.started, true)
  const events = sseEvents(res.body)
  const names = events.map((entry) => entry.event)
  assert.ok(names.includes("response.created"))
  assert.ok(names.includes("response.in_progress"))
  assert.ok(names.includes("response.output_item.added"))
  assert.ok(names.includes("response.reasoning_summary_text.delta"))
  assert.ok(names.includes("response.output_text.delta"))
  assert.ok(names.includes("response.function_call_arguments.delta"))
  assert.ok(names.includes("response.output_item.done"))
  const completed = events.find((entry) => entry.event === "response.completed")!
  assert.equal(completed.data.response.status, "completed")
  assert.equal(completed.data.response.usage.total_tokens, 5)
  assert.equal(completed.data.response.output.length, 3)
})

test("媒体附件解析：OpenAI/Anthropic 内容块、turnAttachments 与摘要", () => {
  const parts = parseOpenAIContentParts([
    { type: "text", text: "看图" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" }, filename: "a.png" },
    { type: "file", file: { filename: "doc.pdf", file_data: "data:application/pdf;base64,BBBB" } },
  ])
  assert.equal(parts.length, 2)
  assert.equal(parts[0]!.kind, "image")
  assert.equal(parts[0]!.mediaType, "image/png")
  assert.equal(parts[1]!.kind, "file")
  assert.equal(parts[1]!.filename, "doc.pdf")
  assert.equal(attachmentSummary(parts), "[attached image, file: doc.pdf]")

  // 纯图片消息：摘要 + 附件提示词
  const imageOnly = [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
  ]
  assert.equal(messageAttachments(imageOnly[0]).length, 1)
  assert.equal(turnAttachments(imageOnly).length, 1)
  assert.match(latestInput(imageOnly), /attached image/i)

  // 最后一条 user 之后有 tool 结果：不再上传新附件，续轮只发 tool 结果
  const toolLoop = [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "c1", name: "t", content: "result" },
  ]
  assert.equal(turnAttachments(toolLoop).length, 0)
  const input = latestInput(toolLoop)
  assert.match(input, /Tool result \(t\):\nresult/)
  assert.match(input, /Continue the task/)
})

test("transcript 限额：保留 system 与最新输入，超限时报 prompt_overflow", () => {
  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "old ".repeat(50) },
    { role: "assistant", content: "old reply ".repeat(50) },
    { role: "user", content: "latest question" },
  ]
  const limited = buildTranscriptForLimit(messages, "", 220)
  assert.match(limited.combined, /SYS/)
  assert.match(limited.combined, /User: latest question/)
  assert.ok(!limited.combined.includes("old reply"))
  assert.throws(() => buildTranscriptForLimit(messages, "D".repeat(500), 100), /prompt_overflow|exceed upstream/)
})
