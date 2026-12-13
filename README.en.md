# feishu-cc

**Drive every Claude Code window on your Mac from Feishu / Lark.** The most elegant multi-device way to pair Feishu with Claude Code: no new sessions, it takes over the windows you already have open.

Open Feishu on your phone, tablet or another computer and message the bot `2 run the tests` — Claude Code window #2 in iTerm on your Mac starts working, and the reply comes back to Feishu when it's done. No new sessions, no new tools: **the windows you already have open get wired into Feishu as they are.**

[中文](README.md)

```
 Phone / tablet / any device with Feishu
        │  "2 run the tests"
        ▼
     Feishu bot ──long connection──▶ feishu-cc (runs on your Mac)
                                        │  finds the window by number / name, types, submits
                                        ▼
                  iTerm: [1 docs] [2 backend] [3 frontend] …   ← your existing Claude Code windows
                                        │  turn finishes
                                        ▼
                         reply text goes back to Feishu (stays in the thread if you used one)
```

## Why feishu-cc

Most "chat app ↔ Claude" bridges spin up **a separate Claude process** on a server or in the background. feishu-cc does the opposite:

- **Takes over the windows you already have.** Each of your open Claude Code windows has its own project and context. feishu-cc types straight into them — nothing to migrate. Back at your desk, the screen shows exactly what you did from your phone.
- **One bot for all windows.** `/ls` lists every window and its state; `2 …` or `backend …` picks a target; `1,3 …` sends to several.
- **Feels like chat.** Quote a window's message to reply to that window; talk in a thread and the whole exchange stays in the thread.
- **Real replies, not screenshots.** The reply is read from Claude Code's own transcript.
- **Never steals focus.** Everything happens in the background.
- **No API key.** The helper assistant uses `claude -p`, i.e. your Claude subscription.

## Features

| In Feishu | What happens |
|---|---|
| `/ls` | List all Claude windows: number, name, idle / busy / waiting for permission |
| `2 text`, `backend text` | Send to window #2, or the window whose name starts with "backend" (shortest name wins) |
| `1,3 text` | Send to several windows |
| Quote-reply a window's message | Goes back to that window |
| Talk in a window's thread | Messages and replies stay in that thread |
| `/see 2` | Show window #2's recent screen |
| Images, files, videos | Downloaded locally, paths handed to Claude |
| Forward a batch of chat messages, then **quote it** | The forwarded messages are expanded and sent along with your text |
| Message a busy window | Queued by default, delivered when the turn ends |
| `/push text`, or add the Slap reaction to a queued message | Jump the queue: inserted into the current turn |
| `/强制 1` | Answer "1" to a pending permission prompt |
| Anything without a target | Goes to the optional window assistant (Haiku): "what's on my Desktop", "create folder X and open a window there" |
| `新开` | Open a new Claude window in your home directory |
| `/net` | Show the current egress IP |
| `/restart` | Restart feishu-cc |
| `/help` | Full usage |

Also: every message gets a reaction as a receipt; messages that your terminal Claude sends you via `lark-cli` are prefixed with 【window name】 (with the optional shim) so you can quote-reply to them; messages to closed windows are reported, never misrouted.

## Safety

- **Only you.** Only direct messages from the configured `ownerOpenId` are handled.
- **No accidental shell.** In Claude Code a leading `!` runs a shell command; messages from Feishu starting with `!` get a prefix so they are never executed as commands.
- **Permission prompts are not auto-answered.** You must explicitly use `/强制`.
- **The assistant has no tools.** It can't read files or run commands; it can only see directories, create folders under your home directory, and open windows.
- **Fail-closed proxy (optional).** With `claudeProxy` set, Claude processes started by feishu-cc always use that proxy and fail if it's down.
- **Egress check (optional).** Refuse to start Claude unless the egress IP is in an allowed country.

> Anyone who controls your Feishu account can make the Claude on your computer do things. Protect that account. New windows start with plain `claude`; adding `--dangerously-skip-permissions` to `claudeCmd` is at your own risk.

## Requirements

macOS + iTerm2, Claude Code, Node.js 18+, [lark-cli](https://github.com/larksuite/cli), and a Feishu/Lark custom app with a bot.

## Install

1. **Create the bot** on the Feishu/Lark developer console: enable the Bot capability; grant `im:message.p2p_msg:readonly`, `im:message:send_as_bot`, `im:message:readonly`, `im:message.reactions:write_only`, `im:message.reactions:read`; under Events choose **long connection** and add `im.message.receive_v1` (and `im.message.reaction.created_v1` for Slap-to-push); publish a version. Then `npm i -g @larksuite/cli && lark-cli config init`.
2. **Set up:**
   ```bash
   git clone https://github.com/codesstar/feishu-cc.git && cd feishu-cc
   node setup.mjs     # checks deps, writes ~/.feishu-cc/config.json, binds your account when you message the bot once
   ```
3. **Optional:** `./scripts/install.sh` installs a `lark-cli` shim so messages from terminal windows carry the window name.
4. **Run:** `./run.sh`, allow macOS to control iTerm, then send `/ls` in Feishu.

## Configuration

`~/.feishu-cc/config.json`. Out of the box only the core relay is on (`ownerOpenId`, `larkProfile`, `claudeCmd`). Optional features, all **off by default**:

| Feature | Add to config.json |
|---|---|
| Window assistant (Haiku via `claude -p`, no API key) | `"assistant": { "enabled": true }` |
| Proxy for Feishu traffic | `"larkProxy": "http://127.0.0.1:7890"` |
| Fail-closed proxy for Claude started by feishu-cc | `"claudeProxy": "http://127.0.0.1:7890"` |
| Egress country check before starting Claude | `"egress": { "enabled": true, "allowedCountries": ["US"] }` |
| Auto-send files mentioned in the reply (default: Claude sends them itself; dedup by content hash) | `"autoAttachFiles": true` |
| Skip permission prompts in new windows (not recommended) | `"claudeCmd": "claude --dangerously-skip-permissions"` |

Send `/restart` in Feishu after editing. Data lives in `~/.feishu-cc/` (`state/`, `inbox/`).

## Architecture

See **[docs/architecture.md](docs/architecture.md)** (diagrams in Mermaid, Chinese).

## Extending

```
lib/terminals/iterm.mjs       terminal adapter: list panes, read screen, type, enter, title, open tab
lib/agents/claude-code.mjs    agent adapter: find process, read state, idle/busy, submit, read reply, launch
lib/sessions.mjs              glues the two together
```

Add `terminals/tmux.mjs`, `agents/codex.mjs`, etc. and switch them in `sessions.mjs`. PRs welcome.

## License

MIT
