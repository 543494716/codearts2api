export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function stringField(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

export function numberField(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

export function truncate(value: string, max = 400): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** 按字符（而非字节）截断，避免截断多字节字符。 */
export function truncateChars(value: string, max: number): string {
  const chars = [...value]
  return chars.length <= max ? value : chars.slice(0, max).join("")
}

export function localDayKey(time = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: process.env["TZ"] ?? undefined }).format(new Date(time))
}

export function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`
}

/** 脱敏：只保留首尾各 4 个字符。 */
export function maskSecret(value: string): string {
  const text = value.trim()
  if (text.length <= 8) return "***"
  return `${text.slice(0, 4)}***${text.slice(-4)}`
}

/**
 * Python `str.capitalize()` 的等价实现：首字母大写、其余**全部小写**。
 *
 * 上游 `model_display_name` 就是网页端这么算出来的，照抄以免展示名对不上。
 */
export function capitalize(value: string): string {
  return value.slice(0, 1).toUpperCase() + value.slice(1).toLowerCase()
}
