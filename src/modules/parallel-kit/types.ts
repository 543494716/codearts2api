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
  accounts(): Promise<any[]> | any[]
  /** 当前生效的指定账号 id（关闭轮换时：指定账号或第一个启用账号；轮换开启时为空）。 */
  selectedAccountId?(): string
  /** 指定当前账号（并停止轮换），对应参考工程的「设为当前 / 指定账号」。 */
  selectAccount?(id: string): Promise<{ selectedId: string }> | { selectedId: string }
  importAccount(body: any): Promise<any> | any
  importLocal?(body: any): Promise<any> | any
  updateAccount(id: string, patch: { name?: string; enabled?: boolean }): Promise<any> | any
  removeAccount(id: string): Promise<void> | void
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
  handleChat(res: ServerResponse, body: any, model: string, signal?: AbortSignal): Promise<void>
  listModels(): any[]
  exportBundle(): unknown
  importBundle(raw: unknown, mode: ImportMode): unknown
  stop(): Promise<void>
}
