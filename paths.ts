// Filesystem layout for telegram-mcp. Everything the background listener needs
// lives under ~/.telegram-mcp (home root — NOT ~/Documents, which macOS TCC
// blocks background/launchd processes from reading).

import * as os from "os"
import * as path from "path"
import { fileURLToPath } from "url"

// Package root = parent of dist/ (this file compiles to dist/paths.js).
// Guard import.meta.url: when this module is esbuild-bundled into the CJS
// watcher, import.meta.url is undefined — but the watcher never reads PKG_ROOT
// (only the ESM server does, where import.meta.url is valid).
const metaUrl: string | undefined = import.meta.url
export const PKG_ROOT = metaUrl
  ? path.resolve(path.dirname(fileURLToPath(metaUrl)), "..")
  : process.cwd()

// Bundled, self-contained watcher (built by `npm run build` via esbuild).
export const WATCHER_BUNDLE = path.join(PKG_ROOT, "dist", "watcher.cjs")

// Shipped notification icon.
export const ICON_ASSET = path.join(PKG_ROOT, "assets", "icon.png")

export const HOME_DIR = path.join(os.homedir(), ".telegram-mcp")
export const RUNTIME_DIR = path.join(HOME_DIR, "runtime")
export const QUEUE_DIR = path.join(RUNTIME_DIR, "queue")
export const PID_FILE = path.join(RUNTIME_DIR, "watcher.pid")
// The daemon is the only Telegram connection; MCP servers and the CLI call it here.
export const SOCKET_FILE = path.join(RUNTIME_DIR, "daemon.sock")
// One JSON line per watched message, for `tail -F` consumers.
export const EVENTS_LOG = path.join(RUNTIME_DIR, "events.jsonl")
export const OUT_LOG = path.join(RUNTIME_DIR, "watcher.out.log")
export const ERR_LOG = path.join(RUNTIME_DIR, "watcher.err.log")
export const RUNTIME_ICON = path.join(RUNTIME_DIR, "icon.png")
export const NOTIFIER_APP = path.join(RUNTIME_DIR, "TelegramWatcher.app")
export const NOTIFIER_BUNDLE_ID = "com.telegram-mcp.notifier"

export const DEFAULT_POLICY_FILE = path.join(HOME_DIR, "policy.json")

export function policyFile(): string {
  return process.env.TELEGRAM_POLICY_FILE || DEFAULT_POLICY_FILE
}
