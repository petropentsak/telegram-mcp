// Real-time Telegram watcher daemon.
// Reuses the telegram-mcp session + gramjs install. Listens for new messages in
// chats marked listen:true in the shared policy file and fires a macOS
// notification instantly, then drops the event into a queue dir for later
// triage (Phase 2).
//
// Run: node dist/watcher.js   (policy via WATCHER_CONFIG env, see policy.json)

import { TelegramClient } from "telegram"
import { StringSession } from "telegram/sessions/index.js"
import { NewMessage, NewMessageEvent } from "telegram/events/index.js"
import { Api } from "telegram/tl/index.js"
import { execFile, execFileSync } from "child_process"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { getEnv, getSession } from "./config.js"

type ChatEntry = { id: string; name: string; listen?: boolean; replyMode?: string }

type WatcherConfig = {
  chats: ChatEntry[]
  keywords?: string[]
  incomingOnly?: boolean
  queueDir: string
  notifyScript: string
  sound?: string
}

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`)
}

// Digits-only so -100xxxx (channel), -xxxx (group) and xxxx (user) all compare equal.
function normId(id: string): string {
  return id.replace(/\D/g, "")
}

function loadConfig(): WatcherConfig {
  const configPath = expandHome(
    process.env.WATCHER_CONFIG ?? "~/.claude-jobs/telegram-watcher/policy.json",
  )
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf-8")) as WatcherConfig
  cfg.queueDir = expandHome(cfg.queueDir)
  cfg.notifyScript = expandHome(cfg.notifyScript)
  return cfg
}

const cfg = loadConfig()
// Watch only chats explicitly marked listen:true.
const watchedList = (cfg.chats ?? []).filter(c => c.listen)
const watched = new Map<string, ChatEntry>()
for (const c of watchedList) watched.set(normId(c.id), c)
const keywords = (cfg.keywords ?? []).map(k => k.toLowerCase())
fs.mkdirSync(cfg.queueDir, { recursive: true })

function notify(
  title: string,
  subtitle: string,
  message: string,
  openUrl?: string,
  group?: string,
): void {
  execFile(
    "/bin/bash",
    [cfg.notifyScript, title, subtitle, message, openUrl ?? "", cfg.sound ?? "Glass", group ?? ""],
    err => {
      if (err) log(`notify failed: ${err.message}`)
    },
  )
}

// Synchronous notify for lifecycle events fired right before process exit,
// where an async execFile would be killed before it spawns.
function notifySync(title: string, subtitle: string, message: string): void {
  try {
    execFileSync(
      "/bin/bash",
      [cfg.notifyScript, title, subtitle, message, "", cfg.sound ?? "Glass", ""],
      { stdio: "ignore" },
    )
  } catch {
    // best-effort
  }
}

function enqueue(payload: Record<string, unknown>): void {
  const stamp = `${Date.now()}-${process.hrtime.bigint()}`
  fs.writeFileSync(path.join(cfg.queueDir, `${stamp}.json`), JSON.stringify(payload, null, 2))
}

async function onNewMessage(event: NewMessageEvent): Promise<void> {
  try {
    const rawChatId = event.chatId?.toString() ?? event.message.chatId?.toString() ?? ""
    const match = watched.get(normId(rawChatId))
    if (!match) return

    const text = event.message.message ?? ""
    if (keywords.length && !keywords.some(k => text.toLowerCase().includes(k))) return

    let senderName = match.name
    let senderUsername: string | undefined
    try {
      const sender = await event.message.getSender()
      if (sender instanceof Api.User) {
        senderName = [sender.firstName, sender.lastName].filter(Boolean).join(" ") || senderName
        senderUsername = sender.username
      } else if (sender instanceof Api.Channel || sender instanceof Api.Chat) {
        senderName = sender.title ?? senderName
      }
    } catch {
      // sender inaccessible — keep chat name as fallback
    }

    const preview = text.replace(/\s+/g, " ").trim().slice(0, 500) || "[media / no text]"
    const openUrl = senderUsername ? `tg://resolve?domain=${senderUsername}` : ""
    // Title = who sent it; subtitle = which chat (omitted for 1:1 DMs where they match).
    const context = senderName !== match.name ? `in ${match.name}` : ""

    log(`match chat="${match.name}" sender="${senderName}" msgId=${event.message.id}`)
    notify(senderName, context, preview, openUrl, `tg-${normId(rawChatId)}-${event.message.id}`)
    enqueue({
      chatId: rawChatId,
      chatName: match.name,
      messageId: event.message.id,
      date: new Date(event.message.date * 1000).toISOString(),
      sender: { name: senderName, username: senderUsername },
      text,
    })
  } catch (err) {
    log(`handler error: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function main(): Promise<void> {
  const apiId = getEnv("TELEGRAM_API_ID")
  const apiHash = getEnv("TELEGRAM_API_HASH")
  const sessionString = getSession()
  if (!apiId || !apiHash) throw new Error("Missing TELEGRAM_API_ID / TELEGRAM_API_HASH")
  if (!sessionString) throw new Error("Missing session — run telegram_qr_login via the MCP first")

  const client = new TelegramClient(new StringSession(sessionString), Number(apiId), apiHash, {
    connectionRetries: Infinity,
    autoReconnect: true,
    retryDelay: 2000,
  })

  await client.connect()
  if (!(await client.isUserAuthorized())) {
    throw new Error("Telegram session invalid or expired — re-run telegram_qr_login")
  }

  // Prime the entity cache so update routing + sender/chat resolution work.
  await client.getDialogs({ limit: 200 })

  client.addEventHandler(onNewMessage, new NewMessage({ incoming: cfg.incomingOnly ?? true }))

  const names = watchedList.map(c => c.name).join(", ")
  log(`watching ${watchedList.length} chat(s): ${names}`)
  notify("📡 Telegram watcher", "started", `Watching: ${names}`)

  const shutdown = async (signal: string): Promise<void> => {
    log(`shutting down (${signal})`)
    notifySync("📡 Telegram watcher", "stopped", `No longer watching: ${names}`)
    try {
      await client.disconnect()
    } catch {
      // ignore
    }
    process.exit(0)
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))

  setInterval(() => log("alive"), 15 * 60 * 1000)
}

main().catch(err => {
  const msg = err instanceof Error ? err.message : String(err)
  log(`fatal: ${msg}`)
  notifySync("📡 Telegram watcher", "stopped (error)", msg.slice(0, 300))
  process.exit(1)
})
