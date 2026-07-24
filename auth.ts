import { TelegramClient } from "telegram"
import { StringSession } from "telegram/sessions/index.js"
import { Api } from "telegram/tl/index.js"
import { computeCheck } from "telegram/Password.js"
import QRCode from "qrcode"
import * as fs from "fs"
import { execFileSync } from "child_process"
import { tmpdir } from "os"
import { join } from "path"
import { saveSession } from "./config.js"

// QR HTML holds a short-lived login token — keep it in an owner-only temp dir.
let qrHtmlPath: string | null = null
function qrHtmlFile(): string {
  if (!qrHtmlPath) {
    const dir = fs.mkdtempSync(join(tmpdir(), "tg-qr-"))
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      // filesystem without POSIX modes
    }
    qrHtmlPath = join(dir, "login.html")
  }
  return qrHtmlPath
}
function writeQrHtml(html: string): string {
  const p = qrHtmlFile()
  const fd = fs.openSync(p, "w", 0o600)
  try {
    fs.writeFileSync(fd, html)
  } finally {
    fs.closeSync(fd)
  }
  return p
}

let pendingClient: TelegramClient | null = null

// ── Browser helpers ──────────────────────────────────────────────────────────

async function showQR(url: string): Promise<void> {
  const dataUrl = await QRCode.toDataURL(url, { width: 400, margin: 2 })
  const html = `<!DOCTYPE html>
<html>
<head><title>Telegram Login</title></head>
<body style="display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#1a1a2e;font-family:-apple-system,sans-serif;color:#fff">
  <h2 style="margin-bottom:8px">Scan with Telegram</h2>
  <p style="color:#888;margin-top:0">Settings &rarr; Devices &rarr; Link Desktop Device</p>
  <img src="${dataUrl}" style="border-radius:12px" />
  <p style="color:#666;font-size:13px;margin-top:16px">Waiting for scan...</p>
</body>
</html>`
  const path = writeQrHtml(html)
  try { execFileSync("open", [path]) } catch {}
}

function showSuccess(): void {
  const html = `<!DOCTYPE html>
<html>
<head><title>Telegram Login — Success</title></head>
<body style="display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#1a1a2e;font-family:-apple-system,sans-serif;color:#fff">
  <div style="font-size:64px;margin-bottom:16px">&#x2705;</div>
  <h2 style="margin-bottom:8px;color:#4ade80">Scan successful!</h2>
  <p style="color:#888;margin-top:0">You can close this tab and return to the terminal.</p>
</body>
</html>`
  const path = writeQrHtml(html)
  try { execFileSync("open", [path]) } catch {}
}

function cleanup(): void {
  try { if (qrHtmlPath) fs.unlinkSync(qrHtmlPath) } catch {}
}

// ── QR Login ─────────────────────────────────────────────────────────────────
// Follows gramjs's own signInWithQrCode pattern:
// 1. Stay on default DC — do NOT _switchDC before scan
// 2. Generate token, show QR, wait for UpdateLoginToken EVENT (not polling)
// 3. After event: ExportLoginToken → LoginTokenMigrateTo → _switchDC → ImportLoginToken

export type QrLoginResult =
  | { status: "success"; user: { name: string; phone: string } }
  | { status: "2fa_required" }
  | { status: "timeout" }

export async function qrLogin(apiId: number, apiHash: string): Promise<QrLoginResult> {
  if (pendingClient) {
    try { await pendingClient.disconnect() } catch {}
    pendingClient = null
  }

  const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
    connectionRetries: 5,
  })
  await client.connect()

  // ── Event-based scan detection (same approach as gramjs built-in) ──
  let scanDetected = false
  let resolveScan: () => void
  const scanPromise = new Promise<void>(resolve => {
    resolveScan = resolve
  })

  client.addEventHandler((update: Api.TypeUpdate) => {
    if (update instanceof Api.UpdateLoginToken) {
      scanDetected = true
      resolveScan()
    }
  })

  // ── QR token generation loop ──
  // Generate and display QR tokens. Each token is valid until a new one is
  // generated or ~30s passes. Refresh every ~30s, but break immediately when
  // the UpdateLoginToken event fires.
  let qrShown = false
  const QR_REFRESH_MS = 30_000
  const MAX_ATTEMPTS = 3 // 3 × 30s = 90s total

  for (let i = 0; i < MAX_ATTEMPTS && !scanDetected; i++) {
    try {
      const result = await client.invoke(
        new Api.auth.ExportLoginToken({ apiId, apiHash, exceptIds: [] })
      )

      if (result instanceof Api.auth.LoginToken) {
        const tokenBase64 = Buffer.from(result.token).toString("base64url")
        await showQR(`tg://login?token=${tokenBase64}`)
        qrShown = true
      } else if (result instanceof Api.auth.LoginTokenSuccess) {
        scanDetected = true
        break
      }
      // LoginTokenMigrateTo on first call is fine — the token was still generated
      // on this DC and the user can scan it. The migration happens AFTER scan.
    } catch (err: any) {
      if (err.errorMessage === "SESSION_PASSWORD_NEEDED") {
        scanDetected = true
        break
      }
    }

    // Wait for scan event or timeout for next refresh
    await Promise.race([
      scanPromise,
      new Promise(r => setTimeout(r, QR_REFRESH_MS)),
    ])
  }

  if (!scanDetected) {
    cleanup()
    await client.disconnect()
    pendingClient = null
    return { status: "timeout" }
  }

  // ── Scan detected — show success in browser ──
  showSuccess()

  // ── Finalize: export token again, handle DC migration ──
  try {
    const result = await client.invoke(
      new Api.auth.ExportLoginToken({ apiId, apiHash, exceptIds: [] })
    )

    if (result instanceof Api.auth.LoginTokenMigrateTo) {
      await client._switchDC(result.dcId)
      await client.invoke(
        new Api.auth.ImportLoginToken({ token: result.token })
      )
    }
    // LoginTokenSuccess means already authorized on this DC
  } catch (err: any) {
    if (err.errorMessage !== "SESSION_PASSWORD_NEEDED") {
      // Non-2FA errors during finalization — try to proceed anyway
      // (the scan was successful, we just need to complete auth)
    }
  }

  // ── Check auth status / 2FA ──
  try {
    const me = await client.getMe()
    const session = (client.session as StringSession).save()
    saveSession(session)
    cleanup()

    let name = "Unknown"
    let phone = ""
    if (me instanceof Api.User) {
      name = [me.firstName, me.lastName].filter(Boolean).join(" ") || "Unknown"
      phone = me.phone || ""
    }

    await client.disconnect()
    pendingClient = null
    return { status: "success", user: { name, phone } }
  } catch (err: any) {
    if (err.errorMessage === "SESSION_PASSWORD_NEEDED") {
      pendingClient = client
      cleanup()
      return { status: "2fa_required" }
    }
    cleanup()
    await client.disconnect()
    pendingClient = null
    throw err
  }
}

// ── 2FA Completion ───────────────────────────────────────────────────────────

export type TwoFaResult = { status: "success"; user: { name: string; phone: string } }

export async function complete2fa(password: string): Promise<TwoFaResult> {
  if (!pendingClient) {
    throw new Error("No pending login. Call telegram_qr_login first.")
  }

  const client = pendingClient

  const srpResult = await client.invoke(new Api.account.GetPassword())
  const srpCheck = await computeCheck(srpResult, password)
  await client.invoke(new Api.auth.CheckPassword({ password: srpCheck }))

  const session = (client.session as StringSession).save()
  saveSession(session)

  const me = await client.getMe()
  let name = "Unknown"
  let phone = ""
  if (me instanceof Api.User) {
    name = [me.firstName, me.lastName].filter(Boolean).join(" ") || "Unknown"
    phone = me.phone || ""
  }

  await client.disconnect()
  pendingClient = null

  return { status: "success", user: { name, phone } }
}
