/** `/v1/*` 透明反代控制器（HTTP 边界）：SSE 流式回写，鉴权交给 callerGate。 */
import { createHash, timingSafeEqual } from "node:crypto"
import { Readable } from "node:stream"

import { READONLY_V1_PATHS } from "../../core/upstream.ts"
import { sendAdminJson } from "../../http/security.ts"
import { compactOpenAiBody } from "../parallel-kit/compaction.ts"
import { createUpstreamKeyReader } from "./gateway-key.service.ts"
import { createGatewayTargetResolver } from "./gateway.service.ts"

const INVALID_KEY_BODY = {
  error: { message: "Invalid API key provided.", type: "invalid_request_error", code: "invalid_api_key" },
}

/** 恒定时间比较两串（长度不同直接 false，不泄露长度以外的信息）。 */
function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest()
  const right = createHash("sha256").update(b, "utf8").digest()
  return timingSafeEqual(left, right)
}

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

export function createGatewayController({
  host,
  callerGate,
  logger,
  upstreamTimeoutMs,
  astudio2,
  lingxi,
  kuku,
  dumate,
  extraChannels = [],
}: any) {
  const resolveGatewayTarget = createGatewayTargetResolver({ host })
  /**
   * 网关 Key 的本地校验。
   *
   * 反代路径上鉴权本来由上游网关（8326）完成；但 astudio2 平行渠道**不经过**上游，
   * 所以那部分请求必须在 8080 本地把 Bearer Key 核一遍，否则等于自带一条无鉴权入口。
   * 用的是同一把网关 Key（`DSH_OPENAI_GATEWAY_API_KEY` 优先，其次
   * `<home>/openai-gateway/api-key`），判定口径与插件网关 `authorized()` 一致。
   */
  const readGatewayKey = createUpstreamKeyReader({ home: host.home })
  async function locallyAuthorized(request: any): Promise<boolean> {
    const header = String(request.headers?.authorization ?? "")
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (!match) return false
    const key = await readGatewayKey()
    if (!key) return false
    return safeEqual(match[1].trim(), key)
  }

  /**
   * 平行渠道统一历史压缩（参考 phanthywork）：
   * phanthywork 已在自身 buildAnthropicBody 内按 Anthropic 协议压缩（保留 cache_control 与
   * 工具配对），这里跳过避免二次折叠；其它渠道的入站都是 OpenAI Chat 格式，在此按模型目录的
   * context_window 压缩，避免长会话超出上下文被上游拒收。
   */
  function compactChannelBody(channel: any, body: any): void {
    if (!channel || channel.compactsHistory === true) return
    if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) return
    const catalog =
      typeof channel.listModels === "function"
        ? (() => {
            try {
              return channel.listModels()
            } catch {
              return []
            }
          })()
        : []
    const compression = compactOpenAiBody(body, {
      model: body.model,
      catalog,
      maxOutputTokens: body.max_tokens ?? body.max_completion_tokens,
    })
    if (compression.compacted) {
      const name = channel.slug ?? channel.prefix ?? String(body.model).split("/")[0]
      console.error(
        `[parallel] compacted conversation: channel=${name} removed=${compression.removed} ` +
          `tokens=${compression.estimatedBefore}->${compression.estimatedAfter} model=${body.model}`,
      )
    }
  }

  /** `/v1/models` 统一出口：先过调用方白名单，再发。 */
  function sendModelList(response: any, payload: any, entry: any) {
    if (callerGate && entry) {
      callerGate.sendJson(response, 200, callerGate.filterModels(payload, entry))
    } else if (callerGate) {
      callerGate.sendJson(response, 200, payload)
    } else {
      sendAdminJson(response, 200, payload)
    }
  }

  async function proxyToGateway(request: any, response: any, url: any) {
    const startedAt = Date.now()
    const headers = new Headers()
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue
      if (Array.isArray(value)) for (const item of value) headers.append(key, item)
      else headers.set(key, value as string)
    }

    const method = request.method ?? "GET"
    const hasBody = method !== "GET" && method !== "HEAD"

    let gateEntry: any = null
    let gateModel
    let gateBody
    if (callerGate) {
      const verdict = await callerGate.inspect(request, url, method)
      if (!verdict.ok) {
        callerGate.sendJson(response, verdict.status ?? 403, { error: verdict.error })
        return
      }
      if (!verdict.disabled) {
        gateEntry = verdict.entry ?? null
        gateModel = verdict.model
        gateBody = verdict.body
        const upstreamKey = await callerGate.upstreamKey()
        if (upstreamKey) headers.set("authorization", `Bearer ${upstreamKey}`)
        if (gateEntry?.id) headers.set("x-caller-id", String(gateEntry.id))
      }
    }

    // astudio2 平行渠道：model 以 astudio2/ 开头时由本模块处理，不再反代本机插件网关。
    // 鉴权已完成（callerGate.inspect），这里只做请求体解析与分流。
    /** 已读进内存的请求体：分流未命中时必须复用它转发，不能再把已消费的流交给 fetch。 */
    let bufferedBody: Buffer | undefined
    if ((astudio2 || lingxi || kuku || dumate || extraChannels.length > 0) && url.pathname === "/v1/chat/completions") {
      let bodyBuf = gateBody
      if (bodyBuf === undefined && hasBody) {
        const chunks: any[] = []
        for await (const chunk of request) chunks.push(chunk)
        bodyBuf = Buffer.concat(chunks)
        bufferedBody = bodyBuf
      }
      if (Buffer.isBuffer(bodyBuf) && bodyBuf.length > 0) {
        let parsed: any = null
        try {
          parsed = JSON.parse(bodyBuf.toString("utf8"))
        } catch {
          /* 交给下游按原样处理 */
        }
        if (parsed && typeof parsed.model === "string" && parsed.model.startsWith("astudio2/")) {
          // 这条分支不经过上游网关，key 校验只能在这里做；
          // callerGate 未启用（`inspect` 返回 disabled）时由本地校验兜底。
          if (!gateEntry && !(await locallyAuthorized(request))) {
            sendAdminJson(response, 401, INVALID_KEY_BODY)
            return
          }
          compactChannelBody(astudio2, parsed)
          await astudio2.handleChat({
            res: response,
            body: parsed,
            caller: gateEntry,
            signal: request.aborted ? AbortSignal.abort() : undefined,
          })
          return
        }
        if (lingxi && parsed && typeof parsed.model === "string" && parsed.model.startsWith("lingxi/")) {
          // 与 astudio2 同理：不走上游网关，Bearer Key 只能在这里核。
          if (!gateEntry && !(await locallyAuthorized(request))) {
            sendAdminJson(response, 401, INVALID_KEY_BODY)
            return
          }
          compactChannelBody(lingxi, parsed)
          await lingxi.handleChat(response, parsed, parsed.model, request.aborted ? AbortSignal.abort() : undefined)
          return
        }
        if (kuku && parsed && typeof parsed.model === "string" && parsed.model.startsWith("kuku/")) {
          // 与 astudio2 同理：不走上游网关，Bearer Key 只能在这里核。
          if (!gateEntry && !(await locallyAuthorized(request))) {
            sendAdminJson(response, 401, INVALID_KEY_BODY)
            return
          }
          compactChannelBody(kuku, parsed)
          await kuku.handleChat(response, parsed, parsed.model, request.aborted ? AbortSignal.abort() : undefined)
          return
        }
        if (dumate && parsed && typeof parsed.model === "string" && parsed.model.startsWith("dumate/")) {
          // 与 astudio2 同理：不走上游网关，Bearer Key 只能在这里核。
          if (!gateEntry && !(await locallyAuthorized(request))) {
            sendAdminJson(response, 401, INVALID_KEY_BODY)
            return
          }
          compactChannelBody(dumate, parsed)
          await dumate.handleChat(response, parsed, parsed.model, request.aborted ? AbortSignal.abort() : undefined)
          return
        }
        for (const channel of extraChannels) {
          if (!parsed || typeof parsed.model !== "string" || !parsed.model.startsWith(`${channel.prefix}/`)) continue
          // 同样不走上游网关：Bearer Key 只能在这里核。
          if (!gateEntry && !(await locallyAuthorized(request))) {
            sendAdminJson(response, 401, INVALID_KEY_BODY)
            return
          }
          compactChannelBody(channel, parsed)
          await channel.handleChat(response, parsed, parsed.model, request.aborted ? AbortSignal.abort() : undefined)
          return
        }
      }
    }

    // /v1/models 归本站点自己应答：astudio2 渠道的模型列表只依赖 8080 自身，
    // 不能因为 8326 没起来就整份列表都 502。
    const isModelList = url.pathname === "/v1/models" && method === "GET"

    let upstream: any = null
    let fetchError: unknown = null
    let target: any = null
    try {
      target = await resolveGatewayTarget()
      upstream = await fetch(`http://${target.host}:${target.port}${url.pathname}${url.search}`, {
        method,
        headers,
        body: bufferedBody ?? gateBody ?? (hasBody ? request : undefined),
        ...(hasBody ? { duplex: "half" } : {}),
        signal: AbortSignal.timeout(upstreamTimeoutMs ?? 600_000),
      } as any)
    } catch (error) {
      fetchError = error
      logger?.warn?.(`[proxy] 网关不可达（${target?.host}:${target?.port}）：${String(error)}`)
    }

    if (isModelList) {
      // `/v1/models` 是本端口自己的模型视图：astudio2 那部分只依赖 8080 自身，
      // 不能因为 8326 没起来就整份列表 502。
      const own = [
        ...(astudio2 ? astudio2.listModels() : []),
        ...(lingxi ? lingxi.listModels() : []),
        ...(kuku ? kuku.listModels() : []),
        ...(dumate ? dumate.listModels() : []),
        ...extraChannels.flatMap((channel: any) => channel.listModels()),
      ]
      let upstreamData: any[] | null = null
      let upstreamObject: unknown
      if (upstream !== null) {
        if (upstream.ok) {
          try {
            const parsed = await upstream.json()
            if (Array.isArray(parsed?.data)) {
              upstreamData = parsed.data
              upstreamObject = parsed.object
            }
          } catch {
            /* 上游响应不是 JSON：当作没有模型 */
          }
        }
        if (upstreamData === null && upstream.body !== null) {
          // 上游响应没被用作模型列表：显式丢弃，避免连接池里的 socket 悬着。
          try {
            await upstream.body.cancel()
          } catch {
            /* 已消费或已关闭 */
          }
        }
      }
      if (upstreamData !== null) {
        // 上游 200 说明 Bearer Key 已由上游校验过，合并两边模型后直接回。
        sendModelList(response, { object: upstreamObject ?? "list", data: [...upstreamData, ...own] }, gateEntry)
        return
      }
      if (own.length > 0) {
        // 只回本渠道模型时，上游没参与鉴权，必须在 8080 本地校验同一把网关 Key。
        if (!gateEntry && !(await locallyAuthorized(request))) {
          sendAdminJson(response, 401, INVALID_KEY_BODY)
          return
        }
        sendModelList(response, { object: "list", data: own }, gateEntry)
        return
      }
      // 上游报错且本渠道没有模型：沿用原来的透传（状态码与错误体都给客户端）。
    }

    if (upstream === null) {
      const at = target === null ? "本机插件网关" : `${target.host}:${target.port}`
      sendAdminJson(response, 502, {
        error: {
          message: `本机网关不可达（${at}）。请在 /admin 里确认网关已开启。${fetchError === null ? "" : `（${String(fetchError)}）`}`,
          type: "server_error",
          code: "gateway_unreachable",
        },
      })
      return
    }

    const outHeaders: any = {}
    upstream.headers.forEach((value: string, key: string) => {
      if (HOP_BY_HOP.has(key.toLowerCase())) return
      outHeaders[key] = value
    })
    response.writeHead(upstream.status, outHeaders)

    if (upstream.body === null) {
      response.end()
      return
    }
    const stream = Readable.fromWeb(upstream.body)
    response.once("close", () => {
      if (!response.writableEnded) stream.destroy()
    })
    stream.on("error", () => response.destroy())
    const outStream =
      callerGate && !READONLY_V1_PATHS.has(url.pathname)
        ? callerGate.tapStream(stream, {
            status: upstream.status,
            callerId: gateEntry?.id,
            callerName: gateEntry?.name,
            callerGroup: gateEntry?.group,
            model: gateModel,
            path: url.pathname,
            startedAt,
            stream: String(upstream.headers.get("content-type") ?? "").includes("event-stream"),
          })
        : stream
    outStream.pipe(response)
  }

  return { proxyToGateway }
}
