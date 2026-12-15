/**
 * 工具调用：prompt 侧协议。
 *
 * 上游是消费级网页端套壳，**没有原生 `tools` 参数**，且其内置人格会主动守卫
 * 「被当作工具执行器」这一角色。实测（2026-09-14）：
 *   1) 语义上合理且知名的工具（如 `get_time`）通常能被识别并吐出正确格式；
 *   2) 自定义/陌生工具会被明确拒绝（"不在我的可用工具列表中"）；
 *   3) 模型自认为能直接回答的问题会跳过工具自行作答。
 *
 * 因此本层是 **best-effort**：注入协议并尽力解析，解析不到就原样返回文本。
 * 不要对客户端宣称可靠的 tool calling。
 */
import { isRecord, stringField } from "../util.ts"

/**
 * 不可见定界符（藏文/加拿大音节字符）。**逐字符照抄，不要被格式化工具改写**。
 */
export const TC_START = "\u0f04\u9f98\u1405"
export const TC_END = "\u1401\u9f98\u0f05"
export const TC_NAME_START = "\u0f04\u9f98\u1402"
export const TC_NAME_END = "\u1403\u9f98\u0f05"
export const TC_ARGS_START = "\u0f04\u9f98\u1404"
export const TC_ARGS_END = "\u1402\u9f98\u0f05"

export interface ToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

const PROTOCOL_HEAD = "You have access to the following tools:"

function protocolTemplate(): string {
  return [
    PROTOCOL_HEAD,
    "",
    "{tools_block}",
    "",
    "Tool call format (must appear at the END of your reply):",
    "",
    TC_START,
    `${TC_NAME_START}{name}${TC_NAME_END}`,
    `${TC_ARGS_START}{json_args}${TC_ARGS_END}`,
    TC_END,
    "",
    "Rules:",
    "1. Tool calls must appear at the very end of the response.",
    "2. Copy all delimiters exactly as shown, character for character.",
    "3. Arguments must be a valid JSON object.",
    "4. One tool call per block; use multiple blocks for multiple calls.",
  ].join("\n")
}

/** 把 OpenAI `tools` 规整成内部结构（跳过没有 name 的项）。 */
export function normalizeTools(tools: unknown): ToolDefinition[] {
  if (!Array.isArray(tools)) return []
  const out: ToolDefinition[] = []
  for (const tool of tools) {
    if (!isRecord(tool)) continue
    const fn = isRecord(tool["function"]) ? tool["function"] : tool
    const name = stringField(fn["name"])
    if (name === "") continue
    const parameters = isRecord(fn["parameters"]) ? fn["parameters"] : {}
    out.push({ name, description: stringField(fn["description"]), parameters })
  }
  return out
}

/** 渲染注入 Prompt 的文本协议；没有可用工具时返回空串。 */
export function renderToolProtocol(tools: ToolDefinition[]): string {
  if (tools.length === 0) return ""
  const lines: string[] = []
  for (const tool of tools) {
    lines.push(`- ${tool.name}: ${tool.description}`)
    if (Object.keys(tool.parameters).length > 0) {
      // 紧凑 JSON（无空格）：带空格时模型会把它当普通文本描述，不照格式调用。
      lines.push(`  parameters: ${JSON.stringify(tool.parameters)}`)
    }
  }
  return protocolTemplate().replace("{tools_block}", lines.join("\n"))
}

function newCallId(): string {
  return `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`
}

/**
 * 从回复文本尾部解析工具调用。
 *
 * 命中返回去掉调用块后的正文 + 调用列表；未命中返回原文与空列表
 * （保证「模型没调用工具」时正文不被吞掉）。
 */
export function parseToolCalls(text: string): { content: string; calls: ToolCall[] } {
  if (!text.includes(TC_START)) return { content: text, calls: [] }
  const [head] = text.split(TC_START)
  const calls: ToolCall[] = []
  for (const block of text.split(TC_START).slice(1)) {
    const body = block.split(TC_END)[0] ?? ""
    if (!body.includes(TC_NAME_START) || !body.includes(TC_ARGS_START)) continue
    const name = (body.split(TC_NAME_START)[1]?.split(TC_NAME_END)[0] ?? "").trim()
    const rawArgs = (body.split(TC_ARGS_START)[1]?.split(TC_ARGS_END)[0] ?? "").trim()
    if (name === "" || rawArgs === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(rawArgs) as unknown
    } catch {
      // 参数不是合法 JSON：当作正文，不要伪造调用。
      continue
    }
    if (!isRecord(parsed)) continue
    calls.push({
      id: newCallId(),
      type: "function",
      function: { name, arguments: JSON.stringify(parsed) },
    })
  }
  if (calls.length === 0) return { content: text, calls: [] }
  return { content: (head ?? "").trim(), calls }
}
