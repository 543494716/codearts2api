import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import {
  ASTRO_WECHAT_QR_TTL_MS,
  createWechatFd,
  createWechatQrLogin,
  parseWechatScan,
  pickModelKey,
} from "../src/modules/astudio2/server/astron/qr-login.ts"

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("astudio2 扫码：fd 为 8 位票据", () => {
  const fd = createWechatFd()
  assert.match(fd, /^[A-Za-z0-9]{8}$/u)
  assert.notEqual(createWechatFd(), createWechatFd())
})

test("astudio2 扫码：parseWechatScan 兼容 uid/ssoUrl 两种形态", () => {
  const scan = parseWechatScan({
    headimgurl: "https://thirdwx.qlogo.cn/a.png",
    infoList: [
      { uid: "acc-1", ssoSessionId: "sso-1", username: "张三" },
      {
        ssoUrl: "https://sso.xfyun.cn/login/setcookies?account_id=acc-2&ssoSessionId=sso-2",
      },
      { uid: "broken" },
    ],
  })
  assert.deepEqual(scan.accounts, [
    { accountId: "acc-1", ssoSessionId: "sso-1", username: "张三" },
    { accountId: "acc-2", ssoSessionId: "sso-2" },
  ])
  assert.equal(scan.avatar, "https://thirdwx.qlogo.cn/a.png")
})

test("astudio2 扫码：pickModelKey 优先 current，其次 default，再取第一条", () => {
  const rows = [
    { api_key: "k-1" },
    { api_key: "k-2", is_default: true },
    { api_key: "k-3", is_current: true },
  ]
  assert.equal(pickModelKey(rows), "k-3")
  assert.equal(pickModelKey([{ api_key: "a" }, { api_key: "b", is_default: true }]), "b")
  assert.equal(pickModelKey([{ api_key: "a" }]), "a")
  assert.equal(pickModelKey([{ is_current: true }]), undefined)
})

function makeLogin(script: {
  qr?: () => Response
  uids?: () => Response
  configs?: () => Response
  image?: () => Response
}) {
  const calls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    if (url.includes("scanlogin/qrcode")) return script.qr?.() ?? json({ code: 0, data: "https://mp.weixin.qq.com/qr.png" })
    if (url.includes("scanlogin/uids")) {
      return (
        script.uids?.() ??
        json({ code: 0, data: { infoList: [{ uid: "acc-1", ssoSessionId: "sso-1" }] } })
      )
    }
    if (url.startsWith("https://mp.weixin.qq.com/")) {
      return script.image?.() ?? new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } })
    }
    if (url.includes("/bot/models/configs")) {
      return script.configs?.() ?? json({ code: 0, data: [{ api_key: "model-key", is_current: true }] })
    }
    return new Response("not found", { status: 404 })
  }) as typeof fetch
  return { calls, fetchImpl }
}

test("astudio2 扫码：start 拉取二维码并转 data URL", async () => {
  const { fetchImpl } = makeLogin({})
  let nowMs = 1_000
  const login = createWechatQrLogin({ fetchImpl, now: () => nowMs })
  const started = await login.start()
  assert.equal(started.status, "ok")
  if (started.status !== "ok") return
  assert.match(started.image, /^data:image\/png;base64,/u)
  assert.equal(started.expiresAtMs, nowMs + ASTRO_WECHAT_QR_TTL_MS)
  nowMs += ASTRO_WECHAT_QR_TTL_MS + 1
  assert.deepEqual(await login.poll({ fd: started.fd }), { status: "expired" })
})

test("astudio2 扫码：start 拒绝非微信域名的二维码地址", async () => {
  const { fetchImpl } = makeLogin({ qr: () => json({ code: 0, data: "https://evil.example/qr.png" }) })
  const login = createWechatQrLogin({ fetchImpl })
  assert.deepEqual(await login.start(), { status: "unavailable" })
})

test("astudio2 扫码：poll 从 pending → unbound → authenticated", async () => {
  let uids = 0
  const { fetchImpl } = makeLogin({
    uids: () => {
      uids += 1
      if (uids === 1) return json({ code: -1 })
      if (uids === 2) return json({ code: 0, data: { infoList: [] } })
      return json({
        code: 0,
        data: {
          headimgurl: "https://thirdwx.qlogo.cn/a.png",
          infoList: [{ uid: "acc-1", ssoSessionId: "sso-1", username: "张三" }],
        },
      })
    },
  })
  const login = createWechatQrLogin({ fetchImpl })
  const started = await login.start()
  assert.equal(started.status, "ok")
  if (started.status !== "ok") return
  assert.deepEqual(await login.poll({ fd: started.fd }), { status: "pending" })
  assert.deepEqual(await login.poll({ fd: started.fd }), { status: "unbound" })
  assert.deepEqual(await login.poll({ fd: started.fd }), {
    status: "authenticated",
    credentials: {
      accountId: "acc-1",
      ssoSessionId: "sso-1",
      modelBearerToken: "model-key",
      nickname: "张三",
      avatar: "https://thirdwx.qlogo.cn/a.png",
    },
  })
  // 完成后票据被销毁，再轮询即过期
  assert.deepEqual(await login.poll({ fd: started.fd }), { status: "expired" })
})

test("astudio2 扫码：一个微信绑定多个账号时需要选择 accountId", async () => {
  const { fetchImpl, calls } = makeLogin({
    uids: () =>
      json({
        code: 0,
        data: {
          infoList: [
            { uid: "acc-1", ssoSessionId: "sso-1", username: "一号" },
            { uid: "acc-2", ssoSessionId: "sso-2", username: "二号" },
          ],
        },
      }),
  })
  const login = createWechatQrLogin({ fetchImpl })
  const started = await login.start()
  assert.equal(started.status, "ok")
  if (started.status !== "ok") return
  const selected = await login.poll({ fd: started.fd })
  assert.deepEqual(selected, {
    status: "select-account",
    accounts: [
      { accountId: "acc-1", username: "一号" },
      { accountId: "acc-2", username: "二号" },
    ],
  })
  const done = await login.poll({ fd: started.fd, accountId: "acc-2" })
  assert.equal(done.status, "authenticated")
  if (done.status === "authenticated") assert.equal(done.credentials.ssoSessionId, "sso-2")
  assert.ok(calls.some((url) => url.includes("/bot/models/configs")))
})

test("astudio2 扫码：无 model key 返回 no-credential，会话失效返回 expired", async () => {
  const noKey = makeLogin({ configs: () => json({ code: 0, data: [] }) })
  const loginA = createWechatQrLogin({ fetchImpl: noKey.fetchImpl })
  const startedA = await loginA.start()
  assert.equal(startedA.status, "ok")
  if (startedA.status === "ok") {
    const result = await loginA.poll({ fd: startedA.fd })
    assert.equal(result.status, "no-credential")
  }

  const dead = makeLogin({ configs: () => json({ code: 80000 }) })
  const loginB = createWechatQrLogin({ fetchImpl: dead.fetchImpl })
  const startedB = await loginB.start()
  assert.equal(startedB.status, "ok")
  if (startedB.status === "ok") {
    const result = await loginB.poll({ fd: startedB.fd })
    assert.equal(result.status, "expired")
  }
})

test("astudio2 扫码：非法 fd 直接视为过期", async () => {
  const { fetchImpl } = makeLogin({})
  const login = createWechatQrLogin({ fetchImpl })
  assert.deepEqual(await login.poll({ fd: "bad fd" }), { status: "expired" })
})
