// checkin.mjs Loomy 2.x 的**每日积分签到**接口。
//
// # 为什么这个文件存在（2026-12-27 实测背景）
//
// 本插件按客户端 0.9.39 写成「上游没有签到端点」（AGENTS.md/README 旧结论）。
// 客户端 2.0.2 反编译（app.asar）+ 真机实测推翻了它：2.x 新增「每日积分签到」，
// 端点在 **workspace 网关**（`https://loomy.xunfei.cn`，见 constants.mjs 的说明），
// 旧模型网关 loomyad 上**没有**这条端点（实测 404）：
//
//	GET  {ws}/auth/points-summary   → {success:true, data:{permanent, daily,
//	                                    dailyCheckIn:{status,amount,businessDate,resetsAt}}}
//	POST {ws}/points/daily-check-in → {success:true, data:{dailyCheckIn:{…}}}
//	    body: {"businessDate":"YYYY-MM-DD"}（Asia/Shanghai 的自然日）
//
// 两个端点都认 `token: <session>`（实测；与 loomyad /models 同一条轨），
// 也认 Authorization: Bearer —— 这里统一用 token 轨。
//
// # 回执形状与 loomyad **不同**
//
// workspace 网关的业务失败也是 HTTP 200 之外还可能 4xx：
//
//	200 {success:true,  data:{…}}                     成功
//	4xx {success:false, code:"UNAUTHENTICATED"}       登录失效（HTTP 401）
//	409 {success:false, code:"FREE_REWARD_VERIFICATION_REQUIRED", …}  要安全验证
//
// 判定必须看 `success` / `code`，不能只看状态码（与 loomyad 的「200 + 缺少
// token」同源教训）。实测还确认：**重复 POST 同一 businessDate 是幂等的**
// （返回同样的 claimed 回执，不重复发积分）——所以「先查后领」只是为了让
// magpie 能如实区分「刚领」与「今天早就领过」，不是正确性要求。
//
// # 每日签到积分进的是**每日池**
//
// 实测：签到 +2000 后 `dailyBalance` 变 2000（loomyad 流水 `total` 不变）——
// 奖励进每日赠送池，次日重置。它不产生积分流水记录，所以「查流水判断
// 今天签没签过」这条路不通，状态只能从 points-summary 读。

import { DEFAULT_WORKSPACE_BASE_URL, POINTS_SUMMARY, DAILY_CHECK_IN } from "./constants.mjs"
import { pointsAuth } from "./auth-headers.mjs"

/** 签到接口的错误。`expired=true` 表示上游明确说了登录失效。 */
export class CheckInError extends Error {
  constructor(message, { expired = false, rateLimited = false } = {}) {
    super(message)
    this.name = "CheckInError"
    if (expired) this.expired = true
    if (rateLimited) this.rateLimited = true
  }
}

/**
 * 北京日期（`YYYY-MM-DD`）—— 签到的 `businessDate`。
 *
 * 客户端同款算法（app.asar：`DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai"})`）。
 * 签到按**北京自然日**重置（实测 resetsAt = 北京次日 00:00 的 UTC 时刻），
 * 所以宿主机器在哪个时区都无所谓，日期只按 Asia/Shanghai 算。
 *
 * @param {number|Date} [now] 仅测试注入；缺省取当前时刻
 * @returns {string}
 */
export function beijingDate(now) {
  const d = now === undefined ? new Date() : new Date(now)
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(d)
}

/** `YYYY-MM-DD` 的判定（客户端同一条正则）。 */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 解析 `dailyCheckIn` 回执（照客户端 `dailyCheckInState` 的校验，宽松一档）。
 *
 * 实测两种 status：`available`（今天还没领）与 `claimed`（已领）。
 * 上游将来加新 status 时这里**不拒绝**（多余的字段校验等于把未来的正常回执
 * 拒之门外）；但四个核心字段缺一即判 null —— 调用方拿到 null 要当作
 * 「状态未知」，不许猜。
 *
 * @param {any} raw
 * @returns {null | {status: string, amount: number, businessDate: string, resetsAt: string}}
 */
export function parseCheckInState(raw) {
  if (!raw || typeof raw !== "object") return null
  const status = typeof raw.status === "string" ? raw.status : ""
  const amount = Number(raw.amount)
  const businessDate = typeof raw.businessDate === "string" ? raw.businessDate : ""
  const resetsAt = typeof raw.resetsAt === "string" && Number.isFinite(Date.parse(raw.resetsAt)) ? raw.resetsAt : ""
  if (!status || !Number.isSafeInteger(amount) || amount < 0) return null
  if (!DATE_RE.test(businessDate) || !resetsAt) return null
  return { status, amount, businessDate, resetsAt }
}

/**
 * workspace 网关的根。与 loomyad 的 `pointsRoot` 同一思路：基址就是网关根，
 * 不再开第二个配置项。
 *
 * @param {string} baseUrl
 * @returns {string}
 */
function wsRoot(baseUrl) {
  return String(baseUrl ?? "").replace(/\/+$/, "")
}

/** workspace 回执的读法：`success===true` 才有 data；否则 code+error 就是结论。 */
function readEnvelope(text, location) {
  let env
  try {
    env = JSON.parse(text)
  } catch {
    throw new CheckInError(`loomy: ${location} 回执不是合法 JSON`)
  }
  if (env?.success === true) return env?.data
  const code = String(env?.code ?? "").trim()
  const message = String(env?.error ?? "").trim()
  // 风控：code 与 HTTP 状态**无关**（409 或 200 信封都可能出现），照客户端归一。
  if (code === "FREE_REWARD_VERIFICATION_REQUIRED") {
    const err = new CheckInError("loomy: 上游要求安全验证（极验）")
    err.captcha = true
    throw err
  }
  if (code === "UNAUTHENTICATED" || /登录|请先登录/.test(message)) {
    throw new CheckInError(`loomy: ${location} 登录已失效，请重新登录`, { expired: true })
  }
  const safe = /^[A-Za-z0-9_.:-]{1,64}$/.test(code) && !JSON.stringify(env ?? {}).includes("session") ? code : "未知"
  throw new CheckInError(`loomy: ${location} 失败 ${safe}${message ? ": " + message : ""}`)
}

/**
 * 发一次 workspace 网关请求，返回解出的 `data` 段。
 *
 * 与 points.mjs 的 pointsCall 同一朴素风格：不建类、不重试 —— 重试由宿主
 * （magpie 的签到调度）决定。
 *
 * @param {object} opts
 * @param {string} opts.workspaceBaseUrl
 * @param {{session: string}} opts.auth
 * @param {string} opts.method
 * @param {string} opts.path     相对 workspace 根
 * @param {unknown} [opts.body]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<any>} `data` 段
 */
async function wsCall({ workspaceBaseUrl, auth, method, path, body, fetchImpl, signal }) {
  if (!auth?.session) throw new CheckInError("loomy: 缺少 session（签到的唯一鉴权材料）")
  const headers = new Headers({ Accept: "application/json" })
  pointsAuth(headers, auth)

  /** @type {RequestInit} */
  const init = { method, headers }
  const timeout = AbortSignal.timeout(30_000)
  init.signal = signal ? AbortSignal.any([signal, timeout]) : timeout
  if (body !== undefined) {
    headers.set("Content-Type", "application/json")
    init.body = JSON.stringify(body)
  }

  const url = wsRoot(workspaceBaseUrl) + path
  const doFetch = fetchImpl ?? globalThis.fetch
  const location = `${method} ${path}`
  let resp
  let text
  try {
    resp = await doFetch(url, init)
    text = await resp.text()
  } catch (e) {
    // 上游明确说「登录失效」也走异常路径（fetch 层不会，这里是兜底形状）
    const reason = init.signal.aborted ? (timeout.aborted ? "请求超时（30秒）" : "请求已取消") : "网络请求失败"
    throw new CheckInError(`loomy: ${location} ${reason}`)
  }
  // 429 是瞬时限流：交给宿主当天晚些重试，不当成账号故障
  if (resp.status === 429) throw new CheckInError(`loomy: ${location} HTTP 429（限流，稍后重试）`, { rateLimited: true })

  // 4xx/5xx 的正文里可能藏着 JSON 信封（登录失效/风控码在 body 里，不在状态码上）。
  // 先按信封读：UNAUTHENTICATED（401 正文）/ FREE_REWARD_VERIFICATION_REQUIRED（409 正文）
  // 都在 readEnvelope 里归一；读不出信封（纯文本 404 等）再退回「HTTP <status>」。
  if (!resp.ok) {
    try {
      await readEnvelope(text, location)
      // 状态 4xx/5xx 但信封 success:true —— 形状自相矛盾，按状态码处理（不信正文）
      throw new CheckInError(`loomy: ${location} HTTP ${resp.status}`)
    } catch (e) {
      if (e instanceof CheckInError) throw e
      throw new CheckInError(`loomy: ${location} HTTP ${resp.status}`)
    }
  }
  return readEnvelope(text, location)
}

/**
 * 查签到状态（顺带拿两池余额）。
 *
 * ⚠ 回执里**没有** dailyCheckIn 字段 ≠ 没有签到活动：可能只是该账号还没
 * 参与过、或上游还没下发。调用方必须把「没有字段」当**未知**处理（照常尝试
 * 领取，幂等的 POST 会给出最终结论），不许当成「无需签到」。
 *
 * @param {object} opts 同 wsCall
 * @returns {Promise<{state: (ReturnType<typeof parseCheckInState>), permanent: number|null, daily: number|null}>}
 */
export async function fetchCheckInState(opts) {
  const data = await wsCall({ ...opts, method: "GET", path: POINTS_SUMMARY })
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
  return {
    state: parseCheckInState(data?.dailyCheckIn),
    permanent: num(data?.permanent),
    daily: num(data?.daily),
  }
}

/**
 * 领今日签到。**幂等**：今天已领时上游返回同样的 claimed 回执。
 *
 * @param {object} opts 同 wsCall，另加：
 * @param {string} [opts.businessDate] 仅测试注入；缺省 = 北京今天
 * @returns {Promise<{claimed: true, amount: number, businessDate: string, resetsAt: string}>}
 * @throws {CheckInError} `captcha=true`（409 要安全验证）/ `expired=true`（登录失效）/
 *   其余为网络或上游失败（宿主当天稍后会重试）
 */
export async function claimDailyCheckIn(opts) {
  const businessDate = String(opts.businessDate ?? "").trim() || beijingDate()
  const data = await wsCall({ ...opts, method: "POST", path: DAILY_CHECK_IN, body: { businessDate } })
  const state = parseCheckInState(data?.dailyCheckIn)
  if (!state) throw new CheckInError("loomy: POST daily-check-in 回执里没有可读的 dailyCheckIn")
  if (state.status !== "claimed") {
    // 实测见过的非 claimed 只在「回执未确认」形态；幂等重试是安全处置
    throw new CheckInError(`loomy: 签到回执状态 ${JSON.stringify(state.status)}，未确认领取`)
  }
  if (state.businessDate !== businessDate) {
    // 自己发的日期与回执不一致 = 两边「今天」对不上（时钟/时区抖动）。
    // 不许按 claimed 上报：宿主重试一次即可对齐。
    throw new CheckInError(`loomy: 签到日期不匹配（发 ${businessDate}、回执 ${state.businessDate}）`)
  }
  return { claimed: true, amount: state.amount, businessDate: state.businessDate, resetsAt: state.resetsAt }
}
