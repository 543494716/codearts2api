import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { reasoningEffortOf, rewriteBody } from "../src/modules/lingxi/server/gateway/translate.ts"

test("灵犀 reasoningEffortOf：兼容顶层与 reasoning.effort", () => {
  assert.equal(reasoningEffortOf({ reasoning_effort: "high" }), "high")
  assert.equal(reasoningEffortOf({ reasoning: { effort: "low" } }), "low")
  assert.equal(reasoningEffortOf({ reasoning_effort: "none", reasoning: { effort: "high" } }), "none")
  assert.equal(reasoningEffortOf({}), undefined)
  assert.equal(reasoningEffortOf(null), undefined)
  assert.equal(reasoningEffortOf({ reasoning_effort: "" }), undefined)
})

test("灵犀 rewriteBody：思考档位双写（保留顶层 + 镜像 llm_arguments）", () => {
  const body = rewriteBody(
    { model: "lingxi/deepseek-v4.1-flash-1214", stream: false, reasoning_effort: "high", max_tokens: 4096 },
    "deepseek-v4.1-flash-1214",
  )
  assert.equal(body["model"], "deepseek-v4.1-flash-1214")
  assert.equal(body["stream"], true)
  // 参考实现 lxRewriteBody：顶层 reasoning_effort 保留，并额外写入 llm_arguments。
  assert.equal(body["reasoning_effort"], "high")
  assert.deepEqual(body["llm_arguments"], { reasoning_effort: "high" })
  assert.deepEqual(body["base_llm_arguments"], { max_tokens: 4096 })
})

test("灵犀 rewriteBody：reasoning.effort 也落到顶层与 llm_arguments", () => {
  const body = rewriteBody({ model: "lingxi/x", reasoning: { effort: "medium" } }, "x")
  assert.equal(body["reasoning_effort"], "medium")
  assert.deepEqual(body["llm_arguments"], { reasoning_effort: "medium" })
})

test("灵犀 rewriteBody：未指定思考档位时不写 effort 字段", () => {
  const body = rewriteBody({ model: "lingxi/x", messages: [] }, "x")
  assert.equal(body["reasoning_effort"], undefined)
  assert.equal(body["llm_arguments"], undefined)
})
