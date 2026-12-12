// 飞书里的窗口助手：用 claude -p 调 Haiku（走 Claude Code 订阅，不用 API Key）
// 不给它任何工具：目录信息由程序事先备好放进提示里；要看更深的目录、要开窗口，都通过回复里的标记交给程序去做
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { STATE_DIR } from './feishu.mjs'
import { recentDirs, shortPath } from './dirs.mjs'
import { assertEgress, checkEgress } from './egress.mjs'
import { config, proxyEnv } from './config.mjs'

const HOME = os.homedir()
const MODEL = config.assistant.model
export const ASSISTANT_ENABLED = Boolean(config.assistant.enabled)
const WORK_DIR = path.join(STATE_DIR, 'assistant')
const IDLE_MS = 30 * 60 * 1000

const convs = new Map() // key -> { id, started, at }

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

// 列目录：文件夹在前，最多 limit 项
export function listDir(dir, limit = 80) {
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => !n.startsWith('.'))
  } catch (e) {
    return `（读不了：${e.code || e.message}）`
  }
  const dirs = names.filter((n) => isDir(path.join(dir, n))).sort()
  const files = names.filter((n) => !dirs.includes(n)).sort()
  const all = [...dirs.map((n) => n + '/'), ...files]
  return all.slice(0, limit).join('、') + (all.length > limit ? ` ……等共 ${all.length} 项` : '') || '（空）'
}

function desktopTree() {
  const desk = path.join(HOME, 'Desktop')
  const lines = []
  for (const n of fs.readdirSync(desk).filter((x) => !x.startsWith('.')).sort()) {
    const p = path.join(desk, n)
    if (!isDir(p)) continue
    let subs = []
    try {
      subs = fs.readdirSync(p).filter((x) => !x.startsWith('.') && isDir(path.join(p, x)))
    } catch {}
    lines.push(`- ${n}/${subs.length ? ` 子文件夹：${subs.slice(0, 25).join('、')}${subs.length > 25 ? '……' : ''}` : ''}`)
  }
  return lines.join('\n')
}

function systemPrompt() {
  return `你是用户飞书里的「窗口助手」，帮他管理电脑上终端里的 Claude Code 窗口。用中文，回答简短直接，不加 emoji。

你没有任何工具，只能根据下面的信息回答。需要程序帮忙时，在回复最后单独一行写标记：
- 想看某个目录里有什么（下面没列到的）：[[LS|绝对路径]]  —— 写了这个就不要回答别的，程序会把结果发给你
- 新建文件夹：[[MKDIR|绝对路径]]  —— 程序直接建好（只能建在 ${HOME} 下面，已存在就跳过）。回复里直接说「建好了」即可
- 目录和窗口名都确定了，要开窗口：[[OPEN|窗口名|绝对路径]]  —— 程序直接开，不用再问「确认吗」
- 「新建文件夹再在里面开窗口」可以同时写 MKDIR 和 OPEN 两行，MKDIR 在前
- 删除、移动、改文件、跑命令这些你做不了，让他发给某个 Claude 窗口（「序号 内容」）

做事的规矩：能直接做就直接做，一句话里说清楚的事不要再追问。
- 他说了「在哪建文件夹 / 在哪开窗口 / 叫什么」，就一次把 MKDIR、OPEN 都写上，回复一句做了什么就行
- 「在 XX 新建 YY 文件夹并开窗口」：新文件夹路径就是 XX/YY，窗口名没说就用 YY
- 窗口名没给：直接用目录名，不要问
- 位置没说：开窗口用用户目录 ${HOME}；建文件夹默认放桌面 ${HOME}/Desktop
- 只说「开个窗口」、什么都没指定：直接 [[OPEN|新窗口|${HOME}]]，不要问
- 位置说得模糊（比如「data 里」）：在下面的目录里找最像的那个直接用；只有真的有两个以上差不多的候选、选错代价大时，才列出来让他挑
- 已有目录的路径必须是下面出现过的、或者 [[LS]] 查到的真实路径，不要编；要新建的文件夹不受这个限制

用户目录：${HOME}
用户目录下：${listDir(HOME, 60)}

桌面（${HOME}/Desktop）上的文件夹：
${desktopTree()}

最近用 Claude 开过的项目目录（越靠前越近）：
${recentDirs(15).map(shortPath).join('\n')}

现在开着哪些 Claude 窗口，会附在用户每条消息的开头（「〔当前窗口〕」那段），以最新的为准。

除了窗口和目录相关的事，别的问题也可以简单回答，但你看不到文件内容、也执行不了命令；真要干活，建议他发给某个 Claude 窗口（「序号 内容」）。`
}

// 每段对话一个常驻的 claude 进程（stream-json 进出），省掉每句话 2 秒多的冷启动
function startConv(key) {
  fs.mkdirSync(WORK_DIR, { recursive: true })
  // 配了 claudeProxy 就固定走它：代理挂了直接失败，不会退回直连
  const env = {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`,
    ...proxyEnv(config.claudeProxy),
  }
  const args = [
    '-p',
    '--model', MODEL,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--strict-mcp-config',
    '--tools', '',
    '--session-id', crypto.randomUUID(),
    '--system-prompt', systemPrompt(),
  ]
  const proc = spawn('claude', args, { cwd: WORK_DIR, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const c = { proc, waiting: [], chain: Promise.resolve(), at: Date.now(), err: '' }
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let j
    try {
      j = JSON.parse(line)
    } catch {
      return
    }
    if (j.type !== 'result') return
    const w = c.waiting.shift()
    if (!w) return
    if (j.is_error) w.reject(new Error(j.result || 'claude 返回错误'))
    else w.resolve(j.result || '')
  })
  proc.stderr.on('data', (d) => (c.err = (c.err + d).slice(-500)))
  proc.on('close', (code) => {
    if (convs.get(key) === c) convs.delete(key)
    for (const w of c.waiting.splice(0)) w.reject(new Error(`助手进程退出了（${code}）：${c.err.trim().slice(0, 200)}`))
  })
  convs.set(key, c)
  return c
}

function getConv(key) {
  const c = convs.get(key)
  if (c && Date.now() - c.at < IDLE_MS) return c
  if (c) c.proc.stdin.end()
  return startConv(key)
}

// 30 分钟没说话的对话关掉；主聊天那个关掉后立刻重开，保持随时能秒回。网络检测不通过就不开
export async function prewarm() {
  if (!ASSISTANT_ENABLED) return
  for (const [key, c] of convs) if (Date.now() - c.at > IDLE_MS) c.proc.stdin.end()
  if (!(await checkEgress()).ok) return stopAll()
  if (!convs.has('main')) startConv('main')
}

export function stopAll() {
  for (const c of convs.values()) c.proc.stdin.end()
}
setInterval(prewarm, 60 * 1000).unref()

function send(c, text) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('助手 90 秒没回复')), 90 * 1000)
    c.waiting.push({
      resolve: (v) => (clearTimeout(timer), resolve(v)),
      reject: (e) => (clearTimeout(timer), reject(e)),
    })
    c.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n')
  })
}

// 跟助手说一句话；同一段对话里排队一句一句来。sessionsText 是当前窗口清单，附在消息开头
export async function ask(key, text, sessionsText) {
  try {
    await assertEgress()
  } catch (e) {
    stopAll()
    throw e
  }
  const c = getConv(key)
  c.at = Date.now()
  const msg = sessionsText ? `〔当前窗口〕\n${sessionsText}\n〔用户说〕\n${text}` : text
  const p = c.chain.then(() => send(c, msg)).then(parseReply)
  c.chain = p.catch(() => {})
  return p
}

// 拆出回复正文和标记；actions 按出现顺序，action 是第一个（兼容只处理一个的地方）
export function parseReply(result) {
  const actions = []
  const abs = (p) => (p || '').trim().replace(/^~(?=\/|$)/, HOME)
  const text = result
    .replace(/\[\[(LS|OPEN|MKDIR)\|([^\]]+)\]\]/g, (_, kind, body) => {
      const parts = body.split('|').map((s) => s.trim())
      if (kind === 'LS') actions.push({ type: 'ls', dir: abs(parts[0]) })
      else if (kind === 'MKDIR') actions.push({ type: 'mkdir', dir: abs(parts[0]) })
      else actions.push({ type: 'open', name: parts[0], dir: abs(parts[1]) })
      return ''
    })
    .trim()
  return { text, actions, action: actions[0] || null }
}

// 只允许在用户目录下新建，不覆盖、不碰已有的东西
export function makeDir(dir) {
  const p = path.resolve(dir)
  if (!p.startsWith(HOME + '/')) throw new Error(`只能建在用户目录下面：${p}`)
  if (fs.existsSync(p)) return { path: p, created: false }
  fs.mkdirSync(p, { recursive: true })
  return { path: p, created: true }
}

export const dirExists = isDir
