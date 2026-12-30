import type { Router } from "express"
import type { ServerResponse } from "node:http"

export type ImportMode = "merge" | "replace"

/** 各渠道提供给 `createChannelRouter` 的能力集合。 */
export interface ParallelService {
  slug: string
  prefix: string
  displayName: string
  system?(): Promise<any> | any
  settings(): any
  saveSettings(patch: any): any
  /** 测试代理连通性（仅支持代理设置的渠道实现）。 */
  testProxy?(body: any): Promise<any> | any
  /** 测试上游/桥接连接（Agent2API 等外接服务渠道实现）。 */
  testConnection?(body: any): Promise<any> | any
  accounts(): Promise<any[]> | any[]
  /** 当前生效的指定账号 id（关闭轮换时：指定账号或第一个启用账号；轮换开启时为空）。 */
  selectedAccountId?(): string
  /** 指定当前账号（并停止轮换），对应参考工程的「设为当前 / 指定账号」。 */
  selectAccount?(id: string): Promise<{ selectedId: string }> | { selectedId: string }
  importAccount(body: any): Promise<any> | any
  importLocal?(body: any): Promise<any> | any
  updateAccount(
    id: string,
    patch: { name?: string; enabled?: boolean; clearRestriction?: boolean; cookie?: string },
  ): Promise<any> | any
  removeAccount(id: string): Promise<void> | void
  /** 清空「触发账号受限的请求」黑名单（仅实现该能力的渠道提供）。 */
  clearRequestBlocklist?(): Promise<any> | any
  /** 清空会话-账号绑定表（仅实现强制会话绑定的渠道提供）。 */
  clearSessionBindings?(): Promise<any> | any
  refreshAccount(id: string): Promise<any>
  testAccount(id: string): Promise<any>
  checkinAccount?(id: string): Promise<any>
  checkinAll?(): Promise<any>
  modelsPayload(): Promise<{ models: any[]; hidden: string[] }>
  refreshModels(): Promise<{ models: any[]; hidden: string[] }>
  setModelHidden(slug: string, hidden: boolean): Promise<{ models: any[]; hidden: string[] }>
  loginStart?(body: any): Promise<any> | any
  loginPoll?(): Promise<any> | any
  loginChoice?(body: any): Promise<any> | any
  loginCancel?(): any
  /** 为指定账号（或 `id="new"` 新建）拉起浏览器网页登录并自动抓取 Cookie（如 Meoo 补充/更新 Cookie）。 */
  cookieLoginStart?(id: string, body?: any): Promise<any> | any
  cookieLoginPoll?(id: string): Promise<any> | any
  cookieLoginCancel?(id: string): Promise<any> | any
  /** 发送短信验证码（多方式登录渠道实现；返回 pendingId 供 verify 复用会话快照）。 */
  loginSmsSend?(body: any): Promise<any> | any
  /** 校验短信验证码并完成登录。 */
  loginSmsVerify?(body: any): Promise<any> | any
  exportBundle(): unknown
  importBundle(raw: unknown, mode: ImportMode): unknown
  listModelsOpenAi(): any[]
}

/** 平行渠道对外契约：网关分流与备份旁路只依赖这几项。 */
export interface ParallelChannel {
  slug: string
  prefix: string
  displayName: string
  router: Router
  /** `headers` 为原始请求头（可选，供渠道做会话粘滞等判定）。 */
  handleChat(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    headers?: Record<string, any>,
  ): Promise<void>
  /** Anthropic Messages API 入口（/v1/messages，仅支持该协议的渠道实现）。 */
  handleMessages?(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    headers?: Record<string, any>,
  ): Promise<void>
  /** Anthropic /v1/messages/count_tokens 入口（仅支持该协议的渠道实现）。 */
  handleTokenCount?(body: any, model?: string): { input_tokens: number } | Promise<{ input_tokens: number }>
  /** OpenAI Responses API 入口（/v1/responses，仅支持该协议的渠道实现）。 */
  handleResponses?(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    headers?: Record<string, any>,
  ): Promise<void>
  /** 模型名是否命中本渠道（默认按 `prefix/` 判断，支持别名的渠道可实现）。 */
  matchesModel?(model: string): boolean
  /** 渠道是否已自行压缩对话历史（true 时网关跳过通用 OpenAI 层压缩）。 */
  compactsHistory?: boolean
  listModels(): any[]
  exportBundle(): unknown
  importBundle(raw: unknown, mode: ImportMode): unknown
  stop(): Promise<void>
}
