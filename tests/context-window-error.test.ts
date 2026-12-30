import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import {
  channelErrorBody,
  contextWindowErrorBody,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  isContextWindowExceededError,
} from "../src/modules/parallel-kit/http.ts"

test("isContextWindowExceededError 命中上游 5 类措辞", () => {
  const hits = [
    "This model's maximum context length is 128000 tokens",
    "context_window_exceeded",
    "context length exceeded",
    "request too large for context window",
    "prompt is too long for this model",
    "input exceeds the model's context length",
    "extError code context_length_exceeded",
  ]
  for (const detail of hits) assert.equal(isContextWindowExceededError(detail), true, detail)

  const misses = [
    "invalid api key",
    "insufficient balance",
    "rate limit exceeded",
    "model not found",
    "the file is too large",
  ]
  for (const detail of misses) assert.equal(isContextWindowExceededError(detail), false, detail)
})

test("contextWindowErrorBody 只在 400 且命中上下文超限措辞时归一", () => {
  const overflow = contextWindowErrorBody(400, {
    error: { message: "This model's maximum context length is 128000 tokens", code: "context_length_exceeded" },
  })
  assert.equal(overflow?.error.code, CONTEXT_WINDOW_EXCEEDED_CODE)
  assert.equal(overflow?.error.type, "invalid_request_error")

  assert.equal(contextWindowErrorBody(429, { error: { message: "maximum context length" } }), null)
  assert.equal(contextWindowErrorBody(400, { error: { message: "invalid api key" } }), null)
  assert.equal(contextWindowErrorBody(502, { error: { message: "upstream error" } }), null)
})

test("channelErrorBody 保留普通错误并升级上下文超限", () => {
  const normal = channelErrorBody(402, "Insufficient Balance", "upstream_error")
  assert.deepEqual(normal, {
    error: { message: "Insufficient Balance", type: "upstream_error", code: "upstream_error" },
  })

  const overflow = channelErrorBody(400, "input exceeds the model's context window", "upstream_error")
  assert.equal(overflow.error.code, CONTEXT_WINDOW_EXCEEDED_CODE)
})
