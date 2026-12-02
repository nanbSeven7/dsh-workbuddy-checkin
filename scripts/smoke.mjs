#!/usr/bin/env node
/**
 * 不带 DSH 的冒烟测试：读取登录态 -> 查今日状态 -> （未签时）签到 -> 再查一次。
 *
 * 用法：
 *   node scripts/smoke.mjs                     # 只读：查状态，不签到
 *   node scripts/smoke.mjs --claim             # 真签（已签时接口会返回 10001，安全）
 *   WORKBUDDY_AUTH_DIR=/path/to/auths node scripts/smoke.mjs
 *
 * 不会写入任何文件，也不会改动登录态。
 */
import { readAccounts, fetchStatus, checkAccount, defaultAuthDir, WORKBUDDY_BASE } from '../lib/workbuddy.js'

const doClaim = process.argv.includes('--claim')

console.log('auth dir :', defaultAuthDir())
console.log('base     :', WORKBUDDY_BASE)
console.log('mode     :', doClaim ? '查状态 + 签到' : '只查状态')
console.log('')

const accounts = await readAccounts()
if (!accounts.length) {
  console.error('没有找到登录态文件（*.json）。请设置 WORKBUDDY_AUTH_DIR，或先用 WorkBuddy 网关登录一次。')
  process.exit(1)
}

let failed = 0
for (const account of accounts) {
  const expires = account.expiresAt ? new Date(account.expiresAt * 1000).toLocaleString('zh-CN') : '未知'
  console.log(`账号 ${account.nickname} (${account.uid.slice(0, 8)}…)  登录态到期：${expires}`)
  try {
    const status = await fetchStatus(account)
    console.log(`  今日：${status.checkedIn ? '已签到' : '未签到'}  连签 ${status.streakDays} 天  今日 +${status.todayCredit}  累计 ${status.totalCredits}`)
  } catch (error) {
    console.log(`  查状态失败：${error.message}`)
    failed++
    continue
  }
  if (!doClaim) continue
  const result = await checkAccount(account, { claimNow: true })
  if (result.error) {
    console.log(`  签到失败：${result.error}`)
    failed++
  } else if (result.claimed) {
    console.log(`  签到成功：+${result.credit} 积分，连签 ${result.status ? result.status.streakDays : '?'} 天`)
  } else {
    console.log(`  今天已签到（今日 +${result.credit}）`)
  }
}

console.log('')
console.log(failed ? `完成，但有 ${failed} 个账号出错` : '完成')
process.exit(failed ? 1 : 0)
