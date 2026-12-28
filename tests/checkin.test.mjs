// checkin.test.mjs 每日签到的行为契约。
//
// # 回执形状全部来自真机实测（2026-12-27，真实 session）
//
//	GET  https://loomy.xunfei.cn/api/workspace/auth/points-summary
//	     → 200 {success:true, data:{permanent, daily, dailyCheckIn:{...}}}
//	POST https://loomy.xunfei.cn/points/daily-check-in 前缀为 /api/workspace
//	     body {"businessDate":"2026-12-27"}
//     → 200 {success:true, data:{dailyCheckIn:{status:"claimed", amount:2000,
//	          businessDate:"2026-12-27", resetsAt:"2026-12-27T16:00:00.000Z"}}}
//	重复 POST 幂等（同样的 claimed 回执，不重复发积分）。
//	登录失效：HTTP 401 + {success:false, code:"UNAUTHENTICATED", error:"请先登录"}。

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { beijingDate, parseCheckInState } from "../src/checkin.mjs"
import { makeCheckinHook } from "../src/hooks/checkin.mjs"

const SESSION = "c".repeat(32)
const TODAY = "2026-12-27"
const RESETS_AT = "2026-12-27T16:00:00.000Z"
// 北京时间 2026-12-27 10:30（故意避开跨日边界）
const NOW = Date.parse("2026-12-27T10:30:00+08:00")

/** 造 GET points-summary 的回执。state=null ⇒ 回执里没有 dailyCheckIn 字段。 */
function summaryBody(state = null) {
  const data = { permanent: 11976, daily: 2000 }
  if (state) data.dailyCheckIn = state
  return { success: true, data }
}

const claimedToday = (amount = 2000) => ({
  status: "claimed",
  amount,
  businessDate: TODAY,
  resetsAt: RESETS_AT,
})

const availableToday = (amount = 2000) => ({
  status: "available",
  amount,
  businessDate: TODAY,
  resetsAt: RESETS_AT,
})

const WS = "https://loomy.xunfei.cn/api/workspace"
const SUMMARY_FRAGMENT = "/auth/points-summary"
const CHECKIN_FRAGMENT = "/points/daily-check-in"

/**
 * 假上游：按 path 分发回执，calls 记账。
 * handler(entry) 返回 {status?, body} 或现成的 Response。
 */
function fakeUpstream({ summary, checkin } = {}) {
  /** @type {{method: string, url: string, body: any}[]} */
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    calls.push({ method: String(init.method ?? "GET"), url: u, body: init.body })
    const handler = u.includes(SUMMARY_FRAGMENT) ? summary : checkin
    if (!handler) throw new Error(`fakeUpstream: 没有给 ${u} 准备回执`)
    const r = handler({ method: String(init.method ?? "GET"), url: u, body: init.body })
    if (r instanceof Response) return r
    return Response.json(r.body, { status: r.status ?? 200 })
  }
  return { fetchImpl, calls }
}

test("beijingDate 按北京日历算（UTC 已跨日也不受影响）", () => {
  // 北京 2026-12-28 00:30 = UTC 2026-12-27 16:30 —— UTC 还在「昨天」，北京是明天
  assert.equal(beijingDate(Date.parse("2026-12-27T16:30:00Z")), "2026-12-28")
  assert.equal(beijingDate(Date.parse("2026-12-27T15:59:00Z")), "2026-12-27")
  assert.match(beijingDate(), /^\d{4}-\d{2}-\d{2}$/)
})

test("parseCheckInState：核心字段缺一即 null，不猜", () => {
  assert.equal(parseCheckInState(claimedToday()).status, "claimed")
  assert.equal(parseCheckInState(availableToday())?.status, "available")
  assert.equal(parseCheckInState(null), null)
  assert.equal(parseCheckInState({ status: "claimed" }), null, "缺 amount/businessDate/resetsAt")
  assert.equal(parseCheckInState({ status: "claimed", amount: -1, businessDate: TODAY, resetsAt: RESETS_AT }), null)
  assert.equal(parseCheckInState({ status: "claimed", amount: 2e3, businessDate: "2026/12/27", resetsAt: RESETS_AT }), null)
  assert.equal(parseCheckInState({ status: "claimed", amount: 2000, businessDate: TODAY, resetsAt: "not-a-time" }), null)
  // 未来新增的 status 不拒绝（amount 等其余字段齐全即可）
  assert.equal(parseCheckInState({ status: "paused", amount: 2000, businessDate: TODAY, resetsAt: RESETS_AT })?.status, "paused")
})

test("已领（claimed 今天）⇒ done，不发领取请求", async () => {
  const up = fakeUpstream({ summary: () => ({ body: summaryBody(claimedToday()) }) })
  let acquires = 0
  const hook = makeCheckinHook({
    fetchImpl: up.fetchImpl,
    gate: { acquire: async () => void acquires++ },
    now: () => NOW,
  })
  const r = await hook(async () => ({ access: SESSION }), { id: "loomy" })

  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 2000)
  assert.equal(r.until, RESETS_AT)
  assert.ok(!up.calls.some((c) => c.url.includes(CHECKIN_FRAGMENT)), "已领过就不再 POST")
  assert.equal(up.calls.filter((c) => c.url.includes(SUMMARY_FRAGMENT)).length, 1, "只查一次状态")
  assert.equal(acquires, 1, "只有状态查询过闸")
})

test("待领（available）⇒ POST 后 claimed，businessDate 用北京今天、默认基址 workspace", async () => {
  const up = fakeUpstream({
    summary: () => ({ body: summaryBody(availableToday()) }),
    checkin: () => ({ body: { success: true, data: { dailyCheckIn: claimedToday(2000) } } }),
  })
  const hook = makeCheckinHook({ fetchImpl: up.fetchImpl, gate: { acquire: async () => {} }, now: () => NOW })
  const r = await hook(async () => ({ access: SESSION }), { id: "loomy" })

  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 2000)
  assert.equal(r.until, RESETS_AT)
  const post = up.calls.find((c) => c.method === "POST")
  assert.ok(post, "必须发领取请求")
  assert.deepEqual(JSON.parse(post.body), { businessDate: TODAY }, "businessDate 用北京今天")
  assert.ok(String(post.url).startsWith(`${WS}`), `默认基址应是 workspace 网关，实际 ${post.url}`)
})

test("回执里没有 dailyCheckIn 字段 ⇒ 照常尝试领取（未知 ≠ 无需签到）", async () => {
  const up = fakeUpstream({
    summary: () => ({ body: summaryBody(null) }),
    checkin: () => ({ body: { success: true, data: { dailyCheckIn: claimedToday(2000) } } }),
  })
  const hook = makeCheckinHook({ fetchImpl: up.fetchImpl, gate: { acquire: async () => {} }, now: () => NOW })
  const r = await hook(async () => ({ access: SESSION }), { id: "loomy" })
  assert.equal(r.outcome, "claimed")
})

test("409 / FREE_REWARD_VERIFICATION_REQUIRED ⇒ outcome captcha（如实上报，不假装成功）", async () => {
  const up = fakeUpstream({
    summary: () => ({ body: summaryBody(availableToday()) }),
    checkin: () => ({ status: 409, body: { success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED" } }),
  })
  const hook = makeCheckinOption(up)
  const r = await hook(async () => ({ access: SESSION }), { id: "loomy" })
  assert.equal(r.outcome, "captcha")
  assert.ok(r.message)
})

/** 快捷：给一个假上游造一个带假闸的 hook。 */
function makeCheckinOption(up) {
  return makeCheckinHook({ fetchImpl: up.fetchImpl, gate: { acquire: async () => {} }, now: () => NOW })
}

test("登录失效（401 UNAUTHENTICATED）⇒ 抛错且 signIn=expired（宿主据此标「登录失效」）", async () => {
  const up = fakeUpstream({
    summary: () => ({ status: 401, body: { success: false, code: "UNAUTHENTICATED", error: "请先登录" } }),
  })
  const hook = makeCheckinOption(up)
  await assert.rejects(
    hook(async () => ({ access: SESSION }), { id: "loomy" }),
    (e) => e.signIn === "expired" && /登录已失效/.test(e.message),
  )
})

test("状态查询 429 ⇒ 打日志继续领取；领取 429 ⇒ 抛错（宿主当天稍后重试）", async () => {
  // 上半场：状态查询失败不阻断
  const a = fakeUpstream({
    summary: () => ({ status: 429, body: "rate limited" }),
    checkin: () => ({ body: { success: true, data: { dailyCheckIn: claimedToday(2000) } } }),
  })
  const hookA = makeCheckinOption(a)
  assert.equal((await hookA(async () => ({ access: SESSION }), { id: "loomy" })).outcome, "claimed")

  // 下半场：领取被限流 ⇒ 抛错（宿主重试）
  const b = fakeUpstream({
    summary: () => ({ body: summaryBody(availableToday()) }),
    checkin: () => ({ status: 429, body: "rate limited" }),
  })
  const hookB = makeCheckinOption(b)
  await assert.rejects(hookB(async () => ({ access: SESSION }), { id: "loomy" }), /429/)
})

test("summary 说 claimed 但日期是昨天 ⇒ 照常领取今天的（幂等兜底）", async () => {
  const up = fakeUpstream({
    summary: () => ({
      body: summaryBody({ status: "claimed", amount: 2000, businessDate: "2026-12-26", resetsAt: "2026-12-26T16:00:00.000Z" }),
    }),
    checkin: () => ({ body: { success: true, data: { dailyCheckIn: claimedToday(2000) } } }),
  })
  const hook = makeCheckinOption(up)
  const r = await hook(async () => ({ access: SESSION }), { id: "loomy" })
  assert.equal(r.outcome, "claimed")
})

test("每次上游调用前过闸（GET 与 POST 各一次）", async () => {
  const up = fakeUpstream({
    summary: () => ({ body: summaryBody(availableToday()) }),
    checkin: () => ({ body: { success: true, data: { dailyCheckIn: claimedToday(2000) } } }),
  })
  let acquires = 0
  const hook = makeCheckinHook({
    fetchImpl: up.fetchImpl,
    gate: { acquire: async () => void acquires++ },
    now: () => NOW,
  })
  await hook(async () => ({ access: SESSION }), { id: "loomy" })
  assert.equal(acquires, 2, "GET 与 POST 各过一次闸")
})

test("入口装配：LoomyAuthPlugin 的 auth.checkin 可直接调用并领到积分", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "loomy-checkin-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const up = fakeUpstream({
    summary: () => ({ body: summaryBody(availableToday()) }),
    checkin: () => ({ body: { success: true, data: { dailyCheckIn: claimedToday(2000) } } }),
  })
  const real = globalThis.fetch
  globalThis.fetch = up.fetchImpl
  t.after(() => {
    globalThis.fetch = real
  })

  const { LoomyAuthPlugin } = await import("../index.mjs")
  // now 固定成夹具的 2026-12-27,否则「今天」跟着真实日期走,过了 12-27 就报日期不匹配
  const p = await LoomyAuthPlugin({ directory: dir }, { now: () => NOW })
  const r = await p.auth.checkin(async () => ({ access: SESSION }), { id: "loomy" })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 2000)
})
