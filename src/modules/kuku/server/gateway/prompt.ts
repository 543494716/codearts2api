/**
 * OpenAI messages → 单条 prompt。
 *
 * 上游每次请求都新建会话，**没有服务端多轮上下文**，所以历史只能压平成一段文本。
 * 前缀标记帮助模型区分角色（上游人格对 `[系统指令]` 的服从度明显更高）。
 */
import { isRecord, stringField } from "../util.ts"

/** 取一条消息的纯文本内容（多模态只保留 text 段）。 */
export function messageText(message: unknown): string {
  if (!isRecord(message)) return ""
  const content = message["content"]
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (isRecord(part) && part["type"] === "text") {
        const text = stringField(part["text"])
        if (text !== "") parts.push(text)
      }
    }
    return parts.join("\n")
  }
  return ""
}

const ROLE_PREFIX: Record<string, string> = {
  system: "[系统指令] ",
  developer: "[系统指令] ",
  assistant: "[助手之前的回复] ",
  tool: "[工具返回] ",
}

const TOOL_CALL_PREFIX = "[助手调用工具] "

/**
 * 把 `assistant.tool_calls` 渲染成文本。
 *
 * 上游压平成单条 prompt，**不会**自己带工具调用历史；不显式写出来，模型就看不到
 * 自己上一轮调过什么，会反复调同一个工具 —— 客户端表现为「工具调用一直转圈」。
 */
function toolCallsText(message: Record<string, unknown>): string {
  const calls = message["tool_calls"]
  if (!Array.isArray(calls)) return ""
  const lines: string[] = []
  for (const call of calls) {
    if (!isRecord(call)) continue
    const fn = isRecord(call["function"]) ? call["function"] : {}
    const name = stringField(fn["name"])
    if (name === "") continue
    const raw = fn["arguments"]
    const args = typeof raw === "string" ? raw : JSON.stringify(raw ?? {})
    lines.push(`${TOOL_CALL_PREFIX}${name}(${args})`)
  }
  return lines.join("\n")
}

export function buildPrompt(messages: unknown): string {
  if (!Array.isArray(messages) || messages.length === 0) return "你好"
  if (messages.length === 1) {
    const single = messageText(messages[0])
    return single === "" ? "你好" : single
  }
  const lines: string[] = []
  for (const message of messages) {
    if (!isRecord(message)) continue
    const text = messageText(message)
    const calls = toolCallsText(message)
    if (text === "" && calls === "") continue
    const role = stringField(message["role"])
    const prefix = ROLE_PREFIX[role] ?? ""
    const body = text === "" ? calls : `${prefix}${text}`
    lines.push(calls === "" ? body : `${calls}\n${body}`)
  }
  return lines.length === 0 ? "你好" : lines.join("\n\n")
}
