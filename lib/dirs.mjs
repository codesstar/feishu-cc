// 目录信息：用过 Claude 的项目目录（来自 ~/.claude.json），给窗口助手参考
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = os.homedir()

function knownProjects() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(HOME, '.claude.json'), 'utf8'))
    return Object.keys(j.projects || {}).filter(
      (p) => p.startsWith(HOME) && !p.includes('/.claude/') && !p.includes('/scratchpad/') && fs.existsSync(p),
    )
  } catch {
    return []
  }
}

export const shortPath = (p) => p.replace(HOME, '~')

// 最近用 Claude 的目录：看 ~/.claude/projects 下对应记录目录的修改时间
export function recentDirs(n = 8) {
  const projects = path.join(HOME, '.claude/projects')
  const encode = (p) => p.replace(/[^A-Za-z0-9]/g, '-')
  const mtime = new Map()
  try {
    for (const d of fs.readdirSync(projects)) mtime.set(d, fs.statSync(path.join(projects, d)).mtimeMs)
  } catch {}
  return knownProjects()
    .filter((p) => p !== HOME)
    .map((p) => ({ p, t: mtime.get(encode(p)) || 0 }))
    .sort((a, b) => b.t - a.t)
    .slice(0, n)
    .map((x) => x.p)
}
