// AI 适配：Claude Code
// 一个 AI 适配要提供：findPid / readInfo / label / state / prepareInput / turnMarker / turnResult / launchCommand
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config, proxyEnv } from '../config.mjs'
import { fileSize, turnResult as readTurn, pendingQuestion as readQuestion } from '../transcript.mjs'

export const name = 'claude-code'

const HOME = os.homedir()
const CC_SESSIONS = path.join(HOME, '.claude/sessions')
const CC_PROJECTS = path.join(HOME, '.claude/projects')

// Claude Code 给每个运行中的会话写一个状态文件：{ sessionId, cwd, status: idle|busy, name, nameSource, entrypoint, ... }
export function readInfo(pid) {
  try {
    return JSON.parse(fs.readFileSync(path.join(CC_SESSIONS, `${pid}.json`), 'utf8'))
  } catch {
    return null
  }
}

// tty 上跑着的交互式 claude 进程 pid。
// 跳过 claude -p（entrypoint 是 sdk-cli）：feishu-cc 的窗口助手就是这么起的，也会挂在同一个 tty 上
export function findPid(tty) {
  try {
    const out = execFileSync('ps', ['-t', tty.replace('/dev/', ''), '-o', 'pid=,comm='], { encoding: 'utf8' })
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/)
      if (!m || path.basename(m[2]) !== 'claude') continue
      const info = readInfo(Number(m[1]))
      if (info && info.entrypoint && info.entrypoint !== 'cli') continue
      return Number(m[1])
    }
  } catch {}
  return null
}

export function transcriptPath(sessionId) {
  if (!sessionId) return null
  for (const dir of fs.readdirSync(CC_PROJECTS)) {
    const p = path.join(CC_PROJECTS, dir, `${sessionId}.jsonl`)
    if (fs.existsSync(p)) return p
  }
  return null
}

// 标题去掉 Claude 的状态符号和 " (node)" 后缀；没名字就用工作目录
function cleanTitle(title, cwd) {
  let t = (title || '').replace(/^[^\p{L}\p{N}]+/u, '').replace(/\s*\((node|claude)\)\s*$/, '').trim()
  if (!t || t === 'node' || t === 'claude') t = `node · ${cwd ? cwd.replace(HOME, '~') : '?'}`
  return t
}

// 窗口名优先级：终端里手动改的标签名 > -n 或 /rename 起的名字 > 标签当前标题 > node · 工作目录
export function label(pane, info) {
  return pane.override || (info?.nameSource === 'user' && info.name ? info.name : cleanTitle(pane.title, info?.cwd))
}

// 只看屏幕最后一行（操作提示行）：聊天内容永远在输入框和状态栏上面，不会跑到最后一行，
// 所以不会被回复里恰好出现的「Do you want to」「1. Yes」这类字样骗到。
//   选择题（AskUserQuestion）：「Enter to select · ↑/↓ to navigate · Esc to cancel」
//   权限确认、信任文件夹等：「Esc to cancel · Tab to amend」「… Esc to exit」
// idle / busy / permission / question / gone。screenTail 是屏幕最后几十行
export function state(info, screenTail) {
  if (!info) return 'gone'
  const lines = screenTail.split('\n').filter((l) => l.trim())
  const last = lines[lines.length - 1] || ''
  if (/Enter to select/i.test(last)) return 'question'
  if (/Esc to (cancel|exit)/.test(last)) return 'permission'
  if (info.status === 'busy' || /esc to interrupt/.test(last)) return 'busy'
  return 'idle'
}

// 输入前的处理：开头是 ! 会让 Claude Code 进入 shell 模式直接执行命令，从飞书来的消息一律不允许
export function prepareInput(text) {
  return /^\s*!/.test(text) ? `飞书消息：${text}` : text
}

// 提交方式：文字和回车一起发会被 Claude Code 当成粘贴、不提交，所以先输文字，停一下再单独按回车
export async function submit(terminal, paneId, text) {
  terminal.typeText(paneId, text)
  await new Promise((r) => setTimeout(r, 400))
  terminal.pressEnter(paneId)
}

// 发消息前记下对话记录的位置，之后从这里往后找这一轮的回复
export function turnMarker(info) {
  const tp = transcriptPath(info?.sessionId)
  return { tp, offset: tp ? fileSize(tp) : 0 }
}

// { done, reply }；/clear 之后会话 ID 会变，没有记录路径时重新找
export function turnResult(marker, info) {
  if (!marker.tp) {
    marker.tp = transcriptPath(info?.sessionId)
    if (!marker.tp) return { done: false, reply: '' }
  }
  return readTurn(marker.tp, marker.offset)
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

// 新开窗口时执行的命令。配了 claudeProxy 就写进命令里，不依赖 shell 配置，代理挂了直接失败
export function launchCommand(windowName, dir) {
  const env = Object.entries(proxyEnv(config.claudeProxy))
    .filter(([k]) => !/no_proxy/i.test(k))
    .map(([k, v]) => `${k}=${shq(v)}`)
    .join(' ')
  return `cd ${shq(dir)} && ${env ? env + ' ' : ''}${config.claudeCmd} -n ${shq(windowName)}`
}

// Claude 是不是在等你回答选择题（AskUserQuestion）：{ id, questions } 或 null
export function pendingQuestion(marker) {
  return marker.tp ? readQuestion(marker.tp, marker.offset) : null
}

// 回答选择题：按 Esc 关掉选择界面，再把回答当普通消息发（Claude 会结合自己刚才的问题理解）
export async function answerQuestion(terminal, paneId, text) {
  terminal.pressEsc(paneId)
  await new Promise((r) => setTimeout(r, 700))
}
