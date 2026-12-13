// 由 lark-cli 转接脚本（scripts/lark-cli-shim）调用：
// 在终端窗口里用机器人私信你（owner）时，正文前加【窗口名】，并记下消息来自哪个窗口，
// 这样你在飞书里引用这条消息回复，就能发回同一个窗口。其他调用原样放行
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { currentPane, listClaudeSessions } from './lib/sessions.mjs'
import { LARK_BIN, OWNER_OPEN_ID, larkEnv, extractMessageId, recordSent, getThread, ownerChatId } from './lib/feishu.mjs'

const args = process.argv.slice(2)
const valueOf = (flag) => {
  const i = args.findIndex((a) => a === flag || a.startsWith(flag + '='))
  if (i < 0) return undefined
  return args[i].includes('=') ? args[i].split('=').slice(1).join('=') : args[i + 1]
}

function passthrough() {
  const r = spawnSync(LARK_BIN, args, { stdio: 'inherit', env: larkEnv() })
  process.exit(r.status ?? 1)
}

const isSend = args.includes('+messages-send') || args.includes('+messages-reply')
const ownerChat = ownerChatId()
const toOwner = Boolean(OWNER_OPEN_ID) && (valueOf('--user-id') === OWNER_OPEN_ID || (ownerChat && valueOf('--chat-id') === ownerChat))
// 文字（--markdown / --text）加【窗口名】前缀；图片、文件、视频、语音不改内容，但同样进话题、同样记录来源窗口
const contentFlag = ['--markdown', '--text'].find((f) => valueOf(f) !== undefined)
const mediaFlag = ['--image', '--file', '--video', '--audio'].find((f) => valueOf(f) !== undefined)
if (!isSend || valueOf('--as') !== 'bot' || !toOwner || !(contentFlag || mediaFlag) || args.includes('--dry-run')) passthrough()

let sess = null
try {
  sess = currentPane()
} catch {}
if (!sess) passthrough()

// 只给「这个标签页里的 Claude」发的消息加标签。从同一个标签页启动的其他程序（比如在终端里打开的别的 AI 应用）
// 也会带着这个标签页的身份，不能把它们当成 Claude 窗口——顺着父进程往上找，能找到这个窗口的 claude 进程才算
function isAncestor(pid) {
  let cur = process.ppid
  for (let i = 0; i < 30 && cur > 1; i++) {
    if (cur === pid) return true
    try {
      cur = Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(cur)], { encoding: 'utf8' }).stdout.trim())
    } catch {
      return false
    }
  }
  return false
}

let label
let claude = null
try {
  claude = listClaudeSessions().find((s) => s.paneId === sess.id)
} catch {}
if (!claude || !isAncestor(claude.pid)) passthrough()
label = sess.override || claude.label
label ||= sess.override || sess.title || 'terminal'

// 读出原文（支持 @相对路径 和 - 标准输入）
let prefixed = null
if (contentFlag) {
  let body = valueOf(contentFlag)
  if (body === '-') body = fs.readFileSync(0, 'utf8')
  else if (body.startsWith('@')) body = fs.readFileSync(path.resolve(body.slice(1)), 'utf8')
  prefixed = contentFlag === '--markdown' ? `**【${label}】**\n${body}` : `【${label}】${body}`
}

// 这个窗口绑定了飞书话题：新消息改成发进话题
const anchor = args.includes('+messages-send') ? getThread(sess.id) : null
const drop = [contentFlag, ...(anchor ? ['--user-id', '--chat-id'] : [])].filter(Boolean)

// 去掉原来的内容参数（以及要改成话题回复时的收件人参数），内容改成从标准输入传
const out = []
for (let i = 0; i < args.length; i++) {
  const flag = drop.find((f) => args[i] === f || args[i].startsWith(f + '='))
  if (flag) {
    if (args[i] === flag) i++
    continue
  }
  out.push(anchor && args[i] === '+messages-send' ? '+messages-reply' : args[i])
}
if (anchor) out.push('--message-id', anchor, '--reply-in-thread')
if (contentFlag) out.push(contentFlag, '-')

const r = spawnSync(LARK_BIN, out, { input: prefixed ?? '', encoding: 'utf8', env: larkEnv(), maxBuffer: 64 * 1024 * 1024 })
process.stdout.write(r.stdout || '')
process.stderr.write(r.stderr || '')
// 发的是文件：把文件名、大小和内容指纹记下，转发程序回传时就不会再发一遍同一个文件（改了名也认得出）
let fileInfo = null
if (mediaFlag) {
  try {
    const fp = path.resolve(valueOf(mediaFlag))
    fileInfo = { file: path.basename(fp), size: fs.statSync(fp).size, sha1: createHash('sha1').update(fs.readFileSync(fp)).digest('hex') }
  } catch {}
}
recordSent(extractMessageId(r.stdout), sess.id, label, fileInfo)
process.exit(r.status ?? 1)
