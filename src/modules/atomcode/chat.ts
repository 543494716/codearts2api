/**
 * AtomCode 对话转发：OpenAI 兼容网关 + `atomcode-signing-v1` 签名。
 *
 * 关键约束：先把请求体改写为真实模型 id，再 `JSON.stringify` 一次得到唯一
 * body 字符串，签名与发送共用同一字符串 —— 若签名与发送各自序列化，
 * 字段顺序或空格差异会让 `sha256(body)` 与上游校验不一致，表现为静默 403。
 */
import type { ServerResponse } from "node:http"

import { fetchWithTimeout, relayOpenAiResponse } from "../parallel-kit/http.ts"
import type { AtomCodeModel } from "./codingplan.ts"
import {
  ATOMCODE_PREFIX,
  DEFAULT_CLIENT_VERSION,
  GATEWAY_BASE_URL,
  GATEWAY_CHAT_PATH,
  trustedModelBaseURL,
  userAgentOf,
  withBase,
  type AtomCodeCreds,
} from "./protocol.ts"
import { signAtomCodeRequest } from "./sign.ts"

export const ATOMCODE_CHAT_TIMEOUT_MS = 5 * 60_000

export function matchesAtomCodeModel(model: string): boolean {
  return model === ATOMCODE_PREFIX || model.startsWith(`${ATOMCODE_PREFIX}/`)
}

/** 去掉 `atomcode/` 前缀后的对外 key；无前缀原样返回。 */
export function rawModel(model: string): string {
  return matchesAtomCodeModel(model) ? model.slice(ATOMCODE_PREFIX.length + 1) : model
}

export interface AtomCodeChatOptions {
  creds: AtomCodeCreds
  /** 当前模型目录：按 key 命中后还原真实 id 与可信 baseUrl。 */
  models?: AtomCodeModel[]
  clientVersion?: string
  signal?: AbortSignal
  /** 上游返回 401/403（会话失效）时回调，供渠道层进入冷却。 */
  onLoginRequired?: (reason: string) => void
}

/** 在目录中按 key（或真实 id）定位模型；未命中返回 undefined。 */
export function resolveCatalogModel(models: AtomCodeModel[] | undefined, requested: string): AtomCodeModel | undefined {
  if (!Array.isArray(models) || models.length === 0) return undefined
  return models.find((m) => m.key === requested) ?? models.find((m) => m.rawId === requested || m.id === requested)
}

/** 把 OpenAI 对话请求签名后转发给 AtomCode 网关，并流式透传响应。 */
export async function handleAtomCodeChat(
  res: ServerResponse,
  body: Record<string, any>,
  model: string,
  options: AtomCodeChatOptions,
): Promise<void> {
  const requested = rawModel(model)
  const matched = resolveCatalogModel(options.models, requested)
  const upstreamModel = matched?.rawId ?? requested
  const clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION
  const { creds } = options

  // 1) 改写模型名并一次性序列化：签名与发送必须共用这份字节。
  const payload: Record<string, any> = { ...body, model: upstreamModel }
  const bodyString = JSON.stringify(payload)

  // 2) 目标地址：模型行里的 base_url 只信白名单 origin，否则回退默认网关。
  const base = (matched?.baseUrl && trustedModelBaseURL(matched.baseUrl)) || GATEWAY_BASE_URL
  const target = withBase(base, GATEWAY_CHAT_PATH.replace(/^\//, ""))
  const signPath = new URL(target).pathname

  // 3) 5 个 X-AtomCode-* 签名头（PATH 取实际 URL 的 pathname，含 /v1 前缀）。
  const signatureHeaders = signAtomCodeRequest({
    method: "POST",
    path: signPath,
    body: bodyString,
    oauthToken: creds.accessToken,
    userId: creds.uid,
    clientVersion,
  })

  const headers: Record<string, string> = {
    authorization: `Bearer ${creds.accessToken}`,
    "user-agent": userAgentOf(clientVersion),
    "content-type": "application/json",
    accept: "*/*",
    "accept-encoding": "identity",
    "x-atomcode-session-id": creds.sessionId,
    ...signatureHeaders,
  }

  let upstream: Response
  try {
    upstream = await fetchWithTimeout(
      target,
      { method: "POST", headers, body: bodyString, signal: options.signal, redirect: "error" },
      ATOMCODE_CHAT_TIMEOUT_MS,
    )
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError"
    const message = aborted ? `AtomCode 上游超时（${ATOMCODE_CHAT_TIMEOUT_MS / 1000}s）` : "AtomCode 上游网络请求失败"
    res.writeHead(aborted ? 504 : 502, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify({ error: { message, type: aborted ? "timeout_error" : "upstream_error" } }))
    return
  }

  await relayOpenAiResponse(res, upstream, model)
  if (upstream.status === 401 || upstream.status === 403) {
    options.onLoginRequired?.(`上游返回 HTTP ${upstream.status}`)
  }
}
