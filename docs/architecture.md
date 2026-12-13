# feishu-cc 架构

一句话：**Claude 只管干活，feishu-cc 只管送达。**feishu-cc 不改 Claude 的输入、不给 Claude 加规则，它在 Claude 前面替你打字，在 Claude 做完后把回复读出来发回飞书。

## 1. 整体结构

```mermaid
flowchart LR
  subgraph 手机/任何设备
    U[你的飞书]
  end
  subgraph 飞书云
    BOT[飞书机器人]
  end
  subgraph 你的 Mac
    direction TB
    B[bridge.mjs<br/>转发主程序]
    S[lark-cli 转接脚本<br/>scripts/lark-cli-shim]
    A[窗口助手<br/>claude -p · Haiku · 可选]
    subgraph iTerm
      W1[窗口 1 · Claude Code]
      W2[窗口 2 · Claude Code]
      W3[窗口 3 · Claude Code]
    end
    ST[(~/.feishu-cc/state<br/>消息↔窗口 · 话题 · 排队 · 等回复)]
  end

  U <--> BOT
  BOT -- 长连接事件 --> B
  B -- 打字、提交 --> W1 & W2 & W3
  W1 & W2 & W3 -. 写对话记录 .-> B
  B -- 回复 --> BOT
  W2 -- 自己用 lark-cli 发图片/文件 --> S
  S -- 加【窗口名】· 放进对应话题 --> BOT
  B <--> ST
  S <--> ST
  B <--> A
```

三个角色，各管一件事：

| 组件 | 负责 | 不负责 |
|---|---|---|
| `bridge.mjs` | 收飞书消息、找窗口、替你打字、读回复、发回飞书 | 不改你的话，不判断 Claude 该发什么 |
| 转接脚本 | 窗口里的 Claude 用 `lark-cli` 发消息给你时：加【窗口名】、放进对应话题、记下来源 | 别的程序（比如其他 AI 应用）调用 `lark-cli`，原样放行 |
| 窗口助手（可选） | 没写发给哪个窗口的话：查目录、建文件夹、开新窗口 | 不碰文件内容，不执行命令 |

## 2. 一条消息的往返

```mermaid
sequenceDiagram
  participant 你 as 你（飞书）
  participant B as bridge.mjs
  participant W as Claude 窗口
  participant T as 对话记录 .jsonl

  你->>B: 「2 帮我改下封面」
  B-->>你: 点个表情（收到了）
  B->>B: 找到 2 号窗口；忙就排队
  B->>T: 记下当前位置
  B->>W: 输入文字，再单独按回车
  W->>T: 干活……写入「这一轮结束」
  T-->>B: 文件变化（fs.watch，几毫秒）
  B->>B: 取这一轮最后的文字回复<br/>表格→列表；超过 3000 字才分条
  B->>你: 【窗口名】做完了：……
  Note over W,你: 图片、文件由 Claude 自己用 lark-cli 发，<br/>经过转接脚本进到同一个话题
```

要点：

- **输入**：先输文字、再单独按回车。文字和回车一起发，会被 Claude Code 当成粘贴而不提交
- **判断做完**：盯着对话记录文件，读到 `turn_duration`（这一轮结束）就停，只取这一轮
- **回复排版**：飞书消息不支持表格，转成列表；默认一条发完，超过 3000 字才按大标题分条，只有第一条带【窗口名】；段落之间保留空行
- **发送不卡住**：回传是异步的，同一个窗口按顺序发，不同窗口互不等待

## 3. 路由：消息发给哪个窗口

```mermaid
flowchart TD
  M[收到一条飞书消息] --> Q{引用了消息，<br/>或在话题里？}
  Q -- 是 --> R{查记录：<br/>那条消息来自哪个窗口}
  R -- 找到 --> W[发给那个窗口]
  R -- 没找到 --> F
  Q -- 否 --> F{第一个词是<br/>序号或窗口名？}
  F -- 是 --> W
  F -- 否 --> A[交给窗口助手<br/>没开助手就回用法提示]
  W --> S{窗口状态}
  S -- 在等你回答选择题 --> AQ[按 Esc 关掉选择界面<br/>把回答当普通消息发过去]
  S -- 空闲 --> D[直接发]
  S -- 忙 --> QU[排队，做完再发<br/>/push 或 Slap 表情插队]
  S -- 等权限确认 --> P[不发，提醒你<br/>/强制 1 同意]
  S -- 已关闭 --> X[告诉你已关闭，不往别处发]
```

- **按记录路由，不按文字**：机器人发出的每条消息都记下来自哪个窗口（`state/sent.jsonl`）。引用回复、话题回复按记录找窗口，窗口改名也不影响
- **话题绑定**：在某个窗口的话题里说话，这个窗口就绑定这个话题。之后它的回复、它自己用 `lark-cli` 发的东西，都进这个话题
- **选择题**：Claude 调用提问工具（AskUserQuestion）时，对话记录里有完整的问题和选项。程序发现“提问了、还没回答”，就把问题和选项发到飞书；你回复写序号或一段话，程序按 Esc 关掉选择界面，再把回答当普通消息发过去。不用读屏，也不用模拟上下键
- **序号稳定**：窗口关掉后序号空着，不会被别的窗口顶上；发 `/ls` 才重新编号

## 4. 转接脚本：只认窗口里的 Claude

```mermaid
flowchart TD
  C[某个程序运行 lark-cli 发消息] --> SH[~/.local/bin/lark-cli 转接脚本<br/>PATH 里排在真正的 lark-cli 前面]
  SH --> Q1{发给你本人？<br/>机器人身份？}
  Q1 -- 否 --> P[原样交给真正的 lark-cli]
  Q1 -- 是 --> Q2{顺着父进程往上找，<br/>是某个 iTerm 窗口里的 claude？}
  Q2 -- 否 --> P
  Q2 -- 是 --> L[文字加【窗口名】<br/>窗口绑定了话题 → 改发进话题<br/>记下：消息 ↔ 窗口（文件再记内容指纹）]
  L --> P
```

为什么要“顺着父进程找 claude”：从某个终端标签启动的其他程序（比如别的 AI 桌面应用）也会带着这个标签的身份。只看身份，会把它们的消息误标成那个窗口发的。

## 5. 状态和可靠性

| 文件（`~/.feishu-cc/state/`） | 存什么 | 为什么要存 |
|---|---|---|
| `sent.jsonl` | 每条机器人消息来自哪个窗口 | 引用回复、话题回复能找回窗口 |
| `threads.json` | 窗口 ↔ 话题绑定 | 回复和窗口自己发的消息进对的话题 |
| `pending.json` | 正在等回复的任务、排队中的消息 | 重启（`/restart`、崩溃、开关机）后接着处理，不漏回传 |
| `last-ls.json` | 序号表和每个序号最后的窗口名 | 序号稳定；窗口关了能说出是哪个 |
| `owner-chat.json` | 你和机器人的私聊 ID | 转接脚本判断“是不是发给你的” |

读屏只用来发现「权限确认框」，这是唯一一件对话记录里看不到的事：状态文件显示空闲时不读；在忙但对话记录还在更新时也不读；对话记录 5 秒以上没动静，才读一次屏幕最后一行看是不是在等确认。做完没做完、回复内容、选择题，都靠读对话记录。

安全：只处理你本人的私聊；`!` 开头的消息加前缀，防止 Claude Code 当成 shell 命令执行；窗口在等权限确认时不往里塞字；（可选）启动 Claude 前检查出口 IP，代理失败即断。

## 6. 可选功能

都在 `~/.feishu-cc/config.json` 里打开，默认关闭：

| 选项 | 作用 |
|---|---|
| `assistant` | 窗口助手（Haiku），处理没写窗口的话 |
| `autoAttachFiles` | 回复里写到的本地文件由程序自动发过去，Claude 已经自己发过的按内容指纹跳过。默认交给 Claude 自己发；发现它经常漏发再打开 |
| `larkProxy` / `claudeProxy` | 飞书、Claude 分别走指定代理；Claude 的代理失败即断 |
| `egress` | 启动 Claude 前检查出口 IP 所在国家 |

## 7. 代码结构

```
bridge.mjs                    转发主程序：收消息、路由、排队、回传、命令
lark-send.mjs                 转接脚本调用的实现：加标签、进话题、记来源
lib/terminals/iterm.mjs       终端适配：列窗口、读屏、输入、回车、改标题、开标签
lib/agents/claude-code.mjs    AI 适配：认进程、读状态、空闲/忙碌、提交、取回复、启动命令
lib/sessions.mjs              把终端和 AI 两层组合起来
lib/transcript.mjs            读 Claude Code 对话记录，取这一轮的回复
lib/format.mjs                回复排版：表格→列表、分条、段落空行、找回复里的文件
lib/feishu.mjs                飞书收发、话题绑定、消息↔窗口记录
lib/media.mjs                 收到的图片、文件、语音、视频下载到本地
lib/assistant.mjs             窗口助手（可选）
lib/egress.mjs                出口 IP 检测（可选）
lib/config.mjs                读 ~/.feishu-cc/config.json
scripts/lark-cli-shim         转接脚本本体
```

想支持 tmux、Ghostty 或 Codex 等：在 `terminals/`、`agents/` 下各加一个文件，在 `sessions.mjs` 里切换。
