// 配置：默认读 ~/.feishu-cc/config.json，可以用环境变量 FEISHU_CC_HOME 换目录
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const HOME_DIR = process.env.FEISHU_CC_HOME || path.join(os.homedir(), '.feishu-cc')
export const CONFIG_PATH = path.join(HOME_DIR, 'config.json')

const DEFAULTS = {
  // 必填：你在这个飞书应用下的 open_id（ou_ 开头）。只有你发的私聊消息会被处理
  ownerOpenId: '',
  // lark-cli 的 profile，留空用默认 profile
  larkProfile: '',
  // lark-cli 可执行文件，留空自动找（会跳过 feishu-cc 自己装的转接脚本）
  larkBin: '',
  // 访问飞书时用的代理，比如 http://127.0.0.1:7890；留空就继承当前环境
  larkProxy: '',
  // 启动 Claude（Haiku 助手、新开的窗口）时固定使用的代理。设了以后代理挂了就直接失败，
  // 不会退回直连；留空就继承当前环境
  claudeProxy: '',
  // 新开窗口时启动 Claude 的命令。想跳过权限确认可以写 "claude --dangerously-skip-permissions"（风险自担）
  claudeCmd: 'claude',
  // 窗口助手（可选，默认关闭）：没指定窗口的消息交给它（用 claude -p 走你的 Claude 订阅，不需要 API Key）
  assistant: { enabled: false, model: 'claude-haiku-4-5-20251001' },
  // 出口 IP 检测：启动 Claude 前检查出口 IP 所在国家，不在列表里就拒绝。默认关闭
  egress: { enabled: false, allowedCountries: ['US'] },
  // 回复里写到的本地文件，要不要由程序自动发过去（默认关，交给窗口里的 Claude 自己发）。Claude 经常漏发时打开
  autoAttachFiles: false,
  // 收到消息时点的表情、用来插队的表情（飞书 emoji_type）
  receiptEmoji: 'INNOCENTSMILE',
  pushEmoji: 'SLAP',
}

function load() {
  let user = {}
  try {
    user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`配置文件 ${CONFIG_PATH} 格式不对：${e.message}`)
  }
  return {
    ...DEFAULTS,
    ...user,
    assistant: { ...DEFAULTS.assistant, ...(user.assistant || {}) },
    egress: { ...DEFAULTS.egress, ...(user.egress || {}) },
  }
}

export const config = load()

export const STATE_DIR = path.join(HOME_DIR, 'state')
export const INBOX_DIR = path.join(HOME_DIR, 'inbox')
// 很多子进程把 STATE_DIR 当工作目录，全新安装时要先建好，否则命令直接起不来
fs.mkdirSync(STATE_DIR, { recursive: true })

// 找真正的 lark-cli：配置里写了就用；否则在 PATH 里找，跳过 feishu-cc 的转接脚本
export function resolveLarkBin() {
  if (config.larkBin) return config.larkBin
  for (const dir of (process.env.PATH || '').split(':').concat(['/opt/homebrew/bin', '/usr/local/bin'])) {
    const p = path.join(dir, 'lark-cli')
    try {
      if (!fs.statSync(p).isFile()) continue
      // 跳过 feishu-cc 的转接脚本（不然会绕回自己）
      if (/feishu-cc[\w-]* 转接/.test(fs.readFileSync(p, 'utf8').slice(0, 300))) continue
      return p
    } catch {}
  }
  try {
    return execFileSync('which', ['lark-cli'], { encoding: 'utf8' }).trim()
  } catch {
    return 'lark-cli'
  }
}

// 把代理地址展开成一组环境变量
export function proxyEnv(url) {
  if (!url) return {}
  const socks = url.replace(/^https?:/, 'socks5:')
  return {
    HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
    ALL_PROXY: url.startsWith('socks') ? url : socks, all_proxy: url.startsWith('socks') ? url : socks,
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
  }
}

export function assertConfigured() {
  if (!config.ownerOpenId) {
    throw new Error(`还没配置 ownerOpenId。在 ${CONFIG_PATH} 里填上你的 open_id（参考 config.example.json），或者运行 node setup.mjs`)
  }
}
