import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { AstronClient } from "../src/modules/astudio2/server/astron/client.ts"
import { isUnsupportedModelSlug } from "../src/modules/astudio2/server/astron/catalog.ts"
import {
  bareSlugOf,
  buildResponsesRequest,
  ResponsesChatTranslator,
  responsesJsonToChat,
  usageShapeFromResponses,
} from "../src/modules/astudio2/server/gateway/responses.ts"

test("astudio2 responses：chat 请求转 Responses（instructions / 工具往返 / 推理档位）", () => {
  const builtin = `builtin/${Buffer.from("xopglm52").toString("base64url")}`
  const body = buildResponsesRequest(
    {
      model: "astudio2/should-be-ignored",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "developer", content: [{ type: "text", text: "follow rules" }] },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":1}' } },
            { id: "call_2", type: "function", function: { name: "", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "42" },
        { role: "user", content: [{ type: "text", text: "thanks" }] },
      ],
      tools: [
        {
          type: "function",
          function: { name: "lookup", description: "find", parameters: { type: "object" }, strict: true },
        },
        { type: "function", function: { name: "" } },
      ],
      tool_choice: { type: "function", function: { name: "lookup" } },
      max_tokens: 128,
      temperature: 0.2,
      reasoning_effort: "high",
      stream: true,
    },
    builtin,
  )
  assert.equal(builtin, `builtin/${Buffer.from("xopglm52").toString("base64url")}`)
  assert.equal(bareSlugOf(builtin), "xopglm52")
  assert.equal(body["model"], "xopglm52")
  assert.equal(body["instructions"], "be brief\n\nfollow rules")
  assert.equal(body["max_output_tokens"], 128)
  assert.equal(body["temperature"], 0.2)
  assert.equal(body["stream"], true)
  assert.deepEqual(body["reasoning"], { effort: "high" })
  assert.deepEqual(body["tool_choice"], { type: "function", name: "lookup" })
  assert.deepEqual(body["tools"], [
    { type: "function", name: "lookup", description: "find", parameters: { type: "object" }, strict: true },
  ])
  const items = body["input"] as Array<Record<string, unknown>>
  assert.equal(items.length, 4)
  assert.deepEqual(items[0], { role: "user", content: [{ type: "input_text", text: "hi" }] })
  assert.deepEqual(items[1], { type: "function_call", call_id: "call_1", name: "lookup", arguments: '{"q":1}' })
  assert.deepEqual(items[2], { type: "function_call_output", call_id: "call_1", output: "42" })
  assert.deepEqual(items[3], { role: "user", content: [{ type: "input_text", text: "thanks" }] })
})

test("astudio2 responses：非流式 Responses JSON 转 chat.completion", () => {
  const payload = {
    id: "resp_1",
    object: "response",
    created_at: 1798500000,
    status: "completed",
    output: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "thinking..." }] },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "OK" }],
      },
      {
        type: "function_call",
        call_id: "call_9",
        name: "lookup",
        arguments: '{"q":1}',
      },
    ],
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 3 },
    },
  }
  const chat = responsesJsonToChat(payload, "astudio2/xopglm52")
  assert.equal(chat["id"], "resp_1")
  assert.equal(chat["object"], "chat.completion")
  assert.equal(chat["model"], "astudio2/xopglm52")
  assert.equal(chat["created"], 1798500000)
  const choices = chat["choices"] as Array<Record<string, unknown>>
  assert.equal(choices[0]?.["finish_reason"], "tool_calls")
  const message = choices[0]?.["message"] as Record<string, unknown>
  assert.equal(message["content"], "OK")
  assert.equal(message["reasoning_content"], "thinking...")
  assert.deepEqual(message["tool_calls"], [
    { id: "call_9", type: "function", function: { name: "lookup", arguments: '{"q":1}' } },
  ])
  assert.deepEqual(chat["usage"], {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    prompt_tokens_details: { cached_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 3 },
  })
  assert.deepEqual(usageShapeFromResponses(payload.usage), {
    prompt: 10,
    completion: 5,
    cached: 2,
    reasoning: 3,
  })
})

test("astudio2 responses：流式翻译（推理/正文/工具调用/completed usage）", () => {
  const translator = new ResponsesChatTranslator({
    id: "chatcmpl-test",
    created: 1798500000,
    model: "astudio2/xopglm52",
    includeUsage: true,
  })
  const collect = (eventType: string, data: unknown) => translator.push(eventType, JSON.stringify(data))

  const reasoning = collect("response.reasoning_summary_text.delta", {
    type: "response.reasoning_summary_text.delta",
    delta: "think ",
  })
  assert.equal(reasoning.payloads.length, 1)
  assert.equal((reasoning.payloads[0] as Record<string, unknown>)["model"], "astudio2/xopglm52")

  const content = collect("response.output_text.delta", { type: "response.output_text.delta", delta: "OK" })
  const contentChunk = content.payloads[0] as { choices: Array<{ delta: Record<string, unknown> }> }
  assert.equal(contentChunk.choices[0]?.delta["content"], "OK")

  const added = collect("response.output_item.added", {
    type: "response.output_item.added",
    output_index: 1,
    item: { type: "function_call", call_id: "call_9", name: "lookup" },
  })
  const addedChunk = added.payloads[0] as {
    choices: Array<{ delta: { tool_calls: Array<Record<string, unknown>> } }>
  }
  assert.deepEqual(addedChunk.choices[0]?.delta.tool_calls, [
    { index: 0, id: "call_9", type: "function", function: { name: "lookup", arguments: "" } },
  ])

  const delta = collect("response.function_call_arguments.delta", {
    type: "response.function_call_arguments.delta",
    output_index: 1,
    delta: '{"q":',
  })
  const deltaChunk = delta.payloads[0] as {
    choices: Array<{ delta: { tool_calls: Array<Record<string, unknown>> } }>
  }
  assert.deepEqual(deltaChunk.choices[0]?.delta.tool_calls, [{ index: 0, function: { arguments: '{"q":' } }])

  const done = collect("response.function_call_arguments.done", {
    type: "response.function_call_arguments.done",
    output_index: 1,
    arguments: '{"q":1}',
  })
  const doneChunk = done.payloads[0] as {
    choices: Array<{ delta: { tool_calls: Array<Record<string, unknown>> } }>
  }
  assert.deepEqual(doneChunk.choices[0]?.delta.tool_calls, [{ index: 0, function: { arguments: "1}" } }])

  const completed = collect("response.completed", {
    type: "response.completed",
    response: {
      status: "completed",
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        output_tokens_details: { reasoning_tokens: 3 },
      },
    },
  })
  assert.equal(completed.done, true)
  assert.equal(completed.payloads[completed.payloads.length - 1], "[DONE]")
  const finalChunk = completed.payloads[0] as {
    choices: Array<{ finish_reason: string }>
    usage: Record<string, unknown>
  }
  assert.equal(finalChunk.choices[0]?.finish_reason, "tool_calls")
  assert.equal(finalChunk.usage["total_tokens"], 15)
  assert.deepEqual(translator.usage, { prompt: 10, completion: 5, cached: 0, reasoning: 3 })
})

test("astudio2 responses：failed 与提前结束兜底", () => {
  const failed = new ResponsesChatTranslator({
    id: "c1",
    created: 1,
    model: "m",
    includeUsage: false,
  })
  const out = failed.push(
    "response.failed",
    JSON.stringify({ type: "response.failed", response: { error: { message: "boom" } } }),
  )
  assert.equal(out.done, true)
  assert.deepEqual(out.payloads[0], { error: { message: "boom" } })
  assert.equal(out.payloads[1], "[DONE]")

  const unfinished = new ResponsesChatTranslator({ id: "c2", created: 1, model: "m", includeUsage: false })
  const fin = unfinished.finish()
  const chunk = fin.payloads[0] as { choices: Array<{ finish_reason: string }> }
  assert.equal(chunk.choices[0]?.finish_reason, "stop")
  assert.equal(fin.payloads[1], "[DONE]")
})

test("astudio2 目录：过滤 zhipu/* 占位模型", () => {
  assert.equal(isUnsupportedModelSlug("zhipu/glm-5.3"), true)
  assert.equal(isUnsupportedModelSlug("ZHIPU/anything"), true)
  assert.equal(isUnsupportedModelSlug(""), true)
  assert.equal(isUnsupportedModelSlug("xopglm52"), false)
  assert.equal(isUnsupportedModelSlug("xdeepseek-flash-in"), false)
})

test("astudio2 客户端：auth/bearer-token 换发 JWT", async () => {
  let captured: { url: string; init?: RequestInit } | undefined
  const client = new AstronClient({
    upstreamBase: "https://maas.example/v1",
    modelsBase: "https://models.example",
    workspaceBase: "https://workspace.example",
    gatewayBase: "https://gateway.example/model-gateway/v1",
    studioVersion: "3.7.3",
    clientType: "21",
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(input), ...(init === undefined ? {} : { init }) }
      return new Response(JSON.stringify({ flag: true, code: 0, data: { modelBearerToken: "jwt-123" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch,
  })
  const jwt = await client.exchangeModelBearer({
    accountId: "acc-1",
    uid: "acc-1",
    token: "token-1",
    ssoSessionId: "sso-1",
    modelBearerToken: "",
  })
  assert.equal(jwt, "jwt-123")
  assert.equal(captured?.url, "https://workspace.example/auth/bearer-token")
  const headers = captured?.init?.headers as Record<string, string>
  assert.equal(headers["X-Client-Type"], "8")
  assert.equal(headers["studioVersion"], "3.7.3")
  assert.match(headers["Cookie"] ?? "", /ssoSessionId=sso-1/u)
  assert.ok((headers["Idempotency-Key"] ?? "") !== "")
})
