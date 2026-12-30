/** `/v1/*` 透明反代控制器（HTTP 边界）：SSE 流式回写，鉴权交给 callerGate。 */
import { createHash, timingSafeEqual } from "node:crypto"
import { Readable } from "node:stream"

import { READONLY_V1_PATHS } from "../../core/upstream.ts"
import { sendAdminJson } from "../../http/security.ts"
import { applyDefaultReasoningEffort } from "../parallel-kit/effort.ts"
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
    // Anthropic 客户端用 x-api-key 传 Key（/v1/messages）；没有 Bearer 时回退到它。
    const apiKey = !match ? String(request.headers?.["x-api-key"] ?? "").trim() : ""
    const presented = match ? match[1].trim() : apiKey
    if (presented === "") return false
    const key = await readGatewayKey()
    if (!key) return false
    return safeEqual(presented, key)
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
    const isMessages = url.pathname === "/v1/messages"
    const isCountTokens = url.pathname === "/v1/messages/count_tokens"
    const isResponses = url.pathname === "/v1/responses"
    const localChatPath = url.pathname === "/v1/chat/completions" || isMessages || isCountTokens || isResponses
    if ((astudio2 || lingxi || kuku || dumate || extraChannels.length > 0) && localChatPath) {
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
        // 所有平行渠道：agent 未指定思考程度时默认 high，已指定则尊重 agent 设置。
        // Anthropic / Responses 请求的思考强度由各自协议字段决定，不注入默认值。
        if (!isMessages && !isCountTokens && !isResponses && parsed && typeof parsed.model === "string") {
          applyDefaultReasoningEffort(parsed)
        }
        if (parsed && typeof parsed.model === "string" && parsed.model.startsWith("astudio2/")) {
          // 这条分支不经过上游网关，key 校验只能在这里做；
          // callerGate 未启用（`inspect` 返回 disabled）时由本地校验兜底。
          if (!gateEntry && !(await locallyAuthorized(request))) {
            sendAdminJson(response, 401, INVALID_KEY_BODY)
            return
          }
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
          await lingxi.handleChat(response, parsed, parsed.model, request.aborted ? AbortSignal.abort() : undefined)
          return
        }
        if (kuku && parsed && typeof parsed.model === "string" && parsed.model.startsWith("kuku/")) {
          // 与 astudio2 同理：不走上游网关，Bearer Key 只能在这里核。
          if (!gateEntry && !(await locallyAuthorized(request))) {
            sendAdminJson(response, 401, INVALID_KEY_BODY)
            return
          }
          await kuku.handleChat(response, parsed, parsed.model, request.aborted ? AbortSignal.abort() : undefined)
          return
        }
        if (dumate && parsed && typeof parsed.model === "string" && parsed.model.startsWith("dumate/")) {
          // 与 astudio2 同理：不走上游网关，Bearer Key 只能在这里核。
          if (!gateEntry && !(await locallyAuthorized(request))) {
            sendAdminJson(response, 401, INVALID_KEY_BODY)
            return
          }
          await dumate.handleChat(response, parsed, parsed.model, request.aborted ? AbortSignal.abort() : undefined)
          return
        }
        if (isResponses) {
          for (const channel of extraChannels) {
            if (!parsed || typeof parsed.model !== "string" || !parsed.model.startsWith(`${channel.prefix}/`)) continue
            if (typeof channel.handleResponses !== "function") continue
            if (!gateEntry && !(await locallyAuthorized(request))) {
              sendAdminJson(response, 401, INVALID_KEY_BODY)
              return
            }
            await channel.handleResponses(
              response,
              parsed,
              parsed.model,
              request.aborted ? AbortSignal.abort() : undefined,
              request.headers,
            )
            return
          }
        } else if (isMessages || isCountTokens) {
          for (const channel of extraChannels) {
            if (!parsed || typeof parsed.model !== "string" || !parsed.model.startsWith(`${channel.prefix}/`)) continue
            if (isCountTokens) {
              if (typeof channel.handleTokenCount !== "function") continue
              if (!gateEntry && !(await locallyAuthorized(request))) {
                sendAdminJson(response, 401, INVALID_KEY_BODY)
                return
              }
              const counted = await channel.handleTokenCount(parsed, parsed.model)
              sendAdminJson(response, 200, counted)
              return
            }
            if (typeof channel.handleMessages !== "function") continue
            // 同样不走上游网关：Bearer Key / x-api-key 只能在这里核。
            if (!gateEntry && !(await locallyAuthorized(request))) {
              sendAdminJson(response, 401, INVALID_KEY_BODY)
              return
            }
            await channel.handleMessages(
              response,
              parsed,
              parsed.model,
              request.aborted ? AbortSignal.abort() : undefined,
              request.headers,
            )
            return
          }
        } else {
          for (const channel of extraChannels) {
            if (!parsed || typeof parsed.model !== "string" || !parsed.model.startsWith(`${channel.prefix}/`)) continue
            // 同样不走上游网关：Bearer Key 只能在这里核。
            if (!gateEntry && !(await locallyAuthorized(request))) {
              sendAdminJson(response, 401, INVALID_KEY_BODY)
              return
            }
            await channel.handleChat(
              response,
              parsed,
              parsed.model,
              request.aborted ? AbortSignal.abort() : undefined,
              request.headers,
            )
            return
          }
        }
      }
    }

    // /v1/models 归本站点自己应答：astudio2 渠道的模型列表只依赖 8080 自身，
    // 不能因为 8326 没起来就整份列表都 502。
    const isModelList = url.pathname === "/v1/models" && method === "GET"
    const modelDetailID =
      method === "GET" && url.pathname.startsWith("/v1/models/")
        ? decodeURIComponent(url.pathname.slice("/v1/models/".length))
        : ""
    if (modelDetailID !== "") {
      const ownModels = [
        ...(astudio2 ? astudio2.listModels() : []),
        ...(lingxi ? lingxi.listModels() : []),
        ...(kuku ? kuku.listModels() : []),
        ...(dumate ? dumate.listModels() : []),
        ...extraChannels.flatMap((channel: any) => channel.listModels()),
      ]
      const found = ownModels.find((item: any) => item && item.id === modelDetailID)
      if (found !== undefined) {
        if (!gateEntry && !(await locallyAuthorized(request))) {
          sendAdminJson(response, 401, INVALID_KEY_BODY)
          return
        }
        sendModelList(response, { object: "model", ...found }, gateEntry)
        return
      }
    }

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
