---
name: feishu-cc
description: 安装、配置、排查 feishu-cc（用飞书遥控 iTerm 里的 Claude Code 窗口）。用户说「装 feishu-cc」「用飞书控制 Claude Code」「飞书连 Claude Code」「feishu-cc 收不到消息」「feishu-cc 怎么用」时使用。
---

# feishu-cc

feishu-cc 让用户在飞书里给机器人发消息，转发到他 Mac 上 iTerm 里已经开着的 Claude Code 窗口，并把回复发回飞书。仓库：https://github.com/codesstar/feishu-cc

## 安装流程（一步一步带用户做，每步确认再往下）

1. **检查环境**：macOS、iTerm2（`/Applications/iTerm.app`）、Node.js ≥ 18、`claude`、`lark-cli`（没有就 `npm i -g @larksuite/cli`）。
2. **飞书应用**：用户要在 https://open.feishu.cn/app 建企业自建应用。告诉他具体要做什么，然后等他做完：
   - 添加「机器人」能力
   - 开通权限：`im:message.p2p_msg:readonly`、`im:message:send_as_bot`、`im:message:readonly`、`im:message.reactions:write_only`、`im:message.reactions:read`
   - 事件与回调：选「使用长连接接收事件」，添加 `im.message.receive_v1`、`im.message.reaction.created_v1`
   - 创建版本并发布
   然后让他运行 `lark-cli config init` 填 App ID 和 App Secret（这一步涉及密钥，让用户自己在终端里输入，不要代填）。
3. **克隆并设置**：
   ```bash
   git clone https://github.com/codesstar/feishu-cc.git ~/feishu-cc
   cd ~/feishu-cc && node setup.mjs
   ```
   `setup.mjs` 会等用户在飞书里给机器人发一句话，自动写入 `ownerOpenId`。它会阻塞最多 5 分钟，放到后台跑，提示用户去发消息。
4. **可选**：`./scripts/install.sh` 装 lark-cli 转接（终端里的 Claude 给用户发消息时带【窗口名】）。按脚本输出提示用户调整 PATH。
5. **启动**：让用户自己在一个 iTerm 标签里运行 `~/feishu-cc/run.sh`（要常驻，不适合放在 Claude 的后台任务里）。第一次会弹「允许控制 iTerm」，让用户点允许。然后在飞书发 `/ls` 验证。

## 配置

`~/.feishu-cc/config.json`。用户有代理需求时：
- 飞书连不上：设 `larkProxy`
- 希望 Claude 只走某个代理、代理挂了就失败：设 `claudeProxy`
- 希望出口 IP 不对就不启动 Claude：`egress.enabled: true` + `allowedCountries`

改完配置后，在飞书发 `/restart`（需要是用 `run.sh` 启动的）。

## 排查

| 现象 | 查什么 |
|---|---|
| 飞书发消息没有回执表情 | `run.sh` 是否在跑；终端里有没有 `[event] ready event_key=im.message.receive_v1`；应用是否订阅了接收消息事件并发布了版本 |
| `/ls` 是空的 | iTerm 里是否有 `claude` 在跑；是否允许了 node / 终端控制 iTerm（系统设置 → 隐私与安全性 → 自动化） |
| 消息输进去了但没提交 | Claude Code 版本变化导致输入方式变了，看 `lib/agents/claude-code.mjs` 的 `submit` |
| 回复没回传 | `~/.claude/projects/*/<会话ID>.jsonl` 是否在更新；看 `lib/transcript.mjs` |
| 引用的转发内容没带上 | 机器人是否有 `im:message:readonly`；或者用 `lark-cli auth login` 给用户身份授权读消息 |

改了代码后要重启（飞书发 `/restart`），正在跑的进程不会自动加载新代码。

## 安全提醒（安装时告诉用户）

- 能控制用户飞书账号的人，就能让他电脑上的 Claude 干活
- 不建议在 `claudeCmd` 里加 `--dangerously-skip-permissions`；如果用户坚持，说明风险后由他自己改配置
- 飞书里的内容属于其企业组织，不要通过机器人传私人敏感信息
