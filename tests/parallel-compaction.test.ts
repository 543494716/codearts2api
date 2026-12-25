import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { compactOpenAiBody, estimateTextTokens, resolveContextWindow } from "../src/modules/parallel-kit/compaction.ts"

const opts = { model: "scnet/deepseek-v3", contextWindow: 32_000, maxOutputTokens: 4_096 }

function toolRound(turn: number, large = ""): Record<string, any>[] {
  const callId = `call_${turn}`
  return [
    { role: "user", content: `第 ${turn} 轮问题 ${large}` },
    {
      role: "assistant",
      content: `第 ${turn} 轮思考 ${large}`,
      tool_calls: [
        { id: callId, type: "function", function: { name: "read_file", arguments: JSON.stringify({ turn }) } },
      ],
    },
    { role: "tool", tool_call_id: callId, content: `结果 ${turn} ${large}` },
  ]
}

function pairingsOk(messages: Record<string, any>[]): boolean {
  const calls = new Set<string>()
  const results: string[] = []
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) calls.add(call.id)
    if (message.role === "tool") results.push(message.tool_call_id)
  }
  return results.every((id) => calls.has(id))
}

test("估算 token 区分中英文且不返回 0", () => {
  assert.ok(estimateTextTokens("中文一句话") > 0)
  assert.ok(estimateTextTokens("hello world") > 0)
  assert.equal(estimateTextTokens(""), 0)
})

test("上下文窗口优先取显式值，其次从目录解析，缺失时回退", () => {
  assert.equal(resolveContextWindow({ model: "x/y", contextWindow: 128_000 }), 128_000)
  const catalog = [
    { id: "scnet/deepseek-v3", context_window: 64_000 },
    { id: "chat/gpt", limits: { context: 16_000 } },
  ]
  assert.equal(resolveContextWindow({ model: "scnet/deepseek-v3", catalog }), 64_000)
  assert.equal(resolveContextWindow({ model: "chat/gpt", catalog }), 16_000)
  assert.equal(resolveContextWindow({ model: "unknown" }), 200_000)
  assert.equal(resolveContextWindow({ model: "x/y", catalog: [{ id: "x/y", max_tokens: 8_192 }] }), 200_000)
})

test("短对话不触发压缩", () => {
  const body = {
    messages: [
      { role: "user", content: "你好" },
      { role: "assistant", content: "你好！" },
    ],
  }
  const result = compactOpenAiBody(body, opts)
  assert.equal(result.compacted, false)
  assert.equal(body.messages.length, 2)
})

test("超长对话压缩后保留工具配对、system 与交接摘要", () => {
  const chunk = "长文本".repeat(400)
  const messages: Record<string, any>[] = [{ role: "system", content: "你是编码助手" }]
  for (let i = 0; i < 40; i += 1) messages.push(...toolRound(i, chunk))
  const body = { messages, tools: [{ type: "function", function: { name: "read_file" } }], tool_choice: "auto" }
  const result = compactOpenAiBody(body, opts)
  assert.equal(result.compacted, true)
  assert.ok(result.removed > 0)
  assert.ok(result.estimatedAfter < result.estimatedBefore)
  assert.equal(body.messages[0].role, "system")
  assert.equal(body.messages[0].content, "你是编码助手")
  assert.match(body.messages[1].content, /此前对话已压缩/)
  assert.equal(pairingsOk(body.messages), true)
  assert.equal(body.tools.length, 1)
  assert.deepEqual(body.tool_choice, "auto")
})

test("带渠道前缀的目录 id 按 context_window 匹配并压缩", () => {
  const chunk = "内容".repeat(500)
  const messages: Record<string, any>[] = []
  for (let i = 0; i < 40; i += 1) messages.push({ role: i % 2 ? "assistant" : "user", content: `第${i}轮 ${chunk}` })
  const catalog = [
    { id: "scnet/deepseek-v3", context_window: 24_000, max_tokens: 8_192 },
    { id: "kbot/qwen", context_window: 128_000 },
  ]
  const body = { messages }
  const result = compactOpenAiBody(body, { model: "scnet/deepseek-v3", catalog })
  assert.equal(result.compacted, true)
  assert.ok(result.estimatedAfter < result.estimatedBefore)
  assert.match(body.messages[0].content, /此前对话已压缩/)
})

test("消息条数超上限也触发压缩", () => {
  const messages: Record<string, any>[] = []
  for (let i = 0; i < 200; i += 1) messages.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` })
  const body = { messages }
  const result = compactOpenAiBody(body, opts)
  assert.equal(result.compacted, true)
  assert.ok(body.messages.length < messages.length)
})

test("单条超大 tool 结果就地限幅并压到窗口内，保持工具配对", () => {
  const huge = "整文件内容".repeat(30_000)
  const messages: Record<string, any>[] = [
    { role: "system", content: "你是编码助手" },
    ...toolRound(1),
    { role: "user", content: "读取 index.ts" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call_huge", type: "function", function: { name: "read_file", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_huge", content: huge },
  ]
  const body = { messages, tools: [{ type: "function", function: { name: "read_file" } }] }
  const result = compactOpenAiBody(body, opts)
  assert.equal(result.compacted, true)
  assert.ok(result.estimatedAfter <= 32_000 - 4_096)
  assert.equal(pairingsOk(body.messages), true)
  assert.equal(body.tools.length, 1)
})
