/**
 * 多模态附件处理（port 自参考项目 `internal/server/media.go`）。
 *
 * 流程：从 OpenAI Chat / Anthropic Messages / OpenAI Responses 内容块中解析附件引用
 * （data URI、http(s) URL、内联 base64），按每文件 20MB / 每轮 40MB 预算解析并校验类型，
 * 通过公开 API `POST /files` 声明 + PUT 上传，最后以桌面端消息 `files` 描述符
 * `{fileId, name, mediaType, sizeBytes}` 附加到最新一轮上游消息。
 */
import { createHash } from "node:crypto"
import { lookup } from "node:dns/promises"
import { isIP } from "node:net"

import { CapyError, asRecord, str } from "./protocol.ts"

export const MAX_TURN_MEDIA_FILES = 8
export const MAX_TURN_MEDIA_BYTES = 20 << 20
export const MAX_TURN_MEDIA_TOTAL = 40 << 20
const MEDIA_FETCH_TIMEOUT_MS = 20_000
const MEDIA_FETCH_LIMIT_MS = 15_000
const MEDIA_RESOLVE_CONCURRENCY = 4
const MEDIA_UPLOAD_CONCURRENCY = 4
const MAX_DATA_URI_PAYLOAD_MULTIPLIER = 2
const DEFAULT_MEDIA_PROMPT = "[The user attached image(s) without text; analyze the attached image(s).]"
const DEFAULT_FILE_PROMPT = "[The user attached file(s) without text; inspect the attached file(s).]"

export interface ChatAttachment {
  /** image（空）或 file。 */
  kind: "image" | "file"
  url: string
  mediaType: string
  filename: string
}

export interface ResolvedMedia {
  filename: string
  mediaType: string
  data: Buffer
  aliases: string[]
  occurrences: number
}

export interface UploadedTurnFile {
  fileId: string
  name: string
  mediaType: string
  sizeBytes: number
}

export interface MediaUploader {
  uploadFile(name: string, mediaType: string, data: Buffer): Promise<{ fileId: string; name: string }>
}

class MediaBudget {
  private used = 0
  constructor(private readonly max: number) {}

  reserve(bytes: number): void {
    if (bytes <= 0) return
    if (this.used + bytes > this.max) {
      throw invalidMedia(`attached files exceed the ${this.max >> 20} MB total limit`)
    }
    this.used += bytes
  }
}

export function invalidMedia(reason: string): CapyError {
  return new CapyError(`invalid media: ${reason}`, 400, "invalid_media")
}

function isMediaError(error: unknown): boolean {
  return error instanceof CapyError && error.code === "invalid_media"
}

/* ---------------------------------------------------------- MIME / 文件名辅助 */

function isMimeToken(value: string): boolean {
  if (value === "") return false
  for (const ch of value) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) continue
    if ("!#$&^_.+-".includes(ch)) continue
    return false
  }
  return true
}

export function normalizeMimeType(raw: string): string {
  let value = String(raw ?? "").trim()
  if (value === "") return ""
  const semi = value.indexOf(";")
  if (semi >= 0) value = value.slice(0, semi).trim()
  value = value.toLowerCase()
  const slash = value.indexOf("/")
  if (slash <= 0 || slash === value.length - 1) return ""
  const major = value.slice(0, slash)
  const minor = value.slice(slash + 1)
  if (!isMimeToken(major) || !isMimeToken(minor)) return ""
  return value
}

function isSvgData(data: Buffer): boolean {
  let text = data.toString("utf8", 0, Math.min(data.length, 4096)).trim()
  if (text.startsWith("\uFEFF")) text = text.slice(1).trim()
  if (!text.startsWith("<")) return false
  // 粗略跳过 XML 声明/注释/doctype，确认第一个元素是 <svg。
  let rest = text
  for (;;) {
    rest = rest.trimStart()
    if (rest.startsWith("<?")) {
      const end = rest.indexOf("?>")
      if (end < 0) return false
      rest = rest.slice(end + 2)
      continue
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->")
      if (end < 0) return false
      rest = rest.slice(end + 3)
      continue
    }
    if (rest.startsWith("<!")) {
      const end = rest.indexOf(">")
      if (end < 0) return false
      rest = rest.slice(end + 1)
      continue
    }
    break
  }
  return /^<svg[\s>/]/i.test(rest)
}

export function sniffAttachmentMediaType(data: Buffer): string {
  if (isSvgData(data)) return "image/svg+xml"
  if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp"
  }
  if (data.length >= 12 && data.toString("latin1", 4, 8) === "ftyp") {
    const brand = data.toString("latin1", 8, 12).toLowerCase()
    if (brand === "avif" || brand === "avis") return "image/avif"
    if (["heic", "heix", "hevc", "mif1", "msf1"].includes(brand)) return "image/heic"
  }
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png"
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg"
  if (data.length >= 6 && (data.toString("latin1", 0, 6) === "GIF87a" || data.toString("latin1", 0, 6) === "GIF89a")) {
    return "image/gif"
  }
  if (data.length >= 5 && data.toString("latin1", 0, 5) === "%PDF-") return "application/pdf"
  if (data.length >= 4 && data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return "application/zip"
  }
  const sample = data.subarray(0, Math.min(data.length, 512))
  if (!sample.includes(0)) {
    const text = sample.toString("utf8")
    if (/^[\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]*$/.test(text)) return "text/plain"
  }
  return "application/octet-stream"
}

export function mediaExtension(mediaType: string): string {
  switch (mediaType.toLowerCase()) {
    case "image/png":
      return ".png"
    case "image/jpeg":
    case "image/jpg":
      return ".jpg"
    case "image/gif":
      return ".gif"
    case "image/webp":
      return ".webp"
    case "image/svg+xml":
      return ".svg"
    case "image/avif":
      return ".avif"
    case "image/heic":
      return ".heic"
    case "application/pdf":
      return ".pdf"
    case "text/html":
      return ".html"
    case "text/plain":
      return ".txt"
    case "application/json":
      return ".json"
    case "application/zip":
      return ".zip"
    default:
      return ".bin"
  }
}

export function sanitizeFilename(name: string): string {
  let value = String(name ?? "")
    .trim()
    .replace(/\\/g, "/")
  const slash = value.lastIndexOf("/")
  if (slash >= 0) value = value.slice(slash + 1)
  value = value.replace(/[\u0000-\u001f\u007f]/g, "").trim()
  if (value === "" || value === "." || value === ".." || value === "/") return "attachment.bin"
  const maxBytes = 200
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    const dot = value.lastIndexOf(".")
    let ext = dot > 0 ? value.slice(dot) : ""
    if (Buffer.byteLength(ext, "utf8") > 20) ext = ""
    let base = ext !== "" ? value.slice(0, dot) : value
    while (Buffer.byteLength(base + ext, "utf8") > maxBytes && base.length > 0) {
      base = base.slice(0, -1)
    }
    value = base + ext
  }
  return value
}

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".")
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : ""
}

const EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  heic: "image/heic",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  csv: "text/csv",
  json: "application/json",
  xml: "application/xml",
  zip: "application/zip",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  mov: "video/quicktime",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

function mimeFromExtension(filename: string): string {
  const ext = extensionOf(filename)
  return ext !== "" ? (EXT_MIME[ext] ?? "") : ""
}

const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "image/avif",
  "image/heic",
])

function resolveImageMediaType(declared: string, data: Buffer): string {
  const normalized = normalizeMimeType(declared)
  const sniffed = sniffAttachmentMediaType(data)
  if (normalized !== "") {
    if (normalized === "image/svg+xml") {
      if (!isSvgData(data)) throw invalidMedia("declared image/svg+xml but content is not an SVG document")
      return normalized
    }
    if (ALLOWED_IMAGE_TYPES.has(normalized) || normalized.startsWith("image/")) {
      // 声明为位图但实际是文本/SVG 冒充：按实际字节类型拒绝或修正。
      if (sniffed === "image/svg+xml" && normalized !== "image/svg+xml") {
        throw invalidMedia(`declared ${normalized} but content is SVG`)
      }
      if (sniffed === "text/plain" && normalized.startsWith("image/")) {
        throw invalidMedia(`declared ${normalized} but content is plain text`)
      }
      return normalized === "image/jpg" ? "image/jpeg" : normalized
    }
    throw invalidMedia(`unsupported image media type ${normalized}`)
  }
  if (sniffed.startsWith("image/")) return sniffed
  throw invalidMedia(`cannot determine image type (sniffed ${sniffed})`)
}

function resolveFileMediaType(hint: string, filename: string, data: Buffer): string {
  const normalized = normalizeMimeType(hint)
  const extType = mimeFromExtension(filename)
  const sniffed = sniffAttachmentMediaType(data)
  if (normalized !== "") {
    if (normalized === "image/svg+xml") {
      if (!isSvgData(data)) return extType || "application/octet-stream"
      return normalized
    }
    return normalized
  }
  if (extType !== "") {
    // 扩展名明确（pdf/zip/docx...）时优先于文本嗅探，避免二进制被标成 text/plain。
    if (sniffed === "text/plain" && extType !== "text/plain" && !extType.startsWith("text/")) return extType
    if (sniffed !== "application/octet-stream" && sniffed !== "text/plain") return sniffed
    return extType
  }
  return sniffed
}

/* ---------------------------------------------------------- 内容块解析 */

function dataUriFromInline(mediaType: string, raw: string): string {
  const mt = normalizeMimeType(mediaType) || "application/octet-stream"
  return `data:${mt};base64,${raw.trim()}`
}

function attachmentUrlFromPart(
  urlStr: string,
  data: string,
  fileData: string,
  fileID: string,
  mediaType: string,
): string {
  const u = String(urlStr ?? "").trim()
  if (u !== "") return u
  const d = String(data ?? "").trim()
  if (d !== "") return d.toLowerCase().startsWith("data:") ? d : dataUriFromInline(mediaType, d)
  const fd = String(fileData ?? "").trim()
  if (fd !== "") return fd.toLowerCase().startsWith("data:") ? fd : dataUriFromInline(mediaType, fd)
  const id = String(fileID ?? "").trim()
  if (id !== "") return `file_id:${id}`
  return ""
}

function applyObjectField(
  raw: unknown,
  current: { url: string; mediaType: string; filename: string; fileData: string; fileID: string },
): void {
  if (raw === null || raw === undefined) return
  if (typeof raw === "string") {
    if (current.url === "" && raw !== "") current.url = raw
    return
  }
  const obj = asRecord(raw)
  if (Object.keys(obj).length === 0) return
  if (current.url === "") current.url = str(obj["url"])
  if (current.url === "") current.url = str(obj["file_url"])
  if (current.mediaType === "") current.mediaType = str(obj["media_type"])
  if (current.filename === "") current.filename = str(obj["filename"])
  if (current.fileData === "") current.fileData = str(obj["file_data"])
  if (current.fileID === "") current.fileID = str(obj["file_id"])
  if (current.url === "" && str(obj["data"]) !== "") {
    current.url = attachmentUrlFromPart("", str(obj["data"]), "", "", current.mediaType)
  }
}

function attachmentFromPart(part: Record<string, any>, forceKind?: "image" | "file"): ChatAttachment | null {
  const type = str(part["type"]).toLowerCase()
  const kind: "image" | "file" = forceKind ?? (["file", "input_file", "document"].includes(type) ? "file" : "image")
  const state = {
    url: "",
    mediaType: str(part["media_type"]),
    filename: str(part["filename"]) || str(part["title"]),
    fileData: str(part["file_data"]),
    fileID: str(part["file_id"]),
  }
  if (kind === "image") {
    const rawImage = part["image_url"]
    if (rawImage !== undefined && rawImage !== null) {
      if (typeof rawImage === "string") state.url = rawImage.trim()
      else {
        const obj = asRecord(rawImage)
        state.url = str(obj["url"])
        if (state.mediaType === "") state.mediaType = str(obj["media_type"])
        if (state.filename === "") state.filename = str(obj["filename"])
        if (state.url === "" && str(obj["file_id"]) !== "") state.url = `file_id:${str(obj["file_id"])}`
      }
    }
    if (state.url === "") {
      state.url = attachmentUrlFromPart(
        str(part["url"]),
        str(part["data"]),
        state.fileData,
        state.fileID,
        state.mediaType,
      )
    }
  } else {
    let urlStr = str(part["url"]) || str(part["file_url"])
    applyObjectField(part["file"], state)
    applyObjectField(part["input_file"], state)
    if (state.url !== "" && urlStr === "") urlStr = state.url
    state.url = attachmentUrlFromPart(urlStr, str(part["data"]), state.fileData, state.fileID, state.mediaType)
  }
  const source = asRecord(part["source"])
  if (Object.keys(source).length > 0 && state.url === "") {
    const sourceType = str(source["type"]).toLowerCase()
    if (sourceType === "url") {
      state.url = str(source["url"])
    } else if (sourceType === "base64") {
      if (state.mediaType === "") state.mediaType = str(source["media_type"])
      if (str(source["data"]) !== "") state.url = dataUriFromInline(state.mediaType, str(source["data"]))
    } else if (sourceType === "text") {
      if (state.mediaType === "") state.mediaType = str(source["media_type"]) || "text/plain"
      if (str(source["data"]) !== "") {
        const mt = normalizeMimeType(state.mediaType) || "application/octet-stream"
        state.url = `data:${mt};base64,${Buffer.from(str(source["data"]), "utf8").toString("base64")}`
      }
    } else if (str(source["url"]) !== "") {
      state.url = str(source["url"])
    } else if (str(source["data"]) !== "") {
      if (state.mediaType === "") state.mediaType = str(source["media_type"])
      state.url = dataUriFromInline(state.mediaType, str(source["data"]))
    }
  }
  if (state.url === "") return null
  if (state.mediaType === "" && state.url.toLowerCase().startsWith("data:")) {
    const semi = state.url.indexOf(";")
    const comma = state.url.indexOf(",")
    const end = semi >= 0 && (comma < 0 || semi < comma) ? semi : comma
    if (end > 5) state.mediaType = state.url.slice(5, end).trim()
  }
  return {
    kind,
    url: state.url,
    mediaType: state.mediaType,
    filename: state.filename,
  }
}

/** 解析 OpenAI Chat / Responses 风格 content parts 中的图片与文件附件。 */
export function parseOpenAIContentParts(content: unknown): ChatAttachment[] {
  if (!Array.isArray(content)) return []
  const out: ChatAttachment[] = []
  for (const raw of content) {
    const part = asRecord(raw)
    if (Object.keys(part).length === 0) continue
    const type = str(part["type"]).toLowerCase()
    if (["image_url", "input_image", "image"].includes(type)) {
      const att = attachmentFromPart(part, "image")
      if (att !== null) out.push(att)
    } else if (["file", "input_file", "document"].includes(type)) {
      const att = attachmentFromPart(part, "file")
      if (att !== null) out.push(att)
    }
  }
  return out
}

/** 一条消息（user/tool）上的附件（OpenAI content parts）。 */
export function messageAttachments(message: Record<string, any>): ChatAttachment[] {
  const role = str(message["role"]).toLowerCase()
  if (role !== "user" && role !== "tool") return []
  return parseOpenAIContentParts(message["content"])
}

/** 本轮需要上传的附件：最新 user 消息（若其后没有 tool 结果，即正常新输入）。 */
export function turnAttachments(messages: unknown): ChatAttachment[] {
  const list = Array.isArray(messages) ? (messages as Record<string, any>[]) : []
  if (hasTrailingToolResults(list)) return []
  for (let i = list.length - 1; i >= 0; i--) {
    const role = str(list[i]?.["role"]).toLowerCase()
    if (role === "user") return messageAttachments(list[i]!)
  }
  return []
}

export function hasTrailingToolResults(messages: Record<string, any>[]): boolean {
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (str(messages[i]?.["role"]).toLowerCase() === "user") {
      lastUser = i
      break
    }
  }
  for (let i = lastUser + 1; i < messages.length; i++) {
    if (str(messages[i]?.["role"]).toLowerCase() === "tool") return true
  }
  return false
}

export function attachmentSummary(atts: ChatAttachment[]): string {
  let imageCount = 0
  let fileCount = 0
  for (const att of atts) {
    if (att.kind === "file") fileCount += 1
    else imageCount += 1
  }
  if (fileCount === 0) {
    return imageCount <= 1 ? "[attached image]" : `[attached ${imageCount} images]`
  }
  const parts = atts.map((att) => {
    if (att.kind !== "file") return "image"
    const name = att.filename.trim()
    return name === "" ? "file" : `file: ${sanitizeFilename(name)}`
  })
  return `[attached ${parts.join(", ")}]`
}

/** 仅附件没有正文时的提示词（对齐参考 attachmentOnlyPrompt）。 */
export function attachmentOnlyPrompt(messages: unknown): string {
  const atts = turnAttachments(messages)
  if (atts.length === 0) return ""
  let imageCount = 0
  let fileCount = 0
  for (const att of atts) {
    if (att.kind === "file") fileCount += 1
    else imageCount += 1
  }
  if (fileCount === 0) {
    return imageCount === 1
      ? DEFAULT_MEDIA_PROMPT
      : `[The user attached ${imageCount} images without text; analyze the attached images.]`
  }
  if (imageCount === 0) {
    return fileCount === 1
      ? DEFAULT_FILE_PROMPT
      : `[The user attached ${fileCount} files without text; inspect the attached files.]`
  }
  return `[The user attached ${imageCount} image(s) and ${fileCount} file(s) without text; inspect the attached attachments.]`
}

/* ---------------------------------------------------------- 解析 / 下载 / 校验 */

const BLOCKED_V4: Array<[number, number]> = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0000200, 24],
  [0xc0586300, 24],
  [0xc0a80000, 16],
  [0xc6120000, 15],
  [0xc6336400, 24],
  [0xcb007100, 24],
  [0xe0000000, 4],
  [0xf0000000, 4],
]

function v4ToInt(ip: string): number {
  const parts = ip.split(".").map((part) => Number(part))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return -1
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0
}

function isBlockedV4(ip: string): boolean {
  const value = v4ToInt(ip)
  if (value < 0) return true
  for (const [base, bits] of BLOCKED_V4) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    if ((value & mask) >>> 0 === (base & mask) >>> 0) return true
  }
  return false
}

function isBlockedV6(ip: string): boolean {
  const lower = ip.toLowerCase()
  if (lower === "::" || lower === "::1") return true
  // IPv4-mapped: ::ffff:a.b.c.d
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (mapped) return isBlockedV4(mapped[1]!)
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16)
    const lo = parseInt(mappedHex[2]!, 16)
    return isBlockedV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
  }
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true // fc00::/7
  if (/^fe[89ab]/.test(lower)) return true // fe80::/10
  if (lower.startsWith("ff")) return true // ff00::/8
  if (lower.startsWith("2001:db8:")) return true
  if (lower.startsWith("64:ff9b:")) return true
  return false
}

function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return isBlockedV4(ip)
  if (family === 6) return isBlockedV6(ip)
  return true
}

async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (host === "" || host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("remote attachment URL targets a private host")
  }
  if (isIP(host) !== 0) {
    if (isBlockedAddress(host)) throw new Error("remote attachment URL targets a private address")
    return
  }
  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    throw new Error("remote attachment host could not be resolved")
  }
  if (addresses.length === 0) throw new Error("remote attachment host resolved to no address")
  for (const entry of addresses) {
    if (isBlockedAddress(entry.address)) throw new Error("remote attachment URL resolves to a private address")
  }
}

async function fetchMediaUrl(rawUrl: string, budget: MediaBudget): Promise<{ data: Buffer; contentType: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), MEDIA_FETCH_TIMEOUT_MS)
  try {
    let current = rawUrl
    for (let hop = 0; hop < 4; hop++) {
      let parsed: URL
      try {
        parsed = new URL(current)
      } catch {
        throw new Error("invalid attachment URL")
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("unsupported URL scheme (use a data: URI or http(s) URL)")
      }
      await assertPublicHost(parsed.hostname)
      const response = await Promise.race([
        fetch(current, { redirect: "manual", signal: controller.signal }),
        new Promise<never>((_, reject) => {
          const limit = setTimeout(() => reject(new Error("attachment download timed out")), MEDIA_FETCH_LIMIT_MS)
          limit.unref?.()
        }),
      ])
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location")
        await response.body?.cancel().catch(() => undefined)
        if (location === null || location === "") throw new Error("redirect without location")
        current = new URL(location, current).toString()
        continue
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`attachment download failed with HTTP ${response.status}`)
      }
      const contentType = normalizeMimeType(response.headers.get("content-type") ?? "")
      const reader = response.body?.getReader()
      if (reader === undefined) {
        const buffer = Buffer.from(await response.arrayBuffer())
        if (buffer.length > MAX_TURN_MEDIA_BYTES) throw new Error("attachment exceeds 20 MB limit")
        budget.reserve(buffer.length)
        return { data: buffer, contentType }
      }
      const chunks: Buffer[] = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_TURN_MEDIA_BYTES) {
          await reader.cancel().catch(() => undefined)
          throw new Error("attachment exceeds 20 MB limit")
        }
        chunks.push(Buffer.from(value))
      }
      budget.reserve(total)
      return { data: Buffer.concat(chunks), contentType }
    }
    throw new Error("too many redirects")
  } catch (error) {
    if ((error as any)?.name === "AbortError") throw new Error("attachment download timed out")
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function decodeDataUri(uri: string, budget: MediaBudget): { mediaType: string; data: Buffer } {
  const comma = uri.indexOf(",")
  if (comma < 0) throw new Error("malformed data URI")
  const meta = uri.slice("data:".length, comma)
  const payload = uri.slice(comma + 1)
  if (payload.length > MAX_TURN_MEDIA_BYTES * MAX_DATA_URI_PAYLOAD_MULTIPLIER) {
    throw new Error(`data URI exceeds ${MAX_TURN_MEDIA_BYTES >> 20} MB limit`)
  }
  const parts = meta.split(";")
  const mediaType = (parts[0] ?? "").trim()
  const isBase64 = parts.slice(1).some((part) => part.trim().toLowerCase() === "base64")
  if (isBase64) {
    const clean = payload.replace(/[\s]/g, "")
    const decodedBound = Math.floor((clean.length * 3) / 4)
    if (decodedBound > MAX_TURN_MEDIA_BYTES + 2) {
      throw new Error(`data URI exceeds ${MAX_TURN_MEDIA_BYTES >> 20} MB limit`)
    }
    budget.reserve(decodedBound)
    let data: Buffer
    try {
      data = Buffer.from(clean, "base64")
    } catch {
      throw new Error("invalid base64 data URI")
    }
    if (data.length > MAX_TURN_MEDIA_BYTES) throw new Error(`data URI exceeds ${MAX_TURN_MEDIA_BYTES >> 20} MB limit`)
    return { mediaType, data }
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(payload)
  } catch {
    throw new Error("invalid percent-encoded data URI")
  }
  const data = Buffer.from(decoded, "utf8")
  if (data.length > MAX_TURN_MEDIA_BYTES) throw new Error(`data URI exceeds ${MAX_TURN_MEDIA_BYTES >> 20} MB limit`)
  budget.reserve(data.length)
  return { mediaType, data }
}

function attachmentResolveKey(att: ChatAttachment): string {
  return `${att.kind === "file" ? "file" : "image"}\u0000${normalizeMimeType(att.mediaType)}\u0000${att.url.trim()}`
}

async function resolveSingle(att: ChatAttachment, index: number, budget: MediaBudget): Promise<ResolvedMedia> {
  const label = att.kind === "file" ? "file" : "image"
  const rawUrl = att.url.trim()
  if (rawUrl === "") throw invalidMedia(`${label} #${index} has no URL or data`)
  const lower = rawUrl.toLowerCase()
  if (lower.startsWith("file_id:")) {
    throw invalidMedia(
      `${label} #${index} references a hosted file_id (${rawUrl.slice(8).trim()}), which the gateway cannot download; send inline base64/data (file_data) or a public URL instead`,
    )
  }
  if (lower.startsWith("unsupported://")) {
    throw invalidMedia(`${label} #${index} uses an unsupported attachment source "${rawUrl}"`)
  }
  let data: Buffer
  let fallbackType = ""
  let isRemote = false
  try {
    if (lower.startsWith("data:")) {
      const decoded = decodeDataUri(rawUrl, budget)
      data = decoded.data
      fallbackType = normalizeMimeType(decoded.mediaType)
    } else if (lower.startsWith("http://") || lower.startsWith("https://")) {
      const fetched = await fetchMediaUrl(rawUrl, budget)
      data = fetched.data
      fallbackType = fetched.contentType
      isRemote = true
    } else {
      throw new Error("unsupported URL scheme (use a data: URI or http(s) URL)")
    }
  } catch (error) {
    if (isMediaError(error)) throw error
    throw invalidMedia(`${label} #${index}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (data.length === 0) throw invalidMedia(`${label} #${index} is empty`)
  if (data.length > MAX_TURN_MEDIA_BYTES) {
    throw invalidMedia(`${label} #${index} is ${data.length >> 20} MB; limit is ${MAX_TURN_MEDIA_BYTES >> 20} MB`)
  }
  let filename = att.filename.trim()
  if (isRemote && filename === "") {
    try {
      const path = new URL(rawUrl).pathname
      const base = path.slice(path.lastIndexOf("/") + 1)
      if (base !== "" && base !== ".") filename = decodeURIComponent(base)
    } catch {
      /* 忽略 */
    }
  }
  if (att.kind === "file") {
    const hint = normalizeMimeType(att.mediaType) || fallbackType
    const mediaType = resolveFileMediaType(hint, filename, data)
    if (filename === "") filename = `file-${index}${mediaExtension(mediaType)}`
    return { filename: sanitizeFilename(filename), mediaType, data, aliases: [], occurrences: 1 }
  }
  const declared = normalizeMimeType(att.mediaType) || fallbackType
  let mediaType: string
  try {
    mediaType = resolveImageMediaType(declared, data)
  } catch (error) {
    throw invalidMedia(
      `image #${index}: ${error instanceof Error ? error.message.replace(/^invalid media: /, "") : String(error)}`,
    )
  }
  if (filename === "") filename = `image-${index}${mediaExtension(mediaType)}`
  return { filename: sanitizeFilename(filename), mediaType, data, aliases: [], occurrences: 1 }
}

/**
 * 批量解析附件：相同来源只解码/下载一次；strict=true 时第一个错误即失败
 * （当前轮上传），strict=false 时跳过坏历史附件（尽力而为）。
 */
export async function resolveMediaBatch(
  atts: ChatAttachment[],
  options: { strict?: boolean; maxFiles?: number } = {},
): Promise<ResolvedMedia[]> {
  if (atts.length === 0) return []
  const strict = options.strict !== false
  const maxFiles = options.maxFiles ?? MAX_TURN_MEDIA_FILES
  if (strict && atts.length > maxFiles) {
    throw invalidMedia(`too many attachments (${atts.length}); limit is ${maxFiles} per message`)
  }
  const budget = new MediaBudget(MAX_TURN_MEDIA_TOTAL)
  const groups = new Map<string, { att: ChatAttachment; index: number }>()
  for (let i = 0; i < atts.length; i++) {
    const att = atts[i]!
    const key = attachmentResolveKey(att)
    if (!groups.has(key)) groups.set(key, { att, index: i + 1 })
  }
  const groupEntries = [...groups.values()]
  const results = new Map<string, { media?: ResolvedMedia; error?: unknown }>()
  let cursor = 0
  const workers = Array.from({ length: Math.min(MEDIA_RESOLVE_CONCURRENCY, groupEntries.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= groupEntries.length) return
      const entry = groupEntries[index]!
      const key = attachmentResolveKey(entry.att)
      try {
        const media = await resolveSingle(entry.att, entry.index, budget)
        results.set(key, { media })
      } catch (error) {
        results.set(key, { error })
      }
    }
  })
  await Promise.all(workers)
  if (strict) {
    for (const att of atts) {
      const res = results.get(attachmentResolveKey(att))
      if (res?.error !== undefined) throw res.error
    }
  }
  const out: ResolvedMedia[] = []
  const seenDigest = new Map<string, number>()
  for (const att of atts) {
    const res = results.get(attachmentResolveKey(att))
    if (res === undefined || res.error !== undefined || res.media === undefined) continue
    const media = res.media
    const digest = createHash("sha256")
      .update(media.mediaType)
      .update(Buffer.from([0]))
      .update(media.data)
      .digest("hex")
    const pos = seenDigest.get(digest)
    if (pos !== undefined) {
      const existing = out[pos]!
      if (media.filename !== "" && media.filename !== existing.filename && !existing.aliases.includes(media.filename)) {
        existing.aliases.push(media.filename)
      }
      existing.occurrences += 1
      continue
    }
    seenDigest.set(digest, out.length)
    out.push(media)
  }
  return out
}

export function attachmentAliasNote(media: ResolvedMedia[]): string {
  const parts: string[] = []
  for (const item of media) {
    if (item.aliases.length === 0 && item.occurrences <= 1) continue
    let text = `"${item.filename}"`
    if (item.aliases.length > 0) text += ` (also referenced as ${item.aliases.map((alias) => `"${alias}"`).join(", ")})`
    if (item.occurrences > 1) text += ` appears ${item.occurrences} times`
    parts.push(text)
  }
  if (parts.length === 0) return ""
  return `[Attachment note: identical attachments were deduplicated; ${parts.join("; ")}.]`
}

/** 上传解析后的附件（相同内容只 PUT 一次），返回桌面端消息所需的完整描述符。 */
export async function uploadTurnMedia(uploader: MediaUploader, media: ResolvedMedia[]): Promise<UploadedTurnFile[]> {
  if (media.length === 0) return []
  const unique: ResolvedMedia[] = []
  const results = new Map<string, { file?: UploadedTurnFile; error?: unknown }>()
  for (const item of media) {
    const digest = createHash("sha256")
      .update(item.mediaType)
      .update(Buffer.from([0]))
      .update(item.data)
      .digest("hex")
    if (results.has(digest)) continue
    results.set(digest, {})
    unique.push(item)
  }
  let cursor = 0
  const workers = Array.from({ length: Math.min(MEDIA_UPLOAD_CONCURRENCY, unique.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= unique.length) return
      const item = unique[index]!
      const digest = createHash("sha256")
        .update(item.mediaType)
        .update(Buffer.from([0]))
        .update(item.data)
        .digest("hex")
      try {
        const uploaded = await uploader.uploadFile(item.filename, item.mediaType, item.data)
        if (uploaded.fileId === "") throw new Error("empty file reference")
        results.set(digest, {
          file: {
            fileId: uploaded.fileId,
            name: item.filename,
            mediaType: item.mediaType,
            sizeBytes: item.data.length,
          },
        })
      } catch (error) {
        results.set(digest, { error })
      }
    }
  })
  await Promise.all(workers)
  const out: UploadedTurnFile[] = []
  for (const item of unique) {
    const digest = createHash("sha256")
      .update(item.mediaType)
      .update(Buffer.from([0]))
      .update(item.data)
      .digest("hex")
    const res = results.get(digest)
    if (res?.error !== undefined) {
      const reason = res.error instanceof Error ? res.error.message : String(res.error)
      throw new CapyError(`upload ${item.filename}: ${reason}`, 502, "media_upload_failed")
    }
    if (res?.file === undefined)
      throw new CapyError(`upload ${item.filename}: empty file reference`, 502, "media_upload_failed")
    out.push(res.file)
  }
  return out
}
