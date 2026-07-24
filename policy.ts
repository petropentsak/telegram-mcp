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
import * as path from "path"
import { policyFile } from "./paths.js"

export type ReplyMode = "off" | "manual" | "auto"

export type ChatPolicy = {
  id: string
  name?: string
  listen?: boolean
  replyMode?: ReplyMode
}

export type Policy = {
  chats?: ChatPolicy[]
  keywords?: string[]
  incomingOnly?: boolean
  sound?: string
}

export function loadPolicy(): Policy {
  try {
    return JSON.parse(fs.readFileSync(policyFile(), "utf-8")) as Policy
  } catch {
    return {}
  }
}

export function savePolicy(p: Policy): void {
  const file = policyFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(p, null, 2))
}

// Add or update chats in the policy (matched by numeric id). Returns the policy.
export function upsertChats(entries: ChatPolicy[]): Policy {
  const p = loadPolicy()
  const chats = p.chats ?? []
  for (const e of entries) {
    const norm = normId(e.id)
    const existing = chats.find(c => normId(c.id) === norm)
    if (existing) {
      if (e.name) existing.name = e.name
      if (e.listen !== undefined) existing.listen = e.listen
      if (e.replyMode) existing.replyMode = e.replyMode
    } else {
      chats.push({ id: e.id, name: e.name, listen: e.listen ?? true, replyMode: e.replyMode ?? "off" })
    }
  }
  p.chats = chats
  savePolicy(p)
  return p
}

// Digits-only so -100xxxx / -xxxx / xxxx all compare equal.
function normId(id: string): string {
  return id.replace(/\D/g, "")
}

export function loadChats(): ChatPolicy[] {
  try {
    const data = JSON.parse(fs.readFileSync(policyFile(), "utf-8")) as { chats?: ChatPolicy[] }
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
