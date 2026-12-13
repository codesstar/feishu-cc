// 终端适配：iTerm2（macOS，AppleScript）
// 一个终端适配要提供：listPanes / readScreen / typeText / pressEnter / setTitle / currentPaneId / openTab
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'

export const name = 'iterm'

function osa(script) {
  return execFileSync('osascript', ['-e', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).replace(/\n$/, '')
}

const asStr = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

// 用 JXA 一次性取（逐个问 iTerm 每次几十毫秒，16 个窗口要 1 秒多；一次性取 0.15 秒）
function jxa(script) {
  return execFileSync('osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).replace(/\n$/, '')
}
const flat = (a) => a.flat(2)
const byId = (id) => `Application('iTerm2').windows.tabs.sessions.whose({ id: ${JSON.stringify(id)} })`

// 在 iTerm 里双击标签手动改的名字（tab.titleOverride）只能逐个取（0.7 秒），所以缓存起来，
// 长期运行的程序调 startOverrideRefresh() 后台每 30 秒刷新；一次性的脚本用 overrideOf(id) 只取自己那一个
const overrideCache = new Map()
const OVERRIDE_SCRIPT = `tell application "iTerm2"
set out to ""
repeat with w in windows
repeat with t in tabs of w
repeat with s in sessions of t
set ov to ""
try
set ov to (variable named "tab.titleOverride") of s
end try
if ov is missing value then set ov to ""
set out to out & (id of s) & (ASCII character 9) & ov & linefeed
end repeat
end repeat
end repeat
return out
end tell`
function parseOverrides(out) {
  overrideCache.clear()
  for (const line of out.split('\n')) {
    const [id, ov] = line.split('\t')
    if (id) overrideCache.set(id, (ov || '').trim())
  }
}
export function startOverrideRefresh(intervalMs = 30000) {
  parseOverrides(osa(OVERRIDE_SCRIPT))
  return setInterval(() => execFile('osascript', ['-e', OVERRIDE_SCRIPT], { encoding: 'utf8' }, (err, out) => !err && parseOverrides(out)), intervalMs)
}
export function overrideOf(id) {
  try {
    const r = JSON.parse(jxa(`const out = []; ${byId(id)}().forEach((w) => w.forEach((t) => t.forEach((s) => out.push(s.variable({ named: 'tab.titleOverride' }))))); JSON.stringify(out)`))
    return (r[0] || '').trim()
  } catch {
    return ''
  }
}

// 所有标签页里的会话：{ id, tty, override, title }。override 来自缓存（没启动刷新时为空）
export function listPanes() {
  const r = JSON.parse(jxa(`const s = Application('iTerm2').windows.tabs.sessions; JSON.stringify({ id: s.id(), tty: s.tty(), name: s.name() })`))
  const ids = flat(r.id), ttys = flat(r.tty), names = flat(r.name)
  return ids.map((id, k) => ({ id, tty: ttys[k], override: overrideCache.get(id) || '', title: names[k] }))
}

// 按 id 直接找到窗口读屏 / 输入（不逐个窗口去找）
export function readScreen(id) {
  const text = flat(JSON.parse(jxa(`JSON.stringify(${byId(id)}.contents())`)))[0]
  if (text === undefined) throw new Error('窗口已关闭')
  return text
}

function write(id, text, newline) {
  const n = JSON.parse(jxa(`let n = 0; ${byId(id)}().forEach((w) => w.forEach((t) => t.forEach((s) => { s.write({ text: ${JSON.stringify(text)}, newline: ${newline} }); n++ }))); JSON.stringify(n)`))
  if (!n) throw new Error('窗口已关闭')
}

// 输入文字，不带回车
export const typeText = (id, text) => write(id, text, false)

// 单独发一个回车
export const pressEnter = (id) => write(id, '', true)

// 按一下 Esc（用来关掉选择题之类的界面）
export const pressEsc = (id) => write(id, '\u001b', false)

// 设标签标题：AppleScript 设的名字会被 shell 和程序覆盖，直接往终端写 OSC 1 控制序列才管用
export function setTitle(tty, title) {
  fs.writeFileSync(tty, `\x1b]1;${String(title).replace(/[\x00-\x1f]/g, '')}\x07`)
}

// 当前 shell 所在的会话 id（iTerm 会在环境变量里放 ITERM_SESSION_ID=w0t1p0:UUID）
export function currentPaneId() {
  const env = process.env.ITERM_SESSION_ID
  return env ? env.split(':').pop() : null
}

// 在当前窗口新开一个标签页执行命令；开完切回原来的标签，尽量不打断正在用的人。返回新会话 id
export function openTab(cmd) {
  return osa(`tell application "iTerm2"
if (count of windows) = 0 then
set w to (create window with default profile)
set prevTab to missing value
else
set w to current window
set prevTab to current tab of w
end if
tell w to set t to (create tab with default profile)
set s to current session of t
tell s to write text ${asStr(cmd)}
if prevTab is not missing value then tell prevTab to select
return id of s
end tell`)
}
