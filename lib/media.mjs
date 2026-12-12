// 飞书消息里的图片 / 文件 / 语音 / 视频：下载到本地，把标记换成本地路径
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { LARK_BIN, PROFILE_ARGS, larkEnv } from './feishu.mjs'
import { INBOX_DIR } from './config.mjs'

const INBOX = INBOX_DIR

const KIND = { image: '图片', file: '文件', audio: '语音', video: '视频', media: '视频' }
const HINT = {
  audio: '（飞书语音，opus 格式，需要的话用 ffmpeg 转码后再处理）',
  video: '（需要看内容的话用 ffmpeg 抽帧）',
  media: '（需要看内容的话用 ffmpeg 抽帧）',
}

function download(messageId, key, type) {
  const dir = path.join(INBOX, messageId)
  fs.mkdirSync(dir, { recursive: true })
  // --output 只允许 cwd 下的路径，所以在目标目录里执行
  const r = spawnSync(
    LARK_BIN,
    ['im', '+messages-resources-download', '--as', 'bot', ...PROFILE_ARGS, '--message-id', messageId, '--file-key', key, '--type', type],
    { cwd: dir, encoding: 'utf8', env: larkEnv() },
  )
  const m = String(r.stdout).match(/"saved_path"\s*:\s*"([^"]+)"/)
  if (!m) throw new Error((r.stderr || r.stdout || '').trim().slice(0, 300))
  return path.resolve(dir, m[1])
}

// 返回 { text, attachments, failed }：text 是去掉附件标记后的文字，attachments 是 [图片: /路径] 这样的行
export function resolveAttachments(ev) {
  const attachments = []
  const failed = []
  const fetch = (kind, key, type, name) => {
    const title = `${KIND[kind]}${name ? ` ${name}` : ''}`
    try {
      attachments.push(`[${title}: ${download(ev.message_id, key, type)}]${HINT[kind] || ''}`)
    } catch (e) {
      failed.push(`${title}：${e.message}`)
    }
    return ' '
  }
  let text = ev.content || ''
  text = text.replace(/!?\[Image(?:\]\(|:\s*)(img_[^)\]\s]+)[)\]]/g, (_, key) => fetch('image', key, 'image'))
  text = text.replace(/<(file|audio|video|media)\b([^>]*)\/?>/g, (all, kind, attrs) => {
    const key = attrs.match(/\bkey="([^"]+)"/)?.[1]
    if (!key) return all
    return fetch(kind, key, 'file', attrs.match(/\bname="([^"]+)"/)?.[1])
  })
  return { text: text.replace(/[ \t]+\n/g, '\n').trim(), attachments, failed }
}
