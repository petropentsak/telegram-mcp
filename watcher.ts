// Telegram daemon (launchd service or detached spawn) — the ONLY process that holds a
// Telegram connection. One auth key used by several processes at once gets revoked by
// Telegram (AUTH_KEY_DUPLICATED, e.g. across a VPN switch), so MCP servers and the CLI
// call this daemon over a Unix socket instead of connecting themselves. Staying
// connected with a periodic request also keeps the session from expiring as inactive.
//
// It also listens for new messages in chats marked listen:true in the shared policy:
// macOS notification + queue file + one line in events.jsonl per message.
//
// Run: node dist/watcher.cjs   (bundled; policy via TELEGRAM_POLICY_FILE)

import { NewMessage, NewMessageEvent } from "telegram/events/index.js"
import { Api } from "telegram/tl/index.js"
import * as fs from "fs"
import * as net from "net"
import * as path from "path"
import { getEnv, VERSION } from "./config.js"
import {
  getClient,
  disconnectClient,
  authErrorOf,
  SessionRevokedError,
  listChats,
  readMessages,
  searchMessages,
  sendMessage,
  resolveChatRef,
} from "./client.js"
import { downloadMessageMedia } from "./media.js"
import { qrLogin } from "./auth.js"
import { ensureNotifier, notifyEvent } from "./notify.js"
import { QUEUE_DIR, PID_FILE, SOCKET_FILE, EVENTS_LOG, policyFile } from "./paths.js"

type ChatEntry = { id: string; name: string; listen?: boolean; replyMode?: string }
type Policy = {
  chats?: ChatEntry[]
  keywords?: string[]
  incomingOnly?: boolean
  sound?: string
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`)
}

// Digits-only so -100xxxx (channel), -xxxx (group) and xxxx (user) all compare equal.
function normId(id: string): string {
  return id.replace(/\D/g, "")
}

function loadPolicy(): Policy {
  try {
    return JSON.parse(fs.readFileSync(policyFile(), "utf-8")) as Policy
  } catch {
    return {}
  }
}

const policy = loadPolicy()
const watchedList = (policy.chats ?? []).filter(c => c.listen)
const watched = new Map<string, ChatEntry>()
for (const c of watchedList) watched.set(normId(c.id), c)
const keywords = (policy.keywords ?? []).map(k => k.toLowerCase())
const sound = policy.sound ?? "Glass"
const incomingOnly = policy.incomingOnly ?? true
fs.mkdirSync(QUEUE_DIR, { recursive: true })

let sender: string | null = null

function enqueue(payload: Record<string, unknown>): void {
  const stamp = `${Date.now()}-${process.hrtime.bigint()}`
  fs.writeFileSync(path.join(QUEUE_DIR, `${stamp}.json`), JSON.stringify(payload, null, 2))
  fs.appendFileSync(EVENTS_LOG, JSON.stringify(payload) + "\n")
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
      const s = await event.message.getSender()
      if (s instanceof Api.User) {
        senderName = [s.firstName, s.lastName].filter(Boolean).join(" ") || senderName
        senderUsername = s.username
      } else if (s instanceof Api.Channel || s instanceof Api.Chat) {
        senderName = s.title ?? senderName
      }
    } catch {
      // sender inaccessible — keep chat name
    }

    const preview = text.replace(/\s+/g, " ").trim().slice(0, 500) || "[media / no text]"
    const openUrl = senderUsername ? `tg://resolve?domain=${senderUsername}` : ""
    const context = senderName !== match.name ? `in ${match.name}` : ""

    log(`match chat="${match.name}" sender="${senderName}" msgId=${event.message.id}`)
    notifyEvent(
      "messages",
      {
        title: senderName,
        subtitle: context,
        message: preview,
        openUrl,
        group: `tg-${normId(rawChatId)}-${event.message.id}`,
        sound,
      },
      sender,
    )
    enqueue({
      chatId: rawChatId,
      chatName: match.name,
      messageId: event.message.id,
      date: new Date(event.message.date * 1000).toISOString(),
      sender: { name: senderName, username: senderUsername },
      replyMode: match.replyMode ?? "off",
      text,
    })
  } catch (err) {
    log(`handler error: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ── Connection state ─────────────────────────────────────────────────────────

type Status = "connecting" | "ready" | "revoked" | "error"
let state: { status: Status; since: string; error?: string; lastHealthOk?: string } = {
  status: "connecting",
  since: new Date().toISOString(),
}

const HEALTH_INTERVAL_MS = 30 * 60 * 1000
const RETRY_MS = 60 * 1000
const names = watchedList.map(c => c.name).join(", ") || "(none — set listen:true in policy)"

function setState(status: Status, error?: string): void {
  const changed = state.status !== status
  state = { status, since: changed ? new Date().toISOString() : state.since, error, lastHealthOk: state.lastHealthOk }
  if (!changed) return
  log(`state ${status}${error ? `: ${error}` : ""}`)
  if (status === "revoked") {
    notifyEvent(
      "errors",
      { title: "📡 Telegram", subtitle: "session revoked", message: `${error} — run: telegram-mcp login`, sound },
      sender,
    )
  }
}

async function attach(): Promise<void> {
  setState("connecting")
  try {
    const client = await getClient()
    // Prime the entity cache so update routing + sender/chat resolution work.
    await client.getDialogs({ limit: 200 })
    client.addEventHandler(onNewMessage, new NewMessage({ incoming: incomingOnly }))
    state.lastHealthOk = new Date().toISOString()
    setState("ready")
    log(`watching ${watchedList.length} chat(s): ${names}`)
    notifyEvent("watcherStatus", { title: "📡 Telegram watcher", subtitle: "started", message: `Watching: ${names}`, sound }, sender)
  } catch (err) {
    if (err instanceof SessionRevokedError) {
      setState("revoked", err.code)
      return
    }
    setState("error", err instanceof Error ? err.message : String(err))
    setTimeout(() => void attach(), RETRY_MS)
  }
}

async function reattach(): Promise<void> {
  await disconnectClient()
  await attach()
}

async function healthCheck(): Promise<void> {
  if (state.status !== "ready") return
  try {
    const client = await getClient()
    await client.invoke(new Api.updates.GetState())
    state.lastHealthOk = new Date().toISOString()
  } catch (err) {
    const code = authErrorOf(err)
    if (code) {
      await disconnectClient()
      setState("revoked", code)
    } else {
      log(`health check failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

// ── Socket API ───────────────────────────────────────────────────────────────
// One request per connection: `{"method","params"}\n` → `{"result"}` or `{"error","code"}`.

type Params = Record<string, unknown>

const handlers: Record<string, (p: Params) => Promise<unknown>> = {
  status: async () => ({ ...state, pid: process.pid, version: VERSION, watching: watchedList.map(c => c.name) }),
  listChats: p => listChats(p.filter as string | undefined, (p.limit as number | undefined) ?? 20),
  readMessages: p => readMessages(p.chat as string, (p.limit as number | undefined) ?? 20, p.offsetId as number | undefined),
  searchMessages: p => searchMessages(p.chat as string, p.query as string, (p.limit as number | undefined) ?? 20),
  sendMessage: p => sendMessage(p.chat as string, p.text as string),
  resolveChatRef: p => resolveChatRef(p.chat as string),
  getMedia: p => downloadMessageMedia(p.chat as string, p.messageId as number),
  qrLogin: async () => {
    const result = await qrLogin(Number(getEnv("TELEGRAM_API_ID")), getEnv("TELEGRAM_API_HASH"))
    if (result.status === "success") await reattach()
    return result
  },
}

async function handle(line: string): Promise<Record<string, unknown>> {
  try {
    const { method, params } = JSON.parse(line) as { method: string; params?: Params }
    const handler = handlers[method]
    if (!handler) throw new Error(`unknown method "${method}"`)
    return { result: await handler(params ?? {}) }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      code: err instanceof SessionRevokedError ? err.code : undefined,
    }
  }
}

function serve(): net.Server {
  fs.rmSync(SOCKET_FILE, { force: true })
  const server = net.createServer(sock => {
    let buf = ""
    let handled = false
    sock.setEncoding("utf8")
    sock.on("data", chunk => {
      if (handled) return
      buf += chunk
      const nl = buf.indexOf("\n")
      if (nl < 0) return
      handled = true
      void handle(buf.slice(0, nl)).then(res => sock.end(JSON.stringify(res) + "\n"))
    })
    sock.on("error", () => {})
  })
  server.listen(SOCKET_FILE, () => fs.chmodSync(SOCKET_FILE, 0o600))
  return server
}

// A second daemon would open a second connection on the same auth key — exactly what
// gets it revoked. Exit cleanly if one already answers on the socket.
function otherDaemonRunning(): Promise<boolean> {
  return new Promise(resolve => {
    const sock = net.createConnection(SOCKET_FILE)
    sock.on("connect", () => {
      sock.destroy()
      resolve(true)
    })
    sock.on("error", () => resolve(false))
  })
}

async function main(): Promise<void> {
  if (!getEnv("TELEGRAM_API_ID") || !getEnv("TELEGRAM_API_HASH")) throw new Error("Missing TELEGRAM_API_ID / TELEGRAM_API_HASH")
  if (await otherDaemonRunning()) {
    log("another daemon already answers on the socket — exiting")
    process.exit(0)
  }

  sender = ensureNotifier()

  // Record our pid so the status/stop tools can find us regardless of how we
  // were launched (detached spawn or launchd/systemd service).
  try {
    fs.writeFileSync(PID_FILE, String(process.pid))
  } catch {
    // non-fatal
  }

  const server = serve()
  await attach()

  const shutdown = async (signal: string): Promise<void> => {
    log(`shutting down (${signal})`)
    server.close()
    try {
      fs.rmSync(PID_FILE, { force: true })
      fs.rmSync(SOCKET_FILE, { force: true })
    } catch {
      // non-fatal
    }
    notifyEvent(
      "watcherStatus",
      { title: "📡 Telegram watcher", subtitle: "stopped", message: `No longer watching: ${names}`, sound, sync: true },
      sender,
    )
    await disconnectClient().catch(() => {})
    process.exit(0)
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))

  setInterval(() => void healthCheck(), HEALTH_INTERVAL_MS)
  setInterval(() => log(`alive (${state.status})`), 15 * 60 * 1000)
}

main().catch(err => {
  const msg = err instanceof Error ? err.message : String(err)
  log(`fatal: ${msg}`)
  notifyEvent("errors", { title: "📡 Telegram watcher", subtitle: "stopped (error)", message: msg.slice(0, 300), sync: true }, sender)
  process.exit(1)
})
