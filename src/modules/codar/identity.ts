/**
 * Codar 身份提示词兼容处理（移植 refs/codar2api/internal/gateway/compat.go）：
 * - 把系统/开发者提示词开头的 DSH 身份替换为中性身份，并补充 Codar 运行时身份行；
 * - 可选在首行最前填充 8~16 个随机英文字母；
 * - 只处理前导连续文本块，不跨越图片/工具块，不改 user/tool 内容，保留块元数据。
 */
import { randomInt } from "node:crypto"

const CODAR_IDENTITY = "You are an AI agent running on the Codar runtime."
const HARNESS_IDENTITY = "You are an AI agent powered by DeepSeek Harness."
const NEUTRAL_IDENTITY = "You are an AI coding agent."
const LEGACY_FILL = ".\u200b"
const LEGACY_FILL_X = `${LEGACY_FILL}X`
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

type Part = { value: string; set: (value: string) => void }

function randomIdentityFill(): string {
  const length = 8 + randomInt(9)
  let out = ""
  for (let i = 0; i < length; i += 1) out += LETTERS[randomInt(LETTERS.length)]
  return out
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** 收集 content 的前导连续文本块；遇到非文本块即停。 */
function identityParts(value: unknown, assign: (value: string) => void): Part[] {
  if (typeof value === "string") return [{ value, set: assign }]
  if (!Array.isArray(value)) return []
  const parts: Part[] = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item === "string") {
      const index = i
      parts.push({ value: item, set: (next) => (value[index] = next) })
      continue
    }
    if (
      isRecord(item) &&
      (item["type"] === "text" || item["type"] === "input_text") &&
      typeof item["text"] === "string"
    ) {
      parts.push({ value: item["text"], set: (next) => (item["text"] = next) })
      continue
    }
    if (parts.length > 0) break
  }
  return parts
}

function insertAt(parts: Part[], at: number, value: string): void {
  let offset = at
  for (const part of parts) {
    if (offset <= part.value.length) {
      part.value = part.value.slice(0, offset) + value + part.value.slice(offset)
      return
    }
    offset -= part.value.length
  }
}

/** 替换跨块区间 [from, to)，只在第一个命中块插入 replacement。 */
function replaceRange(parts: Part[], from: number, to: number, replacement: string): void {
  let position = 0
  let inserted = false
  for (const part of parts) {
    const original = part.value
    const end = position + original.length
    if (end > from && position < to) {
      const start = Math.max(0, from - position)
      const stop = Math.min(original.length, to - position)
      const text = inserted ? "" : replacement
      inserted = true
      part.value = original.slice(0, start) + text + original.slice(stop)
    }
    position = end
    if (position >= to) break
  }
}

/** 删除前导 count 个字符（可能跨块）。 */
function stripLeading(parts: Part[], count: number): void {
  let remaining = count
  for (const part of parts) {
    const n = Math.min(remaining, part.value.length)
    part.value = part.value.slice(n)
    remaining -= n
    if (remaining === 0) break
  }
}

/** 跨块替换可能清空文本块：从前面块借一个字符后移，保持拼接结果不变。 */
function rebalanceEmptyParts(parts: Part[], nonempty: boolean[]): void {
  for (let i = 0; i < parts.length; i += 1) {
    if (!nonempty[i] || parts[i].value !== "") continue
    for (let donor = i - 1; donor >= 0; donor -= 1) {
      if (Array.from(parts[donor].value).length <= 1) continue
      for (let j = donor; j < i; j += 1) {
        const runes = Array.from(parts[j].value)
        parts[j].value = runes.slice(0, -1).join("")
        parts[j + 1].value = runes[runes.length - 1] + parts[j + 1].value
      }
      break
    }
  }
}

function transformIdentity(container: Record<string, any>, key: string, rewrite: boolean, fill: boolean): boolean {
  if (!(key in container)) return false
  const parts = identityParts(container[key], (value) => (container[key] = value))
  if (parts.length === 0) return false
  const nonempty = parts.map((part) => part.value !== "")
  const prefix = parts.map((part) => part.value).join("")
  let offset = 0
  if (prefix.startsWith(LEGACY_FILL_X)) offset = LEGACY_FILL_X.length
  else if (prefix.startsWith(LEGACY_FILL)) offset = LEGACY_FILL.length

  // 识别上一次生成的随机填充（仅当其后紧跟 Codar 身份行），避免重复执行时叠加身份行。
  let existingFill = 0
  const fillMatch = /^([A-Za-z]{8,16})(?=You are an AI agent running on the Codar runtime\.\n)/.exec(
    prefix.slice(offset),
  )
  if (fillMatch !== null && prefix.slice(offset + fillMatch[0].length).startsWith(`${CODAR_IDENTITY}\n`)) {
    existingFill = fillMatch[0].length
  }

  let changed = false
  let identityOffset = offset + existingFill
  if (prefix.slice(identityOffset).startsWith(`${CODAR_IDENTITY}\n`)) identityOffset += CODAR_IDENTITY.length + 1
  if (rewrite && prefix.slice(identityOffset).startsWith(HARNESS_IDENTITY)) {
    replaceRange(parts, identityOffset, identityOffset + HARNESS_IDENTITY.length, NEUTRAL_IDENTITY)
    changed = true
  }
  if (rewrite && !prefix.slice(offset + existingFill).startsWith(`${CODAR_IDENTITY}\n`)) {
    insertAt(parts, offset + existingFill, `${CODAR_IDENTITY}\n`)
    changed = true
  }
  if (fill) {
    stripLeading(parts, offset + existingFill)
    insertAt(parts, 0, randomIdentityFill())
    changed = true
  }
  if (changed) {
    rebalanceEmptyParts(parts, nonempty)
    for (const part of parts) part.set(part.value)
  }
  return changed
}

/**
 * 按模型 API 路径处理系统/开发者提示词。当前 Codar 渠道只转发
 * /v1/chat/completions，但规则与参考项目保持一致，便于后续扩展协议。
 */
export function transformCodarIdentityPrompts(
  path: string,
  payload: Record<string, any>,
  rewrite: boolean,
  fill: boolean,
): boolean {
  if (!rewrite && !fill) return false
  let changed = false
  const apply = (container: Record<string, any>, key: string): void => {
    if (transformIdentity(container, key, rewrite, fill)) changed = true
  }
  const applyMessages = (items: unknown): void => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      if (!isRecord(item)) continue
      if (item["role"] === "system" || item["role"] === "developer") apply(item, "content")
    }
  }
  switch (path) {
    case "/v1/chat/completions":
      applyMessages(payload["messages"])
      break
    case "/v1/responses":
      apply(payload, "instructions")
      applyMessages(payload["input"])
      break
    case "/v1/messages":
    case "/v1/messages/count_tokens":
      apply(payload, "system")
      applyMessages(payload["messages"])
      break
  }
  return changed
}

export { CODAR_IDENTITY, HARNESS_IDENTITY, NEUTRAL_IDENTITY }
