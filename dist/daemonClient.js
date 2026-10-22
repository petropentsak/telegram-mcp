// Calls the daemon (watcher.ts) over its Unix socket. MCP servers and the CLI never open
// a Telegram connection of their own — see the header of watcher.ts for why.
import * as net from "net";
import { SOCKET_FILE } from "./paths.js";
import { ensureDaemon } from "./watch.js";
export class DaemonError extends Error {
    code;
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}
function request(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
        const sock = net.createConnection(SOCKET_FILE);
        let buf = "";
        const timer = setTimeout(() => {
            sock.destroy();
            reject(new Error(`telegram-mcp daemon did not answer "${method}" within ${timeoutMs / 1000}s`));
        }, timeoutMs);
        sock.setEncoding("utf8");
        sock.on("connect", () => sock.write(JSON.stringify({ method, params }) + "\n"));
        sock.on("data", chunk => (buf += chunk));
        sock.on("end", () => {
            clearTimeout(timer);
            try {
                const res = JSON.parse(buf);
                if (res.error)
                    reject(new DaemonError(res.error, res.code));
                else
                    resolve(res.result);
            }
            catch {
                reject(new Error(`telegram-mcp daemon sent an unreadable answer to "${method}"`));
            }
        });
        sock.on("error", err => {
            clearTimeout(timer);
            reject(err);
        });
    });
}
function notListening(err) {
    const code = err.code;
    return code === "ENOENT" || code === "ECONNREFUSED";
}
// Starts the daemon when nothing listens on the socket (unless `start: false`).
export async function callDaemon(method, params = {}, { timeoutMs = 60_000, start = true } = {}) {
    try {
        return (await request(method, params, timeoutMs));
    }
    catch (err) {
        if (!start || !notListening(err))
            throw err;
    }
    ensureDaemon();
    for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 500));
        try {
            return (await request(method, params, timeoutMs));
        }
        catch (err) {
            if (!notListening(err))
                throw err;
        }
    }
    throw new Error("telegram-mcp daemon did not start — see ~/.telegram-mcp/runtime/watcher.out.log");
}
