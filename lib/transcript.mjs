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
  // 只看 offset 之后的第一轮：读到第一个 turn_duration（这一轮结束）就停，后面几轮不算
  let done = false
  let texts = []
  const earlier = []
  for (const line of readFrom(p, offset).split('\n')) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.type === 'system' && e.subtype === 'turn_duration') {
      done = true
      break
    }
    if (e.isSidechain || e.type !== 'assistant') continue
    // 回复 = 中途写过的长段落（正文常常写在执行操作之前）+ 最后一次工具调用之后的文字（收尾）。
    // 中途的短句（「先查一下……」这类过渡）不要
    for (const c of e.message?.content || []) {
      if (c.type === 'tool_use') {
        earlier.push(...texts.filter((t) => t.length >= 300))
        texts = []
      } else if (c.type === 'text' && c.text.trim()) texts.push(c.text.trim())
    }
  }
  return { done, reply: [...earlier, ...texts].join('\n\n') }
}

// offset 之后，Claude 是不是在等你回答选择题（调用了 AskUserQuestion、还没有回答）。
// 返回 { id, questions: [{ header, question, options: [{ label, description }], multiSelect }] } 或 null
export function pendingQuestion(p, offset) {
  let pending = null
  for (const line of readFrom(p, offset).split('\n')) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.isSidechain) continue
    for (const c of e.message?.content || []) {
      if (e.type === 'assistant' && c.type === 'tool_use' && c.name === 'AskUserQuestion') pending = { id: c.id, questions: c.input?.questions || [] }
      if (e.type === 'user' && c.type === 'tool_result' && pending && c.tool_use_id === pending.id) pending = null
    }
  }
  return pending
}
