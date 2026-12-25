/**
 * 夸克 KBot 平行渠道（前缀 `KBot/`）。
 *
 * 协议来源：PrivateServe `kbot-adapter/src/{account,signer,harness,wsg,kernel}.mjs`。
 * 凭据可从本机夸克浏览器数据目录读取（缺签名材料时用夸克内核 CDP 采集），也支持手动导入。
 */
import { createHmac, randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ServerResponse } from "node:http"

import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { fail, errorMessage, fetchWithTimeout, readBody, sendOpenAiText, writeJson } from "../parallel-kit/http.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import {
  cdpEvaluate,
  freePort,
  killTree,
  launchBrowser,
  randomId,
  sleep,
  wsgDecrypt,
  wsgEncrypt,
} from "../parallel-kit/index.ts"
import type { ParallelChannel, ParallelService } from "../parallel-kit/types.ts"

const PREFIX = "KBot"
const KBOT_SECRET = "64b6dab569294b3e99ad04e140b66302"
const SECURE_NO_HEX = "3714"
const HARNESS_ORIGIN = "https://browser-agent-api.quark.cn"
const MEMBER_ORIGIN = "https://agent-member.quark.cn"
const WEBSITE = "https://kbot.quark.cn"
const BIZ_ID = "ai_browser"
const CHAT_PATH = "/harness/chat/completions"
const MODELS_PATH = "/harness/models"

interface KbotCreds {
  nickname: string
  userId: string
  utdId: string
  kpsWg: string
  signWg: string
  vcode: string
  serviceTicket?: string
  uidWsg?: string
  userDataDir?: string
}

interface KbotModel {
  rawId: string
  name: string
  contextWindow: number
}

export function kbotSignText(secret: string, text: string, timestamp: number): string {
  return `${SECURE_NO_HEX}${hmacSha1Hex(secret, `${text}${timestamp}`)}`
}
function hmacSha1Hex(secret: string, value: string): string {
  return createHmac("sha1", secret).update(value, "utf8").digest("hex")
}

function accountQuery(creds: KbotCreds, requestId: string): string {
  return new URLSearchParams({
    biz_id: BIZ_ID,
    pr: "ucpro",
    fr: "win",
    device: "pc",
    chat_client: "h5",
    uc_param_str: "utmtpcsnnnvebipfdnprfrtqla",
    bi: "999",
    la: "zh-CN",
    mt: "",
    pf: "5001",
    ut: creds.utdId,
    ve: "7.6.0.1089",
    pc: "",
    sn: "",
    nn: "",
    dn: "",
    tq: "",
    uid: creds.userId,
    req_id: requestId,
    entry: "quark_work_chat",
  }).toString()
}

function signedHeaders(creds: KbotCreds, sign: string, timestamp: string, accept: string): Record<string, string> {
  return {
    accept,
    "content-type": "application/json",
    authorization: "Bearer no-auth",
    "user-agent": "OpenAI/JS 6.26.0",
    "x-u-kps-wg": creds.kpsWg,
    "x-u-sign-wg": creds.signWg,
    "x-u-vcode": creds.vcode,
    "x-ai-ts": timestamp,
    "x-ai-sign": sign,
  }
}

function signRequest(
  method: string,
  path: string,
  creds: KbotCreds,
  requestId: string,
  bodyText: string,
  timestamp = Date.now(),
) {
  const text = `${method.toUpperCase()}:${path}:${creds.utdId}:${BIZ_ID}:${requestId}:${bodyText}`
  return { sign: kbotSignText(KBOT_SECRET, text, timestamp), timestamp: String(timestamp), text }
}

/* ── 本机夸克数据读取 / 内核采集 ── */
const EXTENSION_STORE_ROOT = "Default/Local Extension Settings"
const ACCOUNT_KEYS = ["nickname", "uId", "utdId", "kps_wg", "sign_wg", "vcode", "service_ticket", "uid_wsg"]

export function localQuarkUserData(): string {
  if (process.env["QUARK_USER_DATA_DIR"]) return process.env["QUARK_USER_DATA_DIR"]
  const local = process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local")
  return join(local, "Quark", "User Data")
}

function latestField(text: string, name: string): string | null {
  const re = new RegExp(`"${name}":"([^"]*)"`, "g")
  let match: RegExpExecArray | null
  let last: string | null = null
  while ((match = re.exec(text))) if (match[1]) last = match[1]
  return last
}

export function readLocalQuarkAccount(userDataDir = localQuarkUserData()): Partial<KbotCreds> {
  if (!existsSync(userDataDir)) throw fail("本机没有找到夸克浏览器数据目录", 400)
  const storeDir = join(userDataDir, EXTENSION_STORE_ROOT)
  if (!existsSync(storeDir)) throw fail("夸克浏览器数据目录缺少账号存储", 400)
  const values: Record<string, string> = {}
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(storeDir, entry.name)
    let files: string[] = []
    try {
      files = readdirSync(dir)
    } catch {
      continue
    }
    const logFile = files
      .filter((name) => /\.log$/.test(name))
      .sort()
      .pop()
    if (!logFile) continue
    let text = ""
    try {
      text = readFileSync(join(dir, logFile), "utf8")
    } catch {
      continue
    }
    for (const key of ACCOUNT_KEYS) {
      const value = latestField(text, key)
      if (value) values[key] = value
    }
    if (values.nickname && values.uId && values.utdId) break
  }
  if (!values.nickname && !values.uId) throw fail("夸克浏览器没有登录账号，请先登录夸克 KBot", 400)
  return {
    nickname: values.nickname ?? "",
    userId: values.uId ?? "",
    utdId: values.utdId ?? "",
    kpsWg: values.kps_wg ?? "",
    signWg: values.sign_wg ?? "",
    vcode: values.vcode ?? "",
    serviceTicket: values.service_ticket ?? "",
    uidWsg: values.uid_wsg ?? "",
    userDataDir,
  }
}

function findQuark(): string {
  const env = process.env
  const candidates = [
    env["QUARK_PATH"],
    join(env["LOCALAPPDATA"] || "", "Quark", "quark.exe"),
    join(env["PROGRAMFILES"] || "", "Quark", "quark.exe"),
    join(env["PROGRAMFILES(X86)"] || "", "Quark", "quark.exe"),
  ].filter((item): item is string => !!item && existsSync(item))
  if (candidates.length === 0) throw fail("没有找到夸克浏览器（quark.exe）；可用 QUARK_PATH 指定路径", 400)
  return candidates[0]
}

const HARVEST_SCRIPT = `(async () => {
  const call = (p) => new Promise((res) => { try { chrome.publicParamsPrivate.ucParams(p, (v) => res(v)) } catch (e) { res({ err: String(e) }) } });
  const acct = () => new Promise((res) => { try { chrome.account.getUserInfo({ vCode: Date.now(), requireAvatarData: false }, (v) => res(v?.data ?? v)) } catch (e) { res(null) } });
  const [uc, a] = await Promise.all([call("utmtxssnnnvebipfdnfrkp"), acct()]);
  const acc = a || {};
  return {
    kps_wg: acc.kps_wg || uc?.kp || "",
    sign_wg: acc.sign_wg || "",
    vcode: String(acc.vcode || Date.now()),
    utdId: acc.utdId || uc?.ut || "",
    nickname: acc.nickname || acc.nickName || "",
    userId: acc.uId || acc.userId || "",
  };
})()`

export async function harvestQuarkKernel(userDataDir = localQuarkUserData()): Promise<KbotCreds> {
  const exe = findQuark()
  const port = await freePort(9520, 9580)
  const child = await launchBrowser({
    exe,
    args: [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-allow-origins=*",
      "--disable-session-crashed-bubble",
      "https://kbot.quark.cn/work",
    ],
    cdpPort: port,
    timeoutMs: 30_000,
    visible: true,
  })
  try {
    const value = await cdpEvaluate(port, HARVEST_SCRIPT, {
      urlPattern: /kbot\.quark\.cn/,
      timeoutMs: 60_000,
      intervalMs: 1500,
    })
    if (!value || !value.kps_wg || !value.sign_wg)
      throw fail("采不到夸克签名凭据，请确认夸克已登录 KBot 且完全退出", 400)
    return {
      nickname: String(value.nickname ?? ""),
      userId: String(value.userId ?? ""),
      utdId: String(value.utdId ?? ""),
      kpsWg: String(value.kps_wg),
      signWg: String(value.sign_wg),
      vcode: String(value.vcode ?? Date.now()),
      userDataDir,
    }
  } finally {
    killTree(child)
    await sleep(300)
  }
}

/* ── OpenAI 工具调用兼容层 ──
 * KBot 上游 /harness/chat/completions 是纯文本对话接口：不接受 role:"tool" /
 * assistant.tool_calls，也不识别 OpenAI tools 字段。这里把工具定义收进系统提示，
 * 让模型按约定输出 JSON，再解析成标准 OpenAI tool_calls（支持流式与非流式），
 * 并把客户端回传的工具结果转成普通文本上下文。 */

export interface KbotToolSpec {
  name: string
  description: string
  parameters: Record<string, any>
}

export interface KbotToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function kbContentText(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const part of value) {
      if (typeof part === "string") {
        parts.push(part)
        continue
      }
      if (isRecord(part) && (part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
        parts.push(part.text)
        continue
      }
      throw fail("KBot 暂不支持图片或文件输入", 400)
    }
    return parts.join("")
  }
  return String(value)
}

/** 归一化 OpenAI `tools`（或旧版 `functions`）定义。 */
export function normalizeKbotTools(value: unknown): KbotToolSpec[] {
  if (!Array.isArray(value)) return []
  const out: KbotToolSpec[] = []
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const fn = isRecord(raw.function) ? raw.function : raw
    const name = typeof fn.name === "string" ? fn.name.trim() : ""
    if (name === "" || out.some((tool) => tool.name === name)) continue
    out.push({
      name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} },
    })
  }
  return out
}

function toolChoiceInstruction(toolChoice: unknown): string {
  if (toolChoice === "required") return "本轮必须调用至少一个工具，不要直接给出最终文本回答。"
  if (typeof toolChoice === "string" && toolChoice !== "" && toolChoice !== "auto" && toolChoice !== "none") {
    return `本轮必须调用工具 ${toolChoice}。`
  }
  if (isRecord(toolChoice)) {
    if (toolChoice.type === "function") {
      const fn = isRecord(toolChoice.function) ? toolChoice.function : toolChoice
      const name = typeof fn.name === "string" ? fn.name.trim() : ""
      if (name !== "") return `本轮必须调用工具 ${name}。`
    }
    if (typeof toolChoice.name === "string" && toolChoice.name.trim() !== "") {
      return `本轮必须调用工具 ${toolChoice.name.trim()}。`
    }
  }
  return ""
}

/** 把 OpenAI 消息（含 assistant.tool_calls 与 role:"tool" 结果）转成 KBot 可接受的文本消息。 */
export function buildKbotMessages(
  messages: unknown,
  tools: KbotToolSpec[] = [],
  toolChoice?: unknown,
): { role: string; content: string }[] {
  if (!Array.isArray(messages) || messages.length === 0) throw fail("KBot 需要文本消息", 400)
  const out: { role: string; content: string }[] = []
  for (const raw of messages) {
    if (!isRecord(raw)) throw fail("KBot 需要文本消息", 400)
    const role = String(raw.role ?? "")
    if (role === "system" || role === "developer") {
      out.push({ role: "system", content: kbContentText(raw.content) })
      continue
    }
    if (role === "user") {
      out.push({ role: "user", content: kbContentText(raw.content) })
      continue
    }
    if (role === "assistant") {
      let text = kbContentText(raw.content)
      const calls = Array.isArray(raw.tool_calls) ? raw.tool_calls : []
      if (calls.length > 0) {
        const lines = calls.map((call: any) => {
          const fn = isRecord(call?.function) ? call.function : call
          const name = typeof fn?.name === "string" ? fn.name : ""
          const args = typeof fn?.arguments === "string" ? fn.arguments : JSON.stringify(fn?.arguments ?? {})
          return `调用工具 ${name}(${args})`
        })
        text = [text, ...lines].filter((part) => part !== "").join("\n")
      }
      out.push({ role: "assistant", content: text })
      continue
    }
    if (role === "tool" || role === "function") {
      const label = typeof raw.name === "string" && raw.name !== "" ? ` ${raw.name}` : ""
      const id = typeof raw.tool_call_id === "string" && raw.tool_call_id !== "" ? ` #${raw.tool_call_id}` : ""
      out.push({ role: "user", content: `【工具结果${label}${id}】\n${kbContentText(raw.content)}` })
      continue
    }
    throw fail("KBot 暂不支持该消息角色", 400)
  }
  if (tools.length > 0 && toolChoice !== "none") {
    const lines = [
      "你可以在回答中调用外部工具。可用工具（JSON Schema）：",
      JSON.stringify(
        tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
      ),
      "当需要使用工具时，只输出一个 JSON 对象（不要使用 Markdown 代码块，也不要输出额外解释），格式：",
      '{"tool_calls":[{"name":"工具名","arguments":{...}}]}',
      "所有参数必须严格放在 arguments 对象里（不要平铺到调用对象外层，也不要用 args/parameters 等其他键名），键名与 JSON Schema 保持一致，必填参数不得省略。",
      '字符串值必须按 JSON 规则转义：双引号写成 \\"、换行写成 \\n、制表符写成 \\t；输出的 JSON 必须括号完整闭合。',
      "不要使用 <tool_call>、<function>、<arg_value>、<｜DSML｜invoke> 等任何 XML 标签或键值对文本描述工具调用。",
      "不要输出「调用工具 工具名({...})」「工具名({...})」这类函数调用文本，必须使用上面的 JSON 对象格式。",
      "可以一次调用多个工具；不需要调用工具时直接给出正常文本回答。",
      "收到【工具结果】消息后，请基于工具结果继续回答。",
    ]
    const requirement = toolChoiceInstruction(toolChoice)
    if (requirement !== "") lines.push(requirement)
    const prompt = lines.join("\n")
    if (out[0]?.role === "system") out[0] = { role: "system", content: `${prompt}\n\n${out[0].content}` }
    else out.unshift({ role: "system", content: prompt })
  }
  return out
}

function tryParseJsonText(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 温和修复模型输出的畸形 JSON：字符串内裸换行/制表符、尾逗号、缺失的闭合括号。 */
function kbRepairJsonText(source: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (inString) {
      if (escaped) {
        out += ch
        escaped = false
        continue
      }
      if (ch === "\\") {
        out += ch
        escaped = true
        continue
      }
      if (ch === '"') {
        inString = false
        out += ch
        continue
      }
      if (ch === "\n") {
        out += "\\n"
        continue
      }
      if (ch === "\r") {
        out += "\\r"
        continue
      }
      if (ch === "\t") {
        out += "\\t"
        continue
      }
      if (ch.charCodeAt(0) < 0x20) {
        out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < source.length && /\s/.test(source[j])) j += 1
      if (source[j] === "}" || source[j] === "]") continue
      out += ch
      continue
    }
    out += ch
  }
  if (inString) out += '"'
  const stack: string[] = []
  let inStr = false
  let esc = false
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]
    if (inStr) {
      if (esc) {
        esc = false
        continue
      }
      if (ch === "\\") {
        esc = true
        continue
      }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === "{" || ch === "[") stack.push(ch)
    else if (ch === "}" || ch === "]") stack.pop()
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) out += stack[i] === "{" ? "}" : "]"
  return out
}

/** 宽松解析 JSON：先直接解析，失败则修复后再试；截断严重时回退到最后一个逗号/括号处截断闭合。 */
function tryParseJsonLoose(text: string): any {
  const source = text.trim()
  if (source === "") return undefined
  const direct = tryParseJsonText(source)
  if (direct !== undefined) return direct
  const repaired = kbRepairJsonText(source)
  const parsed = tryParseJsonText(repaired)
  if (parsed !== undefined) return parsed
  let cut = repaired.length
  while (cut > 1) {
    const head = repaired.slice(0, cut)
    const closed = kbRepairJsonText(head.replace(/[,:\s]+$/, ""))
    const value = tryParseJsonText(closed)
    if (value !== undefined) return value
    const comma = head.lastIndexOf(",")
    const brace = Math.max(head.lastIndexOf("{"), head.lastIndexOf("["))
    cut = Math.max(comma, brace)
    if (cut <= 0) break
  }
  return undefined
}

/** 从文本里提取所有可能的 JSON 对象/数组片段（按括号配对，末段未闭合时取到文本结尾）。 */
function kbJsonCandidates(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (candidate: string) => {
    const value = candidate.trim()
    if (value === "" || seen.has(value)) return
    seen.add(value)
    out.push(value)
  }
  push(text)
  for (let start = 0; start < text.length; start += 1) {
    const ch = text[start]
    if (ch !== "{" && ch !== "[") continue
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let i = start; i < text.length; i += 1) {
      const c = text[i]
      if (inString) {
        if (escaped) {
          escaped = false
          continue
        }
        if (c === "\\") {
          escaped = true
          continue
        }
        if (c === '"') inString = false
        continue
      }
      if (c === '"') {
        inString = true
        continue
      }
      if (c === "{" || c === "[") depth += 1
      else if (c === "}" || c === "]") {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    push(end >= 0 ? text.slice(start, end + 1) : text.slice(start))
  }
  return out
}

function kbCallId(): string {
  return `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`
}

/** 把工具参数值统一成 JSON 字符串。 */
function kbArgsText(args: unknown): string {
  let argsText = "{}"
  if (typeof args === "string") {
    const argsTrim = args.trim()
    if (argsTrim !== "") {
      const parsedArgs = tryParseJsonLoose(argsTrim)
      argsText =
        isRecord(parsedArgs) || Array.isArray(parsedArgs) ? JSON.stringify(parsedArgs) : JSON.stringify({ input: args })
    }
  } else if (Array.isArray(args)) {
    argsText = JSON.stringify(args)
  } else if (isRecord(args)) {
    argsText = JSON.stringify(args)
  } else if (args !== undefined && args !== null) {
    argsText = JSON.stringify(args)
  }
  return argsText
}

/** 取工具调用条目的参数：兼容 arguments/args/parameters/params/input，也兼容把参数扁平放在调用对象上的写法。 */
function kbArgsOfCall(item: Record<string, any>, fn: Record<string, any>): unknown {
  for (const source of [fn, item]) {
    for (const key of ["arguments", "args", "parameters", "params", "input"]) {
      const value = source[key]
      if (value !== undefined && value !== null) return value
    }
  }
  const metaKeys = new Set(["name", "id", "type", "function", "tool_call_id", "index", "thought", "reasoning"])
  const rest: Record<string, any> = {}
  for (const [key, value] of Object.entries(fn)) {
    if (metaKeys.has(key)) continue
    rest[key] = value
  }
  if (isRecord(item.function)) {
    for (const [key, value] of Object.entries(item)) {
      if (metaKeys.has(key) || Object.prototype.hasOwnProperty.call(rest, key)) continue
      rest[key] = value
    }
  }
  if (Object.keys(rest).length > 0) return rest
  return {}
}

/** 把 JSON 结构里的工具调用条目归一化为 OpenAI tool_calls；只接受 tools 里声明过的工具名。 */
function kbCallsFromParsed(parsed: any, known: Set<string>): KbotToolCall[] {
  if (parsed === undefined || parsed === null) return []
  const rawCalls = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.tool_calls)
      ? parsed.tool_calls
      : Array.isArray(parsed.calls)
        ? parsed.calls
        : parsed.tool_call !== undefined
          ? Array.isArray(parsed.tool_call)
            ? parsed.tool_call
            : [parsed.tool_call]
          : isRecord(parsed.function) || typeof parsed.name === "string"
            ? [parsed]
            : []
  const calls: KbotToolCall[] = []
  for (const item of rawCalls) {
    if (!isRecord(item)) continue
    const fn = isRecord(item.function) ? item.function : item
    const name = typeof fn.name === "string" ? fn.name.trim() : ""
    if (name === "" || !known.has(name)) continue
    calls.push({ id: kbCallId(), type: "function", function: { name, arguments: kbArgsText(kbArgsOfCall(item, fn)) } })
  }
  return calls
}

/** 宽松解析 `key:value` / `key=value` 形式的参数文本（模型偶尔不走 JSON，而输出扁平键值对）。 */
function kbLooseArgs(text: string): Record<string, any> {
  const source = text.replace(/<\/?(?:arg_value|arg|arguments?|parameter|param)[^>]*>/gi, " ").trim()
  const args: Record<string, any> = {}
  let i = 0
  const n = source.length
  const skipWs = () => {
    while (i < n && /\s/.test(source[i])) i += 1
  }
  const readValue = (): any => {
    const ch = source[i]
    if (ch === "[" || ch === "{") {
      const start = i
      let depth = 0
      let inString = false
      let quote = ""
      while (i < n) {
        const c = source[i]
        if (inString) {
          if (c === "\\") {
            i += 2
            continue
          }
          if (c === quote) inString = false
          i += 1
          continue
        }
        if (c === '"' || c === "'") {
          inString = true
          quote = c
        } else if (c === "[" || c === "{") {
          depth += 1
        } else if (c === "]" || c === "}") {
          depth -= 1
          if (depth === 0) {
            i += 1
            break
          }
        }
        i += 1
      }
      const chunk = source.slice(start, i)
      const parsed = tryParseJsonText(chunk) ?? tryParseJsonText(chunk.replace(/'/g, '"').replace(/,\s*([\]}])/g, "$1"))
      return parsed !== undefined ? parsed : chunk
    }
    if (ch === '"' || ch === "'") {
      i += 1
      let buf = ""
      while (i < n && source[i] !== ch) {
        if (source[i] === "\\" && i + 1 < n) {
          buf += source[i + 1]
          i += 2
          continue
        }
        buf += source[i]
        i += 1
      }
      if (i < n) i += 1
      return buf
    }
    const start = i
    while (i < n && !/\s/.test(source[i])) i += 1
    const token = source.slice(start, i)
    if (/^(true|false)$/i.test(token)) return token.toLowerCase() === "true"
    if (/^null$/i.test(token)) return null
    if (/^-?\d+(?:\.\d+)?$/.test(token)) return Number(token)
    return token
  }
  while (i < n) {
    skipWs()
    if (i >= n) break
    const keyStart = i
    while (i < n && source[i] !== ":" && source[i] !== "=" && !/\s/.test(source[i])) i += 1
    const key = source
      .slice(keyStart, i)
      .replace(/^["']|["']$/g, "")
      .trim()
    skipWs()
    if (key !== "" && (source[i] === ":" || source[i] === "=")) {
      i += 1
      skipWs()
      args[key] = i < n ? readValue() : ""
    } else if (key === "") {
      i += 1
    }
  }
  return args
}

/** 解析一个 `<tool_call>` 块：优先按 JSON，其次按 `工具名 参数键值对` 文本。 */
function kbXmlToolCall(body: string, attrName: string, known: Set<string>): KbotToolCall[] {
  const jsonBody = body.replace(/<\/?[a-zA-Z_][^>]*>/g, " ").trim()
  if (jsonBody.startsWith("{") || jsonBody.startsWith("[")) {
    const calls = kbCallsFromParsed(tryParseJsonLoose(jsonBody), known)
    if (calls.length > 0) return calls
    // <tool_call name="工具名">{"city":"北京"}</tool_call>：属性给了工具名，标签体只是参数对象
    if (attrName !== "" && known.has(attrName)) {
      const parsedBody = tryParseJsonLoose(jsonBody)
      if (isRecord(parsedBody)) {
        return [
          {
            id: kbCallId(),
            type: "function",
            function: { name: attrName, arguments: JSON.stringify(parsedBody) },
          },
        ]
      }
    }
  }
  const looseBody = body.replace(/<\/?(?:arg_value|arg|arguments?|parameter|param|tool_call)[^>]*>/gi, " ").trim()
  const head = /^["'`]?([A-Za-z_][\w.\-:]*)["'`]?/.exec(looseBody)
  const name = (attrName || head?.[1] || "").trim()
  if (name === "" || !known.has(name)) return []
  const rest = attrName ? looseBody : looseBody.slice(head?.[0].length ?? 0)
  return [{ id: kbCallId(), type: "function", function: { name, arguments: JSON.stringify(kbLooseArgs(rest)) } }]
}

/** 按区间删除文本片段（区间来自解析阶段，保持剩余正文顺序）。 */
function kbStripSpans(text: string, spans: [number, number][]): string {
  if (spans.length === 0) return text
  const sorted = [...spans].sort((a, b) => a[0] - b[0])
  let out = ""
  let cursor = 0
  for (const [start, end] of sorted) {
    if (start > cursor) out += text.slice(cursor, start)
    cursor = Math.max(cursor, end)
  }
  out += text.slice(cursor)
  return out
}

/** 解析「调用工具 名称({...})」「名称({...})」这类函数调用文本：模型偶尔绕过约定的 JSON 信封直接写函数调用。 */
function kbParenToolCalls(text: string, known: Set<string>): { calls: KbotToolCall[]; spans: [number, number][] } {
  const calls: KbotToolCall[] = []
  const spans: [number, number][] = []
  const directives =
    /(?:调用工具|工具调用|调用函数|函数调用|使用工具|调用|use\s+tool|call\s+tool|tool\s*call|invoke)\s*[:：]?\s*$/i
  const names = [...known].sort((a, b) => b.length - a.length)
  for (const name of names) {
    let from = 0
    while (from < text.length) {
      const index = text.indexOf(name, from)
      if (index < 0) break
      from = index + name.length
      if (/[A-Za-z0-9_-]/.test(text[index - 1] ?? "")) continue
      if (spans.some(([start, end]) => index >= start && index < end)) continue
      let cursor = index + name.length
      while (cursor < text.length && /[ \t]/.test(text[cursor])) cursor += 1
      const open = text[cursor]
      if (open !== "(" && open !== "（") continue
      const close = open === "（" ? "）" : ")"
      let depth = 0
      let inString = false
      let quote = ""
      let end = -1
      for (let i = cursor; i < text.length; i += 1) {
        const ch = text[i]
        if (inString) {
          if (ch === "\\") {
            i += 1
            continue
          }
          if (ch === quote) inString = false
          continue
        }
        if (ch === '"' || ch === "'") {
          inString = true
          quote = ch
          continue
        }
        if (ch === "(" || ch === "（") depth += 1
        else if (ch === ")" || ch === "）") {
          depth -= 1
          if (depth === 0) {
            end = i
            break
          }
        }
      }
      if (end < 0) continue
      const inner = text.slice(cursor + 1, end).trim()
      let args: unknown = {}
      if (inner !== "") {
        const parsed = tryParseJsonLoose(inner)
        if (parsed !== undefined) args = parsed
        else {
          const loose = kbLooseArgs(inner)
          if (Object.keys(loose).length === 0) continue
          args = loose
        }
      }
      calls.push({ id: kbCallId(), type: "function", function: { name, arguments: kbArgsText(args) } })
      let start = index
      const directive = directives.exec(text.slice(0, index))
      if (directive) start = index - directive[0].length
      let stop = end + 1
      while (stop < text.length && (text[stop] === " " || text[stop] === "\t")) stop += 1
      if (stop < text.length && /[:：;；,，。.]/.test(text[stop])) stop += 1
      spans.push([start, stop])
    }
  }
  const ordered = spans.map((span, index) => ({ span, call: calls[index] })).sort((a, b) => a.span[0] - b.span[0])
  return { calls: ordered.map((entry) => entry.call), spans: ordered.map((entry) => entry.span) }
}

/** 把 DeepSeek DSML 标记（`<｜DSML｜ invoke ...>`）归一化成普通 XML 标签，复用下方解析逻辑。 */
function normalizeKbotMarkup(text: string): string {
  return text.replace(/<\/\s*[｜|]\s*DSML\s*[｜|]\s*/gi, "</").replace(/<\s*[｜|]\s*DSML\s*[｜|]\s*/gi, "<")
}

/** 从模型回复里提取工具调用；支持约定的 JSON、XML 风格标签与 DSML 标记，不匹配时按普通文本返回。 */
export function parseKbotToolCalls(reply: string, tools: KbotToolSpec[]): { content: string; calls: KbotToolCall[] } {
  const raw = String(reply ?? "")
  const normalized = normalizeKbotMarkup(raw)
  const trimmed = normalized.trim()
  if (tools.length === 0 || trimmed === "") return { content: raw, calls: [] }
  const known = new Set(tools.map((tool) => tool.name))
  const candidates: string[] = []
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fence) candidates.push(fence[1].trim())
  candidates.push(...kbJsonCandidates(trimmed))
  for (const candidate of candidates) {
    const calls = kbCallsFromParsed(tryParseJsonLoose(candidate), known)
    if (calls.length === 0) continue
    let content = normalized
    if (fence && candidate === fence[1].trim()) content = normalized.replace(fence[0], "")
    else content = normalized.replace(candidate, "")
    return { content: content.trim(), calls }
  }
  // XML 风格：<tool_call>ToolSearch queries:["web_search"] top_k:1</tool_call>
  const xmlCalls: KbotToolCall[] = []
  let xmlContent = normalized.replace(
    /<tool_call\b([^>]*)>([\s\S]*?)(?:<\/tool_call>|$)/gi,
    (match, attrs: string, body: string) => {
      const attrName = /\bname\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? ""
      const calls = kbXmlToolCall(body, attrName, known)
      if (calls.length === 0) return match
      xmlCalls.push(...calls)
      return ""
    },
  )
  if (xmlCalls.length === 0) {
    // <invoke name="x"><parameter name="a">v</parameter></invoke>
    xmlContent = normalized.replace(
      /<invoke\b([^>]*)>([\s\S]*?)(?:<\/invoke>|$)/gi,
      (match, attrs: string, body: string) => {
        const attrName = /\bname\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.trim() ?? ""
        if (attrName === "" || !known.has(attrName)) return match
        const params: Record<string, any> = {}
        const paramRe = /<(?:parameter|param|arg_value)\b([^>]*)>([\s\S]*?)<\/(?:parameter|param|arg_value)>/gi
        let m: RegExpExecArray | null
        while ((m = paramRe.exec(body))) {
          const key = /\bname\s*=\s*["']([^"']+)["']/i.exec(m[1])?.[1]?.trim() ?? ""
          if (key === "") continue
          const valueText = m[2].trim()
          params[key] = tryParseJsonText(valueText) ?? valueText
        }
        if (Object.keys(params).length === 0) Object.assign(params, kbLooseArgs(body))
        xmlCalls.push({
          id: kbCallId(),
          type: "function",
          function: { name: attrName, arguments: JSON.stringify(params) },
        })
        return ""
      },
    )
    if (xmlCalls.length > 0) {
      xmlContent = xmlContent.replace(/<\/?(?:function_calls|function_call|calls)\s*>/gi, "")
    }
  }
  if (xmlCalls.length > 0) {
    return {
      content: xmlContent
        .replace(/[ \t]+/g, " ")
        .replace(/\n{2,}/g, "\n")
        .trim(),
      calls: xmlCalls,
    }
  }
  // 函数调用文本：调用工具 write_to_file({...})
  const paren = kbParenToolCalls(normalized, known)
  if (paren.calls.length > 0) {
    const rest = kbStripSpans(normalized, paren.spans)
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{2,}/g, "\n")
      .trim()
    return { content: rest, calls: paren.calls }
  }
  return { content: raw, calls: [] }
}

export async function createKbot(options: { dataDir: string }): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir, {
    settings: { userDataDir: "", autoRefreshMinutes: 0, requestTimeoutSeconds: 120 },
    extra: { selectedId: "" },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["KBOT_SECRET_KEY"])
  const aad = (id: string) => `kbot:${id}`

  function accountCreds(account: StoredAccount): KbotCreds {
    const creds = openJson<KbotCreds>(account.credsEnc, aad(account.id), key)
    if (!creds?.kpsWg || !creds.signWg || !creds.utdId) throw fail("KBot 凭据已损坏，请重新导入", 401)
    return creds
  }

  function publicAccount(account: StoredAccount): any {
    const creds = openJson<KbotCreds>(account.credsEnc, aad(account.id), key)
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      userId: creds?.userId ?? "",
      nickname: creds?.nickname ?? "",
      models: Number(account.status?.models ?? 0),
      usage: account.status?.usage ?? null,
      error: String(account.status?.error ?? ""),
      lastCheckedAt: Number(account.status?.lastCheckedAt ?? 0),
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function getCatalog(): KbotModel[] {
    const cached = store.state.extra.catalog
    return Array.isArray(cached) ? cached : []
  }

  function setCatalog(models: KbotModel[]) {
    store.state.extra.catalog = models
    store.touch()
  }

  function allModelViews() {
    const hidden = new Set(store.state.hidden)
    return getCatalog().map((model) => {
      const id = `${PREFIX}/${model.rawId}`
      return {
        id,
        slug: id,
        rawId: model.rawId,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: 0,
        reasoning: false,
        images: false,
        toolCall: true,
        available: !hidden.has(id),
      }
    })
  }

  async function listModels(creds: KbotCreds): Promise<KbotModel[]> {
    const requestId = randomUUID()
    const signed = signRequest("GET", MODELS_PATH, creds, requestId, "")
    const response = await fetchWithTimeout(
      `${HARNESS_ORIGIN}${MODELS_PATH}?${accountQuery(creds, requestId)}`,
      { headers: signedHeaders(creds, signed.sign, signed.timestamp, "application/json") },
      20_000,
    )
    const payload = await readBody(response)
    if (!response.ok || payload?.success === false) {
      throw fail(
        `KBot 模型目录失败：${payload?.errorMsg ?? payload?.msg ?? `HTTP ${response.status}`}`,
        response.status === 401 || payload?.errorCode ? 401 : 502,
      )
    }
    const rows = Array.isArray(payload?.data?.models) ? payload.data.models : []
    const out: KbotModel[] = []
    for (const row of rows) {
      if (!row || row.show === false) continue
      const rawId = String(row.model ?? row.id ?? "").trim()
      if (!rawId || rawId === "qwen3p8-27b-browser-agent") continue
      out.push({
        rawId,
        name: String(row.name ?? rawId),
        contextWindow: Number(row.contextWindow ?? row.context_window ?? 0) || 0,
      })
    }
    return out
  }

  async function readUsage(creds: KbotCreds): Promise<any> {
    const query = new URLSearchParams({
      fr: "win",
      kps_wg: creds.kpsWg,
      sign_wg: creds.signWg,
      vcode: creds.vcode,
      uc_param_str: "utmtpcsnnnvebipfdnprfrtqla",
      pr: "ucpro",
      ve: "7.6.0.1089",
      mt: "",
      ut: creds.utdId,
      _ch: "home",
      fetch_identity: "true",
    })
    const response = await fetchWithTimeout(
      `${MEMBER_ORIGIN}/1/right/credit/usage?${query.toString()}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-u-content-encoding": "wg",
          origin: WEBSITE,
          referer: `${WEBSITE}/`,
          "user-agent": "Mozilla/5.0 QuarkPC/7.6.0.1089",
        },
        body: wsgEncrypt("{}", KBOT_SECRET, parseInt(SECURE_NO_HEX, 16)),
      },
      20_000,
    )
    const text = await response.text()
    let plain = text
    try {
      plain = wsgDecrypt(text, KBOT_SECRET)
    } catch {
      /* 可能已是明文 JSON */
    }
    let payload: any = null
    try {
      payload = JSON.parse(plain)
    } catch {
      throw fail("KBot 额度响应无法解析", 502)
    }
    if (payload?.code && payload.code !== 2000000) throw fail(payload.msg ?? `KBot 额度读取失败 ${payload.code}`, 502)
    return payload?.data ?? {}
  }

  async function refreshAccountData(account: StoredAccount): Promise<any> {
    const creds = accountCreds(account)
    try {
      const models = await listModels(creds)
      account.status = { ...account.status, models: models.length, error: "", lastCheckedAt: Date.now() }
      setCatalog(models)
      try {
        account.status = { ...account.status, usage: await readUsage(creds) }
      } catch (error) {
        account.status = { ...account.status, error: errorMessage(error) }
      }
    } catch (error) {
      account.status = { ...account.status, error: errorMessage(error), lastCheckedAt: Date.now() }
      throw error
    } finally {
      store.touch()
    }
    return publicAccount(account)
  }

  function effectiveSelectedId(): string {
    const explicit = store.state.accounts.find(
      (account) => account.id === store.state.extra.selectedId && account.enabled,
    )
    if (explicit) return explicit.id
    return store.state.accounts.find((account) => account.enabled)?.id ?? ""
  }

  function selectAccount(id: string): { selectedId: string } {
    const account = store.account(id)
    if (!account) throw fail("账号不存在", 404)
    if (!account.enabled) throw fail("请先启用该账号再指定为当前账号", 400)
    store.state.extra.selectedId = id
    store.touch()
    return { selectedId: id }
  }

  function pickAccount(): StoredAccount {
    const enabled = store.state.accounts.filter((item) => item.enabled)
    if (enabled.length === 0) throw fail("没有启用的 KBot 账号，请先从本机夸克导入或手动导入凭据", 401)
    return enabled.find((item) => item.id === store.state.extra.selectedId) ?? enabled[0]
  }

  function saveAccount(creds: KbotCreds, name: string, existing?: StoredAccount): StoredAccount {
    const id = existing?.id ?? randomId("kbot")
    const account: StoredAccount = {
      id,
      name: existing?.name ?? (name || creds.nickname || `KBot ${creds.userId.slice(0, 8) || creds.utdId.slice(0, 6)}`),
      enabled: true,
      credsEnc: seal(JSON.stringify(creds), aad(id), key),
      meta: { userId: creds.userId, utdId: creds.utdId },
      status: existing?.status ?? {},
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    }
    const index = store.state.accounts.findIndex(
      (item) =>
        item.id === id ||
        (creds.userId !== "" && item.meta?.userId === creds.userId) ||
        (creds.userId === "" && item.meta?.utdId === creds.utdId),
    )
    if (index === -1) store.state.accounts.push(account)
    else
      store.state.accounts[index] = {
        ...account,
        id: store.state.accounts[index].id,
        createdAt: store.state.accounts[index].createdAt,
      }
    store.touch()
    return index === -1 ? account : store.state.accounts[index]
  }

  function normalizeCreds(input: any): KbotCreds {
    const pick = (...keys: string[]) => {
      for (const key of keys) {
        const value = input?.[key]
        if (typeof value === "string" && value.trim() !== "") return value.trim()
      }
      return ""
    }
    return {
      nickname: pick("nickname", "nickName"),
      userId: pick("userId", "uId", "uid"),
      utdId: pick("utdId", "ut"),
      kpsWg: pick("kpsWg", "kps_wg"),
      signWg: pick("signWg", "sign_wg"),
      vcode: pick("vcode"),
      serviceTicket: pick("serviceTicket", "service_ticket"),
      uidWsg: pick("uidWsg", "uid_wsg"),
    }
  }

  function buildChatMessages(
    messages: unknown,
    tools: KbotToolSpec[] = [],
    toolChoice?: unknown,
  ): { role: string; content: string }[] {
    return buildKbotMessages(messages, tools, toolChoice)
  }

  function requestTimeoutMs(): number {
    const seconds = Number(store.state.settings.requestTimeoutSeconds)
    return (Number.isFinite(seconds) && seconds >= 30 ? seconds : 120) * 1000
  }

  async function runChat(
    creds: KbotCreds,
    rawModel: string,
    messages: { role: string; content: string }[],
    onDelta: (delta: string) => void,
    signal?: AbortSignal,
  ): Promise<{ usage: any }> {
    const requestId = randomUUID()
    const body: Record<string, any> = {
      model: rawModel,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      store: false,
      session_id: randomUUID(),
      query_id: randomUUID(),
      job_id: "",
      task_id: "",
      scene: "chat",
      pr: "qwen",
      fr: "win",
      ext: {
        query_index: 1,
        initiate_type: "user",
        raw_query: messages[messages.length - 1]?.content ?? "",
        attachment: [],
      },
      request_id: requestId,
      turn_id: requestId,
      client_ts: Date.now(),
    }
    const bodyText = JSON.stringify(body)
    const signed = signRequest("POST", CHAT_PATH, creds, requestId, bodyText)
    const response = await fetchWithTimeout(
      `${HARNESS_ORIGIN}${CHAT_PATH}?${accountQuery(creds, requestId)}`,
      {
        method: "POST",
        headers: signedHeaders(creds, signed.sign, signed.timestamp, "text/event-stream"),
        body: bodyText,
        ...(signal ? { signal } : {}),
      },
      requestTimeoutMs(),
    )
    if (!response.ok) throw fail(`KBot 请求失败：HTTP ${response.status}`, response.status)
    const contentType = response.headers.get("content-type") ?? ""
    if (!contentType.includes("text/event-stream")) {
      const payload = await readBody(response)
      throw fail(String(payload?.errorMsg ?? payload?.msg ?? "KBot 返回非流式响应"), 502)
    }
    let usage: any = null
    const reader = (response.body as any)?.getReader?.()
    if (!reader) return { usage }
    const decoder = new TextDecoder()
    let buffer = ""
    let finished = false
    while (!finished) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index: number
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line.startsWith("data:")) continue
        const payloadText = line.slice(5).trim()
        if (payloadText === "[DONE]") {
          finished = true
          break
        }
        let frame: any
        try {
          frame = JSON.parse(payloadText)
        } catch {
          continue
        }
        if (frame.errorCode) throw fail(String(frame.errorMsg ?? `KBot 上游错误 ${frame.errorCode}`), 502)
        if (frame.usage) usage = frame.usage
        const delta = frame.choices?.[0]?.delta?.content
        if (typeof delta === "string" && delta !== "") onDelta(delta)
      }
    }
    return { usage }
  }

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录；模型名对不上目录直接回 400。
   */
  const modelCheck = createDailyModelCheck({
    bare: (requested) => (requested.startsWith(`${PREFIX}/`) ? requested.slice(PREFIX.length + 1) : requested),
    names: () => getCatalog().map((model) => model.rawId),
    refresh: async () => {
      const models = await listModels(accountCreds(pickAccount()))
      setCatalog(models)
    },
    lastCheckDay: () =>
      typeof store.state.extra["lastModelCheckDay"] === "string" ? store.state.extra["lastModelCheckDay"] : undefined,
    setCheckDay: (day) => {
      store.state.extra["lastModelCheckDay"] = day
      store.touch()
    },
  })

  async function handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void> {
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[kbot] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    const raw = model.slice(PREFIX.length + 1)
    let entry = getCatalog().find((item) => item.rawId === raw)
    if (!entry) {
      try {
        const models = await listModels(accountCreds(pickAccount()))
        setCatalog(models)
      } catch {
        /* 目录刷新失败也继续判断 */
      }
      entry = getCatalog().find((item) => item.rawId === raw)
    }
    if (!entry) {
      writeJson(res, 400, { error: `该模型不在 KBot 目录中：${model}` })
      return
    }
    try {
      const account = pickAccount()
      const creds = accountCreds(account)
      const toolSpecs = normalizeKbotTools(body.tools ?? body.functions)
      const worksWithTools = toolSpecs.length > 0 && body.tool_choice !== "none"
      const messages = buildChatMessages(body.messages, toolSpecs, body.tool_choice)
      const streaming = body.stream === true
      const id = `chatcmpl-${randomUUID().replaceAll("-", "").slice(0, 24)}`
      const created = Math.floor(Date.now() / 1000)
      const writeChunk = (delta: Record<string, any>, finishReason: string | null, usage?: any) => {
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
            ...(usage ? { usage } : {}),
          })}\n\n`,
        )
      }

      // 带工具定义的请求：先收齐上游文本，再判断是工具调用 JSON 还是普通回答。
      if (worksWithTools) {
        if (!streaming) {
          let reply = ""
          const { usage } = await runChat(creds, entry.rawId, messages, (delta) => (reply += delta), signal)
          const parsed = parseKbotToolCalls(reply, toolSpecs)
          if (parsed.calls.length > 0) {
            writeJson(res, 200, {
              id,
              object: "chat.completion",
              created,
              model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: parsed.content.trim() !== "" ? parsed.content.trim() : null,
                    tool_calls: parsed.calls,
                  },
                  finish_reason: "tool_calls",
                },
              ],
              ...(usage ? { usage } : {}),
            })
          } else {
            sendOpenAiText(res, { id, model, content: reply, stream: false, ...(usage ? { usage } : {}) })
          }
          return
        }
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        })
        let reply = ""
        try {
          const { usage } = await runChat(creds, entry.rawId, messages, (delta) => (reply += delta), signal)
          const parsed = parseKbotToolCalls(reply, toolSpecs)
          if (parsed.calls.length > 0) {
            writeChunk(
              { role: "assistant", ...(parsed.content.trim() !== "" ? { content: parsed.content.trim() } : {}) },
              null,
            )
            writeChunk(
              {
                tool_calls: parsed.calls.map((call, index) => ({
                  index,
                  id: call.id,
                  type: call.type,
                  function: call.function,
                })),
              },
              null,
            )
            writeChunk({}, "tool_calls", usage)
          } else {
            if (reply !== "") writeChunk({ role: "assistant", content: reply }, null)
            writeChunk({}, "stop", usage)
          }
        } catch (error) {
          res.write(`data: ${JSON.stringify({ error: { message: errorMessage(error) } })}\n\n`)
          res.end()
          return
        }
        res.write("data: [DONE]\n\n")
        res.end()
        return
      }

      if (!streaming) {
        let content = ""
        const { usage } = await runChat(creds, entry.rawId, messages, (delta) => (content += delta), signal)
        sendOpenAiText(res, { id, model, content, stream: false, ...(usage ? { usage } : {}) })
        return
      }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      let usage: any = null
      let wroteRole = false
      try {
        const result = await runChat(
          creds,
          entry.rawId,
          messages,
          (delta) => {
            if (!wroteRole) {
              wroteRole = true
              res.write(
                `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content: delta }, finish_reason: null }] })}\n\n`,
              )
            } else {
              res.write(
                `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] })}\n\n`,
              )
            }
          },
          signal,
        )
        usage = result.usage
      } catch (error) {
        res.write(`data: ${JSON.stringify({ error: { message: errorMessage(error) } })}\n\n`)
        res.end()
        return
      }
      res.write(
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) })}\n\n`,
      )
      res.write("data: [DONE]\n\n")
      res.end()
    } catch (error) {
      if (!res.headersSent) writeJson(res, (error as any)?.status ?? 502, { error: { message: errorMessage(error) } })
      else res.end()
    }
  }

  function exportBundle(): any {
    const accounts = store.state.accounts.flatMap((account) => {
      const creds = openJson<KbotCreds>(account.credsEnc, aad(account.id), key)
      if (!creds) return []
      return [{ name: account.name, enabled: account.enabled, ...creds }]
    })
    return { format: "kbot/accounts", version: 1, exported_at: new Date().toISOString(), accounts }
  }

  function importBundle(raw: unknown, mode: "merge" | "replace"): any {
    if (!raw || typeof raw !== "object") throw fail("不是有效的 KBot 备份", 400)
    const root = raw as Record<string, any>
    const bundle = root.kbot && typeof root.kbot === "object" ? root.kbot : root
    const entries = Array.isArray(bundle.accounts) ? bundle.accounts : []
    const valid = entries
      .map((entry: any) => normalizeCreds(entry))
      .filter((creds: KbotCreds) => creds.kpsWg && creds.signWg && creds.utdId)
    if (valid.length === 0) throw fail("备份里没有可导入的 KBot 账号", 400)
    let removed = 0
    if (mode === "replace") {
      removed = store.state.accounts.length
      store.state.accounts = []
    }
    let imported = 0
    let skipped = 0
    for (const creds of valid) {
      const exists = store.state.accounts.find(
        (account) =>
          (creds.userId !== "" && account.meta?.userId === creds.userId) ||
          (creds.userId === "" && account.meta?.utdId === creds.utdId),
      )
      if (exists) {
        if (mode === "merge") {
          skipped += 1
          continue
        }
        store.state.accounts = store.state.accounts.filter((account) => account !== exists)
      }
      const id = randomId("kbot")
      store.state.accounts.push({
        id,
        name: creds.nickname || `KBot ${creds.userId.slice(0, 8) || creds.utdId.slice(0, 6)}`,
        enabled: true,
        credsEnc: seal(JSON.stringify(creds), aad(id), key),
        meta: { userId: creds.userId, utdId: creds.utdId },
        status: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      imported += 1
    }
    if (
      store.state.extra.selectedId &&
      !store.state.accounts.some((account) => account.id === store.state.extra.selectedId)
    ) {
      store.state.extra.selectedId = ""
    }
    store.touch()
    return { imported, skipped, removed, mode }
  }

  let lastAutoRefresh = 0
  async function maintain(): Promise<void> {
    const minutes = Number(store.state.settings.autoRefreshMinutes)
    if (!Number.isFinite(minutes) || minutes <= 0) return
    if (Date.now() - lastAutoRefresh < minutes * 60_000) return
    lastAutoRefresh = Date.now()
    for (const account of store.state.accounts) {
      if (!account.enabled) continue
      await refreshAccountData(account).catch(() => undefined)
    }
  }
  const timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  const service: ParallelService = {
    slug: "kbot",
    prefix: PREFIX,
    displayName: "夸克 KBot",
    system() {
      return {
        slug: "kbot",
        prefix: PREFIX,
        displayName: "夸克 KBot",
        accounts: store.state.accounts.length,
        models: allModelViews().filter((model) => model.available).length,
        supportsCheckin: false,
        supportsLocalImport: true,
      }
    },
    settings: () => store.state.settings,
    saveSettings(patch) {
      if (typeof patch.userDataDir === "string") store.state.settings.userDataDir = patch.userDataDir.trim()
      if (typeof patch.autoRefreshMinutes === "number" && Number.isFinite(patch.autoRefreshMinutes)) {
        store.state.settings.autoRefreshMinutes = Math.min(1440, Math.max(0, Math.floor(patch.autoRefreshMinutes)))
      }
      if (typeof patch.requestTimeoutSeconds === "number" && Number.isFinite(patch.requestTimeoutSeconds)) {
        store.state.settings.requestTimeoutSeconds = Math.min(
          600,
          Math.max(30, Math.floor(patch.requestTimeoutSeconds)),
        )
      }
      store.touch()
      return store.state.settings
    },
    accounts: () => store.state.accounts.map(publicAccount),
    selectedAccountId: () => effectiveSelectedId(),
    selectAccount: (id) => selectAccount(id),
    async importAccount(body) {
      const creds = normalizeCreds(body)
      if (!creds.kpsWg || !creds.signWg || !creds.utdId) {
        throw fail("请提供完整的夸克 KBot 凭据（kps_wg / sign_wg / utdId 必填）", 400)
      }
      const existing = store.state.accounts.find(
        (account) => creds.userId !== "" && account.meta?.userId === creds.userId,
      )
      const account = saveAccount(creds, String(body.name ?? ""), existing)
      await refreshAccountData(account).catch(() => undefined)
      return publicAccount(account)
    },
    async importLocal(body) {
      const configured =
        typeof store.state.settings.userDataDir === "string" ? store.state.settings.userDataDir.trim() : ""
      const userDataDir =
        typeof body.userDataDir === "string" && body.userDataDir.trim() !== ""
          ? body.userDataDir.trim()
          : configured !== ""
            ? configured
            : localQuarkUserData()
      let raw: Partial<KbotCreds>
      try {
        raw = readLocalQuarkAccount(userDataDir)
      } catch (error) {
        raw = {}
        if (!/签名|缺少|kps_wg|sign_wg/.test(errorMessage(error)) && !existsSync(userDataDir)) throw error
      }
      let creds: KbotCreds = {
        nickname: String(raw.nickname ?? ""),
        userId: String(raw.userId ?? ""),
        utdId: String(raw.utdId ?? ""),
        kpsWg: String(raw.kpsWg ?? ""),
        signWg: String(raw.signWg ?? ""),
        vcode: String(raw.vcode ?? ""),
        ...(raw.serviceTicket ? { serviceTicket: raw.serviceTicket } : {}),
        ...(raw.uidWsg ? { uidWsg: raw.uidWsg } : {}),
        userDataDir,
      }
      if (!creds.kpsWg || !creds.signWg || !creds.vcode) creds = await harvestQuarkKernel(userDataDir)
      const existing = store.state.accounts.find(
        (account) =>
          (creds.userId !== "" && account.meta?.userId === creds.userId) ||
          (creds.userId === "" && account.meta?.utdId === creds.utdId),
      )
      const account = saveAccount(creds, String(body.name ?? ""), existing)
      await refreshAccountData(account).catch(() => undefined)
      return publicAccount(account)
    },
    updateAccount(id, patch) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      if (patch.name !== undefined) account.name = patch.name
      if (patch.enabled !== undefined) {
        account.enabled = patch.enabled
        if (!account.enabled && store.state.extra.selectedId === id) store.state.extra.selectedId = ""
      }
      account.updatedAt = Date.now()
      store.touch()
      return publicAccount(account)
    },
    removeAccount(id) {
      store.state.accounts = store.state.accounts.filter((account) => account.id !== id)
      if (store.state.extra.selectedId === id) store.state.extra.selectedId = ""
      store.touch()
    },
    async refreshAccount(id) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      return refreshAccountData(account)
    },
    async testAccount(id) {
      const account = store.account(id)
      if (!account) throw fail("账号不存在", 404)
      const model = getCatalog()[0]
      if (!model) throw fail("请先刷新模型目录", 400)
      const started = Date.now()
      let text = ""
      await runChat(
        accountCreds(account),
        model.rawId,
        [{ role: "user", content: "Reply OK only." }],
        (delta) => (text += delta),
        AbortSignal.timeout(60_000),
      )
      if (!text.trim()) throw fail("KBot 未返回有效文本", 502)
      return { ok: true, model: `${PREFIX}/${model.rawId}`, latencyMs: Date.now() - started, reply: text.slice(0, 80) }
    },
    async modelsPayload() {
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    async refreshModels() {
      const models = await listModels(accountCreds(pickAccount()))
      setCatalog(models)
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    async setModelHidden(slug, hidden) {
      const full = slug.includes("/") ? slug : `${PREFIX}/${slug}`
      store.setHidden(full, hidden)
      return { models: allModelViews(), hidden: store.state.hidden }
    },
    exportBundle: () => exportBundle(),
    importBundle: (raw, mode) => importBundle(raw, mode),
    listModelsOpenAi() {
      return allModelViews()
        .filter((model) => model.available)
        .map((model) => ({
          id: model.id,
          object: "model",
          created: 0,
          owned_by: "quark-kbot",
          name: model.name,
          context_window: Math.max(model.contextWindow, 1_000_000),
          max_tokens: 0,
          input: ["text"],
          available: model.available,
        }))
    },
  }

  return {
    slug: "kbot",
    prefix: PREFIX,
    displayName: "夸克 KBot",
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => exportBundle(),
    importBundle: (raw, mode) => importBundle(raw, mode),
    async stop() {
      clearInterval(timer)
      await store.flush()
    },
  }
}
