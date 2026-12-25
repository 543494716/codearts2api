import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { buildAnthropicBody } from "../src/modules/phanthywork/chat.ts"
import { compactAnthropicBody, contextWindowOf, estimateTokens } from "../src/modules/phanthywork/compaction.ts"

function textMsg(role: string, text: string): Record<string, any> {
  return { role, content: [{ type: "text", text }] }
}

function toolRound(turn: number, large = ""): Record<string, any>[] {
  const callId = `call_${turn}`
  return [
    {
      role: "assistant",
      content: [
        { type: "text", text: `第 ${turn} 轮思考 ${large}` },
        { type: "tool_use", id: callId, name: "read_file", input: { turn } },
      ],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: callId, content: `结果 ${turn} ${large}` }],
    },
    textMsg("assistant", `第 ${turn} 轮答复 ${large}`),
    textMsg("user", `第 ${turn + 1} 轮问题 ${large}`),
  ]
}

function pairingsOk(messages: Record<string, any>[]): boolean {
  const uses = new Set<string>()
  const results: string[] = []
  for (const message of messages) {
    for (const block of message.content ?? []) {
      if (block?.type === "tool_use") uses.add(block.id)
      if (block?.type === "tool_result") results.push(block.tool_use_id)
    }
  }
  return results.every((id) => uses.has(id))
}

const opts = { model: "deepseek-v4.1-flash-1214", catalog: [], maxOutputTokens: 4096 }

test("估算 token 区分中英文且不返回 0", () => {
  assert.ok(estimateTokens("中文一句话") > 0)
  assert.ok(estimateTokens("hello world") > 0)
  assert.equal(estimateTokens(""), 0)
})

test("上下文窗口从目录解析并在缺失时回退", () => {
  const catalog: any = [
    { id: "m1", context_window: 128000 },
    { id: "m2", limits: { context: 64000 } },
  ]
  assert.equal(contextWindowOf("m1", catalog), 128000)
  assert.equal(contextWindowOf("m2", catalog), 64000)
  assert.ok(contextWindowOf("unknown", catalog) > 0)
})

test("短对话不触发压缩", () => {
  const body = { messages: [textMsg("user", "你好"), textMsg("assistant", "你好！")] }
  const result = compactAnthropicBody(body, opts)
  assert.equal(result.compacted, false)
  assert.equal(body.messages.length, 2)
})

test("超长对话压缩后保留工具配对、注入交接摘要且以 user 开头", () => {
  const chunk = "长文本".repeat(400)
  const messages: Record<string, any>[] = []
  for (let i = 0; i < 40; i += 1) messages.push(...toolRound(i, chunk))
  const body = { messages }
  const result = compactAnthropicBody(body, opts)
  assert.equal(result.compacted, true)
  assert.ok(result.removed > 0)
  assert.ok(result.estimatedAfter < result.estimatedBefore)
  assert.equal(body.messages[0].role, "user")
  assert.equal(body.messages[0].content[0].type, "text")
  assert.match(body.messages[0].content[0].text, /此前对话已压缩/)
  assert.equal(pairingsOk(body.messages), true)
})

test("压缩不删 tools 定义（对齐 cc-switch 4.0.6 修复）", () => {
  const chunk = "工具结果".repeat(500)
  const source: any = {
    model: "phanthy/deepseek-v4.1-flash-1214",
    messages: [
      { role: "user", content: "开始" },
      ...Array.from({ length: 30 }, (_, i) => ({
        role: "assistant",
        tool_calls: [
          { id: `c${i}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ i }) } },
        ],
      })),
      ...Array.from({ length: 30 }, (_, i) => ({
        role: "tool",
        tool_call_id: `c${i}`,
        content: `结果${i}${chunk}`,
      })),
      { role: "user", content: "继续" },
    ],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }],
    tool_choice: "auto",
  }
  const body = buildAnthropicBody(source, "deepseek-v4.1-flash-1214", [])
  assert.ok(Array.isArray(body.tools) && body.tools.length === 1)
  assert.equal(body.tools[0].name, "read_file")
  assert.deepEqual(body.tool_choice, { type: "auto" })
  assert.equal(pairingsOk(body.messages), true)
})
