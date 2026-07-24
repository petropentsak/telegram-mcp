// Per-chat send policy. Single source of truth shared with the watcher daemon.
// File: $TELEGRAM_POLICY_FILE (default ~/.claude-jobs/telegram-watcher/policy.json)
//
// {
//   "chats": [
//     { "id": "-4827093776", "name": "EcoFactor Errors", "listen": true, "replyMode": "manual" }
//   ]
// }
//
// replyMode: "off"    — never send (default; deny-by-default)
//            "manual" — agent may send, but only when the user explicitly triggers it
//            "auto"   — agent may send autonomously (e.g. offline triage)
//
// NOTE: an MCP cannot distinguish "user asked" from "agent decided" — both are
// the same tool call. So the hard gate here is simply: is this chat sendable at
// all (manual|auto)?  The manual-vs-auto nuance is honored by the triage layer.

import * as fs from "fs"
import * as os from "os"
import * as path from "path"

export type ReplyMode = "off" | "manual" | "auto"

export type ChatPolicy = {
  id: string
  name?: string
  listen?: boolean
  replyMode?: ReplyMode
}

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p
}

function policyPath(): string {
  return expandHome(
    process.env.TELEGRAM_POLICY_FILE ?? "~/.claude-jobs/telegram-watcher/policy.json",
  )
}

// Digits-only so -100xxxx / -xxxx / xxxx all compare equal.
function normId(id: string): string {
  return id.replace(/\D/g, "")
}

export function loadChats(): ChatPolicy[] {
  try {
    const data = JSON.parse(fs.readFileSync(policyPath(), "utf-8")) as { chats?: ChatPolicy[] }
    return data.chats ?? []
  } catch {
    return []
  }
}

export type SendGate = { allowed: boolean; mode: ReplyMode; match?: ChatPolicy }

// Resolve the effective send permission for a chat (matched by numeric id, or name).
export function sendGate(chatIdOrName: string): SendGate {
  const chats = loadChats()
  const norm = normId(chatIdOrName)
  const match =
    (norm && chats.find(c => normId(c.id) === norm)) ||
    chats.find(c => c.name && c.name.toLowerCase() === chatIdOrName.toLowerCase())
  const mode: ReplyMode = match?.replyMode ?? "off"
  return { allowed: mode === "manual" || mode === "auto", mode, match: match || undefined }
}
