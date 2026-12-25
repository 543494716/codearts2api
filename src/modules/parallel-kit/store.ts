/** 平行渠道共用的单文档状态存储（原子写 + 防抖落盘）。 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { SecretBox } from "./crypto.ts"

export interface StoredAccount {
  id: string
  name: string
  enabled: boolean
  credsEnc: SecretBox
  meta: Record<string, any>
  status: Record<string, any>
  createdAt: number
  updatedAt: number
}

export interface ChannelState {
  version: 1
  settings: Record<string, any>
  accounts: StoredAccount[]
  hidden: string[]
  extra: Record<string, any>
}

export function emptyState(
  initial: { settings?: Record<string, any>; extra?: Record<string, any> } = {},
): ChannelState {
  return {
    version: 1,
    settings: { ...(initial.settings ?? {}) },
    accounts: [],
    hidden: [],
    extra: { ...(initial.extra ?? {}) },
  }
}

export async function writeFileAtomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, content, "utf8")
  await rename(temp, path)
}

/** 串行写盘；`touch()` 只调度一次延迟保存，`flush()` 立刻落盘。 */
export class ChannelStore {
  readonly path: string
  state: ChannelState
  private timer: NodeJS.Timeout | undefined
  private chain: Promise<void> = Promise.resolve()
  private loaded = false

  constructor(
    readonly dataDir: string,
    private readonly initial: { settings?: Record<string, any>; extra?: Record<string, any> } = {},
  ) {
    this.path = join(dataDir, "state.json")
    this.state = emptyState(initial)
  }

  async load(): Promise<ChannelState> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as Partial<ChannelState>
      const base = emptyState(this.initial)
      this.state = {
        version: 1,
        settings: { ...base.settings, ...(raw.settings ?? {}) },
        accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
        hidden: Array.isArray(raw.hidden) ? raw.hidden : [],
        extra: { ...base.extra, ...(raw.extra ?? {}) },
      }
    } catch {
      this.state = emptyState(this.initial)
    }
    this.loaded = true
    await this.flush()
    return this.state
  }

  touch(): void {
    if (!this.loaded || this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, 800)
    this.timer.unref?.()
  }

  async flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const snapshot = `${JSON.stringify(this.state, null, 2)}\n`
    const run = async (): Promise<void> => {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
      await writeFileAtomic(this.path, snapshot)
    }
    this.chain = this.chain.then(run, run)
    await this.chain
  }

  account(id: string): StoredAccount | undefined {
    return this.state.accounts.find((item) => item.id === id)
  }

  setHidden(slug: string, hidden: boolean): void {
    const set = new Set(this.state.hidden)
    if (hidden) set.add(slug)
    else set.delete(slug)
    this.state.hidden = [...set]
    this.touch()
  }
}
