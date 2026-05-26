/**
 * Electron main process for Voice Talk.
 *
 * Lifecycle:
 *   1. Pick a random port + random password.
 *   2. spawn `opencode serve` with that password. Wait for it to be reachable.
 *   3. spawn the bundled web bridge (src/web.ts via tsx) pointing at the
 *      opencode serve URL + password, plus the web bridge's own port.
 *   4. Open a BrowserWindow loading the bridge's URL.
 *   5. On quit, kill both children (best-effort, with a fallback SIGKILL).
 *
 * Why two child processes instead of one:
 *   - The opencode binary owns model auth, agent config, sessions, etc.
 *     We don't want to reimplement any of that.
 *   - The web bridge is our own code (HTTP + SSE + opencode SDK glue) and
 *     happens to need a Node runtime separate from Electron's main process
 *     (we run it via tsx so we don't need a build step). Could be merged
 *     in-process later — keep it as a child for now to match `npm run web`
 *     behaviour exactly, which is the path that's been thoroughly tested.
 */

const { app, BrowserWindow, Menu, shell, dialog } = require("electron")
const { spawn } = require("node:child_process")
const path = require("node:path")
const { existsSync } = require("node:fs")
const net = require("node:net")
const crypto = require("node:crypto")

const isDev = !app.isPackaged

// In dev, our cwd is the repo root and __dirname is electron/. In a packaged
// .app, __dirname is .../Resources/app.asar/electron/, which means
// path.resolve(__dirname, "..") is .../Resources/app.asar — that's a *file*,
// not a directory, and any spawn() that walks through it dies with ENOTDIR.
//
// The asarUnpack rule mirrors the contents we need (dist/, public/,
// node_modules/) into a sibling directory app.asar.unpacked. We resolve the
// "real" filesystem root from there in production.
const REPO_ROOT = isDev
  ? path.resolve(__dirname, "..")
  : path.resolve(__dirname, "..").replace(/\.asar([\/\\]|$)/, ".asar.unpacked$1")

// electron/main.cjs itself stays inside the asar archive (Electron can read
// files inside asar fine — only spawn() can't), but it's nice to know which
// is which.
if (!isDev) {
  // Helpful at debug time; harmless in prod.
  console.log("[voice-talk] REPO_ROOT =", REPO_ROOT)
}

let opencodeProc = null
let webProc = null
let mainWindow = null
let webUrl = null
let openingError = null

// ------------------ helpers ------------------

function pickFreePort() {
  // Bind to port 0, read the assigned port, immediately close. There's a
  // theoretical race between close+respawn but it's near-zero on loopback.
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url, opts = {}) {
  // Poll until `fetch(url)` returns *any* response (including 401) or the
  // timeout elapses. We don't care about the body — just that the socket
  // accepts and the server speaks HTTP.
  const { timeoutMs = 15000, intervalMs = 200 } = opts
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: "manual" })
      if (res.status > 0) return
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`timed out waiting for ${url}: ${lastErr?.message ?? "no response"}`)
}

function findOpencodeBinary() {
  // PATH lookup. macOS launches GUI apps with a minimal PATH so /opt/homebrew/bin
  // and /usr/local/bin may not be present — augment manually.
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
  const seen = new Set()
  const dirs = (process.env.PATH ?? "").split(path.delimiter).concat(extra)
  for (const d of dirs) {
    if (!d || seen.has(d)) continue
    seen.add(d)
    const candidate = path.join(d, "opencode")
    if (existsSync(candidate)) return candidate
  }
  return null
}

function findWhisperBinary() {
  // Same idea as findOpencodeBinary — check PATH plus brew default locations
  // so we still find it when the .app was launched from the Dock with a
  // minimal env.
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
  const seen = new Set()
  const dirs = (process.env.PATH ?? "").split(path.delimiter).concat(extra)
  for (const d of dirs) {
    if (!d || seen.has(d)) continue
    seen.add(d)
    const candidate = path.join(d, "whisper-cli")
    if (existsSync(candidate)) return candidate
  }
  return null
}

function findWhisperModel() {
  // We try a small set of well-known locations. Users who put their model
  // somewhere unusual can override with the WHISPER_MODEL env var.
  const home = process.env.HOME ?? ""
  const candidates = [
    process.env.WHISPER_MODEL,
    path.join(home, ".cache", "whisper.cpp", "ggml-base.bin"),
    path.join(home, ".cache", "whisper.cpp", "ggml-base.en.bin"),
    path.join(home, ".cache", "whisper.cpp", "ggml-small.bin"),
    "/opt/homebrew/share/whisper-cpp/ggml-base.bin",
    "/usr/local/share/whisper-cpp/ggml-base.bin",
  ].filter(Boolean)
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

function findWebBridgeEntry() {
  // We compile src/ to dist/ ahead of time and ship the .js so the packaged
  // app can run on the bundled Electron Node without needing tsx (which
  // doesn't survive asar packaging cleanly because of its symlinked .bin
  // and esbuild dependency).
  const compiled = path.join(REPO_ROOT, "dist", "web.js")
  if (existsSync(compiled)) return { mode: "compiled", entry: compiled }
  // Dev fallback: if dist/ doesn't exist (developer just cloned), try tsx.
  const tsx = path.join(REPO_ROOT, "node_modules", ".bin", "tsx")
  const tsEntry = path.join(REPO_ROOT, "src", "web.ts")
  if (existsSync(tsx) && existsSync(tsEntry)) {
    return { mode: "tsx", entry: tsEntry, tsx }
  }
  return null
}

// ------------------ spawn opencode serve ------------------

async function startOpencode() {
  const bin = findOpencodeBinary()
  if (!bin) {
    throw new Error(
      "opencode CLI not found. Install it with `brew install opencode` (or " +
        "`npm install -g opencode`) and try again.",
    )
  }
  const port = await pickFreePort()
  const password = crypto.randomBytes(24).toString("hex")
  const url = `http://127.0.0.1:${port}`

  return new Promise((resolve, reject) => {
    const proc = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
      stdio: ["ignore", "pipe", "pipe"],
    })

    let settled = false
    proc.on("error", (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
    proc.on("exit", (code) => {
      // If it died before we resolved, surface that as a startup failure.
      // After resolution, an exit means the user (or the OS) killed it; let
      // the rest of the app keep running so the error UI is reachable.
      if (!settled) {
        settled = true
        reject(new Error(`opencode serve exited with code ${code} before becoming ready`))
      }
    })
    // Drain stderr so the pipe doesn't fill — opencode is otherwise silent
    // on stdout. We don't log it to a file in dev because Electron's stderr
    // is already connected to the launching terminal.
    proc.stdout.on("data", () => {})
    proc.stderr.on("data", (b) => {
      if (isDev) process.stderr.write(`[opencode] ${b}`)
    })

    waitForHttp(`${url}/path`, { timeoutMs: 15000 })
      .then(() => {
        settled = true
        resolve({ proc, url, password })
      })
      .catch(reject)
  })
}

// ------------------ spawn web bridge ------------------

async function startWebBridge(opencodeUrl, opencodePassword) {
  const found = findWebBridgeEntry()
  if (!found) {
    throw new Error(
      "Web bridge entry not found. Run `npm run build` to produce dist/web.js, " +
        "or `npm install` so tsx is available for dev fallback.",
    )
  }
  const port = await pickFreePort()
  const url = `http://127.0.0.1:${port}`

  // Pick the runtime. In a packaged Electron app, `process.execPath` points
  // at the Electron binary itself; we tell it to behave as plain Node by
  // setting ELECTRON_RUN_AS_NODE=1. In dev we just use whatever node is on
  // PATH (or the same Electron — both work).
  let cmd, args
  if (found.mode === "compiled") {
    cmd = process.execPath
    args = [found.entry]
  } else {
    cmd = found.tsx
    args = [found.entry]
  }

  return new Promise((resolve, reject) => {
    // Tell the web bridge how to reach opencode and (separately) where the
    // local whisper.cpp install lives. The bridge reads these via process.env
    // when /api/transcribe is hit.
    const whisperBin = findWhisperBinary()
    const whisperModel = findWhisperModel()

    const childEnv = {
      ...process.env,
      OPENCODE_SERVER_URL: opencodeUrl,
      OPENCODE_SERVER_PASSWORD: opencodePassword,
      VOICE_TALK_WEB_HOST: "127.0.0.1",
      VOICE_TALK_WEB_PORT: String(port),
    }
    if (whisperBin) childEnv.WHISPER_BIN = whisperBin
    if (whisperModel) childEnv.WHISPER_MODEL = whisperModel
    if (isDev) {
      console.log(
        `[voice-talk] whisper-cli=${whisperBin ?? "(not found)"} model=${whisperModel ?? "(not found)"}`,
      )
    }
    if (found.mode === "compiled") {
      // Force the Electron binary into Node mode. Without this the spawn
      // would launch a second Electron app, not a Node script runner.
      childEnv.ELECTRON_RUN_AS_NODE = "1"
    }

    const proc = spawn(cmd, args, {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    })

    let settled = false
    proc.on("error", (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
    proc.on("exit", (code) => {
      if (!settled) {
        settled = true
        reject(new Error(`web bridge exited with code ${code} before becoming ready`))
      }
    })
    proc.stdout.on("data", (b) => {
      if (isDev) process.stderr.write(`[web] ${b}`)
    })
    proc.stderr.on("data", (b) => {
      if (isDev) process.stderr.write(`[web] ${b}`)
    })

    waitForHttp(`${url}/api/state`, { timeoutMs: 15000 })
      .then(() => {
        settled = true
        resolve({ proc, url })
      })
      .catch(reject)
  })
}

// ------------------ window ------------------

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 720,
    minWidth: 520,
    minHeight: 480,
    backgroundColor: "#09090b", // matches the page's bg-zinc-950
    title: "Voice Talk",
    titleBarStyle: "hiddenInset", // macOS native traffic lights, no title bar
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // No preload script needed — the renderer talks to the web bridge
      // over HTTP just like a normal browser does.
    },
  })

  if (openingError) {
    showStartupError(openingError)
  } else if (webUrl) {
    mainWindow.loadURL(webUrl)
  }

  // Open external links (none in our UI yet, but harmless future-proofing)
  // in the default browser instead of inside the app window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: "deny" }
  })

  return mainWindow
}

function showStartupError(err) {
  const message = err instanceof Error ? err.message : String(err)
  // A simple data URL keeps us from needing extra HTML files in resources.
  const html =
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`
<!doctype html>
<meta charset="utf-8">
<title>Voice Talk — startup error</title>
<style>
  body { font: 14px -apple-system, sans-serif; background: #09090b; color: #e4e4e7;
         padding: 2rem 2.5rem; }
  h1 { font-size: 1.1rem; color: #f87171; margin: 0 0 1rem; }
  pre { background: #18181b; padding: 1rem; border-radius: 8px; white-space: pre-wrap;
        word-break: break-word; color: #fca5a5; font-family: ui-monospace, monospace; }
  p { margin: 0.5rem 0; }
  code { background: #27272a; padding: 1px 6px; border-radius: 4px; }
</style>
<h1>无法启动 Voice Talk</h1>
<pre>${message.replace(/[<&]/g, (c) => ({ "<": "&lt;", "&": "&amp;" })[c])}</pre>
<p><b>常见原因 / 怎么修:</b></p>
<p>• <code>opencode</code> 没装 → <code>brew install opencode</code></p>
<p>• <code>opencode</code> 没在 PATH 里 → 在终端跑 <code>which opencode</code> 试试</p>
<p>• 麦克风权限被拒 → 系统设置 → 隐私与安全 → 麦克风</p>
<p>• <code>ENOTDIR</code> / 找不到 dist/web.js → 这是 App 自己打包的问题,要重打。退出 App,在项目目录 <code>npm run app:build</code></p>
<p>• 想看完整堆栈?在 App 菜单 → 视图 → 切换开发者工具,Console 标签里有详细日志。</p>
`)
  mainWindow.loadURL(html)
}

// ------------------ menu ------------------

function buildMenu() {
  const isMac = process.platform === "darwin"
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          },
        ]
      : []),
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "close" }],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ------------------ shutdown ------------------

function killChild(proc, name) {
  if (!proc || proc.killed) return
  try {
    proc.kill("SIGTERM")
  } catch (err) {
    console.error(`SIGTERM ${name} failed`, err)
  }
  // Hard fallback after 1.5s. Avoid waiting longer in app exit because macOS
  // will start showing the spinning beachball.
  setTimeout(() => {
    if (!proc.killed) {
      try {
        proc.kill("SIGKILL")
      } catch {
        // ignore
      }
    }
  }, 1500)
}

let quitting = false
function shutdown() {
  if (quitting) return
  quitting = true
  killChild(webProc, "web")
  killChild(opencodeProc, "opencode")
}

app.on("before-quit", shutdown)
app.on("will-quit", shutdown)
app.on("window-all-closed", () => {
  // macOS convention is to keep the app alive when the last window closes.
  // We deliberately quit instead — Voice Talk has no menu-bar mode yet, and
  // keeping orphaned child processes alive without a window is confusing.
  app.quit()
})

// ------------------ boot ------------------

app.whenReady().then(async () => {
  buildMenu()
  // Bring the window up immediately so the user sees *something* while
  // opencode + the web bridge boot. We'll either swap in the URL or the
  // error page once the child processes settle.
  createWindow()

  try {
    const oc = await startOpencode()
    opencodeProc = oc.proc
    const web = await startWebBridge(oc.url, oc.password)
    webProc = web.proc
    webUrl = web.url
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadURL(webUrl)
    }
  } catch (err) {
    openingError = err
    if (mainWindow && !mainWindow.isDestroyed()) {
      showStartupError(err)
    } else {
      // Window never opened — fall back to a native dialog so the user
      // isn't left staring at nothing.
      dialog.showErrorBox("Voice Talk failed to start", String(err))
      app.quit()
    }
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})
