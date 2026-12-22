import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { createWebServer } from "../src/core/web-server.ts"

function makeRequest(url: string, method = "GET") {
  return { url, method }
}

function makeResponse() {
  return {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: "",
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string) {
      this.headers[name] = value
      return this
    },
    end(chunk = "") {
      this.body += String(chunk)
      this.writableEnded = true
      return this
    },
  }
}

test("插件路由按根路径注册，/admin 前缀请求也能命中并重写 url", async () => {
  const server = createWebServer()
  let seenUrl = ""
  server.service.register({
    kind: "prefix",
    path: "/api/get-it-for-free",
    handler: (req: any, res: any) => {
      seenUrl = req.url
      res.statusCode = 200
      res.end("ok")
    },
  })

  const request = makeRequest("/admin/api/get-it-for-free/summary?x=1")
  assert.equal(server.matches(request), true)
  const response = makeResponse()
  assert.equal(server.dispatch(request, response), true)
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(seenUrl, "/api/get-it-for-free/summary?x=1")
})

test("/admin 前缀不误伤 /administrator 之类的路径", () => {
  const server = createWebServer()
  server.service.register({ kind: "prefix", path: "/api/x", handler: () => {} })

  assert.equal(server.matches(makeRequest("/admin/api/x")), true)
  assert.equal(server.matches(makeRequest("/administrator/api/x")), false)
})

test("原始根路径仍优先按原样命中", () => {
  const server = createWebServer()
  server.service.register({ kind: "prefix", path: "/api/x", handler: () => {} })
  const request = makeRequest("/api/x")
  assert.equal(server.matches(request), true)
})
