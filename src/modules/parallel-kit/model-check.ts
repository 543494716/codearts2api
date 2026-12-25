/**
 * 平行渠道共用的「每日模型名校验」。
 *
 * 每天首次对话时刷新一次上游模型目录并记住当日已校验；请求的模型名必须与目录里的
 * 上游模型名一致（不区分大小写），否则直接回 400，避免上游以含义不明的错误拒收，
 * 或渠道悄悄回退到默认模型。目录为空（从没拉到过）时不做判断，避免把账号/网络
 * 问题误报成模型名错误。
 */
import type { ServerResponse } from "node:http"

import { errorMessage, writeJson } from "./http.ts"

/** 目录拉取失败后的最短重试间隔（毫秒）。 */
export const MODEL_CHECK_RETRY_MS = 60_000
/** 模型名不匹配时，错误信息里最多列出的可用模型数。 */
export const MODEL_HINT_LIMIT = 8

/** 自然日键（YYYY-MM-DD，跟随 TZ 环境变量 / 本机时区）。 */
export function modelCheckDay(time = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: process.env["TZ"] ?? undefined }).format(new Date(time))
}

/**
 * 比对请求模型（已剥离渠道前缀）与目录：一致或目录为空时返回空串；
 * 对不上时返回可读报错（含近似模型名建议与可用列表）。
 * 典型错误是客户端把 `-1214` 这类型号后缀写丢了。
 */
export function modelMismatchMessage(requested: string, names: readonly string[]): string {
  if (names.length === 0) return ""
  const slug = requested.trim()
  const lower = slug.toLowerCase()
  if (names.some((name) => name.toLowerCase() === lower)) return ""
  const similar = names.filter((name) => {
    const value = name.toLowerCase()
    return value.startsWith(`${lower}-`) || value.startsWith(`${lower}_`) || lower.startsWith(`${value}-`)
  })
  const hint = names.slice(0, MODEL_HINT_LIMIT).join("、")
  const more = names.length > MODEL_HINT_LIMIT ? ` 等 ${names.length} 个` : ""
  const suggest = similar.length > 0 ? `是否想用「${similar.slice(0, 3).join("」「")}」？` : ""
  return (
    `模型名称不匹配：上游没有「${slug}」这个模型，请更新模型名称后重试。` +
    `${suggest}当前可用：${hint}${more}（完整列表见 /v1/models）。`
  )
}

export interface DailyModelCheckOptions {
  /** 把客户端请求的模型名（可能带渠道前缀）转成上游裸模型名。 */
  bare(requested: string): string
  /** 当前上游目录里的全部模型名（裸名，含被隐藏项）。 */
  names(): string[]
  /** 拉取/刷新上游模型目录；不提供表示目录为静态常量，无需每日刷新。 */
  refresh?(): Promise<unknown>
  /** 目录最近一次成功拉取的时间戳（用于跳过当天重复刷新）。 */
  fetchedAt?(): number
  /** 读取已持久化的「最近完成校验的自然日」。 */
  lastCheckDay?(): string | undefined
  /** 持久化「最近完成校验的自然日」。 */
  setCheckDay?(day: string): void
  /** 自定义匹配（默认：与目录名逐字、不区分大小写一致）。 */
  matches?(bare: string, names: readonly string[]): boolean
  /** 刷新失败后的重试退避（毫秒）。 */
  retryMs?: number
}

export interface DailyModelCheck {
  /** 当前目录里的上游模型名（读取失败时返回空数组）。 */
  names(): string[]
  /** 每日首次调用时刷新目录；失败不抛错，留待退避后重试。 */
  ensure(): Promise<void>
  /** 请求模型名与目录不符时返回可读报错，否则空串。 */
  mismatch(requested: string): string
  /** 每日刷新 + 比对；模型名对不上时写 400 并返回 true（调用方应中止对话）。 */
  rejectMismatch(res: ServerResponse | any, requested: string): Promise<boolean>
}

export function createDailyModelCheck(options: DailyModelCheckOptions): DailyModelCheck {
  const retryMs = options.retryMs ?? MODEL_CHECK_RETRY_MS
  let attemptAt = 0
  let inflight: Promise<void> | undefined

  const names = (): string[] => {
    try {
      return options.names()
    } catch {
      return []
    }
  }

  async function ensure(): Promise<void> {
    if (options.refresh === undefined) return
    const today = modelCheckDay()
    // 目录为空时（进程重启后内存缓存丢失、或还没拉到过）不能仅凭「当日已校验」
    // 就跳过，否则当天再也不会刷新；此时走刷新流程（失败由 retryMs 退避）。
    if (names().length > 0) {
      if (options.lastCheckDay?.() === today) return
      if (options.fetchedAt !== undefined && modelCheckDay(options.fetchedAt()) === today) {
        options.setCheckDay?.(today)
        return
      }
    }
    if (inflight !== undefined) return inflight
    if (Date.now() - attemptAt < retryMs) return
    attemptAt = Date.now()
    const task = (async (): Promise<void> => {
      let refreshed = false
      try {
        await options.refresh!()
        refreshed = true
      } catch (error) {
        console.error(`[parallel] 模型目录刷新失败：${errorMessage(error)}`)
      }
      // 只有刷新成功且拿到目录才算完成当天校验；失败留待退避后重试（旧目录仍可参与比对）。
      if (refreshed && names().length > 0) options.setCheckDay?.(today)
    })()
    inflight = task
    try {
      await task
    } finally {
      inflight = undefined
    }
  }

  function mismatch(requested: string): string {
    const list = names()
    if (list.length === 0) return ""
    const slug = options.bare(requested)
    if (options.matches?.(slug, list) === true) return ""
    return modelMismatchMessage(slug, list)
  }

  async function rejectMismatch(res: ServerResponse | any, requested: string): Promise<boolean> {
    await ensure().catch(() => undefined)
    const message = mismatch(requested)
    if (message === "") return false
    writeJson(res, 400, {
      error: { message, type: "invalid_request_error", code: "model_not_found" },
    })
    return true
  }

  return { names, ensure, mismatch, rejectMismatch }
}
