// Cross-platform-ish notifications. macOS gets the full experience: a custom
// icon banner via terminal-notifier posting as a tiny .app bundle whose icon is
// the shipped robot (built + registered on first use). Elsewhere it degrades to
// a log line (no hard dependency).
import { execFileSync, execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { NOTIFIER_APP, NOTIFIER_BUNDLE_ID, RUNTIME_DIR, RUNTIME_ICON, } from "./paths.js";
import { shouldNotify } from "./policy.js";
const isMac = process.platform === "darwin";
function has(cmd) {
    try {
        execFileSync("/usr/bin/which", [cmd], { stdio: "ignore" });
        return true;
    }
    catch {
        return false;
    }
}
// macOS bundle ids for the official Telegram desktop apps.
const TELEGRAM_BUNDLE_IDS = ["ru.keepcoder.Telegram", "org.telegram.desktop"];
// If the official Telegram app is installed, notifications can post as it —
// giving the real Telegram icon + identity and opening Telegram on click.
function findTelegramSender() {
    for (const id of TELEGRAM_BUNDLE_IDS) {
        try {
            const out = execFileSync("mdfind", [`kMDItemCFBundleIdentifier == '${id}'`], { encoding: "utf-8" });
            if (out.trim())
                return id;
        }
        catch {
            // mdfind unavailable
        }
    }
    return null;
}
// Resolve the notification sender bundle id. Prefers the installed Telegram app
// (official icon); otherwise builds + registers a small .app with the bundled
// Telegram icon. Idempotent; returns the bundle id or null (non-mac / failure).
export function ensureNotifier() {
    if (!isMac)
        return null;
    const tg = findTelegramSender();
    if (tg)
        return tg;
    try {
        if (!fs.existsSync(RUNTIME_ICON))
            return null;
        if (!fs.existsSync(NOTIFIER_APP)) {
            const iconset = path.join(RUNTIME_DIR, "icon.iconset");
            fs.rmSync(iconset, { recursive: true, force: true });
            fs.mkdirSync(iconset, { recursive: true });
            for (const s of [16, 32, 64, 128, 256, 512]) {
                execFileSync("sips", ["-z", String(s), String(s), RUNTIME_ICON, "--out", path.join(iconset, `icon_${s}x${s}.png`)], { stdio: "ignore" });
                const d = s * 2;
                execFileSync("sips", ["-z", String(d), String(d), RUNTIME_ICON, "--out", path.join(iconset, `icon_${s}x${s}@2x.png`)], { stdio: "ignore" });
            }
            const icns = path.join(NOTIFIER_APP, "Contents", "Resources", "icon.icns");
            fs.mkdirSync(path.join(NOTIFIER_APP, "Contents", "MacOS"), { recursive: true });
            fs.mkdirSync(path.join(NOTIFIER_APP, "Contents", "Resources"), { recursive: true });
            execFileSync("iconutil", ["-c", "icns", iconset, "-o", icns], { stdio: "ignore" });
            fs.rmSync(iconset, { recursive: true, force: true });
            fs.writeFileSync(path.join(NOTIFIER_APP, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Telegram Watcher</string>
  <key>CFBundleDisplayName</key><string>Telegram Watcher</string>
  <key>CFBundleIdentifier</key><string>${NOTIFIER_BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>stub</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict></plist>`);
            const stub = path.join(NOTIFIER_APP, "Contents", "MacOS", "stub");
            fs.writeFileSync(stub, "#!/bin/sh\nexit 0\n");
            fs.chmodSync(stub, 0o755);
        }
        // Register the bundle + cache its notification identity (needed for -sender).
        const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
        try {
            execFileSync(lsregister, ["-f", NOTIFIER_APP], { stdio: "ignore" });
        }
        catch {
            // lsregister path can vary; best-effort
        }
        try {
            execFileSync("open", ["-g", NOTIFIER_APP], { stdio: "ignore" });
        }
        catch {
            // opening the LSUIElement stub is a no-op window-wise
        }
        return NOTIFIER_BUNDLE_ID;
    }
    catch {
        return null;
    }
}
// Fire a notification. macOS → terminal-notifier (with custom-icon sender when
// available). Other platforms / missing terminal-notifier → log to stdout.
export function notify(n, sender) {
    if (isMac && has("terminal-notifier")) {
        const args = ["-title", n.title, "-message", n.message, "-sound", n.sound ?? "Glass"];
        if (n.subtitle)
            args.push("-subtitle", n.subtitle);
        if (n.openUrl)
            args.push("-open", n.openUrl);
        if (n.group)
            args.push("-group", n.group);
        if (sender)
            args.push("-sender", sender);
        // terminal-notifier posts the banner in <1s but with -sender it never exits
        // (impersonating a running app hangs its run loop). Bound every call with a
        // timeout so the zombie is reaped instead of lingering forever. Killing it
        // after the banner is posted does not remove the shown notification.
        const opts = { stdio: "ignore", timeout: 8000, killSignal: "SIGKILL" };
        if (n.sync) {
            try {
                execFileSync("terminal-notifier", args, opts);
            }
            catch {
                /* best-effort (includes timeout kill) */
            }
        }
        else {
            execFile("terminal-notifier", args, opts, () => { });
        }
        return;
    }
    // Degraded fallback.
    console.log(`[notify] ${n.title}${n.subtitle ? " — " + n.subtitle : ""}: ${n.message}`);
}
// Consent-gated notify. Fires only if the user opted into this event category
// (see policy.notifications). Returns whether it actually fired. Use this for
// all routine notifications; call the raw notify() only for the consent test
// banner, which must bypass the gate to prove delivery works.
export function notifyEvent(event, n, sender) {
    if (!shouldNotify(event))
        return false;
    notify(n, sender);
    return true;
}
