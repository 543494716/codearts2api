/**
 * freecode 会话编排与长文本处理：
 * - 暖项目 / 子对话复用（每账号一个会话管理器，双检锁串行创建）；
 * - 上游 16,000 字符硬限：分片（chunk）/ 截断（truncate）/ 拒绝（reject）；
 * - API 自有云端项目清理（`api-workspace` 或 scratch），存储占用过高时自动清理。
 */
import { FreecodeApiError, type FreecodeSettings } from "./protocol.ts"
import { FREECODE_PROJECT_NAME, type FreecodeClient } from "./upstream.ts"

/** 分片预留的模板开销（字符）：`[Context Part i/n ...]` 与尾注等。 */
export const CHUNK_PROMPT_OVERHEAD = 180
/** 分片间清理/缓冲间隔（毫秒）。 */
export const PROJECT_DELETE_DELAY_MS = 250
/** 清理项目时遇到删除限流的错误码。 */
const PROJECT_DELETE_RATE_LIMIT_CODE = "project_delete_rate_limited"

export class FreecodePromptTooLongError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FreecodePromptTooLongError"
  }
}

function findChunkCut(remaining: string, bodyLimit: number): number {
  const floor = Math.max(1, Math.floor(bodyLimit / 2))
  for (const separator of ["\n\n", "\n", " "]) {
    const index = remaining.lastIndexOf(separator, bodyLimit)
    if (index >= floor && index + separator.length <= bodyLimit) return index + separator.length
  }
  return bodyLimit
}

/**
 * 按字符上限把提示词切成分片（不包含分片模板）。
 * 切点尽量落在段落/换行/空格，且必须在后半段（`bodyLimit / 2` 之后），否则硬切。
 */
export function splitPromptText(text: string, maxPromptChars: number): string[] {
  const bodyLimit = Math.max(200, Math.floor(maxPromptChars) - CHUNK_PROMPT_OVERHEAD)
  if (text.length <= bodyLimit) return [text]
  const chunks: string[] = []
  let offset = 0
  while (offset < text.length) {
    const remaining = text.slice(offset)
    if (remaining.length <= bodyLimit) {
      chunks.push(remaining)
      break
    }
    const cut = findChunkCut(remaining, bodyLimit)
    chunks.push(remaining.slice(0, cut))
    offset += cut
  }
  return chunks
}

export function wrapContextChunk(part: string, index: number, total: number): string {
  return (
    `[Context Part ${index}/${total} - store verbatim for the final part. Do NOT answer or call any tools yet. ` +
    `Reply ONLY "ACK".]\n${part}\n[End Context Part ${index}/${total}]`
  )
}

export function wrapFinalChunk(part: string, index: number, total: number): string {
  if (total <= 1) return part
  return `[Final Part ${index}/${total} - combine with Context Parts 1..${index - 1} above and respond normally to the latest request.]\n${part}`
}

/**
 * 把提示词整理成待提交的分片（每片保证不超过 maxPromptChars）。
 * 超过 maxPromptChunks 时抛出 `FreecodePromptTooLongError`。
 */
export function buildPromptChunks(text: string, maxPromptChars: number, maxPromptChunks: number): string[] {
  if (text.length <= maxPromptChars) return [text]
  const parts = splitPromptText(text, maxPromptChars)
  if (parts.length === 1) return [parts[0]!]
  if (parts.length > maxPromptChunks) {
    throw new FreecodePromptTooLongError(
      `提示词过长：需要拆成 ${parts.length} 个分片，超过上限 ${maxPromptChunks}；请缩减对话历史或调大分片上限`,
    )
  }
  return parts.map((part, index) =>
    index === parts.length - 1
      ? wrapFinalChunk(part, index + 1, parts.length)
      : wrapContextChunk(part, index + 1, parts.length),
  )
}

export const TRUNCATE_MARKER = "\n...[middle context omitted to fit upstream 16,000-character limit]...\n"

/** 截断长提示词：保留头 55% 与尾 45%，中间插入省略标记。 */
export function truncatePromptText(text: string, maxPromptChars: number): string {
  if (text.length <= maxPromptChars) return text
  const budget = maxPromptChars - TRUNCATE_MARKER.length
  if (budget <= 2) return text.slice(0, Math.max(0, maxPromptChars))
  const headLength = Math.floor(budget * 0.55)
  const tailLength = budget - headLength
  return `${text.slice(0, headLength)}${TRUNCATE_MARKER}${text.slice(text.length - tailLength)}`
}

export interface FreecodeConversationTarget {
  projectId: string
  chatId: string
  reusedProject: boolean
  reusedChat: boolean
}

export interface FreecodeConversationManagerOptions {
  client(): FreecodeClient
  settings(): FreecodeSettings
  logger?: { warn?(message: string): void; info?(message: string): void }
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 每个账号一个：暖项目 / 暖子对话复用、项目清理与存储自动清理。 */
export class FreecodeConversationManager {
  private projectId = ""
  private chatId = ""
  private lock: Promise<void> = Promise.resolve()
  private readonly sleep: (ms: number) => Promise<void>

  constructor(private readonly options: FreecodeConversationManagerOptions) {
    this.sleep = options.sleep ?? defaultSleep
  }

  /** 清除暖项目与子对话（项目不存在或账号切换时）。 */
  invalidate(): void {
    this.projectId = ""
    this.chatId = ""
  }

  /** 仅重置子对话，保留暖项目（上游忙碌重试时使用）。 */
  resetChat(): void {
    this.chatId = ""
  }

  get warmProjectId(): string {
    return this.projectId
  }

  get warmChatId(): string {
    return this.chatId
  }

  /** 双检锁：同一时间只允许一个创建流程，其余等待后复用结果。 */
  async ensure(): Promise<FreecodeConversationTarget> {
    const run = this.lock.then(() => this.ensureUnlocked())
    this.lock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async createProjectWithSelfHeal(client: FreecodeClient, scratch: boolean): Promise<string> {
    try {
      return await client.createProject({ scratch })
    } catch (error) {
      if (
        error instanceof FreecodeApiError &&
        (error.info.code === "UNSAVED_ACCOUNT_STORAGE" ||
          error.info.code === "OWNER_PROJECT_LIMIT" ||
          error.info.code === "DAILY_PROJECT_LIMIT" ||
          error.info.code === "IP_PROJECT_LIMIT")
      ) {
        this.options.logger?.warn?.(`[freecode] 项目数量/存储受限（${error.info.code}），清理 API 自有项目后重试`)
        await this.cleanupProjects("", true)
        return await client.createProject({ scratch })
      }
      throw error
    }
  }

  private async createChatSafe(client: FreecodeClient, projectId: string): Promise<string> {
    try {
      return await client.createChat(projectId)
    } catch (error) {
      if (error instanceof FreecodeApiError && error.info.recreateProject) throw error
      // 参考实现：子对话创建不支持时退回项目主对话（用 projectId 作为哨兵）。
      this.options.logger?.warn?.(
        `[freecode] 创建子对话失败，回退项目主对话：${error instanceof Error ? error.message : String(error)}`,
      )
      return projectId
    }
  }

  private async ensureUnlocked(): Promise<FreecodeConversationTarget> {
    const settings = this.options.settings()
    const client = this.options.client()
    let reusedProject = this.projectId !== ""
    if (!reusedProject) {
      this.projectId = await this.createProjectWithSelfHeal(client, settings.useScratchProject)
      reusedProject = false
      this.chatId = ""
    }
    let reusedChat = this.chatId !== ""
    const prepareChat = async (): Promise<string> => {
      try {
        return await this.createChatSafe(client, this.projectId)
      } catch (error) {
        if (error instanceof FreecodeApiError && error.info.recreateProject) {
          this.projectId = await this.createProjectWithSelfHeal(client, settings.useScratchProject)
          this.chatId = ""
          reusedProject = false
          try {
            return await this.createChatSafe(client, this.projectId)
          } catch {
            return this.projectId
          }
        }
        throw error
      }
    }
    if (settings.resetChatPerRequest) {
      // 每请求一个全新子对话：不复用旧 chat。
      this.chatId = await prepareChat()
      reusedChat = false
    } else if (!reusedChat) {
      this.chatId = await prepareChat()
      reusedChat = false
    }
    return { projectId: this.projectId, chatId: this.chatId, reusedProject, reusedChat }
  }

  /** 清理 API 自有云端项目（`api-workspace` 或 scratch），默认跳过暖项目。 */
  async cleanupProjects(keepProjectId?: string, includeWarm = false): Promise<number> {
    const client = this.options.client()
    const projects = await client.listProjects()
    let deleted = 0
    const keep = new Set<string>()
    if (keepProjectId !== undefined && keepProjectId !== "") keep.add(keepProjectId)
    if (!includeWarm && this.projectId !== "") keep.add(this.projectId)
    for (const project of projects) {
      if (!project.scratch && project.name !== FREECODE_PROJECT_NAME) continue
      if (keep.has(project.id)) continue
      try {
        await client.deleteProject(project.id)
        deleted += 1
      } catch (error) {
        const code = error instanceof FreecodeApiError ? error.info.code.toLowerCase() : ""
        if (code === PROJECT_DELETE_RATE_LIMIT_CODE) break
        this.options.logger?.warn?.(
          `[freecode] 清理云端项目失败（${project.id}）：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      await this.sleep(PROJECT_DELETE_DELAY_MS)
    }
    return deleted
  }

  /** 存储占用达到阈值时自动清理 API 自有项目。 */
  async maybeAutoCleanStorage(): Promise<number> {
    const settings = this.options.settings()
    const threshold = settings.autoCleanStoragePercent
    if (!Number.isFinite(threshold) || threshold <= 0) return 0
    const storage = await this.options.client().getStorage()
    if (!(storage.fill * 100 >= threshold)) return 0
    return this.cleanupProjects()
  }
}
