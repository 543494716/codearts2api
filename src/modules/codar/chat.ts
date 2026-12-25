/**
 * Codar 对话：上游即 OpenAI 兼容接口（/v1/chat/completions），
 * 请求去掉 `codar/` 前缀后原样转发，响应经 relayOpenAiResponse
 * 透传（SSE 字节流原样、JSON 改写 model 名），与 refs/codar2api 的
 * passthrough 中继行为一致。
 */
import type { ServerResponse } from "node:http"

import { fetchWithTimeout, relayOpenAiResponse } from "../parallel-kit/http.ts"
import { API_BASE, CODAR_PREFIX, DEFAULT_UA, type CodarCreds } from "./protocol.ts"

export const CODAR_CHAT_PATH = "/v1/chat/completions"

export function matchesCodarModel(model: string): boolean {
  return model === CODAR_PREFIX || model.startsWith(`${CODAR_PREFIX}/`)
}

export function rawModel(model: string): string {
  return matchesCodarModel(model) ? model.slice(CODAR_PREFIX.length + 1) : model
}

export interface CodarChatOptions {
  creds: CodarCreds
  signal?: AbortSignal
  userAgent?: string
  /** 上游返回 401（令牌失效）时回调，供渠道层标记会话失效。 */
  onLoginRequired?: (reason: string) => void
}

/** 把 OpenAI 对话请求转发给 Codar 上游并把响应回传给客户端。 */
export async function handleCodarChat(
  res: ServerResponse,
  body: Record<string, any>,
  model: string,
  options: CodarChatOptions,
): Promise<void> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "*/*",
    "accept-encoding": "identity",
    authorization: `Bearer ${options.creds.token}`,
    "user-agent": options.userAgent ?? DEFAULT_UA,
  }
  const payload: Record<string, any> = { ...body, model: rawModel(model) }
  const upstream = await fetchWithTimeout(
    `${API_BASE}${CODAR_CHAT_PATH}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: options.signal,
      redirect: "error",
    },
    5 * 60_000,
  )
  await relayOpenAiResponse(res, upstream, model)
  if (upstream.status === 401) options.onLoginRequired?.("令牌被上游拒绝")
}
