/**
 * WorkBuddy 签到核心逻辑（与 DSH 解耦，便于单独测试）。
 *
 * WorkBuddy 客户端的每日签到实际是两次 HTTP 调用（与客户端 buildHeaders 一致）：
 *
 *   POST {base}/v2/billing/meter/checkin-activity-status   -> 今日是否已签、连签、积分
 *   POST {base}/v2/billing/meter/daily-checkin             -> 领取当日 100 积分
 *
 * 请求头只需要：Authorization: Bearer <accessToken> + X-User-Id: <uid>。
 * 客户端另外会带 Turing 风控头（X-Device-Token），实测这两支接口不强制要求；
 * 已签到再次领取会返回 HTTP 400 / code 10001，可安全重试（幂等）。
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const WORKBUDDY_BASE = (process.env.WORKBUDDY_BASE || 'https://www.workbuddy.cn').replace(/\/+$/, '')
export const REQUEST_TIMEOUT_MS = Number(process.env.WORKBUDDY_TIMEOUT_MS || 20_000)
export const CLAIMED_CODE = 10001

/** 网关（workbuddy-free）保存账号登录态的目录，插件从这里读取 accessToken。 */
export function defaultAuthDir() {
  if (process.env.WORKBUDDY_AUTH_DIR) return process.env.WORKBUDDY_AUTH_DIR
  return path.join(os.homedir(), 'Documents', 'workbuddy-gateway', 'auths')
}

/**
 * 读取账号池里的所有登录态，按文件修改时间倒序（最新的优先）。
 * 同一个 uid 只保留最新的一份。
 *
 * @returns {Promise<Array<{file:string, uid:string, nickname:string, accessToken:string,
 *   refreshToken:string, expiresAt:number, domain:string, mtimeMs:number}>>}
 */
export async function readAccounts(dir = defaultAuthDir()) {
  let names
  try {
    names = await fsp.readdir(dir)
  } catch {
    return []
  }
  const accounts = []
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json')) continue
    const file = path.join(dir, name)
    try {
      const [stat, text] = await Promise.all([fsp.stat(file), fsp.readFile(file, 'utf8')])
      const raw = JSON.parse(text)
      const auth = raw.auth || {}
      const account = raw.account || {}
      const accessToken = auth.accessToken
      const uid = account.uid || auth.uid
      if (typeof accessToken !== 'string' || !accessToken || typeof uid !== 'string' || !uid) continue
      accounts.push({
        file,
        uid,
        nickname: account.nickname || uid.slice(0, 8),
        accessToken,
        refreshToken: auth.refreshToken || '',
        expiresAt: Number(auth.expiresAt) || 0,
        domain: auth.domain || '',
        mtimeMs: stat.mtimeMs,
      })
    } catch {
      // 读不动/格式不对的账号文件直接跳过，不影响其它账号。
    }
  }
  accounts.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const seen = new Set()
  return accounts.filter((account) => {
    if (seen.has(account.uid)) return false
    seen.add(account.uid)
    return true
  })
}

export class CheckinError extends Error {
  constructor(message, { status = 0, code = 0, cause } = {}) {
    super(message)
    this.name = 'CheckinError'
    this.status = status
    this.code = code
    this.cause = cause
  }
}

/**
 * 统一 POST。返回 { status, body }；HTTP 非 2xx 也返回，由调用方按 body.code 判定。
 */
async function postJson(account, pathname, body = {}) {
  let response
  try {
    response = await fetch(`${WORKBUDDY_BASE}${pathname}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${account.accessToken}`,
        'x-user-id': account.uid,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    const reason = error && error.name === 'TimeoutError' ? '请求超时' : (error && error.message) || String(error)
    throw new CheckinError(`网络错误：${reason}`, { cause: error })
  }
  const text = await response.text()
  let parsed
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    throw new CheckinError(`接口返回非 JSON（HTTP ${response.status}）：${text.slice(0, 160)}`, { status: response.status })
  }
  return { status: response.status, body: parsed }
}

function assertAuth(response, account) {
  if (response.status === 401 || response.status === 403) {
    throw new CheckinError(
      `登录态已失效（HTTP ${response.status}），请打开 WorkBuddy 客户端或 workbuddy-free 网关重新登录`,
      { status: response.status, code: response.body && response.body.code },
    )
  }
  if (response.status >= 500) {
    throw new CheckinError(`服务端错误 HTTP ${response.status}`, { status: response.status })
  }
  if (response.body && response.body.code !== 0 && !response.body.data) {
    throw new CheckinError(response.body.msg || `接口返回 code=${response.body.code}`, {
      status: response.status,
      code: response.body.code,
    })
  }
  return response.body && response.body.data
}

/** 今日签到状态。 */
export async function fetchStatus(account) {
  const response = await postJson(account, '/v2/billing/meter/checkin-activity-status')
  const data = assertAuth(response, account)
  return {
    active: Boolean(data.active),
    checkedIn: Boolean(data.today_checked_in),
    dailyCredit: Number(data.daily_credit) || 0,
    todayCredit: Number(data.today_credit) || 0,
    streakDays: Number(data.streak_days) || 0,
    totalCredits: Number(data.total_credits) || 0,
    checkinDates: Array.isArray(data.checkin_dates) ? data.checkin_dates : [],
    startTime: data.start_time || '',
    endTime: data.end_time || '',
    activityName: data.activity_name || '',
    themeName: data.theme_name || '',
  }
}

/**
 * 领取今日积分。
 * 已领取时返回 { already: true }，不视为失败。
 */
export async function claim(account) {
  const response = await postJson(account, '/v2/billing/meter/daily-checkin')
  if (response.body && response.body.code === CLAIMED_CODE) {
    return { already: true, credit: 0, message: response.body.msg || '今天已签到' }
  }
  if (response.status === 401 || response.status === 403) {
    throw new CheckinError(`登录态已失效（HTTP ${response.status}）`, { status: response.status })
  }
  if (!response.body || response.body.code !== 0) {
    throw new CheckinError((response.body && response.body.msg) || `签到失败（HTTP ${response.status}）`, {
      status: response.status,
      code: response.body && response.body.code,
    })
  }
  const data = response.body.data || {}
  return {
    already: false,
    credit: Number(data.credit) || 0,
    streakDays: Number(data.streak_days) || 0,
    isStreakDay: Boolean(data.is_streak_day),
    message: '签到成功',
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 对单个账号完成“查询 -> 需要时领取 -> 复核”的完整流程。
 *
 * @returns {Promise<{uid:string, nickname:string, checkedIn:boolean, claimed:boolean,
 *   credit:number, status:object|null, error:string|null}>}
 */
export async function checkAccount(account, { claimNow = true } = {}) {
  const base = { uid: account.uid, nickname: account.nickname }
  let status
  try {
    status = await fetchStatus(account)
  } catch (error) {
    return { ...base, checkedIn: false, claimed: false, credit: 0, status: null, error: error.message }
  }
  if (status.checkedIn) {
    return { ...base, checkedIn: true, claimed: false, credit: status.todayCredit, status, error: null }
  }
  if (!claimNow) {
    return { ...base, checkedIn: false, claimed: false, credit: 0, status, error: null }
  }
  let result
  try {
    result = await claim(account)
  } catch (error) {
    return { ...base, checkedIn: false, claimed: false, credit: 0, status, error: error.message }
  }
  // 服务端状态可能有一两秒延迟，复核一次以免误报“未签到”。
  let confirmed = status
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await sleep(1200)
    try {
      confirmed = await fetchStatus(account)
    } catch {
      break
    }
    if (confirmed.checkedIn) break
  }
  return {
    ...base,
    checkedIn: Boolean(confirmed && confirmed.checkedIn),
    claimed: !result.already,
    credit: result.credit || (confirmed && confirmed.todayCredit) || 0,
    status: confirmed,
    error: null,
  }
}

/** 对整个账号池依次签到。 */
export async function runRound(accounts, options = {}) {
  const results = []
  for (const account of accounts) {
    results.push(await checkAccount(account, options))
  }
  return results
}
