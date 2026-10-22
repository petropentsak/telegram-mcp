import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";
const SESSION_DIR = path.join(os.homedir(), ".telegram-mcp");
const SESSION_FILE = path.join(SESSION_DIR, "session");
export const VERSION = "0.5.0";
export function getEnv(key) {
    return process.env[key] ?? "";
}
// Named device in Telegram › Settings › Devices (so it is not mistaken for an unknown
// login and terminated), and gramjs logs limited to errors.
export function clientOptions() {
    return {
        deviceModel: `telegram-mcp (${os.hostname().replace(/\.local$/, "")})`,
        systemVersion: `${os.type()} ${os.release()}`,
        appVersion: VERSION,
        baseLogger: new Logger(LogLevel.ERROR),
    };
}
export function getSession() {
    try {
        return fs.readFileSync(SESSION_FILE, "utf-8").trim();
    }
    catch {
        return "";
    }
}
export function saveSession(session) {
    // The session string is a full-account credential — keep it owner-only.
    fs.mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
    try {
        fs.chmodSync(SESSION_DIR, 0o700);
    }
    catch {
        // dir may pre-exist on a filesystem without POSIX modes
    }
    const fd = fs.openSync(SESSION_FILE, "w", 0o600);
    try {
        fs.writeFileSync(fd, session);
    }
    finally {
        fs.closeSync(fd);
    }
}
