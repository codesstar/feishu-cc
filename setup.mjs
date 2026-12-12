#!/usr/bin/env node
// 一次性设置：检查依赖，生成配置，然后让你在飞书里给机器人发一句话，自动记下你的 open_id。
//   node setup.mjs
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { CONFIG_PATH, HOME_DIR, STATE_DIR, config, resolveLarkBin, proxyEnv } from './lib/config.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const ok = (s) => console.log(`  ✓ ${s}`)
const bad = (s) => console.log(`  ✗ ${s}`)

console.log('feishu-cc 设置\n')
console.log('1. 检查依赖')
const major = Number(process.versions.node.split('.')[0])
major >= 18 ? ok(`Node.js ${process.versions.node}`) : bad(`Node.js ${process.versions.node}，需要 18 以上`)
const lark = resolveLarkBin()
const v = spawnSync(lark, ['--version'], { encoding: 'utf8' })
v.status === 0 ? ok(`lark-cli：${lark}（${v.stdout.trim()}）`) : bad('没找到 lark-cli：npm i -g @larksuite/cli，然后 lark-cli config init')
spawnSync('which', ['claude']).status === 0 ? ok('Claude Code（claude）') : bad('没找到 claude 命令')
fs.existsSync('/Applications/iTerm.app') ? ok('iTerm2') : bad('没找到 iTerm2（/Applications/iTerm.app）')

console.log('\n2. 配置文件')
fs.mkdirSync(STATE_DIR, { recursive: true })
if (!fs.existsSync(CONFIG_PATH)) {
  const example = JSON.parse(fs.readFileSync(path.join(here, 'config.example.json'), 'utf8'))
  example.ownerOpenId = ''
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(example, null, 2) + '\n')
  ok(`已生成 ${CONFIG_PATH}`)
} else {
  ok(`已有 ${CONFIG_PATH}`)
}

if (config.ownerOpenId) {
  ok(`ownerOpenId 已配置：${config.ownerOpenId}`)
  done()
} else {
  console.log('\n3. 绑定你的飞书账号')
  console.log('   现在去飞书，给你的机器人私聊发任意一句话（5 分钟内）……')
  const profile = config.larkProfile ? ['--profile', config.larkProfile] : []
  const env = { ...process.env, ...(config.larkProxy ? { ...proxyEnv(config.larkProxy), ALL_PROXY: '', all_proxy: '' } : {}), FEISHU_CC_INNER: '1' }
  const child = spawn(lark, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot', ...profile, '--max-events', '1', '--timeout', '300s'], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let ev = null
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      ev = JSON.parse(line)
    } catch {}
  })
  child.on('close', () => {
    if (!ev?.sender_id) {
      bad('没收到消息。确认机器人已开启「接收消息」事件（im.message.receive_v1，长连接方式）并已发布版本，然后重新运行 node setup.mjs')
      process.exit(1)
    }
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    cfg.ownerOpenId = ev.sender_id
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n')
    fs.writeFileSync(path.join(STATE_DIR, 'owner-chat.json'), JSON.stringify({ chatId: ev.chat_id }))
    ok(`已绑定：${ev.sender_id}（收到「${String(ev.content).slice(0, 20)}」）`)
    spawnSync(lark, ['im', '+messages-send', '--as', 'bot', ...profile, '--user-id', ev.sender_id, '--text', 'feishu-cc 绑定成功。运行 ./run.sh 启动后，发 /help 看用法。'], { env })
    done()
  })
}

function done() {
  console.log('\n下一步：')
  console.log('  ./scripts/install.sh   （可选）安装 lark-cli 转接，让各窗口发给你的消息带上【窗口名】')
  console.log('  ./run.sh               启动；之后在飞书里发 /help 看用法')
  console.log(`\n数据目录：${HOME_DIR}`)
}
