import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { listChats, readMessages, searchMessages, sendMessage, resolveChatRef, disconnectClient } from "./client.js";
import { watchStart, watchStop, watchStatus, installService, uninstallService } from "./watch.js";
import { upsertChats } from "./policy.js";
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
            description: "Start the real-time background listener. Fires a desktop notification on each new message in watched chats. Optionally pass `chats` to add chats to the watch list first — resolve each by name/username/id. IMPORTANT: before enabling auto-replies, ASK the user which chats (if any) should be auto-replied; default replyMode is 'off' (notify only). Runs as a detached process that survives this session (use telegram_watch_install_service for reboot persistence). Idempotent.",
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
