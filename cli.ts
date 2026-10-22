// Terminal commands. Everything goes through the daemon, like the MCP tools.
//   telegram-mcp login                      QR + 2FA password in a local browser page
//   telegram-mcp status
//   telegram-mcp chats [filter] [limit]
//   telegram-mcp read <chat> [limit] [offsetId]
//   telegram-mcp search <chat> <query> [limit]

import { callDaemon } from "./daemonClient.js"
import type { QrLoginResult } from "./auth.js"

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2))
}

function num(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value)
}

async function login(): Promise<void> {
  console.log("Login page opens in your browser: scan the QR (Telegram › Settings › Devices › Link Desktop Device), then enter the 2FA password there if asked.")
  const result = await callDaemon<QrLoginResult>("qrLogin", {}, { timeoutMs: 420_000 })
  if (result.status !== "success") {
    console.error(`Login did not complete: ${result.status}`)
    process.exit(1)
  }
  console.log(`Logged in as ${result.user.name}.`)
  print(await callDaemon("status"))
}

const [cmd, ...args] = process.argv.slice(2)

const commands: Record<string, () => Promise<void>> = {
  login,
  status: async () => print(await callDaemon("status")),
  chats: async () => print(await callDaemon("listChats", { filter: args[0], limit: num(args[1]) ?? 50 })),
  read: async () => print(await callDaemon("readMessages", { chat: args[0], limit: num(args[1]), offsetId: num(args[2]) })),
  search: async () => print(await callDaemon("searchMessages", { chat: args[0], query: args[1], limit: num(args[2]) })),
}

const run = commands[cmd]
if (!run) {
  console.error("Usage: telegram-mcp login | status | chats [filter] [limit] | read <chat> [limit] [offsetId] | search <chat> <query> [limit]")
  process.exit(2)
}
run().then(
  () => process.exit(0),
  err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  },
)
