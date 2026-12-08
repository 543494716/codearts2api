/**
 * Jet Hub RPC 封装（协议不变）：
 * 以 `{ method, payload }` 信封 POST `/api/jet-hub`，响应 `{ type, rpcId, result }`，
 * `result = { ok:true, value }` 或 `{ ok:false, error }`。ok 为假时抛带 code 的 Error。
 */
export async function rpcCall(method: string, payload?: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch("/api/jet-hub", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: globalThis.crypto?.randomUUID?.() ?? String(Date.now()),
      method: "jet-hub",
      payload: { method, payload },
    }),
    signal,
  })
  if (!response.ok) throw new Error(`管理接口返回 HTTP ${response.status}`)
  const body: any = await response.json()
  const result = body?.result
  if (result?.ok === true) return result.value
  if (result?.ok === false) {
    const error: any = new Error(result.error?.message ?? "Jet Hub 请求失败")
    error.code = result.error?.code
    throw error
  }
  throw new Error("管理接口返回了无法识别的响应")
}

let proxyGatewayPromise: Promise<boolean> | null = null
function proxyGatewayEnabled(): Promise<boolean> {
  if (proxyGatewayPromise === null) {
    proxyGatewayPromise = fetch("/healthz", { headers: { accept: "application/json" } })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: any) => data?.proxyGateway === true)
      .catch(() => false)
  }
  return proxyGatewayPromise
}

import { recordAccountOrder, recordCreditsResult } from "./credits-stale"

/**
 * 包一层：网关开启且上游未给 publicUrl 时，补成对外可用的 `/v1` 地址；同步记录积分失败回退标记。
 *
 * ⚠️ 补地址时必须优先用**插件网关的真实监听端口**（`address.port`），
 * 不能用 `window.location.origin`：管理界面跑在 `PORT`（默认 8080）上，
 * 而插件网关默认监听 8326 —— 直接拼 origin 会让弹窗显示
 * `http://127.0.0.1:8080/v1`，那个地址上并没有 `/v1`，抄走必然连不上。
 *
 * 远端地址（`publicUrl`）的取值顺序：
 *   1. 上游已给 publicUrl → 原样用（用户显式配置过反代/域名）；
 *   2. 反向代理模式（PROXY_GATEWAY=1）→ 仍用 origin，因为此时本站点**确实**
 *      把 `/v1/*` 反代到了插件网关（见 server.ts 的 gateway controller）；
 *   3. 否则 → 用 `address.host:address.port`，那才是网关真正在听的地方。
 */
export async function hostRpcCall(method: string, payload?: unknown, signal?: AbortSignal): Promise<any> {
  const value: any = await rpcCall(method, payload, signal)
  const provider =
    payload !== null && typeof payload === "object" && typeof (payload as any).provider === "string"
      ? (payload as any).provider
      : ""
  if (provider && method === "account.list" && Array.isArray(value?.accounts)) {
    recordAccountOrder(provider, value.accounts)
  } else if (provider && method === "credits.balances" && Array.isArray(value?.accounts)) {
    recordCreditsResult(provider, value.accounts)
  }
  if (
    method === "gateway.getEnabled" &&
    value !== null &&
    typeof value === "object" &&
    !(typeof value.publicUrl === "string" && value.publicUrl.trim() !== "")
  ) {
    if (await proxyGatewayEnabled()) return { ...value, publicUrl: `${window.location.origin}/v1` }
    const port = value?.address?.port
    if (typeof port === "number" && Number.isFinite(port) && port > 0) {
      const rawHost = typeof value.address.host === "string" ? value.address.host.trim() : ""
      // 0.0.0.0 / :: 不是可连接的地址，本机抄走要用回环。
      const wildcard = rawHost === "" || rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]"
      const host = wildcard ? "127.0.0.1" : rawHost
      return { ...value, publicUrl: `http://${host}:${port}/v1` }
    }
    return { ...value, publicUrl: `${window.location.origin}/v1` }
  }
  return value
}
