// hooks/checkin.mjs `auth.checkin` 钩子 —— magpie 宿主的每日签到调度会调它。
//
// # 契约（抄自 magpie 宿主 host-894a2c9eaf21.js 的注释，即事实真源）
//
//	auth.checkin(getAuth, provider) → {
//	  outcome: "claimed"（刚领） | "done"（今天早就领过） |
//	    "ineligible" | "inactive"（上游没开签到/该号没资格） |
//	    "captcha"（上游要安全验证：用户只能去 Loomy 客户端里签，插件不代答） |
//	    "action_required" | "failed",
//	  credit?  这次给了多少积分
//	  message? 给用户看的短说明（≤300 字，宿主会截断）
//	  until?   供应商自己的「一天」何时翻篇（RFC 3339 或 epoch ms）——
//	           Loomy 按**北京自然日**翻篇，用上游回的 resetsAt 最准
//	  signIn?: "expired" | "kept" | "renewed"
//	}
//
// magpie 每个北京日对每个账号问一次；失败当天还会重试；抛异常 = 失败。
// 宿主在调用前会核对账号还登录着，所以这里的 getAuth() 正常都有 access。
//
// # 与 rate-gate 的关系（AGENTS.md 坑 #27 的纪律延伸）
//
// 签到是**真实上游调用**，必须过进程级令牌桶（rate-gate.mjs 文件头点名了
// 「签到」是闸后的路径之一）。与面板共享同一个单例：午夜 0 点宿主对整池
// 账号同时调度时，301 个号 × 2 次请求被摊平成 ~40 次/秒，不会挤爆上游。
// 它不是并发上限 —— 用户把并发调多高，闸就多宽。

import { beijingDate, fetchCheckInState, claimDailyCheckIn } from "../checkin.mjs"
import { DEFAULT_WORKSPACE_BASE_URL } from "../constants.mjs"
import { sharedRateGate } from "../rate-gate.mjs"

/**
 * 构建 `auth.checkin` 钩子。
 *
 * @param {{workspaceBaseUrl?: string, fetchImpl?: typeof fetch, log?: object,
 *   gate?: {acquire: () => Promise<void>}, now?: () => number}} [opts]
 *   `gate` / `now` 仅测试注入。
 * @returns {(getAuth: () => Promise<any>, provider?: any) => Promise<object>}
 */
export function makeCheckinHook(opts = {}) {
  const doFetch = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const log = opts.log ?? console
  const gate = opts.gate ?? sharedRateGate()
  const now = typeof opts.now === "function" ? opts.now : () => Date.now()

  /**
   * 把 CheckInError 的三种标记翻译成宿主要的形状。
   *
   * @param {any} e
   * @returns {object} 宿主契约的返回值；null = 该异常按原样抛给宿主
   */
  function verdictOf(e) {
    if (e?.captcha) {
      return {
        outcome: "captcha",
        message: "上游要求安全验证，请在 Loomy 客户端里完成今天的签到（明天可能恢复自动）",
      }
    }
    if (e?.expired) {
      const err = new Error(e.message)
      // 宿主契约：错误对象带 signIn="expired" ⇒ magpie 把该账号标成「登录失效」，
      // 不再当天重试（重试一个过期 session 只是重复失败）。
      err.signIn = "expired"
      return err
    }
    return null
  }

  return async function checkin(getAuth, _provider) {
    const auth = await getAuth()
    const session = auth?.access
    if (!session) {
      const err = new Error("loomy: 签到时没有可用凭证")
      err.signIn = "expired"
      throw err
    }

    const wsBase = String(opts.workspaceBaseUrl ?? "").trim() || DEFAULT_WORKSPACE_BASE_URL
    const common = { workspaceBaseUrl: wsBase, auth: { session }, fetchImpl: doFetch }
    // ① 状态查询（1 次 GET）：为了让宿主能如实区分「刚领」与「今天早就领过」。
    //    状态读不到（字段缺失/回执异常）**不阻断**：领取是幂等的 POST，直接领。
    /** @type {any} */
    let state = null
    try {
      await gate.acquire()
      const found = await fetchCheckInState(common)
      state = found?.state ?? null
    } catch (e) {
      const mapped = verdictOf(e)
      if (mapped) throw mapped
      // 状态查询的网络/限流失败不放弃 —— POST 一步再试
      log?.warn?.(`loomy: 签到状态查询失败，改为直接领取: ${e?.message ?? e}`)
    }

    // ② 已领（今天的 claimed）⇒ 如实回 done；别再发 POST
    const today = beijingDate(now())
    if (state && state.status === "claimed" && state.businessDate === today) {
      return {
        outcome: "done",
        credit: state.amount,
        until: state.resetsAt,
        message: `今日已签到（+${state.amount}）`,
      }
    }

    // ③ 领取（1 次 POST，幂等）
    try {
      await gate.acquire()
      const r = await claimDailyCheckIn({ ...common, businessDate: today })
      return {
        outcome: "claimed",
        credit: r.amount,
        until: r.resetsAt,
        message: `每日签到 +${r.amount} 积分`,
      }
    } catch (e) {
      const mapped = verdictOf(e)
      if (mapped) return mapped
      throw e
    }
  }
}

