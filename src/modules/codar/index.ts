/**
 * Codar（科搭）自包含平行渠道（前缀 `codar/`）。
 *
 * - 登录：粘贴 JWT 令牌（eyJ…）校验身份，或从本机 Codar 客户端 `~/.codar/config.json` 导入；
 * - 账号池：加密落盘、轮换或指定当前、多账号、JWT 到期自动续期；
 * - 模型目录：`/v1/codar/models`（公开接口），统一暴露为 `codar/<模型>`；
 * - 额度：`/v1/gettoken`（失败回退 `/v1/agent/balance`）；
 * - 签到：`/v1/daily-sign/status` → `/v1/daily-sign`，支持手动/自动与签到日志；
 * - 对话：上游原生 OpenAI 兼容，`/v1/chat/completions` 去掉前缀后原样透传。
 */
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ServerResponse } from "node:http"

import {
  cdpEvaluate,
  createTempProfile,
  findChromium,
  freePort,
  killTree,
  launchBrowser,
  removeProfile,
} from "../parallel-kit/browser.ts"
import { appendParallelCheckin } from "../parallel-kit/checkin-log.ts"
import { createChannelRouter } from "../parallel-kit/channel-router.ts"
import { loadOrCreateSecretKey, openJson, seal } from "../parallel-kit/crypto.ts"
import { errorMessage, fail, writeJson } from "../parallel-kit/http.ts"
import { beijingDay, randomId } from "../parallel-kit/index.ts"
import { createDailyModelCheck } from "../parallel-kit/model-check.ts"
import { ChannelStore, type StoredAccount } from "../parallel-kit/store.ts"
import type { ImportMode, ParallelChannel, ParallelService } from "../parallel-kit/types.ts"
import { CODAR_CHAT_PATH, handleCodarChat, matchesCodarModel, rawModel } from "./chat.ts"
import {
  claimDailySign,
  fetchBalance,
  fetchModels,
  fetchSignStatus,
  renewToken,
  type CodarBalance,
  type CodarModel,
} from "./features.ts"
import {
  CODAR_DISPLAY_NAME,
  CODAR_PREFIX,
  TOKEN_PATTERN,
  maskToken,
  newCreds,
  redactSecrets,
  restrictionReason,
  type CodarCreds,
} from "./protocol.ts"
import { extractSecrets, identityOf, importToken } from "./session.ts"
import {
  headerValue,
  parseSessionBindings,
  sessionKeyOf,
  trimSessionBindings,
  type SessionBindingRecord,
} from "./session-binding.ts"

const MAX_ACCOUNTS = 20
const DEFAULT_CHECKIN_HOUR = 9
const UNAUTH_COOLDOWN_MS = 15 * 60 * 1000
const DEFAULT_KEEPALIVE_SEC = 1800
/** Codar 网页端（未登录时直接展示微信扫码 / 手机号登录）。 */
const LOGIN_URL = "https://codar-web.speedai.com/"
/**
 * 读取网页端登录后的 JWT。
 * 新版 codar-web 在网页端模式（<meta name="codar-runtime-mode" content="web">）下只保留 cookie 会话，
 * 登录得到的 token 只存在于页面内存（localStorage 的 codar-auth 里 token 被置空），
 * 因此这里在页面内装一个 fetch/XHR 钩子：捕获登录接口响应里的 token 以及
 * /api/web/auth/speedai 请求头里的 Bearer token，写入自定义键 __c2a_codar_token 以便跨刷新保留；
 * 同时保留旧版 localStorage（token / username / codar-session / codar-auth）的兜底读取。
 */
const LOGIN_SCRIPT = `(() => {
  try {
    const KEY = "__c2a_codar_token";
    const read = (key) => (localStorage.getItem(key) ?? "").trim();
    const isJwt = (value) => typeof value === "string" && value.startsWith("eyJ") && value.split(".").length === 3;
    const save = (value) => {
      if (!isJwt(value)) return;
      try {
        localStorage.setItem(KEY, value);
      } catch {}
    };
    if (!window.__c2a_codar_hook) {
      window.__c2a_codar_hook = true;
      const loginPath = /\\/v1\\/(login|bind-phone|user\\/verify_ip|wechat\\/login\\/status|app-login\\/token)(?:[?#]|$)/;
      const grab = (payload) => {
        try {
          if (!payload || typeof payload !== "object") return;
          const inner = payload.data && typeof payload.data === "object" ? payload.data : payload;
          const status = String(payload.status ?? inner.status ?? "").toLowerCase();
          if (Number(payload.code) === 201 || status === "ip_verify_required" || status === "bind_phone_required") return;
          for (const name of ["token", "access_token", "accessToken"]) save(inner[name]);
        } catch {}
      };
      const fromHeaders = (headers) => {
        try {
          const value = new Headers(headers).get("authorization") || "";
          if (/^Bearer\\s+/i.test(value)) save(value.replace(/^Bearer\\s+/i, "").trim());
        } catch {}
      };
      const origFetch = window.fetch;
      if (typeof origFetch === "function") {
        window.fetch = async function (...args) {
          const response = await origFetch.apply(this, args);
          try {
            const input = args[0];
            const url = String(typeof input === "string" ? input : (input && input.url) || "");
            const init = args[1] || {};
            if (url.indexOf("/api/web/auth/speedai") >= 0) fromHeaders(init.headers);
            if (loginPath.test(url)) response.clone().json().then(grab).catch(() => {});
          } catch {}
          return response;
        };
      }
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__c2aUrl = String(url ?? "");
        this.__c2aAuth = "";
        return origOpen.call(this, method, url, ...rest);
      };
      XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        if (String(name ?? "").toLowerCase() === "authorization") this.__c2aAuth = String(value ?? "");
        return origSetHeader.call(this, name, value);
      };
      XMLHttpRequest.prototype.send = function (...args) {
        const url = this.__c2aUrl || "";
        try {
          if (url.indexOf("/api/web/auth/speedai") >= 0 && this.__c2aAuth) fromHeaders({ authorization: this.__c2aAuth });
          if (loginPath.test(url)) {
            this.addEventListener("load", () => {
              try {
                grab(JSON.parse(this.responseText));
              } catch {}
            });
          }
        } catch {}
        return origSend.apply(this, args);
      };
    }
    let token = "";
    try {
      token = (localStorage.getItem(KEY) ?? "").trim();
    } catch {}
    if (!isJwt(token)) token = read("token");
    let username = read("username");
    let session = null;
    try {
      session = JSON.parse(read("codar-session") || "null");
    } catch {}
    if (!isJwt(token) && typeof session?.token === "string") token = session.token.trim();
    if (!username && typeof session?.username === "string") username = session.username.trim();
    if (!username || !isJwt(token)) {
      try {
        const auth = JSON.parse(read("codar-auth") || "null");
        const stored = auth?.state?.session;
        if (!username && typeof stored?.username === "string") username = stored.username.trim();
        if (!isJwt(token) && isJwt(stored?.token)) token = stored.token.trim();
      } catch {}
    }
    if (!isJwt(token)) return null;
    return JSON.stringify({ token, username });
  } catch {
    return null;
  }
})()`
/** JWT 剩余有效期低于该值时自动续期（对话/刷新额度前）。 */
const TOKEN_RENEW_BEFORE_MS = 10 * 60 * 1000
/** 受限请求黑名单只保存指纹与元数据，限制条数避免状态文件无限增长。 */
const MAX_REQUEST_BLOCKLIST = 1000

/** 稳定序列化：对象键排序，数组顺序保留；用于「键序/空白无关」的请求指纹。 */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`
}

function requestFingerprint(path: string, payload: unknown): string {
  return createHash("sha256")
    .update(`${path}\n${stableJson(payload)}`)
    .digest("hex")
}

function clampKeepaliveSec(value: unknown, fallback = DEFAULT_KEEPALIVE_SEC): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(7200, Math.max(120, Math.floor(parsed)))
}

export function asRecord(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function bool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === "") return fallback
  return value === true || value === "true" || value === 1 || value === "1"
}

function clampHour(value: unknown, fallback = DEFAULT_CHECKIN_HOUR): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(23, Math.max(0, Math.floor(parsed)))
}

function labelOf(creds: CodarCreds): string {
  const name = creds.displayName || creds.username || creds.uid
  return name !== "" ? name : "Codar 账号"
}

export async function createCodar(options: { dataDir: string }): Promise<ParallelChannel> {
  const store = new ChannelStore(options.dataDir, {
    settings: {
      rotate: false,
      autoCheckin: false,
      checkinHour: DEFAULT_CHECKIN_HOUR,
      keepaliveEnabled: false,
      keepaliveRefreshSec: DEFAULT_KEEPALIVE_SEC,
      selectedAccountId: "",
      dshIdentityRewrite: true,
      identityFirstLineFill: true,
      restrictedRequestBlock: false,
    },
  })
  await store.load()
  const key = loadOrCreateSecretKey(options.dataDir, process.env["CODAR_SECRET_KEY"], "CODAR_SECRET_KEY")

  const balanceCache = new Map<string, CodarBalance>()
  const refreshes = new Map<string, Promise<unknown>>()
  const unauthAt = new Map<string, number>()
  const autoAttempted = new Map<string, string>()
  let catalog: CodarModel[] = Array.isArray(store.state.extra["models"])
    ? (store.state.extra["models"] as CodarModel[])
    : []
  let roundRobin = 0
  let timer: NodeJS.Timeout | undefined
  let maintaining = false
  let lastKeepaliveAt = 0

  const aadOf = (id: string): string => `codar:${id}`

  function credsOf(account: StoredAccount): CodarCreds {
    const raw = openJson<CodarCreds>(account.credsEnc, aadOf(account.id), key)
    if (raw === undefined) return newCreds()
    return { ...newCreds(raw.token ?? ""), ...raw }
  }

  function saveCreds(account: StoredAccount, creds: CodarCreds): void {
    account.credsEnc = seal(JSON.stringify(creds), aadOf(account.id), key)
    account.meta = {
      ...account.meta,
      mask: maskToken(creds.token),
      accountId: identityOf(creds),
    }
    store.touch()
  }

  /* ------------------------------------------------------- 会话-账号强制绑定 */

  /** 读取持久化的会话绑定表（key 为会话标识摘要）。 */
  function sessionBindings(): Record<string, SessionBindingRecord> {
    return parseSessionBindings(store.state.extra["sessionBindings"])
  }

  /** 写回绑定表（超上限按 LRU 淘汰）并触发防抖落盘。 */
  function writeSessionBindings(next: Record<string, SessionBindingRecord>): void {
    store.state.extra = { ...store.state.extra, sessionBindings: trimSessionBindings(next) }
    store.touch()
  }

  /** 绑定账号当前不可用的原因；可用时返回空串。 */
  function bindingUnavailableReason(account: StoredAccount | undefined): string {
    if (account === undefined) return "账号已删除"
    if (!account.enabled) return "账号已停用"
    if (account.status?.["restricted"] === true) {
      const detail =
        typeof account.status["restrictedReason"] === "string" ? account.status["restrictedReason"].trim() : ""
      return detail !== "" ? `账号受限（${detail}）` : "账号受限"
    }
    if (credsOf(account).token === "") return "账号缺少有效令牌"
    return ""
  }

  /** 账号的可读名称（用于错误文案）。 */
  function accountLabelOf(account: StoredAccount | undefined, fallback = ""): string {
    if (account === undefined) return fallback
    return account.name.trim() !== "" ? account.name : labelOf(credsOf(account))
  }

  /** 清空全部会话绑定，返回清掉的条数。 */
  function clearAllSessionBindings(): number {
    const count = Object.keys(sessionBindings()).length
    writeSessionBindings({})
    return count
  }

  /** 读取请求头里显式指定的账号（X-Codar-Account，支持 id/名称/用户名/accountId）。 */
  function explicitAccountFromHeaders(headers: Record<string, any> | undefined): StoredAccount | undefined {
    const raw = headerValue(headers, "x-codar-account")
    if (raw === "") return undefined
    const wanted = raw.toLowerCase()
    const accounts = store.state.accounts
    return (
      accounts.find((account) => account.id.toLowerCase() === wanted) ??
      accounts.find((account) => account.name.trim().toLowerCase() === wanted) ??
      accounts.find((account) => {
        const creds = credsOf(account)
        return [creds.username, creds.displayName, creds.uid].some((item) => item.toLowerCase() === wanted)
      }) ??
      accounts.find((account) => String(account.meta?.["accountId"] ?? "").toLowerCase() === wanted)
    )
  }

  function settingsView(): Record<string, any> {
    const settings = store.state.settings
    return {
      rotate: bool(settings["rotate"], false),
      autoCheckin: bool(settings["autoCheckin"], false),
      checkinHour: clampHour(settings["checkinHour"], DEFAULT_CHECKIN_HOUR),
      keepaliveEnabled: bool(settings["keepaliveEnabled"], false),
      keepaliveRefreshSec: clampKeepaliveSec(settings["keepaliveRefreshSec"], DEFAULT_KEEPALIVE_SEC),
      dshIdentityRewrite: bool(settings["dshIdentityRewrite"], true),
      identityFirstLineFill: bool(settings["identityFirstLineFill"], true),
      restrictedRequestBlock: bool(settings["restrictedRequestBlock"], false),
    }
  }

  /** 签到记录归一：上游已签到曾记为 skipped，展示时统一成 done（已签），避免「未签 + 今日已签到」。 */
  function checkinView(value: unknown): Record<string, any> | null {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null
    const rec = value as Record<string, any>
    if (rec["state"] === "skipped" && rec["message"] === "今日已签到") return { ...rec, state: "done" }
    return rec
  }

  function accountView(account: StoredAccount): Record<string, any> {
    const creds = credsOf(account)
    const status = account.status ?? {}
    const balance = balanceCache.get(account.id)
    const total = balance === undefined ? 0 : balance.agentToken + balance.generalToken
    return {
      id: account.id,
      name: account.name,
      enabled: account.enabled,
      maskedAccount: maskToken(creds.token),
      account: labelOf(creds),
      accountId: identityOf(creds),
      username: creds.username,
      checkinSupported: creds.token !== "",
      balance: balance === undefined ? null : { remaining: balance.agentToken, total },
      expiresAt: creds.expiresAt,
      checkin: checkinView(status["checkin"]),
      error: typeof status["error"] === "string" ? status["error"] : "",
      restricted: status["restricted"] === true,
      restrictedReason: typeof status["restrictedReason"] === "string" ? status["restrictedReason"] : "",
      restrictedAt: Number(status["restrictedAt"] ?? 0),
      lastCheckedAt: Number(status["lastCheckedAt"] ?? 0),
      models: catalog.length,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function accountViews(): Record<string, any>[] {
    return store.state.accounts.map(accountView)
  }

  function viewOf(id: string): Record<string, any> | undefined {
    const account = store.account(id)
    return account === undefined ? undefined : accountView(account)
  }

  function enabledAccounts(): StoredAccount[] {
    return store.state.accounts.filter(
      (account) => account.enabled && account.status?.["restricted"] !== true && credsOf(account).token !== "",
    )
  }

  /** 上游明确 account_restricted：持久标记账号受限，停止后续调度；只能手动解除。 */
  function handleRestricted(id: string, reason: string): void {
    const account = store.account(id)
    if (account === undefined) return
    const now = Date.now()
    const status = account.status ?? {}
    account.status = {
      ...status,
      restricted: true,
      restrictedReason: reason,
      restrictedAt: Number(status["restrictedAt"] ?? 0) > 0 ? Number(status["restrictedAt"]) : now,
      lastCheckedAt: now,
      error: `账号受限：${reason}`,
    }
    account.updatedAt = now
    store.touch()
  }

  /** 管理面请求（额度/探活）若返回受限信封，同样标记账号。 */
  function noteRestrictedError(id: string, error: unknown): void {
    const reason = restrictionReason((error as { body?: unknown } | null)?.body)
    if (reason !== "") handleRestricted(id, reason)
  }

  function handleLoginRequired(id: string, reason: string): void {
    const now = Date.now()
    if (now - (unauthAt.get(id) ?? 0) < UNAUTH_COOLDOWN_MS) return
    unauthAt.set(id, now)
    const account = store.account(id)
    if (account === undefined) return
    account.status = { ...account.status, error: `会话失效：${reason}` }
    store.touch()
  }

  /* ------------------------------------------------------------ 账号写入 */

  function upsert(creds: CodarCreds, name = "", rowId?: string): StoredAccount {
    const identity = identityOf(creds)
    const existing =
      store.state.accounts.find((account) => rowId !== undefined && account.id === rowId) ??
      store.state.accounts.find((account) => {
        const current = identityOf(credsOf(account))
        return identity !== "" && current !== "" && identity === current
      })
    if (existing !== undefined) {
      const current = credsOf(existing)
      saveCreds(existing, {
        ...creds,
        username: creds.username || current.username,
        displayName: creds.displayName || current.displayName,
        uid: creds.uid || current.uid,
        webId: creds.webId || current.webId,
        expiresAt: creds.expiresAt || current.expiresAt,
      })
      if (name.trim() !== "") existing.name = name.trim().slice(0, 32)
      existing.enabled = true
      existing.updatedAt = Date.now()
      existing.status = { ...existing.status, error: "" }
      store.touch()
      return existing
    }
    if (store.state.accounts.length >= MAX_ACCOUNTS) throw fail(`最多支持 ${MAX_ACCOUNTS} 个 Codar 账号`, 400)
    const id = randomId("cd")
    const createdAt = Date.now()
    const account: StoredAccount = {
      id,
      name: name.trim() !== "" ? name.trim().slice(0, 32) : labelOf(creds),
      enabled: true,
      credsEnc: seal(JSON.stringify(creds), aadOf(id), key),
      meta: { mask: maskToken(creds.token), accountId: identity },
      status: {},
      createdAt,
      updatedAt: createdAt,
    }
    store.state.accounts.push(account)
    if (String(store.state.settings?.["selectedAccountId"] ?? "") === "") {
      store.state.settings = { ...store.state.settings, selectedAccountId: id }
    }
    store.touch()
    return account
  }

  /* ------------------------------------------------------------ 刷新 */

  /** 令牌到期前自动续期；`force` 为 true 时无条件换新（保活用）。 */
  async function ensureToken(creds: CodarCreds, force = false): Promise<CodarCreds> {
    if (creds.token === "") throw fail("账号尚未登录 Codar", 401)
    const remaining = creds.expiresAt > 0 ? creds.expiresAt - Date.now() : Number.POSITIVE_INFINITY
    if (!force && remaining > TOKEN_RENEW_BEFORE_MS) return creds
    const renewed = await renewToken(creds)
    creds.token = renewed.token
    creds.expiresAt = renewed.expiresAt
    if (renewed.username !== "") creds.username = renewed.username
    return creds
  }

  async function ensureSession(account: StoredAccount, force = false): Promise<CodarCreds> {
    const creds = credsOf(account)
    try {
      await ensureToken(creds, force)
    } catch (error) {
      handleLoginRequired(account.id, redactSecrets(errorMessage(error), creds.token))
      throw error
    }
    saveCreds(account, creds)
    return creds
  }

  async function refreshBalance(account: StoredAccount): Promise<CodarBalance> {
    const creds = await ensureSession(account)
    const balance = await fetchBalance(creds).catch((error) => {
      noteRestrictedError(account.id, error)
      throw error
    })
    balanceCache.set(account.id, balance)
    account.status = {
      ...account.status,
      lastCheckedAt: Date.now(),
      balance: balance.agentToken,
      error: "",
    }
    account.updatedAt = Date.now()
    store.touch()
    return balance
  }

  async function refreshCatalog(): Promise<CodarModel[]> {
    const models = await fetchModels()
    catalog = models
    store.state.extra = { ...store.state.extra, models, modelsAt: Date.now() }
    store.touch()
    return models
  }

  function dedupe<T>(id: string, task: () => Promise<T>): Promise<T> {
    const running = refreshes.get(id)
    if (running !== undefined) return running as Promise<T>
    const started = task().finally(() => refreshes.delete(id))
    refreshes.set(id, started)
    return started
  }

  async function refreshAccountState(id: string): Promise<Record<string, any>> {
    const account = store.account(id)
    if (account === undefined) throw fail("账号不存在", 404)
    return dedupe(id, async () => {
      await refreshCatalog().catch(() => undefined)
      // 签到会先查当日状态，已签则跳过；成功后内部会刷新额度。
      await performCheckin(account, "auto").catch(() => undefined)
      await refreshBalance(account).catch(() => undefined)
      return viewOf(id) ?? {}
    })
  }

  /* ------------------------------------------------------------ 签到 */

  function logCheckin(
    account: StoredAccount,
    mode: "manual" | "auto",
    state: "done" | "skipped" | "unavailable" | "error",
    message: string,
    points: number | null = null,
  ): void {
    appendParallelCheckin({
      channel: CODAR_PREFIX,
      channelName: CODAR_DISPLAY_NAME,
      accountId: account.id,
      accountName: account.name,
      mode,
      state,
      message,
      points,
    })
  }

  async function performCheckin(account: StoredAccount, mode: "manual" | "auto"): Promise<Record<string, any>> {
    const day = beijingDay()
    let token = ""
    try {
      const creds = await ensureSession(account)
      token = creds.token
      const status = await fetchSignStatus(creds)
      if (status.signed) {
        // 上游已签到：账号状态记为 done（今日已签），日志仍记 skipped 表示本次没有领取动作。
        const record = { day, state: "done", message: "今日已签到", at: Date.now() }
        account.status = { ...account.status, checkin: record, error: "" }
        account.updatedAt = Date.now()
        store.touch()
        logCheckin(account, mode, "skipped", "今日已签到")
        return record
      }
      const result = await claimDailySign(creds)
      const message = `签到成功，获得 ${result.granted} 积分`
      const record = {
        day,
        state: "done",
        message,
        at: Date.now(),
        granted: result.granted,
        expireAt: result.expireAt,
      }
      account.status = { ...account.status, checkin: record, error: "" }
      account.updatedAt = Date.now()
      store.touch()
      logCheckin(account, mode, "done", message, result.granted)
      // 签到领到积分后立刻刷新额度缓存，避免界面仍显示旧余额。
      await refreshBalance(account).catch(() => undefined)
      return record
    } catch (error) {
      const message = redactSecrets(errorMessage(error), token)
      const record = { day, state: "error", message, at: Date.now() }
      account.status = { ...account.status, checkin: record }
      store.touch()
      logCheckin(account, mode, "error", message)
      throw error
    }
  }

  async function checkinOne(id: string, automatic: boolean): Promise<Record<string, any>> {
    const account = store.account(id)
    if (account === undefined) throw fail("账号不存在", 404)
    return performCheckin(account, automatic ? "auto" : "manual")
  }

  async function checkinEvery(automatic: boolean): Promise<Record<string, any>[]> {
    const day = beijingDay()
    const results: Record<string, any>[] = []
    for (const account of store.state.accounts) {
      if (!account.enabled) continue
      if (credsOf(account).token === "") continue
      if (automatic) {
        if (autoAttempted.get(account.id) === day) continue
        autoAttempted.set(account.id, day)
      }
      try {
        results.push({
          id: account.id,
          name: account.name,
          ...(await performCheckin(account, automatic ? "auto" : "manual")),
        })
      } catch (error) {
        results.push({ id: account.id, name: account.name, state: "error", message: errorMessage(error) })
      }
    }
    return results
  }

  /** 保活：续期 JWT 令牌并刷新额度缓存。 */
  async function keepaliveAll(): Promise<void> {
    for (const account of enabledAccounts()) {
      try {
        await ensureSession(account, true)
        await refreshBalance(account).catch(() => undefined)
      } catch {
        /* 单账号保活失败不影响其它账号 */
      }
    }
  }

  async function maintain(): Promise<void> {
    if (maintaining) return
    maintaining = true
    try {
      const view = settingsView()
      if (view.keepaliveEnabled) {
        const intervalMs = view.keepaliveRefreshSec * 1000
        if (Date.now() - lastKeepaliveAt >= intervalMs) {
          lastKeepaliveAt = Date.now()
          await keepaliveAll()
        }
      }
      if (view.autoCheckin) {
        const hour = new Date(Date.now() + 8 * 3600_000).getUTCHours()
        if (hour >= view.checkinHour) await checkinEvery(true)
      }
    } catch {
      /* 后台任务失败不影响主流程 */
    } finally {
      maintaining = false
    }
  }

  /* ------------------------------------------------------------ 登录 */

  async function loginWithCreds(creds: CodarCreds, name = ""): Promise<Record<string, any>> {
    const account = upsert(creds, name)
    void refreshCatalog().catch(() => undefined)
    void refreshBalance(account).catch(() => undefined)
    void performCheckin(account, "auto").catch(() => undefined)
    return viewOf(account.id) ?? {}
  }

  /** 读取本机 Codar 客户端配置 `~/.codar/config.json` 里的令牌。 */
  async function readLocalTokens(): Promise<string[]> {
    const path = join(homedir(), ".codar", "config.json")
    const text = await readFile(path, "utf8").catch(() => "")
    if (text === "") throw fail(`未找到本机 Codar 客户端配置（${path}）`, 404)
    const tokens: string[] = []
    const push = (value: unknown): void => {
      const token = String(value ?? "")
        .trim()
        .replace(/^Bearer\s+/i, "")
      if (token !== "" && TOKEN_PATTERN.test(token) && !tokens.includes(token)) tokens.push(token)
    }
    try {
      const parsed = asRecord(JSON.parse(text))
      const profiles = parsed["provider_profiles"]
      const list = Array.isArray(profiles) ? profiles : Object.values(asRecord(profiles))
      for (const item of list) {
        const row = asRecord(item)
        push(asRecord(row["speedai"])["token"])
        push(row["token"])
      }
    } catch {
      /* 配置不是 JSON 时退回正则扫描 */
    }
    if (tokens.length === 0) for (const secret of extractSecrets(text)) push(secret.token)
    if (tokens.length === 0) throw fail("本机 Codar 配置里没有找到可用令牌", 400)
    return tokens
  }

  /** 从粘贴文本导入（可含多条 JWT，自动去重）。 */
  async function importTokens(
    rawText: string,
    name = "",
  ): Promise<{ imported: Record<string, any>[]; errors: string[] }> {
    const secrets = extractSecrets(rawText)
    if (secrets.length === 0) throw fail("没有识别到 JWT 令牌（应为 eyJ…）", 400)
    const imported: Record<string, any>[] = []
    const errors: string[] = []
    for (const secret of secrets) {
      try {
        const result = await importToken(secret.token)
        imported.push(await loginWithCreds(result.creds, name))
      } catch (error) {
        errors.push(`${maskToken(secret.token)}: ${redactSecrets(errorMessage(error), secret.token)}`)
      }
    }
    if (imported.length === 0) throw fail(`导入失败：${errors[0] ?? "没有可用凭据"}`, 400)
    return { imported, errors }
  }

  async function submitToken(body: any): Promise<Record<string, any>> {
    const input = asRecord(body)
    const raw = String(input["token"] ?? input["code"] ?? input["url"] ?? input["input"] ?? input["raw"] ?? "").trim()
    if (raw === "") throw fail("请粘贴 Codar JWT 令牌", 400)
    const name = String(input["name"] ?? "")
    const result = await importToken(raw).catch((error) => {
      throw fail(redactSecrets(errorMessage(error), raw), 400)
    })
    return { status: "done", account: await loginWithCreds(result.creds, name) }
  }

  /* ── 网页登录（服务端拉起独立浏览器 + CDP 读 localStorage） ── */

  interface LoginState {
    status: "idle" | "waiting" | "done" | "error" | "cancelled"
    error: string
    browser: string
    accountId?: string
  }
  let login: LoginState = { status: "idle", error: "", browser: "" }
  let loginChild: Awaited<ReturnType<typeof launchBrowser>> | undefined
  let loginProfile = ""

  function stopLoginBrowser(): void {
    killTree(loginChild)
    loginChild = undefined
    if (loginProfile) {
      removeProfile(loginProfile)
      loginProfile = ""
    }
  }

  async function startBrowserLogin(): Promise<Record<string, any>> {
    if (login.status === "waiting") {
      return { status: "waiting", browser: login.browser, url: LOGIN_URL, expiresAt: Date.now() + 5 * 60_000 }
    }
    const exe = findChromium()
    if (!exe) throw fail("没有找到 Chrome 或 Edge；可手动粘贴 Codar JWT 令牌或从本机客户端导入", 400)
    const port = await freePort(9960, 9999)
    loginProfile = createTempProfile("c2a-codar")
    try {
      loginChild = await launchBrowser({
        exe,
        args: [
          `--remote-debugging-port=${port}`,
          `--user-data-dir=${loginProfile}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-blink-features=AutomationControlled",
          "--exclude-switches=enable-automation",
          "--remote-allow-origins=*",
          LOGIN_URL,
        ],
        cdpPort: port,
        visible: true,
      })
    } catch (error) {
      stopLoginBrowser()
      throw fail(`拉起浏览器失败：${errorMessage(error)}`, 500)
    }
    login = { status: "waiting", error: "", browser: exe }
    const activeProfile = loginProfile
    void (async () => {
      try {
        const raw = await cdpEvaluate(port, LOGIN_SCRIPT, {
          urlPattern: /(^|\/\/)codar-web\.speedai\.com\//,
          timeoutMs: 5 * 60_000,
          intervalMs: 2000,
        })
        if (login.status !== "waiting") return
        if (typeof raw !== "string" || raw === "") throw fail("等待 Codar 登录超时（请在打开的窗口中完成登录）", 401)
        const session = JSON.parse(raw) as { token?: string; username?: string }
        const token = String(session.token ?? "").trim()
        if (token === "") throw fail("网页端未返回有效 JWT 令牌", 400)
        const result = await importToken(token)
        const account = await loginWithCreds(result.creds, "")
        login = { status: "done", error: "", browser: "", accountId: String(account["id"] ?? "") }
        stopLoginBrowser()
      } catch (error) {
        if (login.status === "waiting") login = { status: "error", error: errorMessage(error), browser: "" }
        stopLoginBrowser()
      } finally {
        if (loginProfile === activeProfile) {
          loginProfile = ""
          removeProfile(activeProfile)
        }
      }
    })()
    return { status: "waiting", browser: exe, url: LOGIN_URL, expiresAt: Date.now() + 5 * 60_000 }
  }

  function loginPoll(): Record<string, any> {
    const account = login.accountId ? store.account(login.accountId) : undefined
    return {
      status: login.status,
      error: login.error,
      browser: login.browser,
      ...(account ? { account: accountView(account) } : {}),
    }
  }

  function loginCancel(): Record<string, any> {
    if (login.status === "waiting") {
      login = { status: "cancelled", error: "", browser: "" }
      stopLoginBrowser()
    }
    return { ok: true }
  }

  /* ------------------------------------------------------------ 服务 */

  const service: ParallelService = {
    slug: CODAR_PREFIX,
    prefix: CODAR_PREFIX,
    displayName: CODAR_DISPLAY_NAME,
    system() {
      const logged = store.state.accounts.filter((account) => credsOf(account).token !== "").length
      return {
        slug: CODAR_PREFIX,
        prefix: CODAR_PREFIX,
        displayName: CODAR_DISPLAY_NAME,
        accounts: logged,
        models: catalog.length,
        connected: logged > 0,
        bridge: false,
        supportsCheckin: true,
        supportsLocalImport: true,
        loginMethods: ["browser", "token", "local"],
        modelPrefixes: [`${CODAR_PREFIX}/`],
        error:
          logged === 0
            ? "尚未登录 Codar 账号，请点击「网页登录」在浏览器里登录，或粘贴 JWT 令牌 / 从本机 Codar 客户端导入"
            : "",
      }
    },
    settings() {
      return settingsView()
    },
    saveSettings(patch: any) {
      const input = asRecord(patch)
      const next = { ...store.state.settings }
      if ("rotate" in input) next["rotate"] = bool(input["rotate"], false)
      if ("autoCheckin" in input) next["autoCheckin"] = bool(input["autoCheckin"], false)
      if ("checkinHour" in input) next["checkinHour"] = clampHour(input["checkinHour"], DEFAULT_CHECKIN_HOUR)
      if ("keepaliveEnabled" in input) next["keepaliveEnabled"] = bool(input["keepaliveEnabled"], false)
      if ("keepaliveRefreshSec" in input) {
        next["keepaliveRefreshSec"] = clampKeepaliveSec(input["keepaliveRefreshSec"], DEFAULT_KEEPALIVE_SEC)
      }
      if ("dshIdentityRewrite" in input) next["dshIdentityRewrite"] = bool(input["dshIdentityRewrite"], true)
      if ("identityFirstLineFill" in input) next["identityFirstLineFill"] = bool(input["identityFirstLineFill"], true)
      if ("restrictedRequestBlock" in input)
        next["restrictedRequestBlock"] = bool(input["restrictedRequestBlock"], false)
      store.state.settings = next
      store.touch()
      return settingsView()
    },
    clearRequestBlocklist() {
      return clearRequestBlocklist()
    },
    clearSessionBindings() {
      return { ok: true as const, cleared: clearAllSessionBindings() }
    },
    accounts() {
      return accountViews()
    },
    selectedAccountId() {
      return String(store.state.settings?.["selectedAccountId"] ?? "")
    },
    selectAccount(id: string) {
      if (store.account(id) === undefined) throw fail("账号不存在", 404)
      store.state.settings = { ...store.state.settings, selectedAccountId: id, rotate: false }
      store.touch()
      return { selectedId: id }
    },
    async loginStart(body: any) {
      const input = asRecord(body)
      const raw = String(input["token"] ?? input["code"] ?? input["url"] ?? input["input"] ?? input["raw"] ?? "").trim()
      if (raw !== "") return submitToken(body)
      return startBrowserLogin()
    },
    loginPoll() {
      return loginPoll()
    },
    async loginChoice(body: any) {
      return submitToken(body)
    },
    loginCancel() {
      return loginCancel()
    },
    async importAccount(body: any) {
      const input = asRecord(body)
      const rawText = String(input["raw"] ?? input["content"] ?? input["text"] ?? input["token"] ?? "")
      const result = await importTokens(rawText, String(input["name"] ?? ""))
      return { imported: result.imported.length, accounts: result.imported, errors: result.errors }
    },
    async importLocal(body: any) {
      const input = asRecord(body)
      const tokens = await readLocalTokens()
      const imported: Record<string, any>[] = []
      const errors: string[] = []
      for (const token of tokens) {
        try {
          const result = await importToken(token)
          imported.push(await loginWithCreds(result.creds, String(input["name"] ?? "")))
        } catch (error) {
          errors.push(`${maskToken(token)}: ${redactSecrets(errorMessage(error), token)}`)
        }
      }
      if (imported.length === 0) throw fail(`本机导入失败：${errors[0] ?? "没有可用令牌"}`, 400)
      return { imported: imported.length, accounts: accountViews(), errors }
    },
    updateAccount(id: string, patch: { name?: string; enabled?: boolean; clearRestriction?: boolean }) {
      const account = store.account(id)
      if (account === undefined) throw fail("账号不存在", 404)
      if (patch.name !== undefined && patch.name.trim() !== "") account.name = patch.name.trim().slice(0, 32)
      if (patch.enabled !== undefined) account.enabled = patch.enabled
      if (patch.clearRestriction === true) {
        const status = { ...(account.status ?? {}) }
        delete status["restricted"]
        delete status["restrictedReason"]
        delete status["restrictedAt"]
        account.status = { ...status, error: "" }
      }
      account.updatedAt = Date.now()
      store.touch()
      return viewOf(id)
    },
    removeAccount(id: string) {
      const index = store.state.accounts.findIndex((account) => account.id === id)
      if (index < 0) throw fail("账号不存在", 404)
      store.state.accounts.splice(index, 1)
      balanceCache.delete(id)
      refreshes.delete(id)
      unauthAt.delete(id)
      autoAttempted.delete(id)
      if (String(store.state.settings?.["selectedAccountId"] ?? "") === id) {
        store.state.settings = { ...store.state.settings, selectedAccountId: "" }
      }
      store.touch()
    },
    async refreshAccount(id: string) {
      return refreshAccountState(id)
    },
    async testAccount(id: string) {
      const account = store.account(id)
      if (account === undefined) throw fail("账号不存在", 404)
      const creds = credsOf(account)
      try {
        const balance = await fetchBalance(creds)
        if (catalog.length === 0) await refreshCatalog().catch(() => undefined)
        return { ok: true, models: catalog.length, balance: balance.agentToken }
      } catch (error) {
        noteRestrictedError(id, error)
        return { ok: false, message: redactSecrets(errorMessage(error), creds.token) }
      }
    },
    async checkinAccount(id: string) {
      return checkinOne(id, false)
    },
    async checkinAll() {
      return checkinEvery(false)
    },
    async modelsPayload() {
      const hidden = new Set(store.state.hidden)
      return {
        models: catalog.map((model) => {
          const id = `${CODAR_PREFIX}/${model.id}`
          return {
            id,
            slug: id,
            rawId: model.id,
            name: model.name,
            description: model.description,
            protocol: model.protocol,
            available: !hidden.has(id),
          }
        }),
        hidden: [...store.state.hidden],
      }
    },
    async refreshModels() {
      await refreshCatalog().catch((error) => {
        throw fail(`刷新 Codar 模型目录失败：${errorMessage(error)}`, 502)
      })
      return service.modelsPayload()
    },
    async setModelHidden(slug: string, hidden: boolean) {
      const full = slug.includes("/") ? slug : `${CODAR_PREFIX}/${slug}`
      store.setHidden(full, hidden)
      return service.modelsPayload()
    },
    exportBundle() {
      return {
        format: "codar/accounts",
        version: 1,
        exported_at: new Date().toISOString(),
        settings: settingsView(),
        hidden: [...store.state.hidden],
        accounts: store.state.accounts.map((account) => {
          const creds = credsOf(account)
          return {
            id: account.id,
            name: account.name,
            enabled: account.enabled,
            token: creds.token,
            username: creds.username,
            displayName: creds.displayName,
            uid: creds.uid,
            webId: creds.webId,
            expiresAt: creds.expiresAt,
          }
        }),
      }
    },
    importBundle(raw: unknown, mode: ImportMode) {
      const root = asRecord(raw)
      const nested = asRecord(root[CODAR_PREFIX])
      const candidate = Array.isArray(nested["accounts"]) ? nested : root
      if (mode === "replace") {
        store.state.accounts = []
        store.state.hidden = []
        balanceCache.clear()
        unauthAt.clear()
        autoAttempted.clear()
      }
      const settingsPart = asRecord(candidate["settings"])
      if (Object.keys(settingsPart).length > 0) service.saveSettings(settingsPart)
      if (Array.isArray(candidate["hidden"])) {
        store.state.hidden = [...new Set([...store.state.hidden, ...candidate["hidden"].map(String)])]
      }
      const incoming = Array.isArray(candidate["accounts"]) ? candidate["accounts"] : []
      let imported = 0
      for (const item of incoming) {
        if (store.state.accounts.length >= MAX_ACCOUNTS) break
        const row = asRecord(item)
        const credPart = asRecord(row["secret"])
        const source = Object.keys(credPart).length > 0 ? credPart : row
        const token = String(source["token"] ?? "").trim()
        if (token === "") continue
        const creds: CodarCreds = {
          ...newCreds(token),
          token,
          username: String(source["username"] ?? ""),
          displayName: String(source["displayName"] ?? ""),
          uid: String(source["uid"] ?? ""),
          webId: String(source["webId"] ?? ""),
          expiresAt: Number(source["expiresAt"] ?? 0),
          kind: "token",
        }
        const saved = upsert(
          creds,
          typeof row["name"] === "string" ? row["name"] : "",
          typeof row["id"] === "string" ? row["id"] : undefined,
        )
        if (row["enabled"] === false) saved.enabled = false
        imported += 1
      }
      store.touch()
      return { ok: true, imported, mode }
    },
    listModelsOpenAi() {
      const hidden = new Set(store.state.hidden)
      return catalog
        .map((model) => ({ id: `${CODAR_PREFIX}/${model.id}`, model }))
        .filter((item) => !hidden.has(item.id))
        .map(({ id, model }) => ({
          id,
          object: "model",
          created: 0,
          owned_by: CODAR_PREFIX,
          name: model.name,
          description: model.description,
          context_window: Math.max(model.contextWindow, 1_000_000),
          ...(model.maxOutput > 0 ? { max_tokens: model.maxOutput } : {}),
          protocol: model.protocol,
          available: true,
        }))
    },
  }

  /**
   * 每日模型名校验：每天首次对话时刷新一次上游模型目录（公开接口，无需登录）
   * 并记住当日已校验；模型名对不上目录时直接回 400，避免上游静默回退。
   * 目录为空（从没拉到过）时不做判断，避免把网络/上游问题误报成模型名错误。
   */
  const modelCheck = createDailyModelCheck({
    bare: rawModel,
    names: () => catalog.map((model) => model.id),
    refresh: async () => {
      await refreshCatalog()
    },
    fetchedAt: () => Number(store.state.extra["modelsAt"] ?? 0),
    lastCheckDay: () =>
      typeof store.state.extra["lastModelCheckDay"] === "string" ? store.state.extra["lastModelCheckDay"] : undefined,
    setCheckDay: (day) => {
      store.state.extra = { ...store.state.extra, lastModelCheckDay: day }
      store.touch()
    },
  })

  /* ------------------------------------------------------------ 对话 */

  interface RequestBlockEntry {
    fingerprint: string
    path: string
    model: string
    reason: string
    at: number
  }

  function requestBlocklist(): RequestBlockEntry[] {
    const raw = store.state.extra["requestBlocklist"]
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (item): item is RequestBlockEntry =>
        item !== null && typeof item === "object" && typeof (item as RequestBlockEntry).fingerprint === "string",
    )
  }

  function isRequestBlocked(fingerprint: string): boolean {
    return (
      settingsView()["restrictedRequestBlock"] && requestBlocklist().some((item) => item.fingerprint === fingerprint)
    )
  }

  function blockRequest(fingerprint: string, model: string, reason: string): void {
    if (!settingsView()["restrictedRequestBlock"]) return
    const list = requestBlocklist().filter((item) => item.fingerprint !== fingerprint)
    list.push({ fingerprint, path: CODAR_CHAT_PATH, model, reason, at: Date.now() })
    store.state.extra = { ...store.state.extra, requestBlocklist: list.slice(-MAX_REQUEST_BLOCKLIST) }
    store.touch()
  }

  function clearRequestBlocklist(): { ok: true; cleared: number } {
    const cleared = requestBlocklist().length
    store.state.extra = { ...store.state.extra, requestBlocklist: [] }
    store.touch()
    return { ok: true, cleared }
  }

  /**
   * 新会话的选号规则：
   * - 开启轮换：按启用账号列表（store 顺序）循环，游标 `roundRobin` 指向下一个待分配账号；
   * - 未开启轮换：使用指定账号（selectedAccountId），不存在时退到第一个启用账号。
   */
  function pickNewSessionAccount(usable: StoredAccount[]): StoredAccount {
    if (settingsView()["rotate"]) {
      const index = roundRobin % usable.length
      roundRobin = (roundRobin + 1) % usable.length
      return usable[index]
    }
    const selectedId = String(store.state.settings?.["selectedAccountId"] ?? "")
    return usable.find((account) => account.id === selectedId) ?? usable[0]
  }

  /** 会话-账号冲突错误（409）：同一会话只允许使用首次绑定的账号。 */
  function sessionConflict(
    bound: StoredAccount | undefined,
    options: { unavailableReason?: string; attempted?: StoredAccount } = {},
  ): { status: number; payload: Record<string, any> } {
    const boundLabel = accountLabelOf(bound, "未知账号")
    const attemptedLabel = options.attempted !== undefined ? accountLabelOf(options.attempted, "其他账号") : ""
    const reason = options.unavailableReason ?? ""
    const message =
      reason !== ""
        ? `会话已绑定账号「${boundLabel}」，但该账号当前不可用（${reason}）；为防止同一会话跨账号复用，已拒绝转发。请在管理页清除会话绑定后重试。`
        : attemptedLabel !== ""
          ? `会话已绑定账号「${boundLabel}」，拒绝切换到其他账号「${attemptedLabel}」（同一会话只允许使用一个账号）。`
          : `会话已绑定账号「${boundLabel}」，拒绝切换到其他账号（同一会话只允许使用一个账号）。`
    return {
      status: 409,
      payload: {
        error: {
          message,
          type: "session_account_conflict",
          code: "session_account_conflict",
          boundAccountId: bound?.id ?? "",
          boundAccount: boundLabel,
          ...(attemptedLabel !== "" ? { attemptedAccount: attemptedLabel } : {}),
        },
      },
    }
  }

  type SessionAccountResolution =
    | { ok: true; account: StoredAccount; sessionKey: string | null }
    | { ok: false; status: number; payload: Record<string, any> }

  /** 判别联合会话账号解析结果是否失败（后端 tsconfig 为 strict:false，统一用显式守卫收窄）。 */
  function isSessionFailed(
    value: SessionAccountResolution,
  ): value is { ok: false; status: number; payload: Record<string, any> } {
    return value.ok === false
  }

  /**
   * 查询会话的已有绑定：
   * - 未绑定 → 返回 null（由调用方按新会话选号）；
   * - 已绑定且账号可用 → 沿用该账号并刷新 lastSeenAt；
   * - 已绑定但账号不可用（删除/停用/受限/无令牌）→ 返回 409 冲突，绝不回退到其他账号。
   */
  function resolveBoundSession(sessionKey: string): SessionAccountResolution | null {
    const bindings = sessionBindings()
    const existing = bindings[sessionKey]
    if (existing === undefined) return null
    const bound = store.account(existing.accountId)
    const reason = bindingUnavailableReason(bound)
    if (bound === undefined || reason !== "") {
      const conflict = sessionConflict(bound, { unavailableReason: reason })
      return { ok: false, status: conflict.status, payload: conflict.payload }
    }
    existing.lastSeenAt = Date.now()
    bindings[sessionKey] = existing
    writeSessionBindings(bindings)
    return { ok: true, account: bound, sessionKey }
  }

  /**
   * 为「新会话」或无会话标识的请求选号：
   * - 新会话：按轮换/指定规则分配账号，并把「会话 → 账号」绑定写入持久化绑定表；
   * - 无会话标识：沿用原轮换/指定逻辑，但不建立绑定。
   */
  function assignNewSessionAccount(sessionKey: string | null): SessionAccountResolution {
    const usable = enabledAccounts()
    if (usable.length === 0) {
      const restricted = store.state.accounts.some((item) => item.status?.["restricted"] === true)
      return {
        ok: false,
        status: 401,
        payload: {
          error: {
            message: restricted
              ? "codar 没有可用账号：受限账号已停止调度，请在管理页手动解除受限或导入其他账号"
              : "codar 渠道尚未登录账号，请在管理页 /codar 粘贴 JWT 令牌或从本机 Codar 客户端导入",
            type: "login_required",
          },
        },
      }
    }
    const account = pickNewSessionAccount(usable)
    if (sessionKey === null) return { ok: true, account, sessionKey: null }
    const bindings = sessionBindings()
    const now = Date.now()
    bindings[sessionKey] = { accountId: account.id, boundAt: now, lastSeenAt: now }
    writeSessionBindings(bindings)
    return { ok: true, account, sessionKey }
  }

  /**
   * 上游调用前的最后一道校验：会话绑定必须仍然指向即将使用的账号，
   * 且该账号仍然可用；否则返回冲突信息，调用方不得向任何上游发送请求。
   */
  function assertSessionBinding(
    sessionKey: string | null,
    account: StoredAccount,
  ): { status: number; payload: Record<string, any> } | null {
    if (sessionKey === null) return null
    const record = sessionBindings()[sessionKey]
    if (record === undefined) {
      const conflict = sessionConflict(account, { unavailableReason: "会话绑定记录已丢失" })
      return { status: conflict.status, payload: conflict.payload }
    }
    if (record.accountId !== account.id) {
      const conflict = sessionConflict(store.account(record.accountId), { attempted: account })
      return { status: conflict.status, payload: conflict.payload }
    }
    const reason = bindingUnavailableReason(account)
    if (reason !== "") {
      const conflict = sessionConflict(account, { unavailableReason: reason })
      return { status: conflict.status, payload: conflict.payload }
    }
    return null
  }

  /**
   * 请求头 `X-Codar-Account` 显式指定账号时的解析与强制绑定：
   * - 账号不存在 → 400 account_not_found；
   * - 会话已绑定其他账号 → 409 会话-账号冲突（绝不向上游发送）；
   * - 会话未绑定 → 把会话绑定到指定账号（无会话标识时不写绑定）；
   * - 指定账号不可用 → 409（已绑定）或 401/409（新会话）。
   * 返回 null 表示未显式指定，按轮询/指定当前账号流程继续。
   */
  function resolveExplicitAccount(
    sessionKey: string | null,
    headers: Record<string, any> | undefined,
  ): SessionAccountResolution | null {
    const raw = headerValue(headers, "x-codar-account")
    if (raw === "") return null
    // 注意：调用方负责用 isSessionFailed 收窄判别联合。
    const wanted = explicitAccountFromHeaders(headers)
    if (wanted === undefined) {
      return {
        ok: false,
        status: 400,
        payload: {
          error: {
            message: `X-Codar-Account 指定的账号「${raw.slice(0, 64)}」不存在`,
            type: "invalid_request_error",
            code: "account_not_found",
          },
        },
      }
    }
    if (sessionKey !== null) {
      const bindings = sessionBindings()
      const existing = bindings[sessionKey]
      if (existing !== undefined && existing.accountId !== wanted.id) {
        // 同一会话尝试调用第二个账号：立即报错，不向任何上游发送消息。
        const conflict = sessionConflict(store.account(existing.accountId), { attempted: wanted })
        return { ok: false, status: conflict.status, payload: conflict.payload }
      }
      const reason = bindingUnavailableReason(wanted)
      if (reason !== "") {
        const conflict = sessionConflict(wanted, { unavailableReason: reason })
        return { ok: false, status: conflict.status, payload: conflict.payload }
      }
      const now = Date.now()
      bindings[sessionKey] =
        existing !== undefined
          ? { ...existing, lastSeenAt: now }
          : { accountId: wanted.id, boundAt: now, lastSeenAt: now }
      writeSessionBindings(bindings)
      return { ok: true, account: wanted, sessionKey }
    }
    const reason = bindingUnavailableReason(wanted)
    if (reason !== "") {
      const conflict = sessionConflict(wanted, { unavailableReason: reason })
      return { ok: false, status: conflict.status, payload: conflict.payload }
    }
    return { ok: true, account: wanted, sessionKey: null }
  }

  async function handleChat(
    res: ServerResponse,
    body: any,
    model: string,
    signal?: AbortSignal,
    headers?: Record<string, any>,
  ): Promise<void> {
    const originalBody = asRecord(body)
    const fingerprint = requestFingerprint(CODAR_CHAT_PATH, originalBody)
    if (isRequestBlocked(fingerprint)) {
      writeJson(res, 403, {
        error: {
          message: "该请求曾触发 403 账号受限，已列入请求黑名单；可在设置中关闭拦截或清空黑名单",
          type: "account_restricted",
          code: "account_restricted",
        },
      })
      return
    }
    const sessionKey = sessionKeyOf(headers, originalBody)
    // 1) 已绑定会话先判定：绑定账号不可用或指向其它账号时立即报 409 并中止，
    //    不触发模型目录刷新、令牌续期，也绝不向任何上游账号发送消息。
    //    显式账号头优先：若同一会话指定了第二个账号，直接 409。
    let resolved: SessionAccountResolution | null = null
    if (headerValue(headers, "x-codar-account") !== "") {
      resolved = resolveExplicitAccount(sessionKey, headers)
      if (resolved !== null && isSessionFailed(resolved)) {
        writeJson(res, resolved.status, resolved.payload)
        return
      }
    } else if (sessionKey !== null) {
      resolved = resolveBoundSession(sessionKey)
      if (resolved !== null && isSessionFailed(resolved)) {
        writeJson(res, resolved.status, resolved.payload)
        return
      }
    }
    if (await modelCheck.rejectMismatch(res, model)) {
      console.warn(`[codar] 模型名与上游目录不一致：${model}（可用 ${modelCheck.names().length} 个）`)
      return
    }
    // 2) 新会话/无会话请求：按轮询或指定账号选号，新会话写入绑定表。
    let picked = resolved !== null ? resolved : assignNewSessionAccount(sessionKey)
    if (isSessionFailed(picked)) {
      writeJson(res, picked.status, picked.payload)
      return
    }
    const account = (picked as { ok: true; account: StoredAccount }).account
    // 3) 前置拦截：任何账号解析结果若与会话绑定不一致，立即报错，不触发上游请求。
    const preflight = assertSessionBinding(sessionKey, account)
    if (preflight !== null) {
      writeJson(res, preflight.status, preflight.payload)
      return
    }
    let creds = credsOf(account)
    try {
      // ensureSession 在令牌临近过期时会请求 /v1/token/refresh；上面的绑定校验须先于它执行。
      creds = await ensureSession(account)
    } catch {
      /* 续期失败时仍用现有令牌尝试，由上游 401 决定是否标记失效 */
    }
    if (creds.token === "") {
      writeJson(res, 401, {
        error: { message: "codar 账号缺少有效令牌，请在管理页重新导入 JWT", type: "login_required" },
      })
      return
    }
    // 4) 上游调用前最终校验：ensureSession 为异步操作，可能期间账号被停用/受限或绑定被清理；
    //    校验不通过立即返回错误，保证不会把消息发给非绑定账号或任何上游服务。
    const finalCheck = assertSessionBinding(sessionKey, account)
    if (finalCheck !== null) {
      writeJson(res, finalCheck.status, finalCheck.payload)
      return
    }
    const settings = settingsView()
    await handleCodarChat(res, originalBody, model, {
      creds,
      signal,
      identityRewrite: settings["dshIdentityRewrite"],
      identityFirstLineFill: settings["identityFirstLineFill"],
      onLoginRequired: (): void => handleLoginRequired(account.id, "令牌被上游拒绝"),
      onRestricted: (reason, status): void => {
        handleRestricted(account.id, reason)
        if (status === 403) blockRequest(fingerprint, rawModel(model), reason)
      },
    })
  }

  /* ------------------------------------------------------------ 生命周期 */

  if (catalog.length === 0) void refreshCatalog().catch(() => undefined)
  timer = setInterval(() => void maintain(), 60_000)
  timer.unref?.()

  return {
    slug: CODAR_PREFIX,
    prefix: CODAR_PREFIX,
    displayName: CODAR_DISPLAY_NAME,
    router: createChannelRouter(service, { dataDir: options.dataDir }),
    handleChat,
    matchesModel: matchesCodarModel,
    listModels: () => service.listModelsOpenAi(),
    exportBundle: () => service.exportBundle(),
    importBundle: (raw, mode) => service.importBundle(raw, mode),
    async stop() {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      stopLoginBrowser()
      await store.flush()
    },
  }
}

export { rawModel, CODAR_PREFIX }
