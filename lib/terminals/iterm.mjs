// 终端适配：iTerm2（macOS，AppleScript）
// 一个终端适配要提供：listPanes / readScreen / typeText / pressEnter / setTitle / currentPaneId / openTab
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

export const name = 'iterm'

function osa(script) {
  return execFileSync('osascript', ['-e', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).replace(/\n$/, '')
}

const asStr = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

// 在指定会话里执行一段 AppleScript（变量 s 指向该会话）
function withSession(id, body) {
  return osa(`tell application "iTerm2"
repeat with w in windows
repeat with t in tabs of w
repeat with s in sessions of t
if id of s is ${asStr(id)} then
${body}
end if
end repeat
end repeat
end repeat
return "__notfound__"
end tell`)
}

// 所有标签页里的会话：{ id, tty, override, title }
// override 是在 iTerm 里双击标签手动改的名字（tab.titleOverride），没改过就是空。
// 注意：在 iTerm 的 AppleScript 里 tab 是关键字（标签页），分隔符要用 ASCII character 9
export function listPanes() {
  const out = osa(`tell application "iTerm2"
set out to ""
repeat with w in windows
repeat with t in tabs of w
repeat with s in sessions of t
set ov to ""
try
set ov to (variable named "tab.titleOverride") of s
end try
if ov is missing value then set ov to ""
set out to out & (id of s) & (ASCII character 9) & (tty of s) & (ASCII character 9) & ov & (ASCII character 9) & (name of s) & linefeed
end repeat
end repeat
end repeat
return out
end tell`)
  return out.split('\n').filter(Boolean).map((line) => {
    const [id, tty, override, ...rest] = line.split('\t')
    return { id, tty, override: override.trim(), title: rest.join('\t') }
  })
}

export function readScreen(id) {
  const out = withSession(id, 'return contents of s')
  if (out === '__notfound__') throw new Error('窗口已关闭')
  return out
}

// 输入文字，不带回车
export function typeText(id, text) {
  const r = withSession(id, `tell s to write text ${asStr(text)} newline NO
return "ok"`)
  if (r === '__notfound__') throw new Error('窗口已关闭')
}

// 单独发一个回车
export function pressEnter(id) {
  withSession(id, `tell s to write text ""
return "ok"`)
}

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
