import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { listChats, readMessages, searchMessages, sendMessage, resolveChatRef, disconnectClient } from "./client.js";
import { watchStart, watchStop, watchStatus, installService, uninstallService } from "./watch.js";
import { upsertChats, setNotifications, NOTIFY_EVENTS } from "./policy.js";
import { ensureNotifier, notify, notifyEvent } from "./notify.js";
import { downloadMessageMedia, cleanupTempDir } from "./media.js";
import { qrLogin, complete2fa } from "./auth.js";
import { getEnv } from "./config.js";
const server = new Server({ name: "telegram", version: "0.2.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
        {
            name: "telegram_list_chats",
            description: "List Telegram groups, channels, and direct message chats.",
            inputSchema: {
                type: "object",
                properties: {
                    filter: {
                        type: "string",
                        description: "Optional substring filter for chat names.",
                    },
                    limit: {
                        type: "number",
                        description: "Maximum number of chats to return (default 20).",
                    },
                },
            },
        },
        {
            name: "telegram_read_messages",
            description: "Read recent messages from a Telegram chat.",
            inputSchema: {
                type: "object",
                required: ["chat"],
                properties: {
                    chat: {
                        type: "string",
                        description: "Chat name, username, or numeric ID.",
                    },
                    limit: {
                        type: "number",
                        description: "Maximum number of messages to return (default 20).",
                    },
                    offset_id: {
                        type: "number",
                        description: "Fetch messages older than this message ID.",
                    },
                },
            },
        },
        {
            name: "telegram_search_messages",
            description: "Search messages in a Telegram chat by keyword.",
            inputSchema: {
                type: "object",
                required: ["chat", "query"],
                properties: {
                    chat: {
                        type: "string",
                        description: "Chat name, username, or numeric ID.",
                    },
                    query: {
                        type: "string",
                        description: "Search keyword or phrase.",
                    },
                    limit: {
                        type: "number",
                        description: "Maximum number of results to return (default 20).",
                    },
                },
            },
        },
        {
            name: "telegram_send_message",
            description: "Send a text message to a Telegram chat. RESTRICTED: only chats whose policy replyMode is 'manual' or 'auto' are permitted; all others are refused (deny-by-default). Policy lives in the shared policy.json.",
            inputSchema: {
                type: "object",
                required: ["chat", "text"],
                properties: {
                    chat: {
                        type: "string",
                        description: "Chat name, username, or numeric ID.",
                    },
                    text: {
                        type: "string",
                        description: "Message text to send.",
                    },
                },
            },
        },
        {
            name: "telegram_get_media",
            description: "Download media (photo, voice, video, document) from a Telegram message.",
            inputSchema: {
                type: "object",
                required: ["chat", "message_id"],
                properties: {
                    chat: {
                        type: "string",
                        description: "Chat name, username, or numeric ID.",
                    },
                    message_id: {
                        type: "number",
                        description: "ID of the message containing the media.",
                    },
                },
            },
        },
        {
            name: "telegram_watch_start",
            description: "Start the real-time background listener. Fires a desktop notification on each new message in watched chats. Optionally pass `chats` to add chats to the watch list first — resolve each by name/username/id. IMPORTANT: before enabling auto-replies, ASK the user which chats (if any) should be auto-replied; default replyMode is 'off' (notify only). If the response contains `needsNotificationConsent: true`, notification consent is undecided — ASK the user whether they want desktop notifications (and which categories), then call telegram_configure_notifications; until then NOTHING is notified (deny-by-default). Runs as a detached process that survives this session (use telegram_watch_install_service for reboot persistence). Idempotent.",
            inputSchema: {
                type: "object",
                properties: {
                    chats: {
                        type: "array",
                        description: "Chats to add to the watch list before starting.",
                        items: {
                            type: "object",
                            required: ["chat"],
                            properties: {
                                chat: { type: "string", description: "Chat name, username, or numeric ID." },
                                replyMode: {
                                    type: "string",
                                    enum: ["off", "manual", "auto"],
                                    description: "off = notify only (default); manual = agent drafts, user sends; auto = agent may auto-reply.",
                                },
                            },
                        },
                    },
                },
            },
        },
        {
            name: "telegram_watch_stop",
            description: "Stop the background listener started by telegram_watch_start.",
            inputSchema: { type: "object", properties: {} },
        },
        {
            name: "telegram_watch_status",
            description: "Report whether the background listener is running, its pid, watched chats, service state, and recent log lines.",
            inputSchema: { type: "object", properties: {} },
        },
        {
            name: "telegram_watch_install_service",
            description: "Install the listener as an OS service (launchd on macOS, systemd user unit on Linux) so it auto-starts on login/reboot. Stops any detached instance first.",
            inputSchema: { type: "object", properties: {} },
        },
        {
            name: "telegram_watch_uninstall_service",
            description: "Remove the listener OS service installed by telegram_watch_install_service.",
            inputSchema: { type: "object", properties: {} },
        },
        {
            name: "telegram_configure_notifications",
            description: "Record the user's desktop-notification consent (deny-by-default: nothing is notified until this is called with enabled:true). ASK the user first — do not decide for them. `events` lets them mute individual categories; any omitted category defaults to on. When enabled, a one-off test banner is fired so the OS permission prompt appears — confirm with the user that it showed. Categories: watcherStatus (listener started/stopped), errors (listener crashed), messages (new incoming message), analysis (agent analysis result), sendResult (outcome of a send).",
            inputSchema: {
                type: "object",
                required: ["enabled"],
                properties: {
                    enabled: { type: "boolean", description: "Master switch. false disables all notifications." },
                    events: {
                        type: "object",
                        description: "Per-category toggles; omitted categories default to true when enabled.",
                        properties: {
                            watcherStatus: { type: "boolean" },
                            errors: { type: "boolean" },
                            messages: { type: "boolean" },
                            analysis: { type: "boolean" },
                            sendResult: { type: "boolean" },
                        },
                    },
                },
            },
        },
        {
            name: "telegram_notify",
            description: "Fire a desktop notification for an agent-observed event (e.g. an analysis summary, a status update, or the result of a send). Consent-gated: silently does nothing (returns fired:false) unless the user enabled notifications for this category via telegram_configure_notifications. Use category 'analysis' for message analysis, 'sendResult' for send outcomes, 'watcherStatus'/'errors'/'messages' to mirror listener events.",
            inputSchema: {
                type: "object",
                required: ["event", "title", "message"],
                properties: {
                    event: {
                        type: "string",
                        enum: ["watcherStatus", "errors", "messages", "analysis", "sendResult"],
                        description: "Notification category (gated by the user's per-category consent).",
                    },
                    title: { type: "string", description: "Banner title." },
                    message: { type: "string", description: "Banner body." },
                    subtitle: { type: "string", description: "Optional banner subtitle." },
                    openUrl: { type: "string", description: "Optional URL/tg: link opened on click." },
                },
            },
        },
        {
            name: "telegram_qr_login",
            description: "Start Telegram QR code login. Opens a QR code in the browser for the user to scan with their Telegram mobile app (Settings > Devices > Link Desktop Device). Polls for up to 90 seconds. Returns 'success', '2fa_required', or 'timeout'.",
            inputSchema: {
                type: "object",
                properties: {},
            },
        },
        {
            name: "telegram_complete_2fa",
            description: "Complete Telegram login with 2FA password. Call this after telegram_qr_login returns '2fa_required'.",
            inputSchema: {
                type: "object",
                required: ["password"],
                properties: {
                    password: {
                        type: "string",
                        description: "Two-factor authentication password.",
                    },
                },
            },
        },
    ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    if (name === "telegram_list_chats") {
        try {
            const { filter, limit } = (args ?? {});
            const chats = await listChats(filter, limit ?? 20);
            return {
                content: [{ type: "text", text: JSON.stringify(chats, null, 2) }],
            };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_list_chats failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_read_messages") {
        try {
            const { chat, limit, offset_id } = (args ?? {});
            const result = await readMessages(chat, limit ?? 20, offset_id);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_read_messages failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_search_messages") {
        try {
            const { chat, query, limit } = (args ?? {});
            const result = await searchMessages(chat, query, limit ?? 20);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_search_messages failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_send_message") {
        try {
            const { chat, text } = (args ?? {});
            const result = await sendMessage(chat, text);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_send_message failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_get_media") {
        try {
            const { chat, message_id } = (args ?? {});
            const result = await downloadMessageMedia(chat, message_id);
            return {
                content: [{ type: "text", text: JSON.stringify({ file_path: result.filePath, type: result.type, size_bytes: result.sizeBytes }, null, 2) }],
            };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_get_media failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_watch_start") {
        try {
            const { chats } = (args ?? {});
            const added = [];
            if (chats?.length) {
                for (const c of chats) {
                    const ref = await resolveChatRef(c.chat);
                    const replyMode = c.replyMode ?? "off";
                    added.push({ id: ref.id, name: ref.name, replyMode });
                    upsertChats([{ id: ref.id, name: ref.name, listen: true, replyMode }]);
                }
            }
            const result = watchStart();
            return { content: [{ type: "text", text: JSON.stringify({ ...result, added }, null, 2) }] };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_watch_start failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_watch_stop" ||
        name === "telegram_watch_status" ||
        name === "telegram_watch_install_service" ||
        name === "telegram_watch_uninstall_service") {
        try {
            const fnMap = {
                telegram_watch_stop: watchStop,
                telegram_watch_status: watchStatus,
                telegram_watch_install_service: installService,
                telegram_watch_uninstall_service: uninstallService,
            };
            const result = fnMap[name]();
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `${name} failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_configure_notifications") {
        try {
            const { enabled, events } = (args ?? {});
            const settings = setNotifications(!!enabled, events);
            let testBannerFired = false;
            if (enabled) {
                // Raw notify (bypasses the gate) so the OS permission prompt appears and
                // the user can confirm delivery works.
                const sender = ensureNotifier();
                notify({
                    title: "📡 Telegram",
                    subtitle: "notifications enabled",
                    message: "If you can see this, notifications are working.",
                    sound: "Glass",
                    sync: true,
                }, sender);
                testBannerFired = true;
            }
            const note = enabled
                ? "Test banner fired — confirm with the user it appeared. If not, grant notification permission for Telegram (or terminal-notifier) in System Settings › Notifications, and check Focus/Do Not Disturb is off."
                : "Notifications disabled — nothing will be notified.";
            return { content: [{ type: "text", text: JSON.stringify({ status: "configured", notifications: settings, testBannerFired, note }, null, 2) }] };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_configure_notifications failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_notify") {
        try {
            const { event, title, message, subtitle, openUrl } = (args ?? {});
            if (!NOTIFY_EVENTS.includes(event)) {
                return { content: [{ type: "text", text: `telegram_notify failed: unknown event "${event}"` }], isError: true };
            }
            const sender = ensureNotifier();
            const fired = notifyEvent(event, { title, message, subtitle, openUrl, sound: "Glass" }, sender);
            const reason = fired ? undefined : "notifications disabled or this category is muted — see telegram_configure_notifications";
            return { content: [{ type: "text", text: JSON.stringify({ fired, event, reason }, null, 2) }] };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_notify failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_qr_login") {
        try {
            const apiIdStr = getEnv("TELEGRAM_API_ID");
            const apiHash = getEnv("TELEGRAM_API_HASH");
            if (!apiIdStr || !apiHash) {
                return {
                    content: [{ type: "text", text: "Missing TELEGRAM_API_ID or TELEGRAM_API_HASH. Set them in .claude/settings.local.json under env." }],
                    isError: true,
                };
            }
            const result = await qrLogin(Number(apiIdStr), apiHash);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_qr_login failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    if (name === "telegram_complete_2fa") {
        try {
            const { password } = (args ?? {});
            const result = await complete2fa(password);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }
        catch (err) {
            return {
                content: [{ type: "text", text: `telegram_complete_2fa failed: ${err instanceof Error ? err.message : String(err)}` }],
                isError: true,
            };
        }
    }
    return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
    };
});
function shutdown() {
    cleanupTempDir();
    disconnectClient().finally(() => {
        process.exit(0);
    });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
const transport = new StdioServerTransport();
await server.connect(transport);
