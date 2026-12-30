import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import {
  MARVIS_BLOCKED_IDENTITY_REWRITES,
  rewriteMarvisBlockedIdentities,
} from "../node_modules/dsh-providers-hub/lib/marvis-identity.js"

test("marvis 身份句：CodeBuddy 的 system 首句被改写为当前放行措辞", () => {
  const cb = "You are an AI coding assistant, powered by marvis/deepseek-v4.1-flash-official model."
  const out = rewriteMarvisBlockedIdentities(cb)
  assert.equal(out, "You are an AI coding agent, powered by marvis/deepseek-v4.1-flash-official model.")
})

test("marvis 身份句：旧替换产物（仍被拉黑的 AI agent for coding work）也会被改回放行措辞", () => {
  const stale = "You are an AI agent for coding work, powered by a large language model."
  const out = rewriteMarvisBlockedIdentities(stale)
  assert.equal(out, "You are an AI coding agent, powered by a large language model.")
  assert.ok(!/AI agent for coding work/iu.test(out))
})

test("marvis 身份句：Claude Code 身份句与替换表保持不变", () => {
  const claude = "You are Claude Code, Anthropic's official CLI for Claude."
  assert.equal(
    rewriteMarvisBlockedIdentities(claude),
    "You are an interactive CLI coding agent, Anthropic's official CLI for Claude.",
  )
  const first = MARVIS_BLOCKED_IDENTITY_REWRITES[0]
  assert.ok(String(first.replace).includes("AI coding agent"))
  assert.equal(MARVIS_BLOCKED_IDENTITY_REWRITES.length, 3)
})
