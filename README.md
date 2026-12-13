# feishu-cc

**用飞书遥控你电脑上所有的 Claude Code 窗口。** 最优雅的飞书 × Claude Code 多设备方案：不另起会话，直接接管你已经开着的每一个窗口。

在手机、平板、另一台电脑上打开飞书，给机器人发一句「2 跑一下测试」，你 Mac 上 iTerm 里的 2 号 Claude Code 窗口就开始干活，做完把结果发回飞书。不另起会话、不换工具：**你本来开着的那些窗口，原样接进飞书。**

[English](README.en.md)

```
 手机 / 平板 / 任何装了飞书的设备
        │  「2 跑一下测试」
        ▼
     飞书机器人 ──长连接──▶ feishu-cc（跑在你的 Mac 上）
                                  │  按序号 / 窗口名找到窗口，输入、提交
                                  ▼
                    iTerm：[1 文档] [2 后端] [3 前端] …   ← 你已经开着的 Claude Code
                                  │  这一轮做完
                                  ▼
                       回复原文发回飞书（话题里聊就回到话题）
```

## 为什么是 feishu-cc

很多「IM 连 Claude」的方案，是在服务器或后台**另起一个 Claude 进程**跟你聊。feishu-cc 的思路相反：

- **接管你已有的窗口**：电脑前开着十几个 Claude Code 窗口，每个都有自己的项目和上下文。feishu-cc 直接往这些窗口里输入，什么都不用迁移。回到电脑前，屏幕上就是你在手机上聊的内容
- **一个机器人管所有窗口**：`/ls` 列出全部窗口和状态，`2 内容`、`后端 内容` 指定发给谁，`1,3 内容` 同时发给几个
- **像聊天一样自然**：引用某个窗口的消息回复，就发回那个窗口；在话题里聊，整段对话都留在话题里
- **结果直接回传**：从 Claude Code 的对话记录里取这一轮的完整回复，不是截屏
- **不打断你**：所有操作都在后台，不切换你正在看的标签页
- **不需要 API Key**：可选的窗口助手用 `claude -p` 走你的 Claude 订阅

## 功能

| 你在飞书里 | 效果 |
|---|---|
| `/ls` | 列出所有 Claude 窗口：序号、名字、空闲 / 运行中 / 等待确认 |
| `2 内容`、`后端 内容` | 发给 2 号窗口、名字以「后端」开头的窗口（匹配到多个时选名字最短的） |
| `1,3 内容` | 同时发给好几个 |
| 引用某个窗口的消息回复 | 发回那个窗口 |
| 在窗口的话题里聊 | 消息和回复都留在这个话题里 |
| `/see 2` | 看 2 号窗口最近的屏幕 |
| 发图片、文件、视频 | 下载到本地，把路径交给 Claude |
| 转发多条聊天记录，再**引用它**说话 | 转发内容展开后连同你的话一起发过去；在某个窗口的话题里转发，等 30 秒看你会不会接着说话，说了就合成一条，没说就单独发给那个窗口 |
| 窗口正忙时发消息 | 默认排队，做完再发 |
| `/push 内容`，或给排队中的消息加 Slap 表情 | 插队：直接插进它正在做的这一轮 |
| Claude 出了选择题 | 发一张卡片：每个选项一个按钮，下面一个输入框；点按钮或写一句提交，程序关掉选择界面、把回答发过去（也可以直接回复序号或文字）。需要在开放平台开通「卡片回调」 |
| `/强制 1` | 窗口在等权限确认时替你选「1」 |
| 随口一句（没写窗口） | 交给窗口助手（Haiku，可选）：「桌面上有啥」「在 my-app 建个文件夹开个窗口叫修 bug」 |
| `新开` | 在用户目录新开一个 Claude 窗口 |
| `/net` | 查当前出口 IP（配合可选的出口检测） |
| `/restart` | 重启 feishu-cc |
| `/help` | 全部用法 |

另外：

- **收到就回执**：每条消息先被点一个表情，你就知道已经收到
- **回复自动排版**：飞书不支持表格，回复里的表格自动转成列表；默认一条发完，超过 3000 字才按大标题分条；段落之间保留空行
- **图片和文件进对的地方**：Claude 自己用 `lark-cli` 发图片、文件时，经过转接脚本会自动放进你跟这个窗口聊天的那个话题。也可以打开 `autoAttachFiles`，让程序把回复里写到的文件自动带回
- **快**：盯着 Claude 的对话记录文件，这一轮一结束几毫秒内就察觉；发送是异步的，回复一般 1 到 2 秒到达
- **窗口自己发的消息也带名字**：终端里的 Claude 用 `lark-cli` 给你发消息时，开头自动带【窗口名】，引用它回复就能发回这个窗口（需要安装转接，见下文）
- **窗口关了不会发错**：按序号或名字发给已关闭的窗口，会明确告诉你，不会落到别的窗口

## 安全设计

飞书消息能直接让你电脑上的 Claude 干活，所以默认很保守：

- **只认你一个人**：只处理配置里那个 open_id 发来的私聊；群消息、别人的消息一律忽略
- **防止直接执行命令**：Claude Code 输入框以 `!` 开头会进入 shell 模式。飞书来的消息以 `!` 开头时会自动加前缀，不会被当成命令执行
- **等权限确认时不乱发**：窗口卡在确认框上时不会把你的话塞进去，要明确用 `/强制`
- **窗口助手没有工具**：它看不到文件内容、也执行不了命令，只能看目录、建文件夹（仅限用户目录下）、开窗口
- **代理失败即断（可选）**：配置 `claudeProxy` 后，feishu-cc 启动的 Claude 固定走这个代理，代理挂了直接失败，不会退回直连
- **出口检测（可选）**：开启后，启动 Claude 前先检查出口 IP 所在国家，不在白名单里就拒绝

> 用之前想清楚：能控制你飞书账号的人，就能让你电脑上的 Claude 干活。飞书账号务必开启登录保护。新开窗口默认用 `claude` 正常模式启动；如果你在 `claudeCmd` 里加上 `--dangerously-skip-permissions`，风险自担。

## 需要什么

- macOS + [iTerm2](https://iterm2.com)
- [Claude Code](https://claude.com/claude-code)
- Node.js 18+
- [lark-cli](https://github.com/larksuite/cli)（`npm i -g @larksuite/cli`）
- 一个飞书自建应用（机器人），见下一节

## 安装

### 1. 建飞书机器人

在 [飞书开放平台](https://open.feishu.cn/app) 创建企业自建应用：

1. **添加应用能力**：机器人
2. **权限管理**，开通（按 lark-cli 文档整理）：
   - `im:message.p2p_msg:readonly`：接收你发给机器人的私聊
   - `im:message:send_as_bot`：以机器人身份发消息、回复
   - `im:message:readonly`：读取消息（取回被引用的原文、下载附件、接收表情事件）
   - `im:message.reactions:write_only`：给你的消息点回执表情
   - `im:message.reactions:read`：接收表情事件（Slap 插队）
3. **事件与回调**：订阅方式选「使用长连接接收事件」，添加事件：
   - `im.message.receive_v1`（接收消息）
   - `im.message.reaction.created_v1`（表情回复，用于 Slap 插队；不需要可以不加）
4. **版本管理与发布**：创建版本并发布（企业可能需要管理员审批）

然后在本机配置 lark-cli：

```bash
npm i -g @larksuite/cli
lark-cli config init          # 填应用的 App ID / App Secret
```

> 想在转发合并转发、引用消息时用你自己的身份读原文，可以再 `lark-cli auth login` 授权 `im:message.p2p_msg:get_as_user` 等用户权限；不授权就用机器人身份读。

### 2. 装 feishu-cc

```bash
git clone https://github.com/codesstar/feishu-cc.git
cd feishu-cc
node setup.mjs        # 检查依赖、生成配置，然后在飞书给机器人发一句话完成绑定
```

`setup.mjs` 会让你在飞书里给机器人发任意一句话，自动记下你的 open_id，写进 `~/.feishu-cc/config.json`。

### 3. （可选）让窗口发的消息带上窗口名

```bash
./scripts/install.sh  # 把 lark-cli 转接装到 ~/.local/bin，按提示调整 PATH
```

### 4. 启动

```bash
./run.sh
```

第一次运行时，macOS 会问是否允许控制 iTerm，点允许。然后在飞书里发 `/ls`。

`run.sh` 退出后会自动重启，所以在飞书里发 `/restart` 就能重启。要彻底停掉，在那个终端按 `Ctrl+C`。

## 配置

配置文件在 `~/.feishu-cc/config.json`。`setup.mjs` 生成的是最小配置，**只开核心转发**：

```json
{
  "ownerOpenId": "ou_xxx",
  "larkProfile": "",
  "claudeCmd": "claude"
}
```

| 字段 | 说明 | 默认 |
|---|---|---|
| `ownerOpenId` | 你的 open_id，只处理你发的消息。`setup.mjs` 会自动填 | 必填 |
| `larkProfile` | lark-cli 的 profile | 默认 profile |
| `claudeCmd` | 新开窗口时启动 Claude 的命令 | `claude` |
| `receiptEmoji` / `pushEmoji` | 回执表情、插队表情（飞书 emoji_type） | `INNOCENTSMILE` / `SLAP` |

改完配置后在飞书发 `/restart` 生效。

### 可选功能（默认关闭）

下面这些按需打开，把对应字段加进 `config.json` 即可。

**窗口助手**：没写发给哪个窗口的话交给 Haiku 处理，比如「桌面上有啥」「在 my-app 新建个 docs 文件夹并开个窗口」。用 `claude -p` 走你的 Claude 订阅，不需要 API Key；常驻后台，一般一两秒回复。不开的话，没写目标的消息会回一句用法提示。

```json
"assistant": { "enabled": true, "model": "claude-haiku-4-5-20251001" }
```

**飞书走代理**：本机网络直连不了飞书（比如开了全局代理），给 lark-cli 单独指定一个代理：

```json
"larkProxy": "http://127.0.0.1:7890"
```

**Claude 固定走代理，失败即断**：feishu-cc 启动的 Claude（窗口助手、新开的窗口）固定用这个代理；代理挂了就直接失败，不会退回直连：

```json
"claudeProxy": "http://127.0.0.1:7890"
```

**出口 IP 检测**：启动 Claude 前，先通过上面的代理查出口 IP 所在国家，不在白名单里就拒绝启动；后台每分钟检查一次，状态一变就私信你。飞书里发 `/net` 可以随时查：

```json
"egress": { "enabled": true, "allowedCountries": ["US"] }
```

**自动带回回复里的文件**：默认由窗口里的 Claude 自己用 `lark-cli` 发图片、文件。如果发现它经常漏发，打开这个选项，由程序把回复里写到、确实存在的文件跟在回复后面发过去；Claude 已经自己发过的会按内容指纹跳过，不重复：

```json
"autoAttachFiles": true
```

**新开窗口跳过权限确认**（不推荐，风险自担）：

```json
"claudeCmd": "claude --dangerously-skip-permissions"
```

### 全部打开的示例

```json
{
  "ownerOpenId": "ou_xxx",
  "larkProfile": "my-bot",
  "larkProxy": "http://127.0.0.1:7896",
  "claudeProxy": "http://127.0.0.1:7897",
  "claudeCmd": "claude",
  "assistant": { "enabled": true, "model": "claude-haiku-4-5-20251001" },
  "egress": { "enabled": true, "allowedCountries": ["US"] }
}
```

数据都在 `~/.feishu-cc/`：`state/`（窗口序号、消息与窗口的对应、话题绑定）、`inbox/`（收到的附件，不会自动删除）。

## 工作原理

完整的架构图和数据流见 **[docs/architecture.md](docs/architecture.md)**。简要来说：


- **收消息**：`lark-cli event consume` 长连接接收飞书事件，不需要公网地址
- **找窗口**：用 AppleScript 列出 iTerm 所有会话，按 tty 找到上面的 `claude` 进程，再读 Claude Code 写在 `~/.claude/sessions/<pid>.json` 的状态（会话 ID、工作目录、空闲还是忙碌）
- **输入**：先输文字、再单独按回车（文字和回车一起发会被 Claude Code 当成粘贴而不提交）
- **取回复**：发送前记下对话记录（`~/.claude/projects/*/<会话ID>.jsonl`）的位置，等到这一轮结束，取最后一段文字回复
- **路由**：机器人发出的每条消息都记下来自哪个窗口，引用回复、话题回复按这个记录找窗口，不靠文字里的窗口名

## 扩展：其他终端、其他 AI

代码分成两层：

```
lib/terminals/iterm.mjs       终端适配：列窗口、读屏、输入、按回车、改标题、开新标签
lib/agents/claude-code.mjs    AI 适配：认进程、读状态、判断空闲/忙碌、怎么提交、怎么取回复、怎么启动
lib/sessions.mjs              把两层组合起来
```

想支持 tmux、Ghostty，或者 Codex 等其他终端 AI，各写一个适配文件、在 `sessions.mjs` 里切换即可。欢迎 PR。

## 限制

- 只支持 macOS + iTerm2（目前）
- 电脑要开着、feishu-cc 要在跑；电脑睡眠时收不到
- 消息延迟一般一两秒；回复等这一轮做完才发
- 图片、文件会存到本地 `~/.feishu-cc/inbox/`，不会自动清理

## License

MIT
