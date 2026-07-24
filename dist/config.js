import * as fs from "fs";
import * as path from "path";
import * as os from "os";
const SESSION_DIR = path.join(os.homedir(), ".telegram-reader-mcp");
const SESSION_FILE = path.join(SESSION_DIR, "session");
export function getEnv(key) {
    return process.env[key] ?? "";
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
