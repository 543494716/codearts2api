/**
 * 上游聊天流解析。
 *
 * 分帧规则与网页端一致：空行分隔，帧内取 `data:` 行的 JSON。
 * 只关心三类：
 * - `TEXT_BLOCK_DELTA` → 正文增量
 * - `REPLY_END` / `DIALOGUE_END` → 正常结束
 * - `ERROR` → 上游报错（记一句日志即可结束）
 */
import { isRecord, stringField } from "../util.ts"

export type KukuEvent =
  | { kind: "delta"; text: string }
  | { kind: "done" }
  | { kind: "error"; message: string }
  | { kind: "other"; type: string }

const DONE_TYPES = new Set(["REPLY_END", "DIALOGUE_END"])

function parseFrame(frame: string): KukuEvent | undefined {
  const lines = frame.split("\n")
  let raw = ""
  for (const line of lines) {
    const trimmed = line.trimEnd()
    if (!trimmed.startsWith("data:")) continue
    const value = trimmed.slice(5).trim()
    if (value === "") continue
    raw += value
  }
  if (raw === "") return undefined
  if (raw === "[DONE]") return { kind: "done" }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const type = stringField(parsed["type"])
  const data = isRecord(parsed["data"]) ? parsed["data"] : {}
  if (type === "TEXT_BLOCK_DELTA") {
    const delta = typeof data["delta"] === "string" ? data["delta"] : stringField(data["text"])
    return delta === "" ? undefined : { kind: "delta", text: delta }
  }
  if (DONE_TYPES.has(type)) return { kind: "done" }
  if (type === "ERROR") {
    const message = stringField(data["msg"]) || stringField(data["message"]) || "上游返回 ERROR 事件"
    return { kind: "error", message }
  }
  return { kind: "other", type }
}

/**
 * 单次 `read()` 的空闲超时。
 *
 * 上游偶发「连接不关但不再发帧」，此时 `read()` 会永久 pending，唯一的兜底是
 * fetch 的总超时（默认 300s）。加一层空闲判定，让挂死的流尽快结束。
 */
function readWithIdle(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
): Promise<{ done: boolean; value?: Uint8Array }> {
  if (idleMs <= 0) return reader.read()
  let timer: NodeJS.Timeout | undefined
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`上游数据流空闲超过 ${Math.round(idleMs / 1000)} 秒`)), idleMs)
    timer.unref?.()
  })
  return Promise.race([reader.read(), idle]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export async function* readChatStream(body: ReadableStream<Uint8Array>, idleMs = 90_000): AsyncGenerator<KukuEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await readWithIdle(reader, idleMs)
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      // 上游可能用 \n\n 或 \r\n\r\n 分帧，统一成 \n\n 再切。
      buffer = buffer.replaceAll("\r\n", "\n")
      for (;;) {
        const index = buffer.indexOf("\n\n")
        if (index === -1) break
        const frame = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const event = parseFrame(frame)
        if (event === undefined) continue
        yield event
        if (event.kind === "done" || event.kind === "error") return
      }
    }
    // 尾部残留：上游偶发最后一帧没有空行收尾，这里补一次解析，避免丢正文。
    buffer += decoder.decode()
    const tail = parseFrame(buffer)
    if (tail !== undefined) yield tail
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

/**
 * 把流读成完整文本（非流式场景用）。
 *
 * 读流自身出错（空闲超时、连接被断）时不抛，而是把**已收到的文本**连同错误一起返回 ——
 * 否则调用方会把它当成「上游完全失败」去换号重试，而重试只会让客户端多等一整个超时。
 */
export async function collectStream(
  body: ReadableStream<Uint8Array>,
  onDelta?: (text: string) => void,
): Promise<{ text: string; error: string }> {
  let text = ""
  let error = ""
  try {
    for await (const event of readChatStream(body)) {
      if (event.kind === "delta") {
        text += event.text
        onDelta?.(event.text)
      } else if (event.kind === "error") {
        error = event.message
      }
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  return { text, error }
}
