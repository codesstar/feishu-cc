// 飞书 ⇄ iTerm 里的 Claude Code 会话
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { listClaudeSessions, sessionState, sendToSession, readScreen, readInfo, openSession, setTabTitle, agent, terminal } from './lib/sessions.mjs'
import { shortPath } from './lib/dirs.mjs'
import { ask, prewarm, listDir, dirExists, makeDir, ASSISTANT_ENABLED } from './lib/assistant.mjs'
import { assertEgress, checkEgress, startEgressMonitor, egressSummary, EgressError } from './lib/egress.mjs'
import { consumeMessages, consumeEvents, sendToOwner, sendToOwnerAsync, sendFileToOwnerAsync, sendCardToOwner, updateCard, filesSentSince, reactTo, fetchMessage, lookupSent, recordSent, setThread, rememberOwnerChat, OWNER_OPEN_ID, STATE_DIR } from './lib/feishu.mjs'
import { config, assertConfigured } from './lib/config.mjs'
import { resolveAttachments } from './lib/media.mjs'
import { splitForFeishu, tablesToLists, mentionedFiles, keepParagraphGaps } from './lib/format.mjs'

const HOME = os.homedir()
const LAST_LS = path.join(STATE_DIR, 'last-ls.json')
const POLL_MS = 3000
const WATCH_MAX_MS = 6 * 3600 * 1000
const REPLY_MAX = 4000
const AUTO_ATTACH_FILES = Boolean(config.autoAttachFiles)

const log = (...a) => console.log(new Date().toISOString(), ...a)
const STATE_TEXT = { idle: '空闲', busy: '运行中', permission: '等待权限确认', question: '等你回答选择题', gone: '已关闭' }

const seen = new Set()
const queues = new Map() // paneId -> [{ text, msgId }]，msgId 是你那条飞书消息，引用它发 /push 能单独插队
const watching = new Map() // paneId -> 正在等回复的任务
const asking = new Map() // paneId -> { id, questions }：Claude 出了选择题、在等你回答
const PENDING_MS = 10 * 60 * 1000
const FORWARD_WAIT_MS = 30 * 1000
const pendingForwards = new Map() // 话题 id -> { timer, text }：话题里刚转发、在等你说话的聊天记录
let pending = { lines: [], at: 0 } // 主聊天里单独发的附件，跟下一条指令一起发

const tag = (label) => `**【${label}】**`
const reply = (md, sess) => sendToOwner(md, sess ? { paneId: sess.paneId, label: sess.label } : {})

// ---------- 会话查找 ----------

// 序号表：[{ id, label }]，记下每个序号最后对应的窗口名，窗口关了也能说出是哪个
function saveLastLs(list) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.writeFileSync(LAST_LS, JSON.stringify(list.map((s) => ({ id: s?.paneId ?? null, label: s?.label ?? '' }))))
}

function readLastLs() {
  try {
    // 兼容老格式（只存了 id 的字符串数组）
    return JSON.parse(fs.readFileSync(LAST_LS, 'utf8')).map((e) => (typeof e === 'string' ? { id: e, label: '' } : e))
  } catch {
    return []
  }
}

function numbered() {
  // 序号沿用上一次 /ls 的顺序，新出现的会话排在后面；关掉的位置留空（null），序号不挪
  const live = listClaudeSessions()
  const order = readLastLs()
  const byId = new Map(live.map((s) => [s.paneId, s]))
  const list = order.map((e) => byId.get(e.id) || null)
  const known = new Set(order.map((e) => e.id))
  const fresh = live.filter((s) => !known.has(s.paneId))
  list.push(...fresh)
  // 记下新出现的窗口和最新的名字；关掉的保留最后的名字
  if (fresh.length || list.some((s, i) => s && order[i] && order[i].label !== s.label)) {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.writeFileSync(LAST_LS, JSON.stringify(list.map((s, i) => (s ? { id: s.paneId, label: s.label } : order[i]))))
  }
  return list
}

// 目标指向一个已经关掉的窗口时，返回它的序号和名字；否则 null
function closedTarget(token) {
  token = token.replace(/^@/, '')
  const live = new Set(listClaudeSessions().map((s) => s.paneId))
  const order = readLastLs()
  if (/^\d+$/.test(token)) {
    const e = order[Number(token) - 1]
    return e && e.id && !live.has(e.id) ? { idx: Number(token), label: e.label || '未知' } : null
  }
  const t = norm(token)
  for (const test of [(l) => l === t, (l) => l.startsWith(t)]) {
    const i = order.findIndex((e) => e.id && !live.has(e.id) && e.label && test(norm(e.label)))
    if (i >= 0) return { idx: i + 1, label: order[i].label }
  }
  return null
}

const norm = (s) => s.toLowerCase().replace(/\s+/g, '')

// 数字按序号；文字按窗口名匹配：完全相同 > 开头相同 > 包含，同一档里名字短的优先
function resolveTarget(token, list) {
  token = token.replace(/^@/, '')
  if (/^\d+$/.test(token)) {
    const s = list[Number(token) - 1]
    return s ? [s] : []
  }
  const t = norm(token)
  const live = list.filter(Boolean)
  for (const test of [(l) => l === t, (l) => l.startsWith(t), (l) => l.includes(t)]) {
    const hits = live.filter((s) => test(norm(s.label))).sort((a, b) => norm(a.label).length - norm(b.label).length)
    if (hits.length) return [hits[0]]
  }
  return []
}

// ---------- 命令 ----------

function cmdList(out = reply) {
  const live = listClaudeSessions()
  saveLastLs(live)
  if (!live.length) return out('现在没有在跑的 Claude Code 会话。')
  const lines = live.map((s, i) => `${i + 1}. ${s.label}　${asking.has(s.paneId) ? '等你回答选择题' : STATE_TEXT[sessionState(s)]}`)
  out(`**当前 Claude 会话**\n${lines.join('\n')}\n\n发 \`序号 内容\` 或 \`窗口名 内容\` 给某个会话发指令，引用回复带【窗口名】的消息也会发回那个窗口。`)
}

// target 可以是序号/窗口名，也可以直接传会话
function cmdLook(target, out) {
  const s = typeof target === 'string' ? resolveTarget(target.trim(), numbered())[0] : target
  if (!s) return out(`没找到会话「${target.trim()}」，先发 /ls 看一下序号。`)
  const screen = readScreen(s.paneId)
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() && !/^[─━]+$/.test(l.trim()))
    .slice(-40)
    .join('\n')
  out(`${tag(s.label)} ${STATE_TEXT[sessionState(s)]}，屏幕最近内容：\n\`\`\`\n${screen.replace(/```/g, "'''")}\n\`\`\``, s)
}

const HELP = `**用法**（发 \`/help\` 随时看这份说明）
- \`/ls\`：列出所有 Claude 会话和状态
- \`/restart\`：重启转发程序，改完代码后用（正在等的回复、排队中的消息会接着处理）
- \`/network\`、\`/net\` 或 \`/网络\`：查当前出口 IP。不在美国时，助手和新开窗口会自动停用
- \`序号 内容\`：比如 \`2 跑一下测试\`
- \`窗口名 内容\`：名字写开头几个字就行，比如 \`云 拉下最新代码\`；匹配到多个时选名字最短的
- \`1,3 内容\`：同时发给好几个
- 其他话（没写窗口的）：交给窗口助手，可以问「桌面上有啥」「在 my-project 开个窗口叫修 bug」
- \`新\`：让助手帮你新开一个 Claude 窗口，定好目录和名字就直接开
- \`新开\`：直接在用户目录下开一个，什么都不用填
- 合并转发的聊天记录：转发过来后，**引用它**说话（比如「2 看下这个」），转发内容会连同你的话一起发给窗口；不引用就不会带
- 引用任何消息说话：被引用的原文都会一起带过去
- 图片、文件、视频、语音：可以和文字一起发；单独发的话，下一条指令会带上它
- 引用回复带【窗口名】的消息：直接发回那个窗口
- 在话题里聊：话题里的消息都发给同一个窗口，它的回复也都留在话题里
- \`/看 序号\` 或 \`/see 窗口名\`：看那个窗口最近的屏幕；在话题里或引用回复时直接发 \`/看\`、\`/see\`
- 发出去的消息会被点个 Innocent 表情，表示转发程序收到了
- 窗口正忙时：默认排队，等它这一轮做完再发
- \`/push 序号 内容\` 或 \`/插队 序号 内容\`：不排队，直接插进它当前这一轮（话题里、引用回复时直接写 \`/push 内容\`）
- 已经在排队的消息想插队：给它加个 Slap 表情（只插这一条），或者引用它回复 \`/push\`，或者发 \`/push 序号\`（这个窗口排着的全插），只有一个窗口在排队时直接发 \`/push\`
- \`/强制 序号 内容\`：会话在等权限确认时也照样发（比如发 \`1\` 表示同意）`

// ---------- 新开窗口 ----------

// 新开标签页启动 Claude，等它就绪后（可选）发第一条指令
async function launch(name, dir, out, threadAnchor, first) {
  try {
    await assertEgress()
  } catch (e) {
    return out(e.message)
  }
  let paneId
  try {
    paneId = openSession(name, dir)
  } catch (e) {
    return out(`开窗口失败：${e.message}`)
  }
  out(`正在新开「${name}」，目录 ${shortPath(dir)}`)

  // 等 Claude 启动：出现在会话列表里，并且空闲（或者卡在信任文件夹的确认上）
  let sess = null
  let state = 'gone'
  for (let i = 0; i < 45; i++) {
    await new Promise((res) => setTimeout(res, 2000))
    sess = listClaudeSessions().find((s) => s.paneId === paneId)
    if (!sess || !readInfo(sess.pid)) continue
    state = sessionState(sess)
    if (state === 'idle' || state === 'permission') break
  }
  if (!sess) return out(`「${name}」90 秒还没启动起来，去电脑上看一下那个标签页。`)
  // Claude 启动后再设标签标题，早了会被覆盖
  try {
    setTabTitle(sess.tty, name)
  } catch (e) {
    log('设标签标题失败', e.message)
  }

  // numbered() 会把新窗口追加到序号表末尾并保存
  const order = numbered().map((s) => s?.paneId ?? null)
  const idx = order.indexOf(paneId) + 1
  if (threadAnchor) setThread(paneId, threadAnchor)
  if (state === 'permission') {
    return reply(`${tag(sess.label)} 开好了（序号 ${idx}），但在等确认（多半是问要不要信任这个文件夹）。回复这条消息发 \`/看\` 看具体内容，同意就回复 \`/强制 1\`。`, sess)
  }
  reply(`${tag(sess.label)} 开好了，序号 ${idx}。之后发 \`${idx} 内容\` 或者回复这条消息就能跟它聊。`, sess)
  if (first) dispatch(sess, first, false)
}

// ---------- 窗口助手（Haiku） ----------
// 没指定发给哪个窗口的消息都交给它；它定好目录和名字就直接开窗口

const bjTime = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(11, 16)
const defaultName = (dir) => (dir === HOME ? `新窗口 ${bjTime()}` : path.basename(dir))

const assistantMsgs = new Map() // 助手发出的消息 id -> 对话 key

// 给助手看的窗口清单（只读状态文件，不截屏，快）
function sessionsText() {
  return numbered()
    .map((s, i) => (s ? `${i + 1}. ${s.label}（${s.cwd ? shortPath(s.cwd) : '?'}，${s.status === 'busy' ? '运行中' : '空闲'}）` : null))
    .filter(Boolean)
    .join('\n')
}

// 这条消息属于哪段助手对话
function assistantKey(ev) {
  for (const id of [ev.reply_to, ev.root_id]) if (id && assistantMsgs.has(id)) return assistantMsgs.get(id)
  return ev.thread_id ? `thread:${ev.root_id}` : 'main'
}

async function talk(ev, text) {
  const key = assistantKey(ev)
  const anchor = ev.thread_id ? ev.message_id : null
  const out = (md) => {
    const id = sendToOwner(md, anchor ? { anchor } : {})
    if (id) assistantMsgs.set(id, key)
    return id
  }

  let r = await ask(key, text, sessionsText())
  // 它要看目录：程序查好再交给它，最多查 3 次
  for (let i = 0; r.action?.type === 'ls' && i < 3; i++) {
    const listing = dirExists(r.action.dir) ? listDir(r.action.dir) : '（这个目录不存在）'
    r = await ask(key, `（程序查到）${r.action.dir} 里有：${listing}`, '')
  }
  // 先建文件夹（建好或失败都在回复前说清楚），再处理开窗口
  const notes = []
  for (const a of r.actions.filter((x) => x.type === 'mkdir')) {
    try {
      const res = makeDir(a.dir)
      notes.push(res.created ? `已新建文件夹 ${shortPath(res.path)}` : `文件夹 ${shortPath(res.path)} 已经存在，没动它`)
    } catch (e) {
      notes.push(`没建成：${e.message}`)
    }
  }
  const body = [r.text, ...notes].filter(Boolean).join('\n\n')
  if (body) out(body)
  const open = r.actions.find((x) => x.type === 'open')
  if (open) {
    const dir = open.dir || HOME
    if (!dirExists(dir)) return out(`目录 ${dir} 不存在，没开。`)
    const name = (open.name || defaultName(dir)).replace(/\s+/g, ' ').slice(0, 30)
    await launch(name, dir, out, anchor)
  }
}

const talkSafe = (ev, text) =>
  !ASSISTANT_ENABLED
    ? sendToOwner('没认出要发给哪个窗口。格式是「序号 内容」或「窗口名 内容」，发 /ls 看序号，发 /help 看全部用法。', ev.thread_id ? { anchor: ev.message_id } : {})
    : talk(ev, text).catch((e) => {
    log('assistant error', e)
    const where = ev.thread_id ? { anchor: ev.message_id } : {}
    // 网络检测没过：助手停用，回到程序化命令（发给已开窗口不会新启动 Claude，照常能用）
    if (e instanceof EgressError) return sendToOwner(`${e.message}\n\n助手先停用，下面这些命令照常能用：\n\n${HELP}`, where)
    sendToOwner(`助手出错了：${e.message}`, where)
  })

// ---------- 发送与回传 ----------

// 窗口正忙时默认排队，等它这一轮做完再发；insert 为 true（/push、/插队）时直接插进当前这一轮，
// Claude Code 支持运行中输入，会在下一步间隙看到
function dispatch(sess, text, force, insert = false, msgId = null) {
  // Claude 在等你回答选择题：关掉选择界面，再把你的回答当普通消息发过去；这一轮原来的等待作废，按回答重新开始等
  const q = asking.get(sess.paneId) || (sessionState(sess) === 'question' ? { questions: [] } : null)
  if (q) {
    asking.delete(sess.paneId)
    watching.delete(sess.paneId)
    return void agent.answerQuestion(terminal, sess.paneId).then(() => deliver(sess, answerText(q, text), false, true))
  }
  const state = sessionState(sess)
  if (state === 'gone') return reply(`${tag(sess.label)} 窗口已经关了。`, sess)
  if (state === 'permission' && !force) {
    return reply(`${tag(sess.label)} 正在等权限确认，没发。回复这条消息发 \`/看\` 看具体内容，同意就回复 \`/强制 1\`。`, sess)
  }
  const busy = state === 'busy' || watching.has(sess.paneId)
  if (busy && !insert && !force) {
    const q = queues.get(sess.paneId) || []
    q.push({ text, msgId })
    queues.set(sess.paneId, q)
    return reply(`${tag(sess.label)} 正在忙，已排队（第 ${q.length} 条），它做完我再发。想插队就给你那条消息加个 Slap 表情。`, sess)
  }
  deliver(sess, text, busy, force)
}

// 把排队中的消息拿出来直接插队：onlyMsgId 指定时只插那一条，否则这个窗口排着的全插。返回插了几条
function pushQueued(sess, onlyMsgId = null) {
  const q = queues.get(sess.paneId) || []
  const picked = onlyMsgId ? q.filter((x) => x.msgId === onlyMsgId) : q.slice()
  if (!picked.length) return 0
  queues.set(sess.paneId, q.filter((x) => !picked.includes(x)))
  dispatch(sess, picked.map((x) => x.text).join('\n\n'), false, true)
  return picked.length
}

async function deliver(sess, text, insert = false, raw = false) {
  // 记下这一轮从哪开始，之后从这里往后找回复（输入前的安全处理在 agent.prepareInput 里）
  const marker = agent.turnMarker(readInfo(sess.pid))
  try {
    await sendToSession(sess.paneId, text)
  } catch (e) {
    return reply(`${tag(sess.label)} 发送失败：${e.message}`, sess)
  }
  log(insert ? 'inserted' : 'sent', sess.label, JSON.stringify(text).slice(0, 80))
  // 普通发送不再回「已收到」，你的消息上的表情就是回执；插队单独说一声
  if (insert) {
    reply(`${tag(sess.label)} 已插队，插进了它当前这一轮，下一步就能看到。这一轮做完会把结果一起发你。`, sess)
    // 已经在等这一轮的回复就沿用原来的起点，这样回传的结果包含对插话的回应
    if (watching.has(sess.paneId)) return
  }
  watching.set(sess.paneId, { sess, marker, startedAt: Date.now(), permissionNotified: false })
  watchTranscript(sess.paneId)
}

// 选择题整理成一条飞书消息：问题、选项、怎么回答
function formatQuestion(sess, q) {
  const blocks = q.questions.map((x, qi) => {
    const opts = (x.options || []).map((o, i) => `${i + 1}. ${o.label}${o.description ? `：${o.description}` : ''}`).join('\n')
    return `${q.questions.length > 1 ? `**问题 ${qi + 1}${x.header ? ` · ${x.header}` : ''}**` : x.header ? `**${x.header}**` : ''}\n${x.question}${x.multiSelect ? '（可以多选）' : ''}\n${opts}`.trim()
  })
  return `${tag(sess.label)} 有问题等你回答：\n\n${blocks.join('\n\n')}\n\n回复这条消息：写序号，或者直接写你的想法。`
}

// 选择题做成卡片：每个选项一个按钮（按钮里直接带选项文字，程序重启过也认得），下面一个输入框写自己的想法。
// 卡片发不出去就退回发文字（回复序号或一段话）
function questionCard(sess, q) {
  const els = []
  q.questions.forEach((x, qi) => {
    const title = [q.questions.length > 1 ? `问题 ${qi + 1}` : '', x.header].filter(Boolean).join(' · ')
    els.push({ tag: 'markdown', content: `${title ? `**${title}**\n` : ''}${x.question}${x.multiSelect ? '（可以多选，选一个或者在下面写）' : ''}` })
    for (const o of x.options || []) {
      const label = q.questions.length > 1 ? `问题 ${qi + 1}：${o.label}` : o.label
      els.push({
        tag: 'button',
        text: { tag: 'plain_text', content: o.label },
        type: 'default',
        width: 'fill',
        behaviors: [{ type: 'callback', value: { kind: 'pick', label } }],
      })
      if (o.description) els.push({ tag: 'markdown', content: `<font color='grey'>${o.description}</font>`, text_size: 'notation' })
    }
  })
  els.push({
    tag: 'form',
    name: 'f',
    elements: [
      { tag: 'input', name: 'text', placeholder: { tag: 'plain_text', content: '或者直接写你的想法' } },
      { tag: 'button', name: 'submit', text: { tag: 'plain_text', content: '提交' }, type: 'primary', form_action_type: 'submit', behaviors: [{ type: 'callback', value: { kind: 'text' } }] },
    ],
  })
  return { schema: '2.0', header: { title: { tag: 'plain_text', content: `【${sess.label}】有问题等你回答` }, template: 'blue' }, body: { elements: els } }
}

async function sendQuestion(sess, q) {
  const id = await sendCardToOwner(questionCard(sess, q), { paneId: sess.paneId, label: sess.label })
  if (!id) reply(formatQuestion(sess, q), sess)
}

// 点了卡片按钮 / 提交了输入框：把选择当作回答发给窗口，卡片改成「已回答」
async function handleCardAction(ev) {
  if (ev.operator_id !== OWNER_OPEN_ID) return
  let value = {}
  try {
    value = JSON.parse(ev.action_value || '{}')
  } catch {}
  let form = {}
  try {
    form = JSON.parse(ev.form_value || '{}')
  } catch {}
  const answer = value.kind === 'pick' ? value.label : (form.text || '').trim()
  if (!answer) return
  const ref = lookupSent(ev.message_id)
  const sess = ref && listClaudeSessions().find((x) => x.paneId === ref.paneId)
  const done = (text, color) =>
    updateCard(ev.token, { schema: '2.0', header: { title: { tag: 'plain_text', content: `【${ref?.label || '窗口'}】${text}` }, template: color }, body: { elements: [{ tag: 'markdown', content: `你的回答：**${answer}**` }] } })
  if (!sess) return done('窗口已经关了，没发出去', 'grey')
  // 已经答过了（在电脑上答了，或者点过别的按钮）：不再发
  if (!asking.has(sess.paneId) && sessionState(sess) !== 'question') return done('这道题已经答过了', 'grey')
  log('card answer', sess.label, answer)
  dispatch(sess, answer)
  done('已回答', 'green')
}

function startCardActions() {
  const child = consumeEvents('card.action.trigger', (ev) => {
    handleCardAction(ev).catch((e) => log('card error', e))
  })
  child.on('exit', (code) => {
    log('card consume 退出', code, '，5 秒后重连')
    setTimeout(startCardActions, 5000)
  })
}

// 你对选择题的回答：纯数字换成对应的选项名（只有一道题时），别的原样
function answerText(q, text) {
  const m = text.trim().match(/^(\d+)$/)
  const opts = q.questions.length === 1 ? q.questions[0].options || [] : []
  return m && opts[Number(m[1]) - 1] ? `${opts[Number(m[1]) - 1].label}` : text
}

// 把这一轮的回复发回飞书：表格转列表（飞书不支持表格）；长的按大标题分成几条（最多 4 条）；
// 回复里提到的、确实存在的文件（图片、PDF、视频等）跟在后面发过去——「看哪个」由 Claude 在回复里决定，「送到」由程序保证。
// 同一个窗口按顺序发，不同窗口互不等待；发送是异步的，不卡住程序
const replyChains = new Map()
function sendReplyBack(sess, text, since = 0) {
  const prev = replyChains.get(sess.paneId) || Promise.resolve()
  const next = prev.then(() => doSendReplyBack(sess, text, since)).catch((e) => log('回传出错', e))
  replyChains.set(sess.paneId, next)
}

async function doSendReplyBack(sess, text, since = 0) {
  let raw = text || '（这一轮没有文字回复）'
  if (raw.length > REPLY_MAX * 3) {
    raw = `${raw.slice(0, REPLY_MAX * 1.5)}\n\n……（中间太长省略了，回复这条消息发 \`/看\` 可以看屏幕）……\n\n${raw.slice(-REPLY_MAX * 1.5)}`
  }
  const opts = { paneId: sess.paneId, label: sess.label }
  const parts = splitForFeishu(tablesToLists(raw))
  // 只有第一条带【窗口名】；分条时后面几条不再重复标题，读起来更顺
  for (const [i, p] of parts.entries()) {
    const head = i === 0 ? `${tag(sess.label)} 做完了${parts.length > 1 ? `（分 ${parts.length} 条）` : ''}：\n\n` : ''
    await sendToOwnerAsync(head + keepParagraphGaps(p), opts)
  }
  if (AUTO_ATTACH_FILES) await attachMentionedFiles(sess, raw, since, opts)
}

// 【可选，默认关，config.autoAttachFiles】回复里提到的文件自动发过去。默认由窗口里的 Claude 自己用 lark-cli 发
// （转接脚本会让它进对应的话题）；如果发现 Claude 经常漏发，打开这个选项由程序兜底：回复里写到、确实存在的文件
// 跟在回复后面发，这一轮 Claude 已经自己发过的（按内容指纹比对）会跳过，不重复
async function attachMentionedFiles(sess, raw, since, opts) {
  const { files, more } = mentionedFiles(raw, readInfo(sess.pid)?.cwd)
  // 这一轮里窗口自己已经用 lark-cli 发过的文件，不再发第二遍
  const already = filesSentSince(sess.paneId, since)
  // 判断同一个文件：大小相同，并且内容指纹相同（改了名也认得出）；只有大小对得上时才算指纹，不多花时间
  const sha1 = (f) => createHash('sha1').update(fs.readFileSync(f)).digest('hex')
  const dup = (f) => {
    const same = already.filter((r) => r.size === fs.statSync(f).size)
    return same.length > 0 && (same.some((r) => r.file === path.basename(f) && !r.sha1) || same.some((r) => r.sha1 && r.sha1 === sha1(f)))
  }
  const skipped = files.filter(dup)
  if (skipped.length) log('窗口已经自己发过，跳过', skipped.map((f) => path.basename(f)).join('、'))
  files.splice(0, files.length, ...files.filter((f) => !dup(f)))
  const results = await Promise.all(files.map((f) => sendFileToOwnerAsync(f, opts).then((r) => ({ f, ...r }))))
  const failed = results.filter((r) => !r.ok).map((r) => `- ${shortPath(r.f)}（${r.reason}）`)
  const notes = [
    failed.length ? `这些文件没发过来：\n${failed.join('\n')}` : '',
    more.length ? `还有 ${more.length} 个文件没发（一次最多 9 个）：\n${more.map((f) => `- ${shortPath(f)}`).join('\n')}` : '',
  ].filter(Boolean)
  if (notes.length) await sendToOwnerAsync(`${tag(sess.label)} ${notes.join('\n\n')}`, opts)
}

// 盯着正在等回复的窗口的对话记录：一有写入就马上检查，不用等每 3 秒一次的轮询
const fileWatchers = new Map()
function watchTranscript(id) {
  const tp = watching.get(id)?.marker?.tp
  if (!tp || fileWatchers.has(id)) return
  let timer
  try {
    fileWatchers.set(id, fs.watch(tp, () => {
      clearTimeout(timer)
      timer = setTimeout(() => checkWatches(true), 80)
    }))
  } catch {}
}
function unwatchTranscript(id) {
  fileWatchers.get(id)?.close()
  fileWatchers.delete(id)
}

// light：对话记录一有写入就触发的快速检查，只看「这一轮结束了没」（读文件）；
// 读屏判断「卡在权限确认」「窗口关了」比较慢，只在每 3 秒一次的定时检查里做
function checkWatches(light = false) {
  for (const [id, w] of watching) {
    const { sess } = w
    // Claude 出了选择题在等你：把问题和选项发到飞书（每道题只发一次）
    const q = agent.pendingQuestion(w.marker)
    if (q && w.askedId !== q.id) {
      w.askedId = q.id
      asking.set(id, q)
      sendQuestion(sess, q)
    } else if (!q && asking.has(id)) asking.delete(id) // 已经在电脑上答了
    const { done, reply: text } = agent.turnResult(w.marker, readInfo(sess.pid))
    if (done) {
      watching.delete(id)
      sendReplyBack(sess, text, w.startedAt)
      continue
    }
    if (light) continue
    // 对话记录还在更新，说明它在干活，不用读屏；5 秒以上没动静才读屏看是不是卡在确认框上
    const size = w.marker?.tp ? fs.statSync(w.marker.tp).size : 0
    if (size !== w.lastSize) {
      w.lastSize = size
      w.lastChange = Date.now()
    }
    if (Date.now() - (w.lastChange || 0) < 5000) continue
    const state = sessionState(sess)
    if (state === 'gone') {
      watching.delete(id)
      reply(`${tag(sess.label)} 窗口关掉了，没等到回复。`, sess)
    } else if (state === 'permission' && !w.permissionNotified) {
      w.permissionNotified = true
      reply(`${tag(sess.label)} 卡在权限确认上了。回复这条消息发 \`/看\` 看具体内容，同意就回复 \`/强制 1\`。`, sess)
    } else if (state !== 'permission') {
      w.permissionNotified = false
    }
    if (Date.now() - w.startedAt > WATCH_MAX_MS) {
      watching.delete(id)
      reply(`${tag(sess.label)} 6 小时还没做完，不再等它的回复了。`, sess)
    }
  }
  // 记录路径晚拿到的（/clear 之后）补上监听；不再等待的窗口关掉监听
  for (const id of watching.keys()) watchTranscript(id)
  for (const id of [...fileWatchers.keys()]) if (!watching.has(id)) unwatchTranscript(id)
}

function drainQueues() {
  for (const [id, q] of queues) {
    if (!q.length || watching.has(id)) continue
    const sess = listClaudeSessions().find((s) => s.paneId === id)
    if (!sess) {
      // 窗口关了，排队的消息发不出去了：告诉你，别悄悄丢掉
      queues.delete(id)
      const label = readLastLs().find((e) => e.id === id)?.label || '那个窗口'
      reply(`【${label}】窗口关了，排队中的 ${q.length} 条消息没发出去：\n${q.map((x, i) => `${i + 1}. ${x.text.slice(0, 200)}`).join('\n')}`)
      continue
    }
    if (sessionState(sess) !== 'idle') continue
    deliver(sess, q.shift().text)
  }
}

// ---------- 消息入口 ----------

const stripTags = (s) =>
  String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p>/gi, '\n')
    .replace(/<\/?p>/gi, '')
    .trim()
    // 整条消息只是一个代码框（比如从机器人消息里复制了一段命令）：去掉框，只留里面的文字
    .replace(/^```[\w-]*\n([\s\S]*?)\n*```$/, '$1')
    .trim()

// 你引用的那条消息的原文。引用的是机器人或助手的消息时不取（那是用来定位窗口的，不是内容）
function quotedBlock(ev) {
  const id = ev.reply_to
  if (!id || lookupSent(id) || assistantMsgs.has(id)) return null
  return messageBlock(id)
}

// 取回一条消息的原文（含合并转发展开、附件下载），整理成一段要发给窗口的文字
function messageBlock(id) {
  const m = fetchMessage(id)
  if (!m) return { text: '（引用了一条消息，但没取到原文）', failed: [] }
  // 转发里的图片、视频、文件也下载下来，用外层这条消息的 ID 就能下
  const { text, attachments, failed } = resolveAttachments({ message_id: id, content: m.content })
  if (m.type === 'merge_forward') {
    const body = stripTags(text).replace(/<\/?forwarded_messages>/g, '').trim()
    const n = (body.match(/^\[\d{4}-\d{2}-\d{2}T/gm) || []).length
    return { text: [`（引用的转发内容，${n} 条聊天记录）`, body, ...attachments].join('\n'), failed }
  }
  return { text: [`（引用了${m.sender ? ` ${m.sender} ` : ''}的消息）`, stripTags(text), ...attachments].filter(Boolean).join('\n'), failed }
}

function handle(ev) {
  if (seen.has(ev.message_id)) return
  seen.add(ev.message_id)
  if (ev.sender_id !== OWNER_OPEN_ID || ev.chat_type !== 'p2p') {
    log('ignored', ev.sender_id, ev.chat_type)
    return
  }
  // 先点个表情：转发程序收到了
  reactTo(ev.message_id)
  rememberOwnerChat(ev.chat_id)

  // 在话题里发的消息，机器人的回复也留在话题里
  const inThread = Boolean(ev.thread_id)
  // 传了 sess 就记下这条回复属于哪个窗口，之后引用它、在它下面开话题都能发回那个窗口
  const here = (md, sess) =>
    sendToOwner(md, { anchor: inThread ? ev.message_id : null, ...(sess ? { paneId: sess.paneId, label: sess.label } : {}) })
  // 合并转发（多条聊天记录）：自己不发给窗口，等你引用它说话时，连同你的话一起发
  // 例外：在某个窗口的话题里转发，话题已经说明了发给谁，直接发过去
  if (ev.message_type === 'merge_forward') {
    const ref = inThread && (lookupSent(ev.root_id) || lookupSent(ev.reply_to))
    const sess = ref && listClaudeSessions().find((x) => x.paneId === ref.paneId)
    if (!sess) {
      log('recv merge_forward（等引用）', ev.message_id)
      return here('收到转发的聊天记录。**引用它**说一句话（比如「2 帮我看看这个」），才会连同你的话一起发给窗口；不引用就不会发。')
    }
    const block = messageBlock(ev.message_id)
    if (block.failed.length) here(`有附件没下载下来：\n${block.failed.join('\n')}`)
    setThread(sess.paneId, ev.message_id)
    recordSent(ev.message_id, sess.paneId, sess.label)
    // 先等 30 秒：这段时间你在同一个话题里说了话，就和你的话合成一条发；没说就单独发
    const fwd = block.text.replace('（引用的转发内容', '（转发过来的内容')
    const timer = setTimeout(() => {
      pendingForwards.delete(ev.thread_id)
      log('话题里的转发 30 秒没等到你的话，单独发', sess.label)
      dispatch(sess, fwd, false, false, ev.message_id)
    }, FORWARD_WAIT_MS)
    pendingForwards.set(ev.thread_id, { timer, text: fwd })
    log('recv merge_forward（话题里，等你 30 秒）', sess.label)
    return
  }
  if (!['text', 'post', 'image', 'file', 'audio', 'media'].includes(ev.message_type)) {
    return here(`这种消息（${ev.message_type}）还不支持，目前支持文字、图片、文件、语音、视频、合并转发。`)
  }

  log('recv', ev.message_type, JSON.stringify(ev.content || '').slice(0, 120), 'reply_to=', ev.reply_to || '', 'thread=', ev.thread_id || '')
  const { text: plain, attachments, failed } = resolveAttachments(ev)
  // 富文本（post）会带 <p> 之类的标签，去掉
  let text = stripTags(plain)
  // 引用了别的消息（合并转发、你自己之前的话等）：把原文取回来，附在后面
  const quoted = quotedBlock(ev)
  if (quoted) {
    attachments.push(quoted.text)
    failed.push(...quoted.failed)
  }
  if (failed.length) here(`有附件没下载下来：\n${failed.join('\n')}`)
  // 正文后面附上附件路径（包括之前单独发的、还没用掉的附件）
  const withAttachments = (body) => {
    const fresh = Date.now() - pending.at < PENDING_MS
    const earlier = fresh ? pending.lines : []
    if (pending.lines.length) {
      here(fresh ? `已带上你之前单独发的 ${pending.lines.length} 个附件。` : `你之前单独发的 ${pending.lines.length} 个附件超过 10 分钟没用上，这次没带（文件还在 inbox 里）。`)
    }
    pending = { lines: [], at: 0 }
    return [body, ...earlier, ...attachments].filter((x) => x && x.trim()).join('\n')
  }

  // 跟助手的对话：回复助手的消息、在助手的话题里说话、等开窗口确认时回「好」「算了」
  const toAssistant = (ev.reply_to && assistantMsgs.has(ev.reply_to)) || (ev.root_id && assistantMsgs.has(ev.root_id))
  if (toAssistant) return void talkSafe(ev, text)
  if (/^\/?新$/.test(text)) return void talkSafe(ev, '我想新开一个 Claude 窗口')
  if (/^\/?新开$/.test(text)) {
    return void launch(defaultName(HOME), HOME, here, inThread ? ev.message_id : null).catch((e) => here(`开窗口出错：${e.message}`))
  }

  // 引用回复 / 话题里的消息：属于哪个窗口
  let ctx = null
  const ref = (ev.reply_to || ev.root_id) && (lookupSent(ev.reply_to) || lookupSent(ev.root_id))
  if (ref) {
    ctx = listClaudeSessions().find((x) => x.paneId === ref.paneId)
    if (!ctx) return here(`【${ref.label}】那个窗口已经关了。`)
    // 话题里说话就把窗口绑到这个话题；主聊天里引用回复则解绑
    setThread(ctx.paneId, inThread ? ev.message_id : null)
  }

  if (/^\/?(ls|列表)$/i.test(text)) return cmdList(here)
  if (/^\/?(help|帮助)$/i.test(text)) return here(HELP)
  if (/^\/(restart|重启)$/i.test(text)) return cmdRestart(here, inThread ? ev.message_id : null)
  if (/^\/?(net|network|网络|网络检测)$/i.test(text)) return void checkEgress({ force: true }).then((r) => here(egressSummary(r)))
  if (ctx && /^\/?(看|see)$/i.test(text)) return cmdLook(ctx, here)
  let m = text.match(/^\/?(?:看|see)\s+(.+)$/i)
  if (m) return cmdLook(m[1], here)

  let force = false
  m = text.match(/^\/强制\s+/)
  if (m) {
    force = true
    text = text.slice(m[0].length)
  }
  // /push、/插队：窗口正忙时不排队，直接插进它当前这一轮
  let insert = false
  m = text.match(/^\/(push|插队)(?:\s+|$)/i)
  if (m) {
    insert = true
    text = text.slice(m[0].length)
  }

  // /push 后面没写内容：把已经在排队的消息拿出来插队，不用撤回重发
  if (insert && !attachments.length) {
    const bare = text.trim()
    let sess = null
    if (!bare && ctx) sess = ctx // 引用了排队的消息 / 「已排队」提示，或者在窗口的话题里
    else if (bare && !ctx && !/\s/.test(bare)) sess = resolveTarget(bare, numbered())[0] || null // 主聊天里 /push 2
    if (!bare && !ctx) {
      // 只发了 /push：看哪些窗口有排队的
      const waiting = numbered().filter((s) => s && queues.get(s.paneId)?.length)
      if (!waiting.length) return here('现在没有排队中的消息。')
      if (waiting.length > 1) {
        return here(`好几个窗口都有排队的消息，发 \`/push 序号\` 选一个：\n${waiting.map((s) => `- ${numbered().indexOf(s) + 1}. ${s.label}（${queues.get(s.paneId).length} 条）`).join('\n')}`)
      }
      sess = waiting[0]
    }
    if (sess) {
      // 引用的正好是某条排队中的消息，就只插这一条
      const only = ev.reply_to && (queues.get(sess.paneId) || []).some((x) => x.msgId === ev.reply_to) ? ev.reply_to : null
      const n = pushQueued(sess, only)
      if (!n) return here(`${tag(sess.label)} 没有排队中的消息。要插一句新的，就发 \`/push 内容\`。`, sess)
      return
    }
    if (bare && !ctx && !/\s/.test(bare)) return here(`找不到窗口「${bare}」，先发 /ls 看一下序号。`)
  }

  // 引用回复 / 话题里：整段原样发回那个窗口
  if (ctx) {
    let body = withAttachments(text)
    // 这个话题里有一段刚转发、还在等你说话的聊天记录：合成一条发
    const fwd = ev.thread_id && pendingForwards.get(ev.thread_id)
    if (fwd) {
      clearTimeout(fwd.timer)
      pendingForwards.delete(ev.thread_id)
      body = [body, fwd.text].filter(Boolean).join('\n\n')
    }
    if (!body) return
    recordSent(ev.message_id, ctx.paneId, ctx.label)
    return dispatch(ctx, body, force, insert, ev.message_id)
  }

  // 主聊天里只发了附件、没写目标：先存着，跟下一条指令一起发
  if (!text && attachments.length) {
    const keep = Date.now() - pending.at < PENDING_MS ? pending.lines : []
    pending = { lines: [...keep, ...attachments], at: Date.now() }
    return here(`收到 ${pending.lines.length} 个附件，10 分钟内发的下一条指令会带上它们。也可以在这条消息下面开话题，或者引用回复某个窗口的消息。`)
  }

  // 第一个词是目标：序号或窗口名开头，多个目标用逗号隔开（1,3），后面是内容；带了附件时可以只写目标
  m = text.match(/^(\S+)(?:\s+([\s\S]+))?$/)
  // 没写目标、或者第一个词不是窗口：交给助手
  if (!m || (!m[2] && !attachments.length)) return void talkSafe(ev, [text, quoted?.text].filter(Boolean).join('\n\n'))
  const list = numbered()
  const targets = []
  const unknown = []
  const closed = []
  for (const token of m[1].split(/[,，、]/).filter(Boolean)) {
    const found = resolveTarget(token, list)
    // 指向已关掉的窗口：序号对不上活窗口，或者名字跟关掉的窗口一致、而活窗口只是名字相近，都算关掉了，别发错地方
    const gone = closedTarget(token)
    if (gone && (!found.length || norm(found[0].label) !== norm(token.replace(/^@/, '')))) closed.push(gone)
    else if (found.length) targets.push(found[0])
    else unknown.push(token)
  }
  if (closed.length) {
    const names = closed.map((c) => `${c.idx} 号（${c.label}）`).join('、')
    return here(`${names}已经关了，消息没发。发 /ls 看看现在开着哪些，或者发「新」重新开一个。`)
  }
  if (unknown.length) return void talkSafe(ev, [text, quoted?.text].filter(Boolean).join('\n\n'))
  const body = withAttachments(m[2] || '')
  for (const s of new Set(targets)) {
    // 话题里点名发的就绑到这个话题，主聊天里发的回复回主聊天；记下这条消息，之后在它下面开话题也能认出窗口
    setThread(s.paneId, inThread ? ev.message_id : null)
    recordSent(ev.message_id, s.paneId, s.label)
    dispatch(s, body, force, insert, ev.message_id)
  }
}

// ---------- 启动 ----------

function start() {
  const child = consumeMessages((ev) => {
    try {
      handle(ev)
    } catch (e) {
      log('handle error', e)
      reply(`处理消息出错：${e.message}`)
    }
  })
  child.on('exit', (code) => {
    log('consume 退出', code, '，5 秒后重连')
    setTimeout(start, 5000)
  })
}

// 给排队中的消息加插队表情（config.pushEmoji，默认 SLAP）= 让它插队；只认这一个表情
const PUSH_EMOJI = config.pushEmoji

function handleReaction(raw) {
  const e = raw.event || raw
  if (e.operator_type !== 'user' || e.user_id?.open_id !== OWNER_OPEN_ID) return
  if (e.reaction_type?.emoji_type !== PUSH_EMOJI) return
  const msgId = e.message_id
  // 先找这条消息本身是不是在排队
  for (const [id, q] of queues) {
    if (!q.some((x) => x.msgId === msgId)) continue
    const sess = listClaudeSessions().find((s) => s.paneId === id)
    if (!sess) return
    log('push by reaction', sess.label)
    pushQueued(sess, msgId)
    return
  }
  // 不在排队：如果是某个窗口的消息（比如「已排队」提示），就把那个窗口排着的全插
  const r = lookupSent(msgId)
  const sess = r && listClaudeSessions().find((s) => s.paneId === r.paneId)
  if (sess && queues.get(sess.paneId)?.length) {
    log('push all by reaction', sess.label)
    pushQueued(sess)
    return
  }
  reply(`这条消息没在排队，加 Slap 也没用。窗口忙的时候发的消息会排队，那时候再给它加 Slap 就能插队。`)
}

function startReactions() {
  const child = consumeEvents('im.message.reaction.created_v1', (ev) => {
    try {
      handleReaction(ev)
    } catch (e) {
      log('reaction error', e)
    }
  })
  child.on('exit', (code) => {
    log('reaction consume 退出', code, '，5 秒后重连')
    setTimeout(startReactions, 5000)
  })
}

// 「正在等回复」和「排队中」写进文件：重启（/restart、改代码、崩溃、开关机）之后接着处理，不会漏回传
const PENDING_FILE = path.join(STATE_DIR, 'pending.json')

function savePending() {
  const data = {
    watching: [...watching.values()].map((w) => ({ paneId: w.sess.paneId, marker: w.marker, startedAt: w.startedAt })),
    queues: [...queues].filter(([, q]) => q.length).map(([paneId, q]) => ({ paneId, items: q })),
  }
  fs.writeFileSync(PENDING_FILE, JSON.stringify(data))
}

function restorePending() {
  let data
  try {
    data = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'))
  } catch {
    return
  }
  const live = listClaudeSessions()
  const find = (id) => live.find((s) => s.paneId === id)
  for (const w of data.watching || []) {
    const sess = find(w.paneId)
    if (sess) {
      watching.set(sess.paneId, { sess, marker: w.marker, startedAt: w.startedAt, permissionNotified: false })
      watchTranscript(sess.paneId)
    }
  }
  for (const q of data.queues || []) if (find(q.paneId)) queues.set(q.paneId, q.items)
  if (watching.size || queues.size) log('恢复了', watching.size, '个等回复的任务，', queues.size, '个窗口的排队')
}

process.on('SIGTERM', () => {
  savePending()
  process.exit(0)
})

// /restart：程序自己退出，由 run.sh 或后台服务重新拉起来。排队和等回复的任务已经存进文件，重启后接着处理
const RESTART_FLAG = path.join(STATE_DIR, 'restart.json')

function cmdRestart(out, anchor) {
  const queued = [...queues.values()].reduce((n, q) => n + q.length, 0)
  const waits = [...watching.values()].map((w) => w.sess.label)
  const keep = [queued ? `${queued} 条排队消息` : '', waits.length ? `${waits.join('、')} 的回复` : ''].filter(Boolean)
  out(`正在重启转发程序……${keep.length ? `\n${keep.join('、')}已经存下，重启后接着处理。` : ''}`)
  fs.writeFileSync(RESTART_FLAG, JSON.stringify({ anchor, at: Date.now() }))
  log('restart requested')
  savePending()
  setTimeout(() => process.exit(0), 500)
}

assertConfigured()
log('feishu-cc 启动')
// 是 /restart 重启起来的：告诉一声
try {
  const f = JSON.parse(fs.readFileSync(RESTART_FLAG, 'utf8'))
  fs.unlinkSync(RESTART_FLAG)
  if (Date.now() - f.at < 5 * 60 * 1000) sendToOwner('重启好了，新代码已生效。', f.anchor ? { anchor: f.anchor } : {})
} catch {}
// 手动改的标签名：先取一次，之后每 30 秒后台刷新
terminal.startOverrideRefresh()
restorePending()
start()
startReactions()
startCardActions()
// 后台每分钟查一次出口 IP；状态一变（正常⇄异常）就私信提醒
startEgressMonitor((r) => {
  log('egress changed', r.ok, r.reason)
  sendToOwner(r.ok ? `${egressSummary(r)}。助手和新开窗口恢复可用。` : `${egressSummary(r)}\n\n助手和新开窗口已停用，发给已开窗口的消息照常。`)
})
prewarm() // 先把助手跑起来（网络检测通过才会开），第一句话也不用等冷启动
setInterval(() => {
  try {
    checkWatches()
    drainQueues()
    savePending()
  } catch (e) {
    log('poll error', e)
  }
}, POLL_MS)
