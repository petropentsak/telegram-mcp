# telegram-mcp

An MCP server for reading, replying to, and **watching** Telegram chats from your
own account (via [gramjs](https://github.com/gram-js/gramjs)). It can run a
real-time background listener that fires desktop notifications on new messages,
and send replies under a per-chat permission policy.

## Setup

Add to your MCP client config (e.g. `~/.claude.json`):

```jsonc
{
  "mcpServers": {
    "telegram-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "github:petropentsak/telegram-mcp#v0.3.1"],
      "env": {
        "TELEGRAM_API_ID": "<your api id>",       // from https://my.telegram.org
        "TELEGRAM_API_HASH": "<your api hash>",
        "TELEGRAM_POLICY_FILE": "~/.telegram-mcp/policy.json"  // optional; this is the default
      }
    }
  }
}
```

First run: `npx github:petropentsak/telegram-mcp login` in a terminal (or the
**`telegram_qr_login`** tool). A local page opens: scan the QR with Telegram
(Settings → Devices → Link Desktop Device) and, if the account has two-step
verification, type the password on that page. The session is stored owner-only at
`~/.telegram-mcp/session`.

### One connection: the daemon
Telegram revokes an auth key that several processes use at once
(`AUTH_KEY_DUPLICATED`, typically across a VPN or network switch) — and every agent
session starts its own MCP server. So only the daemon (`dist/watcher.cjs`, launchd /
systemd or detached) connects to Telegram; MCP servers and the CLI call it over the
owner-only socket `~/.telegram-mcp/runtime/daemon.sock` and start it when it is not
running. Its periodic `updates.getState` also keeps the session from expiring as
inactive. It shows up in Telegram's Devices list as `telegram-mcp (<host>)`.

CLI: `telegram-mcp login | status | chats [filter] | read <chat> [limit] [offsetId] | search <chat> <query>`.
New messages in `listen` chats are appended to `~/.telegram-mcp/runtime/events.jsonl`.

## Tools

### Reading & messaging
| Tool | Arguments | Description |
|------|-----------|-------------|
| `telegram_list_chats` | `filter?`, `limit?` | List groups, channels, and DMs. |
| `telegram_read_messages` | `chat`, `limit?`, `offset_id?` | Read recent messages from a chat. |
| `telegram_search_messages` | `chat`, `query`, `limit?` | Search a chat by keyword. |
| `telegram_get_media` | `chat`, `message_id` | Download media from a message. |
| `telegram_send_message` | `chat`, `text` | Send a message — **restricted** (see Policy). |

### Watching (real-time listener)
| Tool | Arguments | Description |
|------|-----------|-------------|
| `telegram_watch_start` | `chats?` | Start the background listener. Optionally add chats to watch: `[{ "chat": "Support", "replyMode": "manual" }]`. Runs detached (survives the session). |
| `telegram_watch_stop` | — | Stop the detached listener. |
| `telegram_watch_status` | — | Running state, pid, watched chats, service state, recent log. |
| `telegram_watch_install_service` | — | Install as an OS service (launchd/systemd) so it auto-starts on reboot. |
| `telegram_watch_uninstall_service` | — | Remove the OS service. |

### Auth
| Tool | Arguments | Description |
|------|-----------|-------------|
| `telegram_qr_login` | — | Login page in the browser: QR, then the 2FA password if the account has one. |

## Usage

Just ask your agent in natural language:

- *"Watch my Support chat and notify me on new messages."* → agent resolves the
  chat and calls `telegram_watch_start` with it (`replyMode: off` = notify only).
- *"Also let me reply to the Ops chat through you."* → agent adds it with
  `replyMode: manual` (agent drafts, you approve the send).
- *"Reply to Bob: on my way."* → `telegram_send_message` (allowed only if Bob's
  chat is `manual`/`auto`).
- *"Keep it running after reboot."* → `telegram_watch_install_service`.
- *"Stop watching."* → `telegram_watch_stop` (or uninstall the service).

The agent should **ask which chats may be auto-replied** before setting any chat
to `auto`.

## Policy (`~/.telegram-mcp/policy.json`)

Single source of truth for both watching and send permissions:

```jsonc
{
  "chats": [
    { "id": "-1001234567890", "name": "Support", "listen": true, "replyMode": "manual" }
  ],
  "keywords": [],          // optional: only notify when the message contains one
  "incomingOnly": true,    // ignore your own outgoing messages
  "sound": "Glass"
}
```

- `listen` — the watcher notifies on new messages in this chat.
- `replyMode` — **deny-by-default** send gate enforced by `telegram_send_message`:
  - `off` (default) — never send.
  - `manual` — agent may send, intended for user-triggered replies.
  - `auto` — agent may send autonomously (for future offline auto-reply).

  > An MCP can't distinguish "the user asked" from "the agent decided" — both are
  > the same tool call — so the hard gate is simply *is this chat sendable*.
  > The `manual` vs `auto` intent is honored by the calling agent.

## Notifications

macOS: banners post as the official **Telegram** app when it's installed
(`ru.keepcoder.Telegram`) — real icon + identity, click opens Telegram. If it's
not installed, a small bundled `.app` with the Telegram logo is built and used.
Other platforms degrade to a log line.

## Files

Everything the background listener needs lives under `~/.telegram-mcp/`
(home root — not `~/Documents`, which macOS TCC blocks background processes from
reading):

```
~/.telegram-mcp/
├── session              # account session (0600)
├── policy.json          # watch + send policy
└── runtime/             # bundled watcher, icon, pidfile, logs, queue/
```

## Build

```
npm install
npm run build        # tsc + esbuild bundle → dist/watcher.cjs (committed for npx)
```
