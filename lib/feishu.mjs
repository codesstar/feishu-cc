// 飞书收发 + 已发消息 → 来源窗口的映射（用于引用回复时路由）
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { config, STATE_DIR, resolveLarkBin } from './config.mjs'

export { STATE_DIR }
export const OWNER_OPEN_ID = config.ownerOpenId
export const LARK_BIN = resolveLarkBin()
// lark-cli 的 --profile 参数（没配就不传）
export const PROFILE_ARGS = config.larkProfile ? ['--profile', config.larkProfile] : []
const SENT_LOG = path.join(STATE_DIR, 'sent.jsonl')
const OWNER_CHAT = path.join(STATE_DIR, 'owner-chat.json')

// 调 lark-cli 的环境：配了 larkProxy 就固定走它；FEISHU_CC_INNER 让转接脚本直接放行，避免绕回来
export function larkEnv(extra = {}) {
  const env = { ...process.env, ...extra, FEISHU_CC_INNER: '1' }
  if (config.larkProxy) {
    for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) env[k] = config.larkProxy
    env.ALL_PROXY = ''
    env.all_proxy = ''
  }
  env.PATH = `/opt/homebrew/bin:/usr/local/bin:${env.PATH || '/usr/bin:/bin'}`
  return env
}

// 你和机器人的私聊 chat_id：收到你第一条私聊时自动记下，给转接脚本判断「是不是发给你的」
export function rememberOwnerChat(chatId) {
  if (!chatId) return
  try {
    if (JSON.parse(fs.readFileSync(OWNER_CHAT, 'utf8')).chatId === chatId) return
  } catch {}
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.writeFileSync(OWNER_CHAT, JSON.stringify({ chatId }))
}

export function ownerChatId() {
  try {
    return JSON.parse(fs.readFileSync(OWNER_CHAT, 'utf8')).chatId
  } catch {
    return null
  }
}

export function recordSent(messageId, paneId, label, extra = null) {
  if (!messageId || !paneId) return
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.appendFileSync(SENT_LOG, JSON.stringify({ messageId, paneId, label, at: Date.now(), ...(extra || {}) }) + '\n')
}

// 某个窗口从 since 起自己发过的文件（窗口用 lark-cli 发图片、文件时记下的文件名和大小）
export function filesSentSince(paneId, since) {
  if (!fs.existsSync(SENT_LOG)) return []
  const out = []
  for (const line of fs.readFileSync(SENT_LOG, 'utf8').trim().split('\n').reverse()) {
    try {
      const r = JSON.parse(line)
      if (r.at < since) break
      if (r.paneId === paneId && r.file) out.push(r)
    } catch {}
  }
  return out
}

export function lookupSent(messageId) {
  if (!messageId || !fs.existsSync(SENT_LOG)) return null
  const lines = fs.readFileSync(SENT_LOG, 'utf8').trim().split('\n').reverse()
  for (const line of lines) {
    try {
      const r = JSON.parse(line)
      if (r.messageId === messageId) return r
    } catch {}
  }
  return null
}

export function extractMessageId(stdout) {
  const m = String(stdout).match(/"message_id"\s*:\s*"(om_[^"]+)"/)
  return m ? m[1] : null
}

// ---------- 话题绑定：窗口 → 话题里最近一条消息，这个窗口的回复都发进这个话题 ----------

const THREADS = path.join(STATE_DIR, 'threads.json')
const THREAD_TTL_MS = 24 * 3600 * 1000

function readThreads() {
  try {
    return JSON.parse(fs.readFileSync(THREADS, 'utf8'))
  } catch {
    return {}
  }
}

export function getThread(paneId) {
  const t = paneId && readThreads()[paneId]
  return t && Date.now() - t.at < THREAD_TTL_MS ? t.anchor : null
}

export function setThread(paneId, anchor) {
  const all = readThreads()
  if (anchor) all[paneId] = { anchor, at: Date.now() }
  else delete all[paneId]
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.writeFileSync(THREADS, JSON.stringify(all, null, 2))
}

// 机器人私信你（owner）；窗口绑定了话题就发进话题。返回 message_id
export function sendToOwner(markdown, { paneId, label, anchor = getThread(paneId) } = {}) {
  const target = anchor
    ? ['+messages-reply', '--message-id', anchor, '--reply-in-thread']
    : ['+messages-send', '--user-id', OWNER_OPEN_ID]
  const r = spawnSync(
    LARK_BIN,
    ['im', ...target, '--as', 'bot', ...PROFILE_ARGS, '--markdown', '-'],
    { input: markdown, encoding: 'utf8', env: larkEnv({ FEISHU_CC_NOLABEL: '1' }), cwd: STATE_DIR },
  )
  const messageId = extractMessageId(r.stdout)
  if (!messageId) console.error('[feishu] 发送失败', r.status, r.stdout, r.stderr)
  recordSent(messageId, paneId, label)
  return messageId
}

// 飞书上传上限：图片 10MB，文件 30MB
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|tiff?)$/i
const IMAGE_MAX = 10 * 1024 * 1024
const FILE_MAX = 30 * 1024 * 1024

// ---------- 异步版本：发送时不卡住整个程序（回传回复时用，其他消息照样能处理） ----------

function runLark(args, { input, cwd = STATE_DIR } = {}) {
  return new Promise((resolve) => {
    const child = spawn(LARK_BIN, args, { env: larkEnv({ FEISHU_CC_NOLABEL: '1' }), cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('close', (code) => resolve({ code, stdout: out, stderr: err }))
    child.on('error', (e) => resolve({ code: -1, stdout: '', stderr: e.message }))
    child.stdin.end(input ?? '')
  })
}

const ownerTarget = (anchor) => (anchor ? ['+messages-reply', '--message-id', anchor, '--reply-in-thread'] : ['+messages-send', '--user-id', OWNER_OPEN_ID])

export async function sendToOwnerAsync(markdown, { paneId, label, anchor = getThread(paneId) } = {}) {
  const r = await runLark(['im', ...ownerTarget(anchor), '--as', 'bot', ...PROFILE_ARGS, '--markdown', '-'], { input: markdown })
  const messageId = extractMessageId(r.stdout)
  if (!messageId) console.error('[feishu] 发送失败', r.code, r.stdout, r.stderr)
  recordSent(messageId, paneId, label)
  return messageId
}

// 机器人把一个本地文件发给你（图片按图片发，其余按文件发）；lark-cli 只接受当前目录下的相对路径，先复制到临时目录
export async function sendFileToOwnerAsync(file, { paneId, label, anchor = getThread(paneId) } = {}) {
  const size = fs.statSync(file).size
  const isImage = IMAGE_EXT.test(file) && size <= IMAGE_MAX
  if (!isImage && size > FILE_MAX) return { ok: false, reason: `${(size / 1024 / 1024).toFixed(0)}MB，超过飞书 30MB 上限` }
  const tmp = fs.mkdtempSync(path.join(STATE_DIR, 'upload-'))
  const name = path.basename(file)
  fs.copyFileSync(file, path.join(tmp, name))
  const r = await runLark(['im', ...ownerTarget(anchor), '--as', 'bot', ...PROFILE_ARGS, isImage ? '--image' : '--file', `./${name}`], { cwd: tmp })
  fs.rmSync(tmp, { recursive: true, force: true })
  const messageId = extractMessageId(r.stdout)
  if (!messageId) return { ok: false, reason: (r.stderr || r.stdout || '上传失败').trim().slice(0, 120) }
  recordSent(messageId, paneId, label)
  return { ok: true }
}

// 发一张卡片给你（窗口绑定了话题就发进话题），返回 message_id
export async function sendCardToOwner(card, { paneId, label, anchor = getThread(paneId) } = {}) {
  const r = await runLark(['im', ...ownerTarget(anchor), '--as', 'bot', ...PROFILE_ARGS, '--msg-type', 'interactive', '--content', JSON.stringify(card)])
  const messageId = extractMessageId(r.stdout)
  if (!messageId) console.error('[feishu] 卡片发送失败', r.code, r.stdout, r.stderr)
  recordSent(messageId, paneId, label)
  return messageId
}

// 点了卡片按钮之后更新卡片（token 来自按钮事件，30 分钟内有效）
export async function updateCard(token, card) {
  const r = await runLark(['api', 'POST', '/open-apis/interactive/v1/card/update', '--as', 'bot', ...PROFILE_ARGS, '--data', JSON.stringify({ token, card })])
  if (!/"code"\s*:\s*0/.test(r.stdout) && !/"ok"\s*:\s*true/.test(r.stdout)) console.error('[feishu] 卡片更新失败', r.stdout, r.stderr)
}

// 按 ID 取回一条消息（用来读被引用的原文）。先用你（owner）的身份，取不到再用机器人身份
// 返回 { type, content, sender } 或 null
export function fetchMessage(messageId) {
  if (!messageId) return null
  for (const as of ['user', 'bot']) {
    const r = spawnSync(LARK_BIN, ['im', '+messages-mget', '--as', as, ...PROFILE_ARGS, '--message-ids', messageId], {
      encoding: 'utf8',
      env: larkEnv({ FEISHU_CC_NOLABEL: '1' }),
      cwd: STATE_DIR,
      maxBuffer: 64 * 1024 * 1024,
    })
    try {
      const j = JSON.parse(r.stdout)
      const m = (j.data?.items || j.data?.messages || [])[0]
      if (j.ok && m) return { type: m.msg_type || m.message_type, content: String(m.content ?? ''), sender: m.sender?.name || '' }
    } catch {}
  }
  return null
}

// 给消息点个表情（默认 config.receiptEmoji），表示转发程序收到了；后台执行，不等结果
export function reactTo(messageId, emoji = config.receiptEmoji) {
  if (!messageId) return
  const child = spawn(
    LARK_BIN,
    ['im', 'reactions', 'create', '--as', 'bot', ...PROFILE_ARGS, '--message-id', messageId, '--data', JSON.stringify({ reaction_type: { emoji_type: emoji } })],
    { env: larkEnv(), cwd: STATE_DIR, stdio: 'ignore' },
  )
  child.on('error', (e) => console.error('[feishu] 点赞失败', e.message))
}

// 长期监听机器人收到的消息；stdin 保持打开，否则 consume 会立刻退出
export function consumeMessages(onEvent) {
  return consumeEvents('im.message.receive_v1', onEvent)
}

// 通用：长期监听某个飞书事件（一个进程只能听一种事件）
export function consumeEvents(eventKey, onEvent) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  const child = spawn(
    LARK_BIN,
    ['event', 'consume', eventKey, '--as', 'bot', ...PROFILE_ARGS],
    { env: larkEnv(), cwd: STATE_DIR, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      onEvent(JSON.parse(line))
    } catch (e) {
      console.error('[feishu] 事件处理出错', e, line)
    }
  })
  readline.createInterface({ input: child.stderr }).on('line', (line) => console.error(`[consume ${eventKey}]`, line))
  return child
}
