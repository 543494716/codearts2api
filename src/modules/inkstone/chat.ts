/**
 * 书生·端砚 → OpenAI 兼容对话转发。
 *
 * 两条通道：
 * - 客户端协议通道（`/api/orbit/v1/chat/new` → `local-turns` → `local-agent/messages` SSE）；
 * - API Key 通道（OpenAI 兼容 `/v1/chat/completions`，`intern-decision-4b` 走 `/v1/systemone`）。
 */
import type { ServerResponse } from "node:http"

import { completionId, errorMessage, writeJson } from "../parallel-kit/http.ts"
import {
  INKSTONE_CLIENT_VERSION,
  INKSTONE_DECISION_MODEL,
  INKSTONE_PATH,
  INKSTONE_PREFIX,
  apiRequest,
  desktopJson,
  desktopMessages,
  inkstoneFail,
  numOrNull,
  pickText,
  readJson,
  redactText,
  secretsOf,
  sha256Hex,
  upstreamError,
  uuidV4,
  type InkstoneCreds,
} from "./protocol.ts"
import { outputCap } from "./features.ts"

const MAX_STREAM_BYTES = 64 * 1024 * 1024
const MAX_IMAGES = 4

/** 剥掉 `inkstone/` 前缀（大小写不敏感）得到上游模型 id。 */
export function rawModel(model: string): string {
  const prefix = `${INKSTONE_PREFIX}/`
  return model.toLowerCase().startsWith(prefix) ? model.slice(prefix.length) : model
}

export function matchesInkstoneModel(model: string): boolean {
  return model.toLowerCase().startsWith(`${INKSTONE_PREFIX}/`)
}

/* ---------------------------------------------------------------- 消息转换（客户端通道） */

function textOnly(content: any): string {
  if (content === null || content === undefined) return ""
  if (typeof content === "string") return content
  if (typeof content === "number" || typeof content === "boolean") return String(content)
  if (Array.isArray(content)) {
    let out = ""
    for (const part of content) {
      if (part === null || typeof part !== "object") continue
      const type = part.type
      if (type === "text" || type === "input_text" || type === "output_text") {
        if (typeof part.text === "string") out += part.text
      }
    }
    return out
  }
  throw inkstoneFail("消息内容格式无效", 400, "invalid_request")
}

function imageBlock(url: string): Record<string, any> {
  const value = url.trim()
  if (value.startsWith("http://") || value.startsWith("https://")) {
    throw inkstoneFail("书生·端砚客户端通道暂不支持远程图片 URL，请改用 base64 data URL", 400, "invalid_request")
  }
  const comma = value.indexOf(",")
  if (comma < 0) throw inkstoneFail("图片必须为 base64 data URL", 400, "invalid_request")
  const header = value.slice(0, comma)
  const data = value.slice(comma + 1).trim()
  if (!header.startsWith("data:")) throw inkstoneFail("图片必须为 base64 data URL", 400, "invalid_request")
  const meta = header.slice(5)
  const semicolon = meta.indexOf(";")
  if (semicolon < 0) throw inkstoneFail("图片 data URL 缺少 base64 编码声明", 400, "invalid_request")
  const mimeRaw = meta.slice(0, semicolon).trim().toLowerCase()
  const encoding = meta
    .slice(semicolon + 1)
    .trim()
    .toLowerCase()
  if (encoding !== "base64") throw inkstoneFail("图片 data URL 必须使用 base64 编码", 400, "invalid_request")
  const media =
    mimeRaw === "image/png" ? "image/png" : mimeRaw === "image/jpeg" || mimeRaw === "image/jpg" ? "image/jpeg" : ""
  if (media === "") throw inkstoneFail("书生·端砚客户端通道仅支持 PNG / JPEG 图片", 400, "invalid_request")
  if (data === "" || data.length > 64 * 1024 * 1024) {
    throw inkstoneFail("图片 base64 数据为空或过大", 400, "invalid_request")
  }
  return { type: "image", source: { type: "base64", media_type: media, data } }
}

function omittedImageBlock(): Record<string, any> {
  return { type: "text", text: "[较早的图片已省略：客户端通道单次请求最多 4 张图片]" }
}

function imageBudgetDrops(messages: any[]): Set<string> {
  const positions: string[] = []
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]
    if (message?.role !== "user" || !Array.isArray(message?.content)) continue
    message.content.forEach((part: any, partIndex: number) => {
      if (part?.type === "image_url" || part?.type === "image") positions.push(`${messageIndex}:${partIndex}`)
    })
  }
  const dropCount = Math.max(0, positions.length - MAX_IMAGES)
  return new Set(positions.slice(0, dropCount))
}

function userBlocks(content: any, messageIndex: number, dropped: Set<string>): Record<string, any>[] {
  if (content === null || content === undefined) return []
  if (typeof content === "string") return [{ type: "text", text: content }]
  if (!Array.isArray(content)) throw inkstoneFail("消息内容格式无效", 400, "invalid_request")
  const blocks: Record<string, any>[] = []
  content.forEach((part: any, partIndex: number) => {
    if (part === null || typeof part !== "object") return
    const omitted = dropped.has(`${messageIndex}:${partIndex}`)
    const type = String(part.type ?? "")
    if (type === "text" || type === "input_text" || type === "output_text") {
      if (typeof part.text === "string" && part.text !== "") blocks.push({ type: "text", text: part.text })
      return
    }
    if (type === "image_url") {
      if (omitted) {
        blocks.push(omittedImageBlock())
        return
      }
      const url =
        typeof part.image_url === "string"
          ? part.image_url
          : typeof part?.image_url?.url === "string"
            ? part.image_url.url
            : ""
      if (url === "") throw inkstoneFail("图片内容缺少 image_url", 400, "invalid_request")
      blocks.push(imageBlock(url))
      return
    }
    if (type === "image") {
      if (omitted) {
        blocks.push(omittedImageBlock())
        return
      }
      const source = part.source ?? {}
      if (source.type !== "base64") {
        throw inkstoneFail("书生·端砚客户端通道仅支持 base64 图片", 400, "invalid_request")
      }
      const mime = String(source.media_type ?? "image/png").toLowerCase()
      const media =
        mime === "image/png" ? "image/png" : mime === "image/jpeg" || mime === "image/jpg" ? "image/jpeg" : ""
      if (media === "") throw inkstoneFail("书生·端砚客户端通道仅支持 PNG / JPEG 图片", 400, "invalid_request")
      const data = typeof source.data === "string" ? source.data : ""
      if (data === "") throw inkstoneFail("图片数据为空", 400, "invalid_request")
      blocks.push({ type: "image", source: { type: "base64", media_type: media, data } })
      return
    }
    throw inkstoneFail(`书生·端砚客户端通道不支持该消息内容类型：${type}`, 400, "invalid_request")
  })
  return blocks
}

interface ConvertedConversation {
  system: string[]
  messages: Record<string, any>[]
  latestUserText: string
  fingerprint: string
  sourceCount: number
}

export function convertMessages(messages: any[]): ConvertedConversation {
  const system: string[] = []
  const out: Record<string, any>[] = []
  let pendingToolResults: Record<string, any>[] = []
  let latestUserText = ""
  let firstUserText = ""
  const dropped = imageBudgetDrops(messages)
  messages.forEach((message: any, messageIndex: number) => {
    if (message === null || typeof message !== "object") return
    const role = String(message.role ?? "")
    if (role === "tool" || role === "function") {
      const callId = String(message.tool_call_id ?? "").trim()
      if (callId === "") throw inkstoneFail("工具结果消息缺少 tool_call_id", 400, "invalid_request")
      pendingToolResults.push({
        type: "tool_result",
        tool_use_id: callId,
        content: textOnly(message.content),
        is_error: message.is_error === true,
      })
      return
    }
    if (pendingToolResults.length > 0) {
      out.push({ role: "user", content: pendingToolResults })
      pendingToolResults = []
    }
    if (role === "system" || role === "developer") {
      const text = textOnly(message.content)
      if (text.trim() !== "") system.push(text)
      return
    }
    if (role === "user") {
      const blocks = userBlocks(message.content, messageIndex, dropped)
      if (blocks.length === 0) return
      const text = blocks
        .filter((block) => block.type === "text")
        .map((block) => String(block.text ?? ""))
        .join("")
      if (firstUserText === "") firstUserText = text
      latestUserText = text
      out.push({ role: "user", content: blocks })
      return
    }
    if (role === "assistant") {
      const blocks: Record<string, any>[] = []
      const text = textOnly(message.content)
      if (text !== "") blocks.push({ type: "text", text })
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          const id = String(call?.id ?? "").trim()
          const name = String(call?.function?.name ?? "").trim()
          if (id === "") throw inkstoneFail("历史工具调用缺少 id", 400, "invalid_request")
          if (name === "") throw inkstoneFail("历史工具调用缺少函数名", 400, "invalid_request")
          let input: any = {}
          const args = call?.function?.arguments
          if (typeof args === "string") {
            try {
              input = JSON.parse(args.trim() || "{}")
            } catch {
              input = {}
            }
          } else if (args !== null && args !== undefined) {
            input = args
          }
          if (input === null || typeof input !== "object" || Array.isArray(input)) input = { value: input }
          blocks.push({ type: "tool_use", id, name, input })
        }
      }
      if (blocks.length > 0) out.push({ role: "assistant", content: blocks })
      return
    }
    throw inkstoneFail(`书生·端砚客户端通道不支持的消息角色：${role}`, 400, "invalid_request")
  })
  if (pendingToolResults.length > 0) out.push({ role: "user", content: pendingToolResults })
  if (out.length === 0) throw inkstoneFail("书生·端砚客户端通道请求没有可用消息", 400, "invalid_request")
  const fingerprintSource =
    firstUserText !== ""
      ? `${system.join("\n")}\u0000${firstUserText}`
      : `${system.join("\n")}\u0000${JSON.stringify(out[0])}`
  return {
    system,
    messages: out,
    latestUserText,
    fingerprint: sha256Hex(fingerprintSource),
    sourceCount: messages.length,
  }
}

/* ---------------------------------------------------------------- 工具与思考 */

const UNION_SCHEMA = {
  type: ["string", "number", "integer", "boolean", "object", "array", "null"],
}

const DROPPED_SCHEMA_KEYS = new Set([
  "nullable",
  "example",
  "unevaluatedProperties",
  "unevaluatedItems",
  "discriminator",
  "xml",
  "externalDocs",
  "contentMediaType",
  "contentEncoding",
])

function sanitizeChildSchema(value: any): any {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (Object.keys(value).length === 0) return { ...UNION_SCHEMA }
    return sanitizeToolSchema(value, false)
  }
  return value
}

/** 清洗工具 input_schema：上游 JSON Schema 适配器不接受空 schema / nullable 等关键字。 */
export function sanitizeToolSchema(schema: any, root: boolean): any {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return root ? { type: "object", properties: {} } : { ...UNION_SCHEMA }
  }
  if (Object.keys(schema).length === 0) {
    return root ? { type: "object", properties: {} } : { ...UNION_SCHEMA }
  }
  const nullable = schema.nullable === true
  const out: Record<string, any> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (DROPPED_SCHEMA_KEYS.has(key)) continue
    let cleaned: any = value
    if (["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"].includes(key)) {
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const next: Record<string, any> = {}
        for (const [name, child] of Object.entries(value)) next[name] = sanitizeChildSchema(child)
        cleaned = next
      }
    } else if (["allOf", "anyOf", "oneOf", "prefixItems"].includes(key)) {
      if (Array.isArray(value)) cleaned = value.map((item) => sanitizeChildSchema(item))
    } else if (key === "items") {
      if (Array.isArray(value)) cleaned = value.map((item) => sanitizeChildSchema(item))
      else if (value !== null && typeof value === "object") {
        cleaned = Object.keys(value).length === 0 ? { ...UNION_SCHEMA } : sanitizeToolSchema(value, false)
      }
    } else if (key === "additionalProperties" || key === "additionalItems") {
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        cleaned = Object.keys(value).length === 0 ? true : sanitizeToolSchema(value, false)
      }
    } else if (["not", "if", "then", "else", "contains", "propertyNames"].includes(key)) {
      cleaned = sanitizeChildSchema(value)
    }
    out[key] = cleaned
  }
  if (nullable && typeof out.type === "string") out.type = [out.type, "null"]
  if (!("type" in out) && ("properties" in out || "required" in out || "additionalProperties" in out)) {
    out.type = "object"
  }
  return out
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8")
  if (buffer.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString("utf8")
}

function pushTool(tools: Record<string, any>[], fn: any): void {
  const name = typeof fn?.name === "string" ? fn.name.trim() : ""
  if (name === "") throw inkstoneFail("工具定义缺少名称", 400, "invalid_request")
  if (Buffer.byteLength(name, "utf8") > 64) {
    throw inkstoneFail("工具名称超过 64 字节上限", 400, "invalid_request")
  }
  const description = truncateUtf8(typeof fn?.description === "string" ? fn.description : "", 4096)
  const rawParameters =
    fn?.parameters !== null && typeof fn?.parameters === "object" && !Array.isArray(fn.parameters)
      ? fn.parameters
      : { type: "object", properties: {} }
  const parameters = sanitizeToolSchema(rawParameters, true)
  if (JSON.stringify(parameters).length > 262_144) {
    throw inkstoneFail("工具参数 schema 超过上限", 400, "invalid_request")
  }
  tools.push({ name, description, input_schema: parameters })
}

export function convertTools(body: Record<string, any>): Record<string, any>[] {
  const tools: Record<string, any>[] = []
  if (Array.isArray(body.tools)) {
    for (const item of body.tools) {
      const kind = String(item?.type ?? "function")
      if (kind !== "function") {
        throw inkstoneFail(`书生·端砚客户端通道不支持该工具类型：${kind}`, 400, "invalid_request")
      }
      pushTool(tools, item.function)
    }
  }
  if (Array.isArray(body.functions)) {
    for (const fn of body.functions) pushTool(tools, fn)
  }
  if (tools.length > 64) {
    throw inkstoneFail("书生·端砚客户端通道最多支持 64 个工具", 400, "invalid_request")
  }
  return tools
}

function effortForModel(model: string, level: string): string | null {
  const mappedRaw = level.trim().toLowerCase()
  const mapped =
    mappedRaw === "minimal" || mappedRaw === "low"
      ? "low"
      : mappedRaw === "medium"
        ? "medium"
        : mappedRaw === "high" || mappedRaw === "xhigh" || mappedRaw === "max"
          ? "high"
          : null
  if (mapped === null) return null
  const lower = model.toLowerCase()
  if (lower.includes("atria")) return null
  if (lower.includes("glm") || lower.includes("a1.5")) return mapped
  if (lower === "auto" || lower.includes("deepseek") || lower.includes("1017") || lower.includes("s2.1")) {
    return mapped === "low" ? "low" : "high"
  }
  return null
}

function thinkingRequest(
  body: Record<string, any>,
  model: string,
): { thinking: Record<string, any>; enabled: boolean } {
  const effortRaw =
    typeof body.reasoning_effort === "string" && body.reasoning_effort.trim() !== ""
      ? body.reasoning_effort.trim()
      : typeof body?.thinking?.effort === "string" && body.thinking.effort.trim() !== ""
        ? body.thinking.effort.trim()
        : null
  const thinkingType = String(body?.thinking?.type ?? "")
    .trim()
    .toLowerCase()
  const effortLower = typeof body.reasoning_effort === "string" ? body.reasoning_effort.trim().toLowerCase() : ""
  const disabledByFlag =
    body.thinking === false ||
    thinkingType === "disabled" ||
    thinkingType === "none" ||
    effortLower === "none" ||
    effortLower === "off" ||
    effortLower === "disabled"
  const enabled =
    typeof body.thinking_mode === "boolean"
      ? body.thinking_mode
      : !disabledByFlag &&
        (effortRaw !== null || thinkingType === "enabled" || thinkingType === "adaptive" || body.thinking === true)
  if (!enabled) return { thinking: { enabled: false }, enabled: false }
  const thinking: Record<string, any> = { enabled: true }
  if (effortRaw !== null) {
    const mapped = effortForModel(model, effortRaw)
    if (mapped !== null) thinking.effort = mapped
  }
  return { thinking, enabled: true }
}

function toolChoice(body: Record<string, any>): Record<string, string> {
  const value = body.tool_choice
  if (typeof value === "string" && value.trim().toLowerCase() === "none") return { type: "none" }
  if (value !== null && typeof value === "object" && (value as any).type === "none") {
    return { type: "none" }
  }
  return { type: "auto" }
}

/* ---------------------------------------------------------------- SSE 辅助 */

interface SseParser {
  push(text: string): string[]
  flush(): string[]
}

function createSseParser(): SseParser {
  let buffer = ""
  return {
    push(text: string): string[] {
      buffer += text
      const events: string[] = []
      for (;;) {
        const index = buffer.indexOf("\n\n")
        if (index < 0) break
        const raw = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const data = raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
        if (data !== "") events.push(data)
      }
      return events
    },
    flush(): string[] {
      const rest = buffer.trim()
      buffer = ""
      if (rest === "") return []
      const data = rest
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n")
      return data === "" ? [] : [data]
    },
  }
}

function sseHeaders(res: ServerResponse): void {
  if (res.headersSent) return
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
}

function normalizeUsage(value: any): void {
  if (value === null || typeof value !== "object") return
  const usage = value.usage
  if (usage === null || typeof usage !== "object") return
  const cachedCandidates = [
    usage?.prompt_tokens_details?.cached_tokens,
    usage?.input_tokens_details?.cached_tokens,
    usage.cached_tokens,
    usage.prompt_cache_hit_tokens,
    usage.cache_read_tokens,
  ]
  const cached = cachedCandidates
    .map((item) => (Number.isFinite(Number(item)) ? Number(item) : null))
    .filter((item): item is number => item !== null && item >= 0)
  if (cached.length > 0) {
    if (usage.prompt_tokens_details === null || typeof usage.prompt_tokens_details !== "object") {
      usage.prompt_tokens_details = {}
    }
    usage.prompt_tokens_details.cached_tokens = Math.max(...cached)
  }
  const thought = [usage?.completion_tokens_details?.reasoning_tokens, usage.reasoning_tokens]
    .map((item) => (Number.isFinite(Number(item)) ? Number(item) : null))
    .filter((item): item is number => item !== null && item >= 0)
  if (thought.length > 0) {
    if (usage.completion_tokens_details === null || typeof usage.completion_tokens_details !== "object") {
      usage.completion_tokens_details = {}
    }
    usage.completion_tokens_details.reasoning_tokens = Math.max(...thought)
  }
  const prompt = Number(usage.prompt_tokens)
  const completion = Number(usage.completion_tokens)
  if (Number.isFinite(prompt) && Number.isFinite(completion)) {
    const current = Number(usage.total_tokens) || 0
    usage.total_tokens = Math.max(current, prompt + completion)
  }
}

/* ---------------------------------------------------------------- 客户端通道转发 */

async function ensureSsoUid(creds: InkstoneCreds): Promise<string> {
  if (creds.ssoUid !== "") return creds.ssoUid
  const { validateUaa } = await import("./session.ts")
  const who = await validateUaa(creds.uaaToken)
  const uid = pickText(who, ["ssoUid", "uid"])
  if (uid === "") {
    throw inkstoneFail("端砚账号校验结果缺少 ssoUid，无法调用客户端接口", 502, "upstream_error")
  }
  creds.ssoUid = uid
  return uid
}

async function startChat(uaa: string, uid: string, secrets: readonly string[]): Promise<number> {
  const data = await desktopJson(
    "POST",
    INKSTONE_PATH.chatNew,
    uaa,
    uid,
    { scenario: 2, type: 0, provider: 0, agent: "local_agent" },
    { secrets },
  )
  const id = numOrNull(data?.id) ?? 0
  if (!Number.isFinite(id) || id <= 0) {
    throw inkstoneFail("端砚客户端新建会话未返回有效会话 id", 502, "upstream_error")
  }
  return id
}

async function startTurn(
  uaa: string,
  uid: string,
  chatId: number,
  turnId: string,
  model: string,
  thinkingEnabled: boolean,
  userPrompt: string,
  secrets: readonly string[],
): Promise<string> {
  const data = await desktopJson(
    "POST",
    INKSTONE_PATH.localTurns(chatId),
    uaa,
    uid,
    {
      turn_id: turnId,
      protocol_version: "2.0",
      execution_mode: "instant",
      model,
      thinking_enabled: thinkingEnabled,
      user_prompt: userPrompt,
    },
    { secrets },
  )
  const returned = pickText(data, ["turn_id"])
  return returned !== "" ? returned : turnId
}

export interface ClientChatOptions {
  creds: InkstoneCreds
  signal?: AbortSignal
  wantStream: boolean
  ssoUid: string
  chatId: number
  onLoginRequired?: () => void
}

/** 处理客户端通道：组装 orbit 请求并输出 OpenAI 流或完整 JSON。 */
export async function handleClientChat(
  res: ServerResponse,
  body: Record<string, any>,
  model: string,
  options: ClientChatOptions,
): Promise<void> {
  const { creds, signal, wantStream } = options
  const secrets = secretsOf(creds)
  if (creds.uaaToken === "") {
    writeJson(res, 401, {
      error: {
        message: "书生·端砚客户端通道需要 uaa-token：请重新登录或粘贴 uaa-token",
        type: "login_required",
        code: "login_required",
      },
    })
    return
  }
  const rawMessages = body.messages
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    writeJson(res, 400, {
      error: { message: "书生·端砚客户端通道请求缺少 messages", type: "invalid_request" },
    })
    return
  }
  let uid = ""
  let conversation: ConvertedConversation
  let tools: Record<string, any>[] = []
  let thinking: Record<string, any> = { enabled: false }
  let thinkingEnabled = false
  let choice: Record<string, string> = { type: "auto" }
  let chatId = 0
  let turnId = ""
  let requestId = ""
  try {
    uid = options.ssoUid !== "" ? options.ssoUid : await ensureSsoUid(creds)
    conversation = convertMessages(rawMessages)
    tools = convertTools(body)
    const th = thinkingRequest(body, model)
    thinking = th.thinking
    thinkingEnabled = th.enabled
    choice = toolChoice(body)
    chatId = options.chatId > 0 ? options.chatId : await startChat(creds.uaaToken, uid, secrets)
    const promptRaw = conversation.latestUserText.slice(0, 8192)
    const prompt = promptRaw.trim() === "" ? "..." : promptRaw
    requestId = uuidV4()
    turnId = await startTurn(creds.uaaToken, uid, chatId, uuidV4(), model, thinkingEnabled, prompt, secrets)
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as any).status : 502
    if (status === 401) options.onLoginRequired?.()
    writeJson(res, status, {
      error: {
        message: redactText(errorMessage(error), secrets),
        type: status === 401 ? "login_required" : "upstream_error",
      },
    })
    return
  }

  const payload: Record<string, any> = {
    protocol_version: "2.0",
    inference_kind: "turn",
    chat_id: chatId,
    turn_id: turnId,
    request_id: requestId,
    model,
    messages: conversation.messages,
    tools,
    thinking,
    system: conversation.system,
    tool_choice: choice,
    metadata: { locale: "zh", client_version: INKSTONE_CLIENT_VERSION },
  }
  const maxOutput = numOrNull(body.max_completion_tokens) ?? numOrNull(body.max_tokens)
  if (maxOutput !== null && maxOutput > 0) payload.max_output_tokens = Math.floor(maxOutput)

  let upstream: Response
  try {
    upstream = await desktopMessages(creds.uaaToken, uid, payload, { signal, secrets })
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as any).status : 502
    if (status === 401) options.onLoginRequired?.()
    writeJson(res, status, {
      error: {
        message: redactText(errorMessage(error), secrets),
        type: status === 401 ? "login_required" : "upstream_error",
      },
    })
    return
  }

  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase()
  if (contentType.includes("application/json")) {
    const oneShot = await readJson(upstream).catch(() => null)
    writeJson(res, 502, {
      error: {
        message: redactText(pickText(oneShot, ["message", "msg"]) || "端砚客户端通道返回了非流式错误", secrets),
        type: "upstream_error",
      },
    })
    return
  }
  if (contentType.includes("text/html")) {
    writeJson(res, 502, {
      error: { message: "端砚客户端通道返回了网页而不是模型回答", type: "protocol_error" },
    })
    return
  }

  const parser = createSseParser()
  const state: {
    id: string
    model: string
    created: number
    started: boolean
    finished: boolean
    meaningful: boolean
    content: string
    reasoning: string
    toolCalls: Map<string, { index: number; id: string; name: string; arguments: string }>
    nextToolIndex: number
    usage: any
    finishReason: string
  } = {
    id: completionId(),
    model,
    created: Math.floor(Date.now() / 1000),
    started: false,
    finished: false,
    meaningful: false,
    content: "",
    reasoning: "",
    toolCalls: new Map(),
    nextToolIndex: 0,
    usage: undefined,
    finishReason: "",
  }

  const write = (chunk: string): void => {
    if (!wantStream || res.writableEnded) return
    if (!state.started) {
      sseHeaders(res)
      state.started = true
    }
    res.write(chunk)
  }

  const chunkOf = (delta: Record<string, any>, finishReason: string | null): string =>
    `data: ${JSON.stringify({
      id: state.id,
      object: "chat.completion.chunk",
      created: state.created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`

  const ensureStart = (): void => {
    if (!wantStream) return
    write(chunkOf({ role: "assistant" }, null))
  }

  const finish = (finishReason: string): void => {
    state.finishReason = finishReason
    if (wantStream) {
      ensureStart()
      write(chunkOf({}, finishReason))
      if (state.usage !== undefined) {
        write(
          `data: ${JSON.stringify({
            id: state.id,
            object: "chat.completion.chunk",
            created: state.created,
            model,
            choices: [],
            usage: state.usage,
          })}\n\n`,
        )
      }
      write("data: [DONE]\n\n")
    }
    state.finished = true
  }

  const handleEvent = (raw: string): void => {
    if (state.finished) return
    const trimmed = raw.trim()
    if (trimmed === "" || trimmed === "[DONE]") return
    let event: any
    try {
      event = JSON.parse(trimmed)
    } catch {
      return
    }
    const type = String(event?.type ?? "")
    if (type === "message_start") {
      const responseId = pickText(event, ["response_id"])
      if (responseId !== "") state.id = `chatcmpl-${responseId}`
      const nextModel = pickText(event, ["model"])
      if (nextModel !== "") state.model = nextModel
      return
    }
    if (type === "thinking_delta") {
      const text = typeof event.text === "string" ? event.text : ""
      if (text === "") return
      state.meaningful = true
      state.reasoning += text
      if (wantStream) {
        ensureStart()
        write(chunkOf({ reasoning_content: text }, null))
      }
      return
    }
    if (type === "content_delta") {
      const text = typeof event.text === "string" ? event.text : ""
      if (text === "") return
      state.meaningful = true
      state.content += text
      if (wantStream) {
        ensureStart()
        write(chunkOf({ content: text }, null))
      }
      return
    }
    if (type === "tool_use_start") {
      const id = pickText(event, ["id"])
      const name = pickText(event, ["name"])
      if (id === "" || name === "") return
      state.meaningful = true
      let entry = state.toolCalls.get(id)
      if (entry === undefined) {
        entry = { index: state.nextToolIndex, id, name, arguments: "" }
        state.nextToolIndex += 1
        state.toolCalls.set(id, entry)
      }
      if (wantStream) {
        ensureStart()
        write(
          chunkOf(
            {
              tool_calls: [
                {
                  index: entry.index,
                  id,
                  type: "function",
                  function: { name, arguments: "" },
                },
              ],
            },
            null,
          ),
        )
      }
      return
    }
    if (type === "tool_input_delta") {
      const id = pickText(event, ["id"])
      const partial = typeof event.partial_json === "string" ? event.partial_json : ""
      const entry = state.toolCalls.get(id)
      if (entry === undefined || partial === "") return
      entry.arguments += partial
      if (wantStream) {
        write(
          chunkOf(
            {
              tool_calls: [{ index: entry.index, function: { arguments: partial } }],
            },
            null,
          ),
        )
      }
      return
    }
    if (type === "tool_use_end") {
      const id = pickText(event, ["id"])
      const entry = state.toolCalls.get(id)
      if (entry === undefined) return
      if (entry.arguments === "" && event.input !== null && event.input !== undefined) {
        const argumentsText = JSON.stringify(event.input)
        entry.arguments = argumentsText
        if (wantStream) {
          write(
            chunkOf(
              {
                tool_calls: [{ index: entry.index, function: { arguments: argumentsText } }],
              },
              null,
            ),
          )
        }
      }
      return
    }
    if (type === "usage") {
      const usage = event.usage ?? {}
      const input = Number(usage.input_tokens) || 0
      const output = Number(usage.output_tokens) || 0
      const normalized: Record<string, any> = {
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: input + output,
      }
      const cached = numOrNull(usage.cache_read_tokens)
      if (cached !== null && cached >= 0) {
        normalized.prompt_tokens_details = { cached_tokens: cached }
      }
      state.usage = normalized
      return
    }
    if (type === "message_end") {
      const stopReason = pickText(event, ["stop_reason"])
      const finishReason = stopReason === "tool_use" ? "tool_calls" : stopReason === "max_tokens" ? "length" : "stop"
      finish(finishReason)
      return
    }
    if (type === "error") {
      throw upstreamError(502, event, secrets)
    }
  }

  const reader = upstream.body?.getReader()
  if (reader === undefined) {
    writeJson(res, 502, {
      error: { message: "端砚客户端未返回可读响应体", type: "upstream_error" },
    })
    return
  }
  const decoder = new TextDecoder()
  let bytes = 0
  let failure: unknown = null
  try {
    for (;;) {
      const { done: eof, value } = await reader.read()
      if (eof) break
      bytes += value.byteLength
      if (bytes > MAX_STREAM_BYTES) throw new Error("端砚单次回答超过 64 MiB 限制")
      for (const raw of parser.push(decoder.decode(value, { stream: true }))) {
        handleEvent(raw)
        if (state.finished) break
      }
      if (state.finished) break
    }
    if (!state.finished) {
      for (const raw of parser.flush()) {
        handleEvent(raw)
        if (state.finished) break
      }
    }
  } catch (error) {
    failure = error
  } finally {
    reader.releaseLock()
  }

  if (failure !== null) {
    const status = typeof (failure as { status?: unknown }).status === "number" ? (failure as any).status : 502
    const message = redactText(errorMessage(failure), secrets)
    if (status === 401) options.onLoginRequired?.()
    if (wantStream && state.started && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          error: {
            message,
            type: status === 401 ? "login_required" : "upstream_error",
            code: status === 401 ? "login_required" : "inkstone_stream_incomplete",
          },
        })}\n\n`,
      )
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    writeJson(res, status, {
      error: {
        message,
        type: status === 401 ? "login_required" : "upstream_error",
      },
    })
    return
  }

  // 上游偶发内容输出完后直接断流、不给 message_end：已收到有效内容时按正常收尾。
  if (!state.finished && state.meaningful) {
    finish(state.toolCalls.size > 0 ? "tool_calls" : "stop")
  }
  if (!state.finished) {
    const message = "端砚客户端对话流提前中断，尚未收到任何有效内容"
    if (wantStream && state.started && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          error: { message, type: "upstream_error", code: "inkstone_stream_incomplete" },
        })}\n\n`,
      )
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    writeJson(res, 502, {
      error: { message, type: "upstream_error", code: "inkstone_stream_incomplete" },
    })
    return
  }

  if (wantStream) {
    res.end()
    return
  }

  const message: Record<string, any> = { role: "assistant", content: state.content }
  if (state.reasoning !== "") message.reasoning_content = state.reasoning
  if (state.toolCalls.size > 0) {
    message.tool_calls = [...state.toolCalls.values()]
      .sort((a, b) => a.index - b.index)
      .map((item) => ({
        id: item.id,
        type: "function",
        function: { name: item.name, arguments: item.arguments || "{}" },
      }))
  }
  writeJson(res, 200, {
    id: state.id,
    object: "chat.completion",
    created: state.created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason:
          state.finishReason !== "" ? state.finishReason : state.toolCalls.size > 0 ? "tool_calls" : "stop",
      },
    ],
    ...(state.usage === undefined ? {} : { usage: state.usage }),
  })
}

/* ---------------------------------------------------------------- SystemOne 决策模型 */

function lastUserText(messages: any[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== "user") continue
    const content = message.content
    let text = ""
    if (typeof content === "string") text = content
    else if (Array.isArray(content)) {
      text = content
        .map((part: any) => (typeof part === "string" ? part : part?.type === "text" ? String(part.text ?? "") : ""))
        .join("\n")
    } else continue
    const trimmed = text.trim()
    if (trimmed !== "") return trimmed
  }
  return null
}

function normalizeQuestion(question: any): void {
  if (question === null || typeof question !== "object") return
  if (question.type === "choice") {
    if (question.criteria === undefined || question.criteria === null) {
      if (Array.isArray(question.choices)) {
        const criteria: Record<string, string> = {}
        for (const choice of question.choices) {
          if (typeof choice === "string") criteria[choice] = choice
          else if (choice !== null && typeof choice === "object") {
            const id = pickText(choice, ["id", "value", "key"])
            const label = pickText(choice, ["label", "text", "name", "description"])
            if (id !== "") criteria[id] = label !== "" ? label : id
          }
        }
        if (Object.keys(criteria).length > 0) question.criteria = criteria
      }
    }
    delete question.choices
  } else if (question.type === "noul" && (question.criteria === undefined || question.criteria === null)) {
    question.criteria = {
      true: "The stated condition is true.",
      false: "The stated condition is false.",
    }
  }
}

export function buildDecisionPayload(messages: any[], question?: any, questions?: any): Record<string, any> {
  let state: any = null
  let nextQuestions = questions
  if (nextQuestions === undefined || nextQuestions === null) {
    if (question !== null && question !== undefined && typeof question === "object") {
      nextQuestions = { q1: question }
    }
  }
  if (nextQuestions === undefined || nextQuestions === null) {
    const text = lastUserText(messages)
    if (text !== null) {
      let parsed: any = null
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.questions !== null && typeof parsed.questions === "object" && !Array.isArray(parsed.questions)) {
          nextQuestions = parsed.questions
        } else if (parsed.question !== null && typeof parsed.question === "object") {
          nextQuestions = { q1: parsed.question }
        } else if (parsed.type !== undefined) {
          nextQuestions = { q1: parsed }
        }
        if (parsed.state !== null && typeof parsed.state === "object" && !Array.isArray(parsed.state)) {
          state = parsed.state
        }
      }
    }
  }
  if (
    nextQuestions === null ||
    nextQuestions === undefined ||
    typeof nextQuestions !== "object" ||
    Array.isArray(nextQuestions) ||
    Object.keys(nextQuestions).length === 0
  ) {
    throw inkstoneFail(
      `${INKSTONE_DECISION_MODEL} 需要决策问题 JSON：{"questions":{"q1":{"type":"choice","criteria":{"a":"...","b":"..."}}}}`,
      400,
      "invalid_request",
    )
  }
  const normalized: Record<string, any> = {}
  for (const [key, item] of Object.entries(nextQuestions)) {
    const clone = JSON.parse(JSON.stringify(item))
    normalizeQuestion(clone)
    normalized[key] = clone
  }
  if (state === null) {
    const context = messages.length > 1 ? messages.slice(0, -1) : []
    state = context.length === 0 ? {} : { messages: context }
  }
  return { model: INKSTONE_DECISION_MODEL, state, questions: normalized }
}

function decisionUsage(value: any): Record<string, number> {
  const usage = value?.usage ?? value?.data?.usage ?? {}
  const input = numOrNull(usage.input_tokens) ?? numOrNull(usage.prompt_tokens) ?? 0
  const output = numOrNull(usage.output_tokens) ?? numOrNull(usage.completion_tokens) ?? 0
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
}

async function handleDecisionChat(
  res: ServerResponse,
  body: Record<string, any>,
  options: { apiKey: string; wantStream: boolean },
): Promise<void> {
  const { apiKey, wantStream } = options
  if (apiKey === "") {
    writeJson(res, 401, {
      error: {
        message: "书生·端砚 API Key 通道缺少 API Key，请重新登录以获取 uaa-token，或粘贴已有 API Key",
        type: "login_required",
      },
    })
    return
  }
  let payload: Record<string, any>
  try {
    payload = buildDecisionPayload(Array.isArray(body.messages) ? body.messages : [], body.question, body.questions)
  } catch (error) {
    writeJson(res, 400, {
      error: { message: errorMessage(error), type: "invalid_request", code: "invalid_request" },
    })
    return
  }
  let response: Response
  try {
    response = await apiRequest("POST", "/systemone", apiKey, {
      body: payload,
      accept: "application/json",
      timeoutMs: 120_000,
    })
  } catch (error) {
    writeJson(res, 502, {
      error: { message: redactText(errorMessage(error), [apiKey]), type: "upstream_error" },
    })
    return
  }
  const value = await readJson(response)
  if (
    response.status < 200 ||
    response.status >= 300 ||
    (value !== null && typeof value === "object" && value.error !== undefined && value.error !== null)
  ) {
    const failure = upstreamError(response.status, value, [apiKey])
    writeJson(res, failure.status, {
      error: { message: failure.message, type: failure.code, code: failure.code },
    })
    return
  }
  const data = value?.data ?? value?.result ?? value
  const text = JSON.stringify(data, null, 2)
  const usage = decisionUsage(value)
  const id = completionId()
  const created = Math.floor(Date.now() / 1000)
  if (!wantStream) {
    writeJson(res, 200, {
      id,
      object: "chat.completion",
      created,
      model: INKSTONE_DECISION_MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage,
    })
    return
  }
  sseHeaders(res)
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: INKSTONE_DECISION_MODEL,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}\n\n`,
  )
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: INKSTONE_DECISION_MODEL,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    })}\n\n`,
  )
  res.write("data: [DONE]\n\n")
  res.end()
}

/* ---------------------------------------------------------------- API Key 通道转发 */

/** API Key 通道请求整形：移除不支持的思考字段、校验最大输出、补齐 stream。 */
export function shapeApiRequest(body: Record<string, any>, model: string): Record<string, any> {
  const next: Record<string, any> = { ...body }
  delete next.reasoning
  delete next.reasoning_effort
  delete next.thinking
  if (next.output_config !== null && typeof next.output_config === "object") {
    const config = { ...(next.output_config as Record<string, any>) }
    delete config.effort
    next.output_config = config
  }
  if (Array.isArray(next.messages)) {
    next.messages = next.messages.map((message: any) => {
      if (message === null || typeof message !== "object" || !Array.isArray(message.content)) return message
      return {
        ...message,
        content: message.content.map((part: any) => {
          if (part?.type !== "image_url") return part
          const image = part.image_url
          if (typeof image === "string") return { ...part, image_url: { url: image, detail: "auto" } }
          if (image !== null && typeof image === "object" && image.detail === undefined) {
            return { ...part, image_url: { ...image, detail: "auto" } }
          }
          return part
        }),
      }
    })
  }
  if (next.max_tokens === undefined && next.max_completion_tokens !== undefined) {
    next.max_tokens = next.max_completion_tokens
  }
  delete next.max_completion_tokens
  if (next.max_tokens !== undefined && next.max_tokens !== null) {
    const limit = numOrNull(next.max_tokens)
    if (limit === null || limit <= 0 || !Number.isInteger(limit)) {
      throw inkstoneFail("最大输出长度必须是正整数", 400, "invalid_request")
    }
    next.max_tokens = Math.min(limit, outputCap(model))
  }
  next.model = model
  next.stream = true
  const options =
    next.stream_options !== null && typeof next.stream_options === "object"
      ? { ...(next.stream_options as Record<string, any>) }
      : {}
  options.include_usage = true
  next.stream_options = options
  return next
}

/** 处理 API Key 通道（OpenAI 兼容 `/v1/chat/completions`）。 */
export async function handleApiChat(
  res: ServerResponse,
  body: Record<string, any>,
  model: string,
  options: { apiKey: string; signal?: AbortSignal; wantStream: boolean },
): Promise<void> {
  const { apiKey, signal, wantStream } = options
  if (apiKey === "") {
    writeJson(res, 401, {
      error: {
        message: "书生·端砚 API Key 通道缺少 API Key，请重新登录以获取 uaa-token，或粘贴已有 API Key",
        type: "login_required",
      },
    })
    return
  }
  const secrets = [apiKey]
  let payload: Record<string, any>
  try {
    payload = shapeApiRequest(body, model)
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as any).status : 400
    writeJson(res, status, {
      error: { message: errorMessage(error), type: "invalid_request" },
    })
    return
  }
  let upstream: Response
  try {
    upstream = await apiRequest("POST", "/chat/completions", apiKey, {
      body: payload,
      accept: "text/event-stream",
      signal,
      timeoutMs: 600_000,
    })
  } catch (error) {
    writeJson(res, 502, {
      error: {
        message: redactText(`书生·端砚请求失败：${errorMessage(error)}`, secrets),
        type: "upstream_error",
      },
    })
    return
  }
  if (!upstream.ok) {
    const errorBody = await readJson(upstream).catch(() => null)
    const failure = upstreamError(upstream.status, errorBody, secrets)
    writeJson(res, failure.status, {
      error: { message: failure.message, type: failure.code, code: failure.code },
    })
    return
  }
  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase()
  if (contentType.includes("text/html")) {
    writeJson(res, 502, {
      error: {
        message: "书生·端砚返回了网页而不是模型回答（可能被网关拦截）",
        type: "protocol_error",
      },
    })
    return
  }
  if (contentType.includes("application/json")) {
    const oneShot = await readJson(upstream).catch(() => null)
    if (oneShot === null || typeof oneShot !== "object") {
      writeJson(res, 502, {
        error: { message: "端砚模型响应不是有效 JSON", type: "upstream_error" },
      })
      return
    }
    if (oneShot.error !== undefined && oneShot.error !== null) {
      const failure = upstreamError(502, oneShot, secrets)
      writeJson(res, failure.status, {
        error: { message: failure.message, type: failure.code, code: failure.code },
      })
      return
    }
    normalizeUsage(oneShot)
    const choices = Array.isArray(oneShot.choices) ? oneShot.choices : []
    if (choices.length === 0) {
      writeJson(res, 502, {
        error: { message: "端砚模型响应缺少 choices", type: "upstream_error" },
      })
      return
    }
    if (!wantStream) {
      writeJson(res, 200, { ...oneShot, model })
      return
    }
    sseHeaders(res)
    choices.forEach((choice: any, index: number) => {
      const message = { ...choice.message }
      if (Array.isArray(message.tool_calls)) {
        message.tool_calls = message.tool_calls.map((call: any, position: number) => ({
          ...call,
          index: position,
        }))
      }
      res.write(
        `data: ${JSON.stringify({
          id: oneShot.id,
          object: "chat.completion.chunk",
          created: oneShot.created,
          model,
          choices: [{ index, delta: message, finish_reason: choice.finish_reason ?? "stop" }],
          ...(oneShot.usage === undefined ? {} : { usage: oneShot.usage }),
        })}\n\n`,
      )
    })
    res.write("data: [DONE]\n\n")
    res.end()
    return
  }

  // SSE 流：逐事件转发（改写 model、归一化 usage、处理 content_filter），非流式时聚合。
  const parser = createSseParser()
  const aggregate = {
    id: "",
    created: 0,
    content: "",
    reasoning: "",
    toolCalls: new Map<number, { id: string; name: string; arguments: string }>(),
    finishReason: "",
    usage: undefined as any,
  }
  let started = false
  let finished = false
  let meaningful = false
  let failure: unknown = null

  const writeStream = (chunk: string): void => {
    if (!wantStream) return
    if (!started) {
      sseHeaders(res)
      started = true
    }
    res.write(chunk)
  }

  const absorb = (chunk: any): void => {
    if (typeof chunk.id === "string" && aggregate.id === "") aggregate.id = chunk.id
    if (typeof chunk.created === "number" && aggregate.created === 0) {
      aggregate.created = chunk.created
    }
    if (chunk.usage !== undefined && chunk.usage !== null) aggregate.usage = chunk.usage
    if (!Array.isArray(chunk.choices)) return
    for (const choice of chunk.choices) {
      const delta = choice?.delta ?? {}
      if (typeof delta.content === "string" && delta.content !== "") {
        aggregate.content += delta.content
        meaningful = true
      }
      const reasoning = delta.reasoning_content ?? delta.reasoning
      if (typeof reasoning === "string" && reasoning !== "") {
        aggregate.reasoning += reasoning
        meaningful = true
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const index = typeof call?.index === "number" ? call.index : aggregate.toolCalls.size
          const existing = aggregate.toolCalls.get(index)
          if (existing === undefined) {
            aggregate.toolCalls.set(index, {
              id: String(call?.id ?? ""),
              name: String(call?.function?.name ?? ""),
              arguments: String(call?.function?.arguments ?? ""),
            })
          } else {
            if (typeof call?.id === "string" && call.id !== "") existing.id = call.id
            if (typeof call?.function?.name === "string" && call.function.name !== "") {
              existing.name = call.function.name
            }
            if (typeof call?.function?.arguments === "string") {
              existing.arguments += call.function.arguments
            }
          }
          meaningful = true
        }
      }
      if (typeof choice?.finish_reason === "string" && choice.finish_reason !== "") {
        aggregate.finishReason = choice.finish_reason
        meaningful = true
      }
    }
  }

  const handleData = (raw: string): void => {
    if (finished) return
    const trimmed = raw.trim()
    if (trimmed === "") return
    if (trimmed === "[DONE]") {
      finished = true
      return
    }
    let chunk: any
    try {
      chunk = JSON.parse(trimmed)
    } catch {
      return
    }
    normalizeUsage(chunk)
    if (chunk.error !== undefined && chunk.error !== null) {
      throw upstreamError(200, chunk, secrets)
    }
    if (Array.isArray(chunk.choices)) {
      for (const choice of chunk.choices) {
        if (choice?.finish_reason === "content_filter") {
          throw inkstoneFail("本次内容被上游内容审核拒绝", 403, "content_blocked")
        }
      }
    }
    absorb(chunk)
    if (wantStream) {
      writeStream(`data: ${JSON.stringify({ ...chunk, model })}\n\n`)
    }
  }

  const reader = upstream.body?.getReader()
  if (reader === undefined) {
    writeJson(res, 502, { error: { message: "端砚未返回可读响应体", type: "upstream_error" } })
    return
  }
  const decoder = new TextDecoder()
  let bytes = 0
  try {
    for (;;) {
      const { done: eof, value } = await reader.read()
      if (eof) break
      bytes += value.byteLength
      if (bytes > MAX_STREAM_BYTES) throw new Error("端砚单次回答超过 64 MiB 限制")
      for (const raw of parser.push(decoder.decode(value, { stream: true }))) {
        handleData(raw)
        if (finished) break
      }
      if (finished) break
    }
    if (!finished) {
      for (const raw of parser.flush()) {
        handleData(raw)
        if (finished) break
      }
    }
  } catch (error) {
    failure = error
  } finally {
    reader.releaseLock()
  }

  if (failure !== null) {
    const status = typeof (failure as { status?: unknown }).status === "number" ? (failure as any).status : 502
    const message = redactText(errorMessage(failure), secrets)
    if (wantStream && started && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          error: { message, type: status === 403 ? "content_blocked" : "upstream_error" },
        })}\n\n`,
      )
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    writeJson(res, status, {
      error: { message, type: status === 403 ? "content_blocked" : "upstream_error" },
    })
    return
  }

  if (!meaningful) {
    const message = "端砚未返回内容或结束原因"
    if (wantStream && started && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          error: { message, type: "upstream_error", code: "inkstone_empty_stream" },
        })}\n\n`,
      )
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    writeJson(res, 502, {
      error: { message, type: "upstream_error", code: "inkstone_empty_stream" },
    })
    return
  }

  if (wantStream) {
    if (!started) sseHeaders(res)
    if (!finished) res.write("data: [DONE]\n\n")
    res.end()
    return
  }

  const toolCalls = [...aggregate.toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => ({
      id: item.id !== "" ? item.id : completionId("call"),
      type: "function",
      function: { name: item.name, arguments: item.arguments || "{}" },
    }))
  const message: Record<string, any> = { role: "assistant", content: aggregate.content }
  if (aggregate.reasoning !== "") message.reasoning_content = aggregate.reasoning
  if (toolCalls.length > 0) message.tool_calls = toolCalls
  writeJson(res, 200, {
    id: aggregate.id !== "" ? aggregate.id : completionId(),
    object: "chat.completion",
    created: aggregate.created !== 0 ? aggregate.created : Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason:
          aggregate.finishReason !== "" ? aggregate.finishReason : toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    ...(aggregate.usage === undefined ? {} : { usage: aggregate.usage }),
  })
}

/* ---------------------------------------------------------------- 统一入口 */

export interface InkstoneChatOptions {
  creds: InkstoneCreds
  channel: "client" | "api_key"
  apiKey: string
  ssoUid: string
  chatId: number
  signal?: AbortSignal
  wantStream: boolean
  onLoginRequired?: () => void
}

export async function handleInkstoneChat(
  res: ServerResponse,
  body: Record<string, any>,
  model: string,
  options: InkstoneChatOptions,
): Promise<void> {
  const raw = rawModel(model).trim()
  if (raw === "" || raw.length > 256 || raw.includes("\u0000")) {
    writeJson(res, 400, { error: { message: "请指定端砚模型名称", type: "invalid_request" } })
    return
  }
  if (raw === INKSTONE_DECISION_MODEL) {
    await handleDecisionChat(res, body, { apiKey: options.apiKey, wantStream: options.wantStream })
    return
  }
  if (options.channel === "api_key") {
    await handleApiChat(res, body, raw, {
      apiKey: options.apiKey,
      signal: options.signal,
      wantStream: options.wantStream,
    })
    return
  }
  await handleClientChat(res, body, raw, {
    creds: options.creds,
    signal: options.signal,
    wantStream: options.wantStream,
    ssoUid: options.ssoUid,
    chatId: options.chatId,
    onLoginRequired: options.onLoginRequired,
  })
}
