import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import {
  CODAR_IDENTITY,
  HARNESS_IDENTITY,
  NEUTRAL_IDENTITY,
  transformCodarIdentityPrompts,
} from "../src/modules/codar/identity.ts"

const CHAT = "/v1/chat/completions"

test("Codar 身份处理：替换 DSH 身份并补充 Codar 运行时身份，只动 system/developer", () => {
  const payload = {
    model: "auto",
    messages: [
      { role: "system", content: `${HARNESS_IDENTITY}\nRules.` },
      { role: "developer", content: "Original." },
      { role: "user", content: HARNESS_IDENTITY },
    ],
  }
  assert.equal(transformCodarIdentityPrompts(CHAT, payload, true, false), true)
  assert.equal(payload.messages[0].content, `${CODAR_IDENTITY}\n${NEUTRAL_IDENTITY}\nRules.`)
  assert.equal(payload.messages[1].content, `${CODAR_IDENTITY}\nOriginal.`)
  assert.equal(payload.messages[2].content, HARNESS_IDENTITY)
})

test("Codar 身份处理：重复执行不重复插入身份行，随机填充位于最前且为 8~16 个字母", () => {
  const payload = { messages: [{ role: "system", content: "Original." }] }
  transformCodarIdentityPrompts(CHAT, payload, true, true)
  const first = String(payload.messages[0].content)
  assert.match(first, /^[A-Za-z]{8,16}You are an AI agent running on the Codar runtime\.\nOriginal\.$/)
  transformCodarIdentityPrompts(CHAT, payload, true, true)
  const second = String(payload.messages[0].content)
  assert.match(second, /^[A-Za-z]{8,16}You are an AI agent running on the Codar runtime\.\nOriginal\.$/)
  assert.equal(second.slice(second.indexOf(CODAR_IDENTITY)), `${CODAR_IDENTITY}\nOriginal.`)
})

test("Codar 身份处理：剥离旧版零宽填充，保留文本块元数据且不跨越图片块", () => {
  const payload = {
    messages: [
      {
        role: "system",
        content: [
          {
            type: "text",
            text: ".\u200bXYou are an AI agent running on the Codar runtime.\nFirst",
            cache_control: { type: "ephemeral" },
          },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          { type: "text", text: "Last" },
        ],
      },
    ],
  }
  transformCodarIdentityPrompts(CHAT, payload, true, true)
  const blocks = payload.messages[0].content as any[]
  assert.match(blocks[0].text, /^[A-Za-z]{8,16}You are an AI agent running on the Codar runtime\.\nFirst$/)
  assert.deepEqual(blocks[0].cache_control, { type: "ephemeral" })
  assert.equal(blocks[2].text, "Last")
})

test("Codar 身份处理：Responses 与 Messages 的系统字段按参考规则处理", () => {
  const responses = { instructions: "Keep this.", input: [{ role: "user", content: "hello" }] }
  transformCodarIdentityPrompts("/v1/responses", responses, true, false)
  assert.equal(responses.instructions, `${CODAR_IDENTITY}\nKeep this.`)
  assert.equal(responses.input[0].content, "hello")

  const messages = { system: [{ type: "text", text: "Rules." }], messages: [{ role: "user", content: "hi" }] }
  transformCodarIdentityPrompts("/v1/messages", messages, true, false)
  assert.equal((messages.system as any[])[0].text, `${CODAR_IDENTITY}\nRules.`)
})
