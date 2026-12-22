import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import {
  appendParallelCheckin,
  beijingDayKey,
  configureCheckinLogFile,
  readParallelCheckins,
} from "../src/modules/parallel-kit/checkin-log.ts"
import { TEST_ADMIN_KEY, startTestApp } from "./helpers"

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `c2a-${prefix}-`))
}

test("平行渠道签到记录：手动/自动事件追加、按时间倒序读取并限制条数", () => {
  const dir = tempDir("checkin-log")
  const file = join(dir, "parallel-checkin-log.jsonl")
  configureCheckinLogFile(file)
  try {
    appendParallelCheckin({
      channel: "lingxi",
      channelName: "灵犀",
      accountId: "lx-1",
      accountName: "灵犀账号",
      mode: "manual",
      state: "done",
      message: "签到成功，+5 智点",
      points: 5,
      at: 1000,
    })
    appendParallelCheckin({
      channel: "kroworkcn",
      channelName: "KroWork 国内版",
      accountId: "kr-1",
      accountName: "国内版账号",
      mode: "auto",
      state: "error",
      message: "签到失败，请稍后重试",
      points: 0,
      at: 2000,
    })
    appendParallelCheckin({
      channel: "quwork2",
      channelName: "QuWork",
      accountId: "qw-1",
      accountName: "QuWork账号",
      mode: "manual",
      state: "blocked",
      message: "当前不可领取",
      points: null,
      at: 3000,
    })

    const all = readParallelCheckins(10)
    assert.equal(all.length, 3)
    assert.deepEqual(
      all.map((item) => item.channel),
      ["quwork2", "kroworkcn", "lingxi"],
    )
    assert.equal(all[0].mode, "manual")
    assert.equal(all[0].state, "blocked")
    assert.equal(all[0].points, null)
    assert.equal(all[1].mode, "auto")
    assert.equal(all[1].day, beijingDayKey(2000))
    assert.equal(all[2].points, 5)

    const limited = readParallelCheckins(2)
    assert.equal(limited.length, 2)
    assert.equal(limited[0].channel, "quwork2")

    configureCheckinLogFile(join(dir, "missing", "not-found.jsonl"))
    assert.deepEqual(readParallelCheckins(10), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("总览接口 /admin/api/parallel-checkin 汇总今日手动/自动签到记录", async (t) => {
  const app = await startTestApp()
  t.onTestFinished(() => app.close())
  // startTestApp 创建服务端时已把记录文件指向该实例 home。
  appendParallelCheckin({
    channel: "kroworkcn",
    channelName: "KroWork 国内版",
    accountId: "kr-1",
    accountName: "国内版账号",
    mode: "auto",
    state: "done",
    message: "已领取 10 积分",
    points: 10,
  })
  appendParallelCheckin({
    channel: "quwork2",
    channelName: "QuWork",
    accountId: "qw-1",
    accountName: "QuWork账号",
    mode: "manual",
    state: "error",
    message: "QuWork 返回 HTTP 502",
    points: 0,
  })

  const unauthorized = await fetch(`${app.origin}/admin/api/parallel-checkin`)
  assert.equal(unauthorized.status, 401)

  const response = await fetch(`${app.origin}/admin/api/parallel-checkin?limit=10`, {
    headers: { authorization: `Bearer ${TEST_ADMIN_KEY}` },
  })
  assert.equal(response.status, 200)
  const body = (await response.json()) as any
  assert.equal(body.records.length, 2)
  assert.equal(body.records[0].channel, "quwork2")
  assert.equal(body.records[0].mode, "manual")
  assert.equal(body.records[0].state, "error")
  assert.equal(body.records[1].channel, "kroworkcn")
  assert.equal(body.records[1].mode, "auto")
  assert.equal(body.summary.todayTotal, 2)
  assert.equal(body.summary.todayManual, 1)
  assert.equal(body.summary.todayAuto, 1)
  assert.equal(body.summary.todayDone, 1)
  assert.equal(body.summary.todayError, 1)
  assert.deepEqual(body.summary.channels.slice().sort(), ["kroworkcn", "quwork2"])
})
