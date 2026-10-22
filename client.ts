import { TelegramClient } from "telegram"
import { StringSession } from "telegram/sessions/index.js"
import { Api } from "telegram/tl/index.js"
import { clientOptions, getEnv, getSession } from "./config.js"
import { sendGate } from "./policy.js"

export type ChatType = "group" | "channel" | "user"

export type ChatInfo = {
  id: string
  name: string
  type: ChatType
  unreadCount: number
}

export type MediaType = "photo" | "voice" | "video" | "video_note" | "document"

export type MediaRef = {
  type: MediaType
  id: string
  durationSeconds?: number
  fileName?: string
  mimeType?: string
  size?: number
}

export type SenderInfo = {
  name: string
  username?: string
}

export type TextLink = {
  text: string
  url: string
}

export type MessageInfo = {
  id: number
  date: string
  sender?: SenderInfo
  text: string | null
  links?: TextLink[]
  media?: MediaRef
  replyTo?: number
  forwardedFrom?: string
}

export type ReadMessagesResult = {
  chatName: string
  chatId: string
  messages: MessageInfo[]
}

// RPC errors meaning the server dropped this authorization; anything else (network,
// FLOOD_WAIT) leaves the session valid.
const AUTH_ERRORS = [
  "AUTH_KEY_UNREGISTERED",
  "AUTH_KEY_DUPLICATED",
  "AUTH_KEY_INVALID",
  "SESSION_REVOKED",
  "SESSION_EXPIRED",
  "USER_DEACTIVATED",
  "USER_DEACTIVATED_BAN",
]

export function authErrorOf(err: unknown): string | null {
  const code = (err as { errorMessage?: string })?.errorMessage
  return code && AUTH_ERRORS.includes(code) ? code : null
}

export class SessionRevokedError extends Error {
  constructor(readonly code: string) {
    super(`Telegram revoked this session (${code}). Log in again: run \`telegram-mcp login\` in a terminal.`)
  }
}

// Memoized so concurrent callers share one connection.
let clientPromise: Promise<TelegramClient> | null = null

export function getClient(): Promise<TelegramClient> {
  clientPromise ??= connectClient().catch(err => {
    clientPromise = null
    throw err
  })
  return clientPromise
}

async function connectClient(): Promise<TelegramClient> {
  const apiId = getEnv("TELEGRAM_API_ID")
  const apiHash = getEnv("TELEGRAM_API_HASH")
  const sessionString = getSession()

  if (!apiId || !apiHash) {
    throw new Error(
      "Missing TELEGRAM_API_ID or TELEGRAM_API_HASH. Set them in ~/.claude/settings.local.json under env.",
    )
  }

  if (!sessionString) {
    throw new Error(
      "Missing Telegram session. Run `telegram-mcp login` in a terminal (or the telegram_qr_login tool).",
    )
  }

  const client = new TelegramClient(new StringSession(sessionString), Number(apiId), apiHash, {
    ...clientOptions(),
    connectionRetries: Infinity,
    autoReconnect: true,
    retryDelay: 2000,
  })

  await client.connect()

  try {
    await client.invoke(new Api.updates.GetState())
  } catch (err) {
    await client.disconnect().catch(() => {})
    const code = authErrorOf(err)
    throw code ? new SessionRevokedError(code) : err
  }

  return client
}

export async function disconnectClient(): Promise<void> {
  const pending = clientPromise
  clientPromise = null
  const client = await pending?.catch(() => null)
  await client?.disconnect()
}

export async function listChats(filter?: string, limit = 50): Promise<ChatInfo[]> {
  const tg = await getClient()

  const dialogs = await tg.getDialogs({ limit })

  const results: ChatInfo[] = []

  for (const dialog of dialogs) {
    const name = dialog.name ?? dialog.title ?? ""

    if (filter && !name.toLowerCase().includes(filter.toLowerCase())) {
      continue
    }

    let type: ChatType
    if (dialog.isChannel) {
      type = "channel"
    } else if (dialog.isGroup) {
      type = "group"
    } else {
      type = "user"
    }

    results.push({
      id: dialog.id?.toString() ?? "",
      name,
      type,
      unreadCount: dialog.unreadCount,
    })
  }

  return results
}

async function resolveChat(tg: TelegramClient, chat: string): Promise<unknown> {
  const numeric = Number(chat)
  if (!isNaN(numeric) && chat.trim() !== "") {
    return numeric
  }

  const dialogs = await tg.getDialogs({ limit: 200 })
  const lower = chat.toLowerCase()

  for (const dialog of dialogs) {
    const name = dialog.name ?? dialog.title ?? ""
    if (name.toLowerCase().includes(lower)) {
      return dialog.inputEntity
    }
  }

  return chat
}

function extractMediaRef(messageId: number, media: Api.TypeMessageMedia): MediaRef | undefined {
  if (media instanceof Api.MessageMediaPhoto) {
    const photo = media.photo
    if (!photo || !(photo instanceof Api.Photo)) {
      return undefined
    }
    return {
      type: "photo",
      id: String(messageId),
    }
  }

  if (media instanceof Api.MessageMediaDocument) {
    const doc = media.document
    if (!doc || !(doc instanceof Api.Document)) {
      return undefined
    }

    let mediaType: MediaType = "document"
    let durationSeconds: number | undefined
    let fileName: string | undefined

    for (const attr of doc.attributes) {
      if (attr instanceof Api.DocumentAttributeAudio) {
        mediaType = attr.voice ? "voice" : "document"
        durationSeconds = attr.duration
      } else if (attr instanceof Api.DocumentAttributeVideo) {
        mediaType = attr.roundMessage ? "video_note" : "video"
        durationSeconds = attr.duration
      } else if (attr instanceof Api.DocumentAttributeFilename) {
        fileName = attr.fileName
      }
    }

    return {
      type: mediaType,
      id: String(messageId),
      durationSeconds,
      fileName,
      mimeType: doc.mimeType,
      size: Number(doc.size),
    }
  }

  return undefined
}

function extractTextLinks(message: Api.Message): TextLink[] | undefined {
  if (!message.entities?.length) return undefined

  const links: TextLink[] = []
  const text = message.message || ""

  for (const entity of message.entities) {
    if (entity instanceof Api.MessageEntityTextUrl && entity.url) {
      const linkText = text.substring(entity.offset, entity.offset + entity.length)
      links.push({ text: linkText, url: entity.url })
    } else if (entity instanceof Api.MessageEntityUrl) {
      const url = text.substring(entity.offset, entity.offset + entity.length)
      links.push({ text: url, url })
    }
  }

  return links.length ? links : undefined
}

async function resolveSender(tg: TelegramClient, senderId: unknown): Promise<SenderInfo | undefined> {
  if (!senderId) {
    return undefined
  }

  try {
    const entity = await tg.getEntity(senderId as Parameters<typeof tg.getEntity>[0])

    if (entity instanceof Api.User) {
      const parts = [entity.firstName, entity.lastName].filter(Boolean)
      return {
        name: parts.join(" ") || "Unknown",
        username: entity.username,
      }
    }

    if (entity instanceof Api.Channel || entity instanceof Api.Chat) {
      return {
        name: (entity as Api.Channel).title ?? (entity as Api.Chat).title ?? "Unknown",
      }
    }
  } catch {
    // entity inaccessible
  }

  return undefined
}

export async function readMessages(
  chat: string,
  limit = 20,
  offsetId?: number,
): Promise<ReadMessagesResult> {
  const tg = await getClient()
  const entity = await resolveChat(tg, chat)

  const messages = await tg.getMessages(entity as Parameters<typeof tg.getMessages>[0], {
    limit,
    offsetId,
  })

  let chatName = String(chat)
  let chatId = String(chat)
  try {
    const chatEntity = await tg.getEntity(entity as Parameters<typeof tg.getEntity>[0])
    if ("title" in chatEntity) chatName = (chatEntity as { title: string }).title ?? chatName
    if ("id" in chatEntity) chatId = String((chatEntity as { id: unknown }).id)
  } catch {
    // Use input as fallback
  }

  const results: MessageInfo[] = []

  for (const message of messages) {
    if (!(message instanceof Api.Message)) {
      continue
    }

    const sender = await resolveSender(tg, message.senderId)

    let replyTo: number | undefined
    if (message.replyTo instanceof Api.MessageReplyHeader) {
      replyTo = message.replyTo.replyToMsgId
    }

    const forwardedFrom = message.fwdFrom?.fromName

    const media = message.media ? extractMediaRef(message.id, message.media) : undefined
    const links = extractTextLinks(message)

    results.push({
      id: message.id,
      date: new Date(message.date * 1000).toISOString(),
      sender,
      text: message.message || null,
      links,
      media,
      replyTo,
      forwardedFrom,
    })
  }

  return { chatName, chatId, messages: results }
}

// Resolve a chat reference (name / username / id) to a stable { id, name }
// for writing into the policy.
export async function resolveChatRef(chat: string): Promise<{ id: string; name: string }> {
  const tg = await getClient()
  const entity = await resolveChat(tg, chat)
  let id = String(chat)
  let name = String(chat)
  try {
    const e = await tg.getEntity(entity as Parameters<typeof tg.getEntity>[0])
    if ("id" in e) id = String((e as { id: unknown }).id)
    if ("title" in e) {
      name = (e as { title: string }).title ?? name
    } else if ("firstName" in e) {
      const u = e as { firstName?: string; lastName?: string }
      name = [u.firstName, u.lastName].filter(Boolean).join(" ") || name
    }
  } catch {
    // keep raw fallback
  }
  return { id, name }
}

export type SendMessageResult = {
  chatId: string
  chatName: string
  messageId: number
  replyMode: string
}

export async function sendMessage(chat: string, text: string): Promise<SendMessageResult> {
  const tg = await getClient()
  const entity = await resolveChat(tg, chat)

  // Resolve to a concrete id + name for the policy gate.
  let chatId = String(chat)
  let chatName = String(chat)
  try {
    const e = await tg.getEntity(entity as Parameters<typeof tg.getEntity>[0])
    if ("id" in e) chatId = String((e as { id: unknown }).id)
    if ("title" in e) chatName = (e as { title: string }).title ?? chatName
    else if ("firstName" in e) {
      const u = e as { firstName?: string; lastName?: string }
      chatName = [u.firstName, u.lastName].filter(Boolean).join(" ") || chatName
    }
  } catch {
    // fall back to the raw arg for the gate check
  }

  // Deny-by-default gate: refuse unless policy marks this chat manual|auto.
  const gate = sendGate(chatId !== String(chat) ? chatId : String(chat))
  if (!gate.allowed) {
    throw new Error(
      `Sending to "${chatName}" (${chatId}) is not permitted. replyMode=${gate.mode}. ` +
        `Set replyMode to "manual" or "auto" for this chat in the policy file to allow.`,
    )
  }

  const sent = await tg.sendMessage(entity as Parameters<typeof tg.sendMessage>[0], { message: text })

  return { chatId, chatName, messageId: sent.id, replyMode: gate.mode }
}

export async function searchMessages(
  chat: string,
  query: string,
  limit = 20,
): Promise<ReadMessagesResult> {
  const tg = await getClient()
  const entity = await resolveChat(tg, chat)

  const messages = await tg.getMessages(entity as Parameters<typeof tg.getMessages>[0], {
    limit,
    search: query,
  })

  let chatName = String(chat)
  let chatId = String(chat)
  try {
    const chatEntity = await tg.getEntity(entity as Parameters<typeof tg.getEntity>[0])
    if ("title" in chatEntity) chatName = (chatEntity as { title: string }).title ?? chatName
    if ("id" in chatEntity) chatId = String((chatEntity as { id: unknown }).id)
  } catch {
    // Use input as fallback
  }

  const results: MessageInfo[] = []

  for (const message of messages) {
    if (!(message instanceof Api.Message)) {
      continue
    }

    const sender = await resolveSender(tg, message.senderId)

    let replyTo: number | undefined
    if (message.replyTo instanceof Api.MessageReplyHeader) {
      replyTo = message.replyTo.replyToMsgId
    }

    const forwardedFrom = message.fwdFrom?.fromName

    const media = message.media ? extractMediaRef(message.id, message.media) : undefined
    const links = extractTextLinks(message)

    results.push({
      id: message.id,
      date: new Date(message.date * 1000).toISOString(),
      sender,
      text: message.message || null,
      links,
      media,
      replyTo,
      forwardedFrom,
    })
  }

  return { chatName, chatId, messages: results }
}
