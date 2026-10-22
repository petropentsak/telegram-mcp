// Manage the background listener as MCP tools: start (detached process),
// stop, status, and optional OS-service install for reboot persistence.
import { spawn, execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { notificationConsentDecided, getNotifications } from "./policy.js";
import { WATCHER_BUNDLE, ICON_ASSET, RUNTIME_DIR, QUEUE_DIR, PID_FILE, OUT_LOG, ERR_LOG, RUNTIME_ICON, policyFile, } from "./paths.js";
const RUNTIME_WATCHER = path.join(RUNTIME_DIR, "watcher.cjs");
const LAUNCHD_LABEL = "com.telegram-mcp.watcher";
const SYSTEMD_UNIT = "telegram-mcp-watcher";
function watchedNames() {
    try {
        const p = JSON.parse(fs.readFileSync(policyFile(), "utf-8"));
        return (p.chats ?? []).filter(c => c.listen).map(c => c.name);
    }
    catch {
        return [];
    }
}
function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
function readPid() {
    try {
        const pid = parseInt(fs.readFileSync(PID_FILE, "utf-8").trim(), 10);
        return Number.isFinite(pid) ? pid : null;
    }
    catch {
        return null;
    }
}
// Copy the bundled watcher + icon into the stable runtime dir (decouples the
// long-running daemon from the ephemeral npx package cache).
function stageRuntime() {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
    fs.mkdirSync(QUEUE_DIR, { recursive: true });
    fs.copyFileSync(WATCHER_BUNDLE, RUNTIME_WATCHER);
    if (fs.existsSync(ICON_ASSET))
        fs.copyFileSync(ICON_ASSET, RUNTIME_ICON);
}
function daemonEnv() {
    const extraPath = ["/opt/homebrew/bin", path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    return {
        ...process.env,
        TELEGRAM_POLICY_FILE: policyFile(),
        PATH: [...extraPath, process.env.PATH ?? ""].join(":"),
    };
}
// Service definition files embed TELEGRAM_API_HASH — write them owner-only.
function writeFileSecure(file, content) {
    const fd = fs.openSync(file, "w", 0o600);
    try {
        fs.writeFileSync(fd, content);
    }
    finally {
        fs.closeSync(fd);
    }
}
function sleepSync(seconds) {
    try {
        execFileSync("sleep", [String(seconds)]);
    }
    catch {
        /* ignore */
    }
}
// launchctl bootstrap fails with I/O error 5 if the prior job is still
// unloading — retry a few times after a short wait.
function launchctlBootstrapWithRetry(uid, plist) {
    for (let i = 0; i < 5; i++) {
        try {
            execFileSync("launchctl", ["bootstrap", `gui/${uid}`, plist], { stdio: "ignore" });
            return;
        }
        catch (err) {
            if (i === 4)
                throw err;
            sleepSync(0.6);
        }
    }
}
function assertCreds() {
    if (!process.env.TELEGRAM_API_ID || !process.env.TELEGRAM_API_HASH) {
        throw new Error("TELEGRAM_API_ID / TELEGRAM_API_HASH are not set for the MCP; cannot start the listener.");
    }
}
function restartService() {
    stageRuntime();
    if (process.platform === "darwin") {
        const uid = process.getuid ? process.getuid() : 0;
        try {
            execFileSync("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
        }
        catch {
            /* best-effort */
        }
        return { status: "service_restarted", platform: "darwin", watching: watchedNames() };
    }
    if (process.platform === "linux") {
        try {
            execFileSync("systemctl", ["--user", "restart", SYSTEMD_UNIT], { stdio: "ignore" });
        }
        catch {
            /* best-effort */
        }
        return { status: "service_restarted", platform: "linux", watching: watchedNames() };
    }
    return { status: "unsupported", platform: process.platform };
}
export function watchStart() {
    assertCreds();
    // If a service manages the listener, restart it so any policy changes apply.
    if (serviceStatus() === "installed")
        return restartService();
    // Restart any existing detached instance so policy changes apply and we don't
    // spawn duplicates.
    const existing = readPid();
    if (existing && alive(existing)) {
        try {
            process.kill(existing, "SIGTERM");
        }
        catch {
            /* already gone */
        }
        sleepSync(0.5);
    }
    const pid = spawnDetached();
    return {
        status: "started",
        pid,
        watching: watchedNames(),
        logs: OUT_LOG,
        needsNotificationConsent: !notificationConsentDecided(),
    };
}
function spawnDetached() {
    stageRuntime();
    const out = fs.openSync(OUT_LOG, "a");
    const err = fs.openSync(ERR_LOG, "a");
    const child = spawn(process.execPath, [RUNTIME_WATCHER], {
        detached: true,
        stdio: ["ignore", out, err],
        env: daemonEnv(),
    });
    child.unref();
    if (child.pid)
        fs.writeFileSync(PID_FILE, String(child.pid));
    return child.pid;
}
// Start the daemon if it is not running; never restarts a running one.
export function ensureDaemon() {
    if (serviceStatus() === "installed" && process.platform === "darwin") {
        const uid = process.getuid ? process.getuid() : 0;
        try {
            execFileSync("launchctl", ["kickstart", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
        }
        catch {
            /* best-effort */
        }
        return;
    }
    if (serviceStatus() === "installed" && process.platform === "linux") {
        try {
            execFileSync("systemctl", ["--user", "start", SYSTEMD_UNIT], { stdio: "ignore" });
        }
        catch {
            /* best-effort */
        }
        return;
    }
    const pid = readPid();
    if (pid && alive(pid))
        return;
    assertCreds();
    spawnDetached();
}
export function watchStop() {
    // If a service is managing the listener, killing the pid just triggers a
    // KeepAlive restart — direct the user to uninstall the service instead.
    if (serviceStatus() === "installed") {
        return {
            status: "service_managed",
            message: "The listener is running as an OS service. Use telegram_watch_uninstall_service to stop it.",
        };
    }
    const pid = readPid();
    if (!pid || !alive(pid)) {
        try {
            fs.rmSync(PID_FILE, { force: true });
        }
        catch {
            /* ignore */
        }
        return { status: "not_running" };
    }
    try {
        process.kill(pid, "SIGTERM");
    }
    catch {
        /* already gone */
    }
    try {
        fs.rmSync(PID_FILE, { force: true });
    }
    catch {
        /* ignore */
    }
    return { status: "stopped", pid };
}
export function watchStatus() {
    const pid = readPid();
    const running = !!pid && alive(pid);
    let recent = [];
    try {
        recent = fs.readFileSync(OUT_LOG, "utf-8").trim().split("\n").slice(-8);
    }
    catch {
        /* no log yet */
    }
    return {
        status: running ? "running" : "stopped",
        pid: running ? pid : null,
        watching: watchedNames(),
        service: serviceStatus(),
        recentLog: recent,
        notifications: getNotifications() ?? null,
        needsNotificationConsent: !notificationConsentDecided(),
    };
}
// ── OS service (reboot persistence) ─────────────────────────────────────────
function launchdPlistPath() {
    return path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}
function systemdUnitPath() {
    return path.join(os.homedir(), ".config", "systemd", "user", `${SYSTEMD_UNIT}.service`);
}
function serviceStatus() {
    if (process.platform === "darwin")
        return fs.existsSync(launchdPlistPath()) ? "installed" : "not_installed";
    if (process.platform === "linux")
        return fs.existsSync(systemdUnitPath()) ? "installed" : "not_installed";
    return "unsupported";
}
export function installService() {
    assertCreds();
    stageRuntime();
    const env = daemonEnv();
    if (process.platform === "darwin") {
        // Stop any detached instance so we don't double-run.
        watchStop();
        const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${process.execPath}</string>
    <string>${RUNTIME_WATCHER}</string>
  </array>
  <key>WorkingDirectory</key><string>${RUNTIME_DIR}</string>
  <key>EnvironmentVariables</key><dict>
    <key>TELEGRAM_API_ID</key><string>${env.TELEGRAM_API_ID}</string>
    <key>TELEGRAM_API_HASH</key><string>${env.TELEGRAM_API_HASH}</string>
    <key>TELEGRAM_POLICY_FILE</key><string>${env.TELEGRAM_POLICY_FILE}</string>
    <key>PATH</key><string>${env.PATH}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${OUT_LOG}</string>
  <key>StandardErrorPath</key><string>${ERR_LOG}</string>
</dict></plist>`;
        fs.mkdirSync(path.dirname(launchdPlistPath()), { recursive: true });
        writeFileSecure(launchdPlistPath(), plist);
        const uid = process.getuid ? process.getuid() : 0;
        try {
            execFileSync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
            sleepSync(0.6);
        }
        catch {
            /* not loaded */
        }
        launchctlBootstrapWithRetry(uid, launchdPlistPath());
        return { status: "service_installed", platform: "darwin", label: LAUNCHD_LABEL, plist: launchdPlistPath() };
    }
    if (process.platform === "linux") {
        watchStop();
        const unit = `[Unit]
Description=Telegram MCP watcher
After=network-online.target

[Service]
ExecStart=${process.execPath} ${RUNTIME_WATCHER}
Restart=on-failure
RestartSec=5
Environment=TELEGRAM_API_ID=${env.TELEGRAM_API_ID}
Environment=TELEGRAM_API_HASH=${env.TELEGRAM_API_HASH}
Environment=TELEGRAM_POLICY_FILE=${env.TELEGRAM_POLICY_FILE}

[Install]
WantedBy=default.target`;
        fs.mkdirSync(path.dirname(systemdUnitPath()), { recursive: true });
        writeFileSecure(systemdUnitPath(), unit);
        execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
        execFileSync("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT], { stdio: "ignore" });
        return { status: "service_installed", platform: "linux", unit: systemdUnitPath() };
    }
    throw new Error(`Service install not supported on platform "${process.platform}". Use telegram_watch_start instead.`);
}
export function uninstallService() {
    if (process.platform === "darwin") {
        const uid = process.getuid ? process.getuid() : 0;
        try {
            execFileSync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
        }
        catch {
            /* not loaded */
        }
        fs.rmSync(launchdPlistPath(), { force: true });
        return { status: "service_uninstalled", platform: "darwin" };
    }
    if (process.platform === "linux") {
        try {
            execFileSync("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT], { stdio: "ignore" });
        }
        catch {
            /* not enabled */
        }
        fs.rmSync(systemdUnitPath(), { force: true });
        return { status: "service_uninstalled", platform: "linux" };
    }
    return { status: "unsupported", platform: process.platform };
}
