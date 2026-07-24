import { mkdirSync, writeFileSync, rmSync, existsSync } from "fs"
import { join } from "path"
import { getClient } from "./client.js"
import { Api } from "telegram/tl/index.js"

const TEMP_DIR = "/tmp/telegram-mcp"

export type DownloadResult = {
  filePath: string
  type: "photo" | "voice" | "video" | "document" | "video_note"
  sizeBytes: number
}

export function ensureTempDir(): void {
  if (!existsSync(TEMP_DIR)) {
    mkdirSync(TEMP_DIR, { recursive: true })
  }
}

export function cleanupTempDir(): void {
  try {
    rmSync(TEMP_DIR, { recursive: true, force: true })
  } catch {
    // best-effort
  }
}

async function resolveChat(
  tg: Awaited<ReturnType<typeof getClient>>,
  chat: string,
): Promise<unknown> {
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

function mimeToExt(mimeType: string): string {
  const map: Record<string, string> = {
    "audio/ogg": "ogg",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "application/pdf": "pdf",
  }
  return map[mimeType] ?? mimeType.split("/")[1] ?? "bin"
}

export async function downloadMessageMedia(
  chat: string,
  messageId: number,
): Promise<DownloadResult> {
  const tg = await getClient()
  const entity = await resolveChat(tg, chat)

  const messages = await tg.getMessages(
    entity as Parameters<typeof tg.getMessages>[0],
    { ids: [messageId] },
  )

  const msg = messages[0]
  if (!msg || !(msg instanceof Api.Message)) {
    throw new Error(`Message ${messageId} not found in chat "${chat}"`)
  }

  if (!msg.media) {
    throw new Error(`Message ${messageId} has no media`)
  }

  let type: DownloadResult["type"]
  let ext: string

  if (msg.media instanceof Api.MessageMediaPhoto) {
    type = "photo"
    ext = "jpg"
  } else if (msg.media instanceof Api.MessageMediaDocument) {
    const doc = msg.media.document
    if (!doc || !(doc instanceof Api.Document)) {
      throw new Error(`Message ${messageId} has no accessible document`)
    }

    type = "document"
    ext = mimeToExt(doc.mimeType ?? "")

    for (const attr of doc.attributes) {
      if (attr instanceof Api.DocumentAttributeAudio) {
        type = attr.voice ? "voice" : "document"
      } else if (attr instanceof Api.DocumentAttributeVideo) {
        type = attr.roundMessage ? "video_note" : "video"
      }
    }
  } else {
    throw new Error(`Message ${messageId} has unsupported media type`)
  }

  const buffer = await tg.downloadMedia(
    msg.media as Parameters<typeof tg.downloadMedia>[0],
    {},
  )

  if (!buffer) {
    throw new Error(`Failed to download media for message ${messageId}`)
  }

  const data = buffer instanceof Buffer ? buffer : Buffer.from(buffer as unknown as Uint8Array)

  ensureTempDir()

  const safeChat = chat.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32)
  const fileName = `${Date.now()}_${safeChat}_${messageId}.${ext}`
  const filePath = join(TEMP_DIR, fileName)

  writeFileSync(filePath, data)

  return {
    filePath,
    type,
    sizeBytes: data.byteLength,
  }
}
