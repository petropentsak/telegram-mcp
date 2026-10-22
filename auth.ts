import { TelegramClient } from "telegram"
import { StringSession } from "telegram/sessions/index.js"
import { Api } from "telegram/tl/index.js"
import { computeCheck } from "telegram/Password.js"
import QRCode from "qrcode"
import * as http from "http"
import { randomBytes } from "crypto"
import { execFileSync } from "child_process"
import { clientOptions, saveSession } from "./config.js"

// Login runs in a local page (127.0.0.1, random port, secret path): QR → 2FA password when
// the account has one → success. The password goes from the browser straight to Telegram's
// SRP check here, never through an agent or a tool call.

type PageState =
  | { step: "qr"; qr: string }
  | { step: "password"; hint?: string; error?: string }
  | { step: "checking" }
  | { step: "success"; name: string }
  | { step: "timeout" | "error"; message: string }

const QR_REFRESH_MS = 30_000
const QR_ATTEMPTS = 3 // 90 s to scan
const PASSWORD_WAIT_MS = 5 * 60_000

const PAGE_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Telegram Login</title>
<style>
  body{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#1a1a2e;font-family:-apple-system,sans-serif;color:#fff}
  p{color:#888;margin-top:0} img{border-radius:12px} .err{color:#f87171}
  input{font-size:16px;padding:10px 12px;border-radius:8px;border:1px solid #444;background:#111;color:#fff;width:260px}
  button{font-size:16px;padding:10px 18px;margin-left:8px;border-radius:8px;border:0;background:#2aabee;color:#fff;cursor:pointer}
</style></head>
<body><div id="app"><p>Loading…</p></div>
<script>
const base = location.pathname.replace(/\\/$/, "")
const app = document.getElementById("app")
let shown = ""
function esc(s){return String(s ?? "").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))}
function render(s){
  const key = JSON.stringify(s)
  if (key === shown) return
  shown = key
  if (s.step === "qr") app.innerHTML = '<h2>Scan with Telegram</h2><p>Settings &rarr; Devices &rarr; Link Desktop Device</p><img src="'+s.qr+'">'
  else if (s.step === "password") {
    app.innerHTML = '<h2>Two-step verification</h2><p>'+(s.hint ? 'Hint: '+esc(s.hint) : 'Enter your Telegram password')+'</p>'
      + (s.error ? '<p class="err">'+esc(s.error)+'</p>' : '')
      + '<form id="f"><input id="pw" type="password" autocomplete="current-password" autofocus><button>Continue</button></form>'
    document.getElementById("f").onsubmit = async e => {
      e.preventDefault()
      await fetch(base + "/password", {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({password: document.getElementById("pw").value})})
    }
  }
  else if (s.step === "checking") app.innerHTML = '<h2>Checking…</h2>'
  else if (s.step === "success") app.innerHTML = '<div style="font-size:64px;text-align:center">&#x2705;</div><h2 style="color:#4ade80">Logged in as '+esc(s.name)+'</h2><p>You can close this tab.</p>'
  else app.innerHTML = '<h2 class="err">Login stopped</h2><p>'+esc(s.message)+'</p>'
}
async function poll(){
  try { render(await (await fetch(base + "/state", {cache:"no-store"})).json()) } catch { return }
  setTimeout(poll, 1000)
}
poll()
</script></body></html>`

type LoginPage = {
  url: string
  set(state: PageState): void
  waitPassword(ms: number): Promise<string | null>
  close(): void
}

export function startPage(): Promise<LoginPage> {
  const secret = randomBytes(16).toString("hex")
  let state: PageState = { step: "qr", qr: "" }
  let deliver: ((password: string) => void) | null = null

  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname
    const send = (code: number, type: string, body: string) =>
      res.writeHead(code, { "content-type": type, "cache-control": "no-store" }).end(body)

    if (path === `/${secret}` && req.method === "GET") return send(200, "text/html; charset=utf-8", PAGE_HTML)
    if (path === `/${secret}/state` && req.method === "GET") return send(200, "application/json", JSON.stringify(state))
    // JSON content type keeps other sites' pages from posting here without a CORS preflight.
    if (path === `/${secret}/password` && req.method === "POST" && req.headers["content-type"] === "application/json") {
      let body = ""
      req.on("data", chunk => {
        body += chunk
        if (body.length > 4096) req.destroy()
      })
      req.on("end", () => {
        try {
          const { password } = JSON.parse(body) as { password?: string }
          if (deliver && password) deliver(password)
        } catch {
          // ignore malformed body
        }
        send(200, "application/json", "{}")
      })
      return
    }
    send(404, "text/plain", "")
  })

  return new Promise(resolve =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${port}/${secret}`,
        set: s => {
          state = s
        },
        waitPassword: ms =>
          new Promise(done => {
            const timer = setTimeout(() => {
              deliver = null
              done(null)
            }, ms)
            deliver = password => {
              clearTimeout(timer)
              deliver = null
              state = { step: "checking" }
              done(password)
            }
          }),
        close: () => server.close(),
      })
    }),
  )
}

function openBrowser(url: string): void {
  try {
    execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [url])
  } catch {
    // the URL is also in the tool result
  }
}

async function checkPasswordFromPage(client: TelegramClient, page: LoginPage): Promise<Api.User> {
  const { hint } = await client.invoke(new Api.account.GetPassword())
  page.set({ step: "password", hint })
  for (;;) {
    const password = await page.waitPassword(PASSWORD_WAIT_MS)
    if (password === null) throw new Error("No two-step verification password entered within 5 minutes — run login again.")
    try {
      // SRP parameters are single-use: fetch fresh ones for every attempt.
      const srp = await client.invoke(new Api.account.GetPassword())
      await client.invoke(new Api.auth.CheckPassword({ password: await computeCheck(srp, password) }))
      return (await client.getMe()) as Api.User
    } catch (err: any) {
      if (err.errorMessage !== "PASSWORD_HASH_INVALID") throw err
      page.set({ step: "password", hint, error: "Wrong password, try again." })
    }
  }
}

// ── QR Login ─────────────────────────────────────────────────────────────────
// Follows gramjs's own signInWithQrCode pattern:
// 1. Stay on default DC — do NOT _switchDC before scan
// 2. Generate token, show QR, wait for UpdateLoginToken EVENT (not polling)
// 3. After event: ExportLoginToken → LoginTokenMigrateTo → _switchDC → ImportLoginToken

export type QrLoginResult =
  | { status: "success"; user: { name: string; phone: string } }
  | { status: "timeout" }

export async function qrLogin(apiId: number, apiHash: string): Promise<QrLoginResult> {
  const page = await startPage()
  const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
    ...clientOptions(),
    connectionRetries: 5,
  })

  try {
    await client.connect()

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

    // Each token is valid until a new one is generated or ~30s passes.
    let opened = false
    for (let i = 0; i < QR_ATTEMPTS && !scanDetected; i++) {
      try {
        const result = await client.invoke(new Api.auth.ExportLoginToken({ apiId, apiHash, exceptIds: [] }))
        if (result instanceof Api.auth.LoginToken) {
          const token = Buffer.from(result.token).toString("base64url")
          page.set({ step: "qr", qr: await QRCode.toDataURL(`tg://login?token=${token}`, { width: 400, margin: 2 }) })
          if (!opened) {
            openBrowser(page.url)
            opened = true
          }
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
      await Promise.race([scanPromise, new Promise(r => setTimeout(r, QR_REFRESH_MS))])
    }

    if (!scanDetected) {
      page.set({ step: "timeout", message: "The QR code expired. Run login again." })
      return { status: "timeout" }
    }

    // ── Finalize: export token again, handle DC migration ──
    try {
      const result = await client.invoke(new Api.auth.ExportLoginToken({ apiId, apiHash, exceptIds: [] }))
      if (result instanceof Api.auth.LoginTokenMigrateTo) {
        await client._switchDC(result.dcId)
        await client.invoke(new Api.auth.ImportLoginToken({ token: result.token }))
      }
      // LoginTokenSuccess means already authorized on this DC
    } catch {
      // SESSION_PASSWORD_NEEDED (handled below) or a finalization hiccup after a good scan
    }

    let me: Api.User
    try {
      me = (await client.getMe()) as Api.User
    } catch (err: any) {
      if (err.errorMessage !== "SESSION_PASSWORD_NEEDED") throw err
      me = await checkPasswordFromPage(client, page)
    }

    saveSession((client.session as StringSession).save())
    const name = [me.firstName, me.lastName].filter(Boolean).join(" ") || "Unknown"
    page.set({ step: "success", name })
    return { status: "success", user: { name, phone: me.phone || "" } }
  } catch (err) {
    page.set({ step: "error", message: err instanceof Error ? err.message : String(err) })
    throw err
  } finally {
    await client.disconnect().catch(() => {})
    // Give the page a few polls to pick up the final state.
    setTimeout(() => page.close(), 5000)
  }
}
