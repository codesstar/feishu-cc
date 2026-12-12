// 从 Claude Code 对话记录里取某一轮的回复
import fs from 'node:fs'

export function fileSize(p) {
  try {
    return fs.statSync(p).size
  } catch {
    return 0
  }
}

function readFrom(p, offset) {
  const fd = fs.openSync(p, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const buf = Buffer.alloc(Math.max(0, size - offset))
    fs.readSync(fd, buf, 0, buf.length, offset)
    return buf.toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

// offset 之后是否已经有一轮结束（turn_duration），以及这一轮最后的文字回复
export function turnResult(p, offset) {
  const entries = []
  for (const line of readFrom(p, offset).split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {}
  }
  const done = entries.some((e) => e.type === 'system' && e.subtype === 'turn_duration')
  // 取最后一次工具调用之后的所有文字，就是这一轮的最终回复
  let texts = []
  for (const e of entries) {
    if (e.isSidechain || e.type !== 'assistant') continue
    for (const c of e.message?.content || []) {
      if (c.type === 'tool_use') texts = []
      else if (c.type === 'text' && c.text.trim()) texts.push(c.text.trim())
    }
  }
  return { done, reply: texts.join('\n\n') }
}
