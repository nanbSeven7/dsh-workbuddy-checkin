/**
 * WorkBuddy 每日签到 — host half.
 *
 * 职责：
 *   1. 按本地时间每天自动签到（默认 09:05），失败自动重试；
 *   2. DSH 启动时若今天还没签到，立刻补签，避免“电脑 9 点没开就漏签”；
 *   3. 在 127.0.0.1 上提供一个只读面板 + 手动签到按钮；
 *   4. 记录最近 30 天的签到历史，供面板展示。
 *
 * 登录态来自本机 workbuddy-free 网关保存的 auths/*.json（可用 WORKBUDDY_AUTH_DIR 覆盖）。
 * 请求只依赖 WorkBuddy 官方接口，不修改/不启动客户端。
 */
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import {
  WORKBUDDY_BASE,
  defaultAuthDir,
  readAccounts,
  fetchStatus,
  checkAccount,
} from './workbuddy.js'

export const name = 'dsh-workbuddy-checkin'
export const inject = ['webServer']

const ROUTE_PREFIX = '/x-wb-checkin'
const PANEL_PORT = Number(process.env.DSH_WB_CHECKIN_PORT || 7865)
const PANEL_ORIGIN = `http://127.0.0.1:${PANEL_PORT}`
const SCHEDULE_TIME = process.env.WB_CHECKIN_TIME || '09:05'
const RETRY_MINUTES = Math.max(5, Number(process.env.WB_CHECKIN_RETRY_MINUTES || 20))
const MAX_RETRIES = Math.max(0, Number(process.env.WB_CHECKIN_MAX_RETRIES || 3))
const CATCH_UP = process.env.WB_CHECKIN_CATCH_UP !== '0'
const STARTUP_DELAY_MS = 5_000
const LIVE_TTL_MS = 45_000
const HISTORY_LIMIT = 60
const LOG_LIMIT_BYTES = 512 * 1024

const PAGE_URL = new URL('./page.html', import.meta.url)

function harnessHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function dataDir() {
  return path.join(harnessHome(), 'workbuddy-checkin')
}

function stateFile() {
  return path.join(dataDir(), 'state.json')
}

function logFile() {
  return path.join(dataDir(), 'checkin.log')
}

function dayKey(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function timeLabel(ms) {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

/* ------------------------------------------------------------------ *
 * 状态与日志
 * ------------------------------------------------------------------ */

const state = {
  history: [],
  lastRunAt: 0,
  lastResult: null,
  lastError: '',
  nextRunAt: 0,
  retries: 0,
  running: false,
}

let timer = null
let startupTimer = null
let liveCache = { at: 0, rows: [] }

async function appendLog(line) {
  try {
    await fsp.mkdir(dataDir(), { recursive: true })
    const stamp = new Date().toISOString()
    let existing = ''
    try {
      existing = await fsp.readFile(logFile(), 'utf8')
    } catch {
      existing = ''
    }
    let text = `${existing}${stamp} ${line}\n`
    if (text.length > LOG_LIMIT_BYTES) text = text.slice(-Math.floor(LOG_LIMIT_BYTES / 2))
    await fsp.writeFile(logFile(), text, 'utf8')
  } catch {
    // 日志失败不影响主流程
  }
}

async function loadState() {
  try {
    const text = await fsp.readFile(stateFile(), 'utf8')
    const saved = JSON.parse(text)
    if (Array.isArray(saved.history)) state.history = saved.history.slice(0, HISTORY_LIMIT)
    state.lastRunAt = Number(saved.lastRunAt) || 0
    state.lastResult = saved.lastResult || null
    state.lastError = typeof saved.lastError === 'string' ? saved.lastError : ''
    state.nextRunAt = Number(saved.nextRunAt) || 0
    state.retries = Number(saved.retries) || 0
  } catch {
    // 首次运行没有状态文件是正常的
  }
}

async function persistState() {
  try {
    await fsp.mkdir(dataDir(), { recursive: true })
    const payload = {
      version: 1,
      lastRunAt: state.lastRunAt,
      lastResult: state.lastResult,
      lastError: state.lastError,
      nextRunAt: state.nextRunAt,
      retries: state.retries,
      history: state.history,
    }
    const tmp = `${stateFile()}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
    await fsp.rename(tmp, stateFile())
  } catch {
    // 状态落盘失败不影响签到
  }
}

function pushHistory(entry) {
  state.history.unshift(entry)
  state.history = state.history.slice(0, HISTORY_LIMIT)
}

/* ------------------------------------------------------------------ *
 * 调度
 * ------------------------------------------------------------------ */

function scheduledToday(now = Date.now()) {
  const [hour, minute] = SCHEDULE_TIME.split(':').map((part) => Number(part) || 0)
  const target = new Date(now)
  target.setHours(hour, minute, 0, 0)
  return target.getTime()
}

function nextDailyAt(now = Date.now()) {
  const today = scheduledToday(now)
  if (today > now) return today
  const tomorrow = new Date(today)
  tomorrow.setDate(tomorrow.getDate() + 1)
  return tomorrow.getTime()
}

function armTimer(at) {
  if (timer) clearTimeout(timer)
  const delay = Math.min(Math.max(at - Date.now(), 1_000), 23 * 60 * 60 * 1000)
  timer = setTimeout(() => {
    timer = null
    void runOnce('schedule')
  }, delay)
  if (timer && typeof timer.unref === 'function') timer.unref()
}

/* ------------------------------------------------------------------ *
 * 签到
 * ------------------------------------------------------------------ */

function summarizeResult(results) {
  return results.map((result) => ({
    uid: result.uid,
    nickname: result.nickname,
    checkedIn: Boolean(result.checkedIn),
    claimed: Boolean(result.claimed),
    credit: Number(result.credit) || 0,
    error: result.error || null,
  }))
}

async function runOnce(trigger) {
  if (state.running) return state.lastResult
  state.running = true
  const startedAt = Date.now()
  await appendLog(`[${trigger}] 开始签到`)
  try {
    const accounts = await readAccounts()
    if (!accounts.length) {
      throw new Error(`没有找到 WorkBuddy 登录态：${defaultAuthDir()}`)
    }
    const results = []
    for (const account of accounts) {
      const result = await checkAccount(account, { claimNow: true })
      results.push(result)
      const line = result.error
        ? `失败 uid=${result.uid} ${result.error}`
        : result.claimed
          ? `成功 uid=${result.uid} +${result.credit} 积分，连签 ${result.status ? result.status.streakDays : '?'} 天`
          : `已签到 uid=${result.uid}（今日 +${result.credit}）`
      await appendLog(`[${trigger}] ${line}`)
      pushHistory({
        at: startedAt,
        date: dayKey(startedAt),
        time: timeLabel(startedAt),
        trigger,
        uid: result.uid,
        nickname: result.nickname,
        result: result.error ? 'error' : result.claimed ? 'claimed' : result.checkedIn ? 'already' : 'pending',
        credit: Number(result.credit) || 0,
        message: result.error || (result.claimed ? `签到成功 +${result.credit} 积分` : '今天已签到'),
      })
    }
    const allChecked = results.every((result) => result.checkedIn && !result.error)
    state.lastRunAt = startedAt
    state.lastError = results.filter((result) => result.error).map((result) => `${result.nickname}: ${result.error}`).join('；')
    state.lastResult = { trigger, at: startedAt, results: summarizeResult(results) }
    state.retries = allChecked ? 0 : state.retries + 1
    state.nextRunAt = allChecked || state.retries > MAX_RETRIES ? nextDailyAt(Date.now() + 1_000) : Date.now() + RETRY_MINUTES * 60_000
    liveCache.at = 0
  } catch (error) {
    state.lastRunAt = startedAt
    state.lastError = error && error.message ? error.message : String(error)
    state.lastResult = { trigger, at: startedAt, results: [], error: state.lastError }
    state.retries += 1
    state.nextRunAt = state.retries > MAX_RETRIES ? nextDailyAt(Date.now() + 1_000) : Date.now() + RETRY_MINUTES * 60_000
    pushHistory({
      at: startedAt,
      date: dayKey(startedAt),
      time: timeLabel(startedAt),
      trigger,
      uid: '-',
      nickname: '-',
      result: 'error',
      credit: 0,
      message: state.lastError,
    })
    liveCache.at = 0
    await appendLog(`[${trigger}] 失败 ${state.lastError}`)
  } finally {
    state.running = false
    await persistState()
    armTimer(state.nextRunAt || nextDailyAt())
  }
  return state.lastResult
}

/** 面板读取的实时账号状态（带 45 秒缓存）。 */
async function liveAccounts(force = false) {
  if (!force && Date.now() - liveCache.at < LIVE_TTL_MS && liveCache.rows.length) return liveCache.rows
  const accounts = await readAccounts()
  const rows = []
  for (const account of accounts) {
    const meta = {
      uid: account.uid,
      nickname: account.nickname,
      file: account.file,
      tokenExpiresAt: account.expiresAt ? account.expiresAt * 1000 : 0,
      tokenDaysLeft: account.expiresAt ? Math.floor((account.expiresAt * 1000 - Date.now()) / 86_400_000) : null,
    }
    try {
      const status = await fetchStatus(account)
      rows.push({ ...meta, ok: true, error: null, ...status })
    } catch (error) {
      rows.push({ ...meta, ok: false, error: error.message, checkedIn: false })
    }
  }
  liveCache = { at: Date.now(), rows }
  return rows
}

async function buildSummary({ force = false } = {}) {
  const rows = await liveAccounts(force)
  return {
    ok: true,
    now: Date.now(),
    today: dayKey(Date.now()),
    config: {
      authDir: defaultAuthDir(),
      base: WORKBUDDY_BASE,
      scheduleTime: SCHEDULE_TIME,
      retryMinutes: RETRY_MINUTES,
      maxRetries: MAX_RETRIES,
      catchUp: CATCH_UP,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    schedule: {
      time: SCHEDULE_TIME,
      nextRunAt: state.nextRunAt || nextDailyAt(),
      lastRunAt: state.lastRunAt,
      retries: state.retries,
      running: state.running,
      lastError: state.lastError,
    },
    accounts: rows,
    lastResult: state.lastResult,
    history: state.history.slice(0, 30),
  }
}

/* ------------------------------------------------------------------ *
 * HTTP 面板
 * ------------------------------------------------------------------ */

let pageHtml

async function readPage() {
  if (pageHtml === undefined) pageHtml = await fsp.readFile(PAGE_URL, 'utf8')
  return pageHtml
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  })
  res.end(JSON.stringify(body))
}

function makeHandler() {
  return async function handler(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      let pathname = url.pathname
      if (pathname === ROUTE_PREFIX || pathname.startsWith(`${ROUTE_PREFIX}/`)) {
        pathname = pathname.slice(ROUTE_PREFIX.length)
      }
      pathname = pathname.replace(/\/+$/, '') || '/'

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'content-type',
        })
        res.end()
        return
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = await readPage()
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
        return
      }
      if (req.method === 'GET' && pathname === '/url') {
        sendJson(res, 200, { url: `${PANEL_ORIGIN}/` })
        return
      }
      if (req.method === 'GET' && pathname === '/summary') {
        sendJson(res, 200, await buildSummary())
        return
      }
      if (req.method === 'POST' && pathname === '/claim') {
        await runOnce('manual')
        sendJson(res, 200, await buildSummary({ force: true }))
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      sendJson(res, 500, { error: error && error.message ? error.message : String(error) })
    }
  }
}

export function apply(ctx) {
  const handler = makeHandler()

  // 1) 固定端口的独立面板服务器：侧边栏入口直接打开这个地址。
  //    端口偶尔会被上一个实例/别的进程占着，所以失败后每 30 秒重试一次。
  ctx.effect(() => {
    let server = null
    let retryTimer = null
    let closed = false

    const attempt = () => {
      if (closed) return
      const candidate = http.createServer((req, res) => void handler(req, res))
      candidate.once('error', (error) => {
        void appendLog(`panel server error on :${PANEL_PORT} - ${error && error.message ? error.message : error}`)
        try {
          candidate.close()
        } catch {
          // ignore
        }
        if (closed) return
        retryTimer = setTimeout(attempt, 30_000)
        if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref()
      })
      candidate.listen(PANEL_PORT, '127.0.0.1', () => {
        server = candidate
        void appendLog(`panel server listening on ${PANEL_ORIGIN}`)
      })
    }

    attempt()
    return () => {
      closed = true
      if (retryTimer) clearTimeout(retryTimer)
      try {
        if (server) server.close()
      } catch {
        // 关闭竞态忽略
      }
    }
  }, 'workbuddy-checkin: panel server')

  // 2) 同一份内容挂在 DSH 自己的 webServer 上（Web GUI / 远程访问可用）。
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }),
    'workbuddy-checkin: route',
  )

  // 3) 启动：读状态 -> 补签 -> 排下一次。
  ctx.effect(() => {
    let disposed = false
    void (async () => {
      await loadState()
      if (disposed) return
      if (!state.nextRunAt) state.nextRunAt = nextDailyAt()
      armTimer(state.nextRunAt)
      if (CATCH_UP) {
        startupTimer = setTimeout(() => {
          startupTimer = null
          if (!disposed) void runOnce('startup')
        }, STARTUP_DELAY_MS)
        if (startupTimer && typeof startupTimer.unref === 'function') startupTimer.unref()
      }
      await appendLog(`已加载，下次自动签到 ${timeLabel(state.nextRunAt)}`)
    })()
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      if (startupTimer) clearTimeout(startupTimer)
      timer = null
      startupTimer = null
    }
  }, 'workbuddy-checkin: scheduler')
}
