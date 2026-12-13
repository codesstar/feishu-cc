// 把「终端适配」和「AI 适配」组合起来：找出终端里所有跑着 AI 编程助手的窗口，并提供统一的操作接口。
// 现在只有 iTerm + Claude Code；加 tmux / Codex 等，在 terminals/、agents/ 下各加一个文件，在这里切换即可
import * as terminal from './terminals/iterm.mjs'
import * as agent from './agents/claude-code.mjs'

export { terminal, agent }

// 所有跑着 Claude Code 的窗口，按 tty 编号排序
// { paneId, tty, pid, sessionId, cwd, status, label }
export function listClaudeSessions() {
  const list = []
  for (const p of terminal.listPanes()) {
    const pid = agent.findPid(p.tty)
    if (!pid) continue
    const info = agent.readInfo(pid)
    list.push({
      paneId: p.id,
      tty: p.tty,
      pid,
      sessionId: info?.sessionId,
      cwd: info?.cwd,
      status: info?.status,
      label: agent.label(p, info),
    })
  }
  list.sort((a, b) => Number(a.tty.replace(/\D/g, '')) - Number(b.tty.replace(/\D/g, '')))
  return list
}

export const readScreen = (paneId) => terminal.readScreen(paneId)
export const readInfo = (pid) => agent.readInfo(pid)

// idle / busy / permission / question / gone。只有状态文件显示「忙」时才读屏（确认框、选择题只会在忙的时候出现）
export function sessionState(sess) {
  const info = agent.readInfo(sess.pid)
  if (!info) return 'gone'
  // 状态文件说空闲，就不可能开着确认框或选择题，不读屏
  if (info.status !== 'busy') return 'idle'
  let screen = ''
  try {
    screen = terminal.readScreen(sess.paneId)
  } catch {
    return 'gone'
  }
  return agent.state(info, screen.split('\n').filter((l) => l.trim()).slice(-25).join('\n'))
}

export async function sendToSession(paneId, text) {
  await agent.submit(terminal, paneId, agent.prepareInput(text))
}

export const setTabTitle = (tty, title) => terminal.setTitle(tty, title)

// 新开一个窗口，进目录启动 AI；返回新窗口的 paneId
export const openSession = (windowName, dir) => terminal.openTab(agent.launchCommand(windowName, dir))

// 当前 shell 所在的窗口（给 lark-send 用）
export function currentPane() {
  const id = terminal.currentPaneId()
  const me = id ? terminal.listPanes().find((p) => p.id === id) : null
  if (me) me.override = terminal.overrideOf(id)
  return me || null
}
