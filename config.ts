import * as fs from "fs"
import * as path from "path"
import * as os from "os"

const SESSION_DIR = path.join(os.homedir(), ".telegram-reader-mcp")
const SESSION_FILE = path.join(SESSION_DIR, "session")

export function getEnv(key: string): string {
  return process.env[key] ?? ""
}

export function getSession(): string {
  try {
    return fs.readFileSync(SESSION_FILE, "utf-8").trim()
  } catch {
    return ""
  }
}

export function saveSession(session: string): void {
  fs.mkdirSync(SESSION_DIR, { recursive: true })
  fs.writeFileSync(SESSION_FILE, session)
}
