// 回传到飞书前的排版：飞书消息不支持表格；长回复按大标题分成几条；找出回复里提到的文件
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = os.homedir()

// ---------- 表格 → 列表 ----------

const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
const isSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)

// 每一行变成一条：「- **第一列**：表头2：值；表头3：值」。第一列通常是名字，加粗当小标题
export function tablesToLists(md) {
  const lines = md.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes('|') && i + 1 < lines.length && isSep(lines[i + 1])) {
      const head = cells(lines[i])
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const row = cells(lines[i])
        const rest = row.slice(1).map((v, j) => (v ? `${head[j + 1] ? head[j + 1] + '：' : ''}${v}` : '')).filter(Boolean)
        out.push(`- **${row[0] || head[0]}**${rest.length ? '：' + rest.join('；') : ''}`)
        i++
      }
      i--
      continue
    }
    out.push(lines[i])
  }
  return out.join('\n')
}

// ---------- 长回复分几条 ----------

// 默认一条发完；只有特别长（超过 soft 字）才按最高一级标题切段，再把相邻小段合并，最多 maxParts 条
export function splitForFeishu(md, { soft = 3000, maxParts = 4 } = {}) {
  md = md.trim()
  if (md.length <= soft) return [md]
  const lines = md.split('\n')
  const levels = lines.map((l) => (l.match(/^(#{1,4})\s/) || [])[1]?.length).filter(Boolean)
  let sections = []
  if (levels.length >= 2) {
    const top = Math.min(...levels)
    let cur = []
    for (const l of lines) {
      if (new RegExp(`^#{${top}}\\s`).test(l) && cur.join('').trim()) {
        sections.push(cur.join('\n').trim())
        cur = []
      }
      cur.push(l)
    }
    if (cur.join('').trim()) sections.push(cur.join('\n').trim())
  } else {
    // 没有标题：按空行分段
    sections = md.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean)
  }
  // 合并成不超过 maxParts 条，每条尽量接近平均长度
  const target = Math.max(1500, Math.ceil(md.length / maxParts))
  const parts = []
  let buf = ''
  for (const sec of sections) {
    if (buf && buf.length + sec.length > target && parts.length < maxParts - 1) {
      parts.push(buf)
      buf = sec
    } else {
      buf = buf ? `${buf}\n\n${sec}` : sec
    }
  }
  if (buf) parts.push(buf)
  return parts
}

// ---------- 段落空行 ----------

// 飞书把 Markdown 转成消息时会压掉空行，段落挤在一起不好读。
// 只在「两段独立的话」之间放一行全角空格保住空行；下面这些本该紧挨着的不隔开：
// 上一段以冒号结尾（在引出下文）、上一段是小标题、两边都是列表项。代码块里面不动
export function keepParagraphGaps(md) {
  // 按空行切成块（代码块整体算一块）
  const blocks = []
  let cur = []
  let inCode = false
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) inCode = !inCode
    if (!inCode && !line.trim()) {
      if (cur.length) blocks.push(cur), (cur = [])
      continue
    }
    cur.push(line)
  }
  if (cur.length) blocks.push(cur)
  const isList = (l) => /^\s*([-*+]|\d+[.)])\s/.test(l)
  const isHeading = (l) => /^\s*#{1,6}\s/.test(l) || /^\s*\*\*[^*]+\*\*\s*$/.test(l)
  let out = blocks[0] ? blocks[0].join('\n') : ''
  for (let i = 1; i < blocks.length; i++) {
    const prev = blocks[i - 1][blocks[i - 1].length - 1]
    const next = blocks[i][0]
    const tight = /[:：]\s*$/.test(prev) || isHeading(prev) || (isList(prev) && isList(next))
    // 一定要保留真正的空行：Markdown 里列表靠空行结束，没有空行的话后面的段落会被当成最后一项的延续（缩进）。
    // 要隔开的地方，在两个空行中间再放一行全角空格，飞书压掉空行后间隔还在
    out += (tight ? '\n\n' : '\n\n\u3000\n\n') + blocks[i].join('\n')
  }
  return out
}

// ---------- 回复里提到的文件 ----------

const SENDABLE = /\.(png|jpe?g|gif|webp|bmp|heic|svg|mp4|mov|m4v|webm|mp3|m4a|wav|pdf|pptx?|docx?|xlsx?|key|zip)$/i
const expand = (p, cwd) => {
  p = p.trim().replace(/^["'`]|["'`]$/g, '').replace(/^~(?=\/)/, HOME)
  return path.isAbsolute(p) ? p : path.resolve(cwd || HOME, p)
}

// 回复里写到的、确实存在的文件（反引号里的路径最可靠，其次是 ~/ 或 /Users/ 开头的路径）
export function mentionedFiles(reply, cwd, max = 9) {
  const raw = []
  for (const m of reply.matchAll(/`([^`\n]+)`/g)) raw.push(m[1])
  for (const m of reply.matchAll(/(?:~|\/Users\/[^\s/]+)\/[^\s`'"<>，。；：）)]+/g)) raw.push(m[0])
  const seen = new Set()
  const files = []
  for (const r of raw) {
    if (!SENDABLE.test(r.trim())) continue
    const p = expand(r, cwd)
    if (seen.has(p)) continue
    seen.add(p)
    try {
      if (fs.statSync(p).isFile()) files.push(p)
    } catch {}
  }
  return { files: files.slice(0, max), more: files.slice(max) }
}
