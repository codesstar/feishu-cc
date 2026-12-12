// 出口 IP 检测（可选，config.egress.enabled）：通过 Claude 实际走的线路（config.claudeProxy，没配就是当前环境）
// 查出口国家。不在 allowedCountries 里、或者查不到，就不允许启动 Claude（窗口助手、新开窗口）。宁可多拦，不放过
import { execFile } from 'node:child_process'
import { config, proxyEnv } from './config.mjs'

export const EGRESS_ENABLED = Boolean(config.egress.enabled)
const PROXY = config.claudeProxy
const ALLOWED_COUNTRIES = (config.egress.allowedCountries || []).map((c) => String(c).toUpperCase())
const CACHE_MS = 60 * 1000
const SOURCES = [
  { url: 'https://ipinfo.io/json', pick: (j) => ({ ip: j.ip, country: j.country, where: [j.city, j.org].filter(Boolean).join(' / ') }) },
  { url: 'https://ipapi.co/json/', pick: (j) => ({ ip: j.ip, country: j.country_code || j.country, where: [j.city, j.org].filter(Boolean).join(' / ') }) },
]

let cache = null // { ok, ip, country, where, reason, at }

function curlJson(url) {
  return new Promise((resolve, reject) => {
    const args = ['-s', '--max-time', '6', ...(PROXY ? ['-x', PROXY] : []), url]
    execFile('curl', args, { timeout: 8000, env: { ...process.env, ...proxyEnv(PROXY) } }, (err, stdout) => {
      if (err) return reject(new Error(err.code === 7 ? `代理 ${PROXY || ''} 连不上` : `查询失败（${err.code ?? err.message}）`))
      try {
        resolve(JSON.parse(stdout))
      } catch {
        reject(new Error('查询结果不是 JSON'))
      }
    })
  })
}

// 返回 { ok, ip, country, where, reason }
export async function checkEgress({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache
  let result = null
  const errors = []
  for (const s of SOURCES) {
    try {
      const info = s.pick(await curlJson(s.url))
      if (!info.country) throw new Error('没查到国家')
      const ok = ALLOWED_COUNTRIES.includes(String(info.country).toUpperCase())
      result = { ok, ...info, reason: ok ? '' : `出口 IP ${info.ip} 在 ${info.country}（${info.where}），不在允许的地区（${ALLOWED_COUNTRIES.join('、')}）` }
      break
    } catch (e) {
      errors.push(e.message)
    }
  }
  if (!result) result = { ok: false, reason: `查不到出口 IP：${errors.join('；')}` }
  cache = { ...result, at: Date.now() }
  return cache
}

export class EgressError extends Error {}

// 不通过就抛 EgressError，错误信息直接给人看
export async function assertEgress() {
  if (!EGRESS_ENABLED) return { ok: true }
  const r = await checkEgress()
  if (!r.ok) throw new EgressError(`网络保底检测没通过，没有启动 Claude：${r.reason}。检查一下代理和网络线路。`)
  return r
}

// 后台每分钟查一次，用的时候直接拿缓存，不拖慢回复
export function startEgressMonitor(onChange) {
  if (!EGRESS_ENABLED) return null
  let last = null
  const tick = async () => {
    const r = await checkEgress({ force: true })
    if (last !== null && last !== r.ok) onChange?.(r)
    last = r.ok
  }
  tick()
  return setInterval(tick, CACHE_MS - 5000)
}

export function egressSummary(r) {
  const when = new Date(r.at + 8 * 3600 * 1000).toISOString().slice(11, 19)
  return r.ok
    ? `网络正常：出口 IP ${r.ip}，${r.country}（${r.where}），北京时间 ${when} 检测`
    : `网络异常：${r.reason}（北京时间 ${when} 检测）`
}
