/**
 * Codar 会话：令牌导入与身份校验。
 *
 * 上游除令牌外还支持 SMS 验证码 / 微信扫码登录，但均依赖阿里云验证码与手机端，
 * TS 渠道不实现（与 phanthywork 一致，只做凭据粘贴导入）。
 */
import {
  API_BASE,
  TOKEN_PATTERN,
  TOKEN_PATTERN_GLOBAL,
  CodarCreds,
  CodarError,
  codarJsonRequest,
  jwtExpiresAt,
  jwtUsername,
  newCreds,
  safeMessage,
} from "./protocol.ts"

export interface CodarSecret {
  kind: "token"
  token: string
}

/** 从粘贴文本中提取 JWT 令牌（多行 / 逗号 / 任意混合文本，自动去重）。 */
export function extractSecrets(raw: string): CodarSecret[] {
  const seen = new Set<string>()
  const out: CodarSecret[] = []
  for (const match of String(raw ?? "").matchAll(TOKEN_PATTERN_GLOBAL)) {
    const token = match[0].trim()
    if (token !== "" && !seen.has(token)) {
      seen.add(token)
      out.push({ kind: "token", token })
    }
  }
  return out
}

export function identityOf(creds: CodarCreds): string {
  return creds.username !== "" ? creds.username : creds.uid
}

export interface CodarProfile {
  id: string
  username: string
  displayName: string
  email: string
  group: string
  status: string
  createdTime: string
}

/** 校验令牌并取回身份：GET /api/user/self（Bearer 鉴权）。 */
export async function fetchProfile(token: string): Promise<CodarProfile> {
  const out = await codarJsonRequest(API_BASE, "/api/user/self", {
    method: "GET",
    token,
    timeoutMs: 15_000,
  })
  const d = out["data"]
  if (d === null || typeof d !== "object") throw new CodarError(0, "令牌校验失败：上游未返回账号信息")
  const id = String(d["id"] ?? d["username"] ?? d["uid"] ?? "")
  if (id === "") throw new CodarError(0, "令牌校验失败：上游未返回账号身份")
  return {
    id,
    username: String(d["username"] ?? id),
    displayName: String(d["display_name"] ?? d["nickname"] ?? d["username"] ?? id),
    email: String(d["email"] ?? ""),
    group: String(d["group"] ?? ""),
    status: String(d["status"] ?? ""),
    createdTime: String(d["created_time"] ?? ""),
  }
}

/** 导入单条 JWT 令牌：格式校验 → 拉取身份 → 组装凭据。 */
export async function importToken(rawToken: string, _note = ""): Promise<{ creds: CodarCreds; profile: CodarProfile }> {
  const token = String(rawToken ?? "")
    .trim()
    .replace(/^Bearer\s+/i, "")
  if (!TOKEN_PATTERN.test(token)) throw new CodarError(0, "令牌格式无效：应为 JWT（eyJ…）")
  const profile = await fetchProfile(token).catch((error) => {
    throw new CodarError(error instanceof CodarError ? error.status : 0, safeMessage(error, token))
  })
  const claimsUsername = jwtUsername(token)
  const username = profile.username !== "" ? profile.username : claimsUsername
  const creds = newCreds(token)
  creds.username = username
  creds.displayName = profile.displayName !== "" ? profile.displayName : username
  creds.uid = profile.id
  creds.expiresAt = jwtExpiresAt(token)
  return { creds, profile }
}
