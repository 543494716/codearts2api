import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { applyDefaultReasoningEffort, DEFAULT_REASONING_EFFORT } from "../src/modules/parallel-kit/effort.ts"

test("平行渠道默认思考程度：未指定时补 high", () => {
  const body: any = { model: "lingxi/deepseek-v4.1-flash-1214", messages: [] }
  applyDefaultReasoningEffort(body)
  assert.equal(body.reasoning_effort, DEFAULT_REASONING_EFFORT)
  assert.equal(body.reasoning_effort, "high")
})

test("平行渠道默认思考程度：agent 显式指定时原样保留", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max", "none", "off"]) {
    const body: any = { model: "lingxi/glm-5.3", reasoning_effort: effort }
    applyDefaultReasoningEffort(body)
    assert.equal(body.reasoning_effort, effort)
  }
})

test("平行渠道默认思考程度：reasoning.effort 也算已指定", () => {
  const body: any = { model: "phanthy/claude", reasoning: { effort: "low" } }
  applyDefaultReasoningEffort(body)
  assert.equal(body.reasoning_effort, undefined)
  assert.equal(body.reasoning.effort, "low")
})

test("平行渠道默认思考程度：非对象与空值安全跳过", () => {
  applyDefaultReasoningEffort(null)
  applyDefaultReasoningEffort(undefined)
  applyDefaultReasoningEffort("text")
  const body: any = { reasoning_effort: "" }
  applyDefaultReasoningEffort(body)
  assert.equal(body.reasoning_effort, "high")
})

test("平行渠道默认思考程度：可注入自定义默认值", () => {
  const body: any = { model: "teleagent/chat-pro" }
  applyDefaultReasoningEffort(body, "medium")
  assert.equal(body.reasoning_effort, "medium")
})
