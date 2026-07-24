// Real-time Telegram watcher daemon (spawned detached by telegram_watch_start).
// Listens for new messages in chats marked listen:true in the shared policy and
// fires a macOS notification instantly, then drops the event into a queue dir
// for later triage. Self-contained: notification + icon handled in-process.
//
// Run: node dist/watcher.cjs   (bundled; policy via TELEGRAM_POLICY_FILE)
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage } from "telegram/events/index.js";
import { Api } from "telegram/tl/index.js";
import * as fs from "fs";
import * as path from "path";
import { getEnv, getSession } from "./config.js";
import { ensureNotifier, notifyEvent } from "./notify.js";
import { QUEUE_DIR, PID_FILE, policyFile } from "./paths.js";
function log(msg) {
    console.log(`[${new Date().toISOString()}] ${msg}`);
}
// Digits-only so -100xxxx (channel), -xxxx (group) and xxxx (user) all compare equal.
function normId(id) {
    return id.replace(/\D/g, "");
}
function loadPolicy() {
    try {
        return JSON.parse(fs.readFileSync(policyFile(), "utf-8"));
    }
    catch {
        return {};
    }
}
const policy = loadPolicy();
const watchedList = (policy.chats ?? []).filter(c => c.listen);
const watched = new Map();
for (const c of watchedList)
    watched.set(normId(c.id), c);
const keywords = (policy.keywords ?? []).map(k => k.toLowerCase());
const sound = policy.sound ?? "Glass";
const incomingOnly = policy.incomingOnly ?? true;
fs.mkdirSync(QUEUE_DIR, { recursive: true });
let sender = null;
function enqueue(payload) {
    const stamp = `${Date.now()}-${process.hrtime.bigint()}`;
    fs.writeFileSync(path.join(QUEUE_DIR, `${stamp}.json`), JSON.stringify(payload, null, 2));
}
async function onNewMessage(event) {
    try {
        const rawChatId = event.chatId?.toString() ?? event.message.chatId?.toString() ?? "";
        const match = watched.get(normId(rawChatId));
        if (!match)
            return;
        const text = event.message.message ?? "";
        if (keywords.length && !keywords.some(k => text.toLowerCase().includes(k)))
            return;
        let senderName = match.name;
        let senderUsername;
        try {
            const s = await event.message.getSender();
            if (s instanceof Api.User) {
                senderName = [s.firstName, s.lastName].filter(Boolean).join(" ") || senderName;
                senderUsername = s.username;
            }
            else if (s instanceof Api.Channel || s instanceof Api.Chat) {
                senderName = s.title ?? senderName;
            }
        }
        catch {
            // sender inaccessible — keep chat name
        }
        const preview = text.replace(/\s+/g, " ").trim().slice(0, 500) || "[media / no text]";
        const openUrl = senderUsername ? `tg://resolve?domain=${senderUsername}` : "";
        const context = senderName !== match.name ? `in ${match.name}` : "";
        log(`match chat="${match.name}" sender="${senderName}" msgId=${event.message.id}`);
        notifyEvent("messages", {
            title: senderName,
            subtitle: context,
            message: preview,
            openUrl,
            group: `tg-${normId(rawChatId)}-${event.message.id}`,
            sound,
        }, sender);
        enqueue({
            chatId: rawChatId,
            chatName: match.name,
            messageId: event.message.id,
            date: new Date(event.message.date * 1000).toISOString(),
            sender: { name: senderName, username: senderUsername },
            replyMode: match.replyMode ?? "off",
            text,
        });
    }
    catch (err) {
        log(`handler error: ${err instanceof Error ? err.message : String(err)}`);
    }
}
async function main() {
    const apiId = getEnv("TELEGRAM_API_ID");
    const apiHash = getEnv("TELEGRAM_API_HASH");
    const sessionString = getSession();
    if (!apiId || !apiHash)
        throw new Error("Missing TELEGRAM_API_ID / TELEGRAM_API_HASH");
    if (!sessionString)
        throw new Error("Missing session — run telegram_qr_login first");
    sender = ensureNotifier();
    const client = new TelegramClient(new StringSession(sessionString), Number(apiId), apiHash, {
        connectionRetries: Infinity,
        autoReconnect: true,
        retryDelay: 2000,
    });
    await client.connect();
    if (!(await client.isUserAuthorized())) {
        throw new Error("Telegram session invalid or expired — re-run telegram_qr_login");
    }
    // Record our pid so the status/stop tools can find us regardless of how we
    // were launched (detached spawn or launchd/systemd service).
    try {
        fs.writeFileSync(PID_FILE, String(process.pid));
    }
    catch {
        // non-fatal
    }
    // Prime the entity cache so update routing + sender/chat resolution work.
    await client.getDialogs({ limit: 200 });
    client.addEventHandler(onNewMessage, new NewMessage({ incoming: incomingOnly }));
    const names = watchedList.map(c => c.name).join(", ") || "(none — set listen:true in policy)";
    log(`watching ${watchedList.length} chat(s): ${names}`);
    notifyEvent("watcherStatus", { title: "📡 Telegram watcher", subtitle: "started", message: `Watching: ${names}`, sound }, sender);
    const shutdown = async (signal) => {
        log(`shutting down (${signal})`);
        try {
            fs.rmSync(PID_FILE, { force: true });
        }
        catch {
            // non-fatal
        }
        notifyEvent("watcherStatus", { title: "📡 Telegram watcher", subtitle: "stopped", message: `No longer watching: ${names}`, sound, sync: true }, sender);
        try {
            await client.disconnect();
        }
        catch {
            // ignore
        }
        process.exit(0);
    };
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("SIGINT", () => void shutdown("SIGINT"));
    setInterval(() => log("alive"), 15 * 60 * 1000);
}
main().catch(err => {
    const msg = err instanceof Error ? err.message : String(err);
    log(`fatal: ${msg}`);
    notifyEvent("errors", { title: "📡 Telegram watcher", subtitle: "stopped (error)", message: msg.slice(0, 300), sync: true }, sender);
    process.exit(1);
});
