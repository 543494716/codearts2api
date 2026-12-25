/**
 * 会话注册表：记录上游会话与客户端 session 的对应关系，以及仍等待结果的工具调用。
 *
 * 仅存在于本进程内。session 在同一账号、同一模型、且新历史仍以已发送的消息结尾
 * 时复用；否则新建会话。移植自 magpie-catpaw-auth 的 registry.mjs。
 */

const SESSION_TTL_MS = 2 * 60 * 60 * 1000
const ANONYMOUS_TTL_MS = 10 * 60 * 1000
const MAX_SESSIONS = 200
const MAX_SESSION_ID_LENGTH = 256

export interface ConversationRecord {
  sessionId: string
  conversationId: string
  accountId: string
  uid: string
  modelType: number
  createdAt: number
  lastActiveAt: number
  ttlMs: number
  sequence: number
  fingerprints: string[]
  pendingCallIds: string[]
  turnRequestId: string
}

export interface Registry {
  claim(sessionId: string | null): boolean
  release(sessionId: string | null): void
  resolve(sessionId: string | null, accountId: string, uid: string, modelType: number): ConversationRecord | null
  remember(
    sessionId: string | null,
    conversationId: string,
    accountId: string,
    uid: string,
    modelType: number,
  ): ConversationRecord
  byToolCallIds(callIds: string[], accountId: string): ConversationRecord | null
  setPending(record: ConversationRecord, callIds: string[]): void
  reconcile(accountId: string, uid: string): void
  clearAccount(accountId: string): void
  normalizeSessionId(raw: unknown): string | null
  forget(record: ConversationRecord): void
  size(): number
  setClock(fn: () => number): void
}

export function createRegistry(): Registry {
  const bySession = new Map<string, ConversationRecord>()
  const byCallId = new Map<string, ConversationRecord>()
  const anonymous = new Map<string, ConversationRecord>()
  const identityOf = new Map<string, string>()
  const inflight = new Set<string>()
  let clock = Date.now
  let sequence = 0

  const expired = (record: ConversationRecord) => clock() >= record.lastActiveAt + record.ttlMs

  const forget = (record: ConversationRecord) => {
    bySession.delete(record.sessionId)
    anonymous.delete(record.conversationId)
    for (const callId of record.pendingCallIds) byCallId.delete(callId)
  }

  function sweepExpired(): void {
    for (const record of [...bySession.values(), ...anonymous.values()]) if (expired(record)) forget(record)
  }

  function normalizeSessionId(raw: unknown): string | null {
    if (typeof raw !== "string") return null
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > MAX_SESSION_ID_LENGTH) return null
    return trimmed
  }

  function claim(sessionId: string | null): boolean {
    if (!sessionId) return true
    if (inflight.has(sessionId)) return false
    inflight.add(sessionId)
    return true
  }

  function release(sessionId: string | null): void {
    if (sessionId) inflight.delete(sessionId)
  }

  function resolve(
    sessionId: string | null,
    accountId: string,
    uid: string,
    modelType: number,
  ): ConversationRecord | null {
    sweepExpired()
    if (!sessionId) return null
    const record = bySession.get(sessionId)
    if (!record) return null
    if (
      record.modelType !== modelType ||
      record.accountId !== accountId ||
      (identityOf.get(accountId) ?? uid) !== uid
    ) {
      forget(record)
      return null
    }
    record.lastActiveAt = clock()
    return record
  }

  function remember(
    sessionId: string | null,
    conversationId: string,
    accountId: string,
    uid: string,
    modelType: number,
  ): ConversationRecord {
    const now = clock()
    const persistent = Boolean(sessionId)
    const record: ConversationRecord = {
      sessionId: sessionId ?? "",
      conversationId,
      accountId,
      uid,
      modelType,
      createdAt: now,
      lastActiveAt: now,
      ttlMs: persistent ? SESSION_TTL_MS : ANONYMOUS_TTL_MS,
      sequence: ++sequence,
      fingerprints: [],
      pendingCallIds: [],
      turnRequestId: "",
    }
    if (persistent) {
      const previous = bySession.get(sessionId!)
      if (previous) forget(previous)
      bySession.set(sessionId!, record)
      while (bySession.size > MAX_SESSIONS) {
        const oldest = bySession.values().next().value
        if (oldest) forget(oldest)
      }
    } else {
      anonymous.set(conversationId, record)
    }
    return record
  }

  function byToolCallIds(callIds: string[], accountId: string): ConversationRecord | null {
    sweepExpired()
    const found = new Set<ConversationRecord>()
    for (const callId of callIds) {
      const record = byCallId.get(callId)
      if (record && record.accountId === accountId) found.add(record)
    }
    return found.size === 1 ? [...found][0] : null
  }

  function setPending(record: ConversationRecord, callIds: string[]): void {
    for (const callId of record.pendingCallIds) byCallId.delete(callId)
    record.pendingCallIds = [...callIds]
    for (const callId of callIds) byCallId.set(callId, record)
  }

  function reconcile(accountId: string, uid: string): void {
    const known = identityOf.get(accountId)
    identityOf.set(accountId, uid)
    if (known === undefined || known === uid) return
    for (const record of [...bySession.values(), ...anonymous.values()]) {
      if (record.accountId === accountId && record.uid !== uid) forget(record)
    }
  }

  function clearAccount(accountId: string): void {
    for (const record of [...bySession.values(), ...anonymous.values()])
      if (record.accountId === accountId) forget(record)
    identityOf.delete(accountId)
  }

  const size = () => bySession.size + anonymous.size

  return {
    claim,
    release,
    resolve,
    remember,
    byToolCallIds,
    setPending,
    reconcile,
    clearAccount,
    normalizeSessionId,
    forget,
    size,
    setClock: (fn) => (clock = fn),
  }
}
