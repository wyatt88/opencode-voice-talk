/**
 * Tiny HTTP server that bridges the browser to opencode.
 *
 * Endpoints:
 *
 *   POST /api/ask
 *     body: { text: string }
 *     - Sends the text to opencode as the user message and returns immediately
 *       with { ok: true }. Streaming reply chunks come over the events stream.
 *
 *   GET /api/events
 *     - Server-sent events stream. Re-broadcasts assistant chunks plus
 *       lifecycle events ("turn-start", "turn-end") for the active session.
 *
 *   GET /api/state
 *     - { sessionId, ready: true } so the client can show wait/ready state.
 *
 *   GET /  -> public/index.html
 *   GET /* -> public/<file>
 *
 * Why a server at all: browsers can't safely talk to opencode directly.
 * - opencode usually wants HTTP basic auth from a server-side secret.
 * - opencode's SSE events use whatever event type names the server emits
 *   (we already learned message.part.delta is the real one).
 * Concentrating both concerns server-side keeps the client a dumb pipe.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { readFile, stat, writeFile, rm, mkdtemp } from "node:fs/promises"
import { extname, join, normalize, resolve } from "node:path"
import { tmpdir } from "node:os"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

import { loadConfig } from "./config.js"
import { createLogger } from "./logger.js"
import { connectOpencode, openSession } from "./opencode-client.js"

const __dirname = fileURLToPath(new URL(".", import.meta.url))
const PUBLIC_DIR = resolve(__dirname, "..", "public")

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
}

interface SseClient {
  res: ServerResponse
  /** Heartbeat timer so proxies / browser tabs don't drop the stream. */
  ping: NodeJS.Timeout
}

async function main(): Promise<void> {
  const cfg = loadConfig()
  const log = createLogger(cfg.debug)

  // Belt-and-braces: anything that escapes a try/catch should not kill the
  // server. Swallow it noisily instead — Node 22 defaults to crashing on
  // unhandled rejection, which is the wrong default for a long-running
  // local bridge process.
  process.on("unhandledRejection", (reason) => {
    log.error("unhandledRejection", reason)
  })
  process.on("uncaughtException", (err) => {
    log.error("uncaughtException", err)
  })

  log.info(`web bridge starting; opencode=${cfg.serverUrl}`)

  const { client } = await connectOpencode(
    cfg.serverUrl,
    log,
    cfg.serverPassword
      ? { username: cfg.serverUsername, password: cfg.serverPassword }
      : undefined,
  )
  const session = await openSession(
    client,
    { sessionId: cfg.sessionId, title: cfg.sessionTitle },
    log,
  )

  // Subscribers to /api/events. Each one gets every chunk of every turn.
  // We don't multiplex by tab/user — this is a local, single-user tool.
  const sseClients = new Set<SseClient>()
  const broadcast = (event: string, data: unknown) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const c of sseClients) {
      try {
        c.res.write(payload)
      } catch {
        // res may already be closed; the close handler will clean up
      }
    }
  }

  // We serialise turns: only one ask() in flight at a time. If the user
  // submits while a turn is running, we abort the previous turn first so
  // their new utterance wins (matches "barge-in" expectations).
  let busy = false
  const ask = async (
    text: string,
    model?: { providerID: string; modelID: string },
  ): Promise<void> => {
    if (busy) {
      log.debug("aborting previous turn for new ask")
      await session.abort().catch((err) => log.warn("abort failed", err))
    }
    busy = true
    broadcast("turn-start", { text, model })
    try {
      await session.ask(
        text,
        (chunk) => {
          broadcast("chunk", { partID: chunk.partID, delta: chunk.delta, text: chunk.text })
        },
        model ? { model } : undefined,
      )
      broadcast("turn-end", { ok: true })
    } catch (err) {
      log.error(`ask failed: ${String(err)}`)
      broadcast("turn-end", { ok: false, error: String(err) })
    } finally {
      busy = false
    }
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = req.url ?? "/"
    const method = req.method ?? "GET"

    if (method === "POST" && url === "/api/ask") {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const raw = Buffer.concat(chunks).toString("utf8") || "{}"
      let body: { text?: unknown; model?: unknown }
      try {
        body = JSON.parse(raw) as { text?: unknown; model?: unknown }
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "invalid json" }))
        return
      }
      const text = typeof body.text === "string" ? body.text.trim() : ""
      if (!text) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "missing 'text'" }))
        return
      }
      // model is optional. When provided it must be { providerID, modelID }.
      // Any malformed value is silently ignored — better to reply with the
      // session's default model than refuse the prompt.
      let model: { providerID: string; modelID: string } | undefined
      const m = body.model as { providerID?: unknown; modelID?: unknown } | undefined
      if (m && typeof m.providerID === "string" && typeof m.modelID === "string") {
        model = { providerID: m.providerID, modelID: m.modelID }
      }
      // Fire-and-forget — actual streaming reply goes over /api/events.
      void ask(text, model)
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (method === "POST" && url === "/api/abort") {
      await session.abort().catch(() => {})
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (method === "POST" && url === "/api/session/new") {
      // Read optional title from body. Anything malformed is fine; recreate
      // falls back to "voice-talk".
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      let title: string | undefined
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          title?: unknown
        }
        if (typeof body.title === "string" && body.title.trim()) {
          title = body.title.trim()
        }
      } catch {
        // ignore — proceed with default title
      }
      try {
        const newId = await session.recreate(title)
        // Tell every connected client to clear its conversation; they'll
        // then keep using /api/ask as usual against the new id.
        broadcast("session-reset", { sessionId: newId })
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ ok: true, sessionId: newId }))
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ ok: false, error: String(err) }))
      }
      return
    }

    if (method === "GET" && url === "/api/state") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ sessionId: session.id, busy }))
      return
    }

    if (method === "POST" && url === "/api/transcribe") {
      // The browser POSTs raw 16-bit-PCM mono @ 16kHz (Int16Array bytes,
      // little-endian) in the request body. We wrap it in a WAV header and
      // hand it to whisper-cli. This avoids needing ffmpeg / sox to decode
      // browser-encoded webm/opus, which would otherwise be the painful
      // bit (sox doesn't speak webm; ffmpeg isn't installed by default).
      try {
        const text = await transcribePcm(req, log, {
          whisperBin: process.env.WHISPER_BIN ?? "whisper-cli",
          whisperModel:
            process.env.WHISPER_MODEL ??
            `${process.env.HOME}/.cache/whisper.cpp/ggml-base.bin`,
          whisperLang: process.env.WHISPER_LANG ?? "auto",
        })
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ ok: true, text }))
      } catch (err) {
        log.error(`transcribe failed: ${String(err)}`)
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ ok: false, error: String(err) }))
      }
      return
    }

    if (method === "POST" && url === "/api/tts") {
      // Server-side TTS via macOS `say`. Body: { text, voice?, rate? }.
      // Returns audio/wav binary the browser can drop straight into a
      // <audio> tag or AudioContext.decodeAudioData. Goes through `say`
      // because the browser-side speechSynthesis can't reach macOS's
      // newer / Premium voices.
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const raw = Buffer.concat(chunks).toString("utf8") || "{}"
      let body: { text?: unknown; voice?: unknown; rate?: unknown }
      try {
        body = JSON.parse(raw) as typeof body
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "invalid json" }))
        return
      }
      const text = typeof body.text === "string" ? body.text.trim() : ""
      if (!text) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "missing 'text'" }))
        return
      }
      const voice = typeof body.voice === "string" && body.voice ? body.voice : undefined
      const rate = typeof body.rate === "number" && Number.isFinite(body.rate) ? body.rate : undefined
      try {
        const wav = await sayToWav(text, { voice, rate, log })
        res.writeHead(200, {
          "Content-Type": "audio/wav",
          "Content-Length": String(wav.length),
          "Cache-Control": "no-store",
        })
        res.end(wav)
      } catch (err) {
        log.error(`tts failed: ${String(err)}`)
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ ok: false, error: String(err) }))
      }
      return
    }

    if (method === "GET" && url === "/api/tts/voices") {
      // List of installed `say` voices. We cache nothing — this is invoked
      // at most once per page load and the list itself is small.
      try {
        const voices = await listSayVoices()
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ voices }))
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: String(err) }))
      }
      return
    }

    if (method === "GET" && url === "/api/models") {
      // Pull the list of authenticated providers + their available models
      // straight from opencode and forward the relevant bits to the client.
      // We deliberately don't cache: opencode itself is local, this isn't
      // expensive, and the user might run `opencode auth login` mid-session.
      try {
        const got = await client.config.providers()
        if (got.error || !got.data) {
          res.writeHead(502, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "providers fetch failed", detail: got.error }))
          return
        }
        const providers = got.data.providers.map((p) => ({
          providerID: p.id,
          providerName: p.name,
          models: Object.entries(p.models).map(([modelID, m]) => ({
            modelID,
            // Provider.models values are typed as `Model`; we only need a
            // display name. Fall back to the id when the field is empty.
            name: (m as { name?: string }).name ?? modelID,
          })),
        }))
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ providers, default: got.data.default ?? {} }))
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: String(err) }))
      }
      return
    }

    if (method === "GET" && url === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      })
      res.write("retry: 2000\n\n")
      res.write(`event: hello\ndata: ${JSON.stringify({ sessionId: session.id })}\n\n`)
      const ping = setInterval(() => {
        try {
          res.write(": ping\n\n")
        } catch {
          // ignore
        }
      }, 15_000)
      const sub: SseClient = { res, ping }
      sseClients.add(sub)
      const cleanup = () => {
        clearInterval(sub.ping)
        sseClients.delete(sub)
      }
      req.on("close", cleanup)
      req.on("error", cleanup)
      return
    }

    if (method === "GET") {
      // Static file serving (sandboxed to public/).
      const requested = url.split("?")[0] ?? "/"
      const rel = requested === "/" ? "/index.html" : requested
      const full = normalize(join(PUBLIC_DIR, rel))
      if (!full.startsWith(PUBLIC_DIR)) {
        res.writeHead(403)
        res.end("forbidden")
        return
      }
      try {
        const st = await stat(full)
        if (!st.isFile()) throw new Error("not a file")
        const data = await readFile(full)
        res.writeHead(200, { "Content-Type": MIME[extname(full)] ?? "application/octet-stream" })
        res.end(data)
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("not found")
      }
      return
    }

    res.writeHead(404)
    res.end()
  }

  const port = Number(process.env.VOICE_TALK_WEB_PORT ?? "5173")
  const host = process.env.VOICE_TALK_WEB_HOST ?? "127.0.0.1"
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      log.error("request handler error", err)
      try {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: String(err) }))
      } catch {
        // ignore
      }
    })
  })
  server.listen(port, host, () => {
    process.stderr.write(`\n  voice-talk web: http://${host}:${port}\n  session=${session.id}\n\n`)
  })

  const shutdown = (code: number) => {
    server.close()
    for (const c of sseClients) {
      clearInterval(c.ping)
      try {
        c.res.end()
      } catch {
        // ignore
      }
    }
    void session.close().finally(() => process.exit(code))
  }
  process.on("SIGINT", () => shutdown(0))
  process.on("SIGTERM", () => shutdown(0))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

// ----------------------------------------------------------------------------
// Server-side STT
// ----------------------------------------------------------------------------

interface TranscribeOpts {
  whisperBin: string
  whisperModel: string
  whisperLang: string
}

/**
 * Read raw 16-bit-PCM little-endian mono samples @ 16kHz from the request,
 * write a temp .wav, run whisper-cli on it, return the transcript. The
 * client (public/app.js) is responsible for producing exactly that PCM
 * format — see resampleAndQuantise() there.
 */
async function transcribePcm(
  req: IncomingMessage,
  log: { debug: (m: string, ...r: unknown[]) => void; warn: (m: string, ...r: unknown[]) => void },
  opts: TranscribeOpts,
): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const pcm = Buffer.concat(chunks)
  if (pcm.length === 0) throw new Error("empty audio body")
  // Quick sanity floor: shorter than ~0.25s is almost certainly silence.
  if (pcm.length < 16000 * 2 * 0.25) {
    return ""
  }

  const sampleRate = 16000
  const numChannels = 1
  const bitsPerSample = 16
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8
  const blockAlign = (numChannels * bitsPerSample) / 8
  const dataSize = pcm.length

  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + dataSize, 4)
  header.write("WAVE", 8)
  header.write("fmt ", 12)
  header.writeUInt32LE(16, 16) // fmt chunk size
  header.writeUInt16LE(1, 20) // PCM format
  header.writeUInt16LE(numChannels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write("data", 36)
  header.writeUInt32LE(dataSize, 40)

  const dir = await mkdtemp(join(tmpdir(), "vt-stt-"))
  const wavPath = join(dir, "clip.wav")
  await writeFile(wavPath, Buffer.concat([header, pcm]))

  const outPrefix = `${wavPath}.out`
  const args = [
    "-m",
    opts.whisperModel,
    "-f",
    wavPath,
    "-l",
    opts.whisperLang,
    "-nt",
    "-otxt",
    "-of",
    outPrefix,
  ]
  log.debug(`spawn ${opts.whisperBin} ${args.join(" ")}`)

  const child = spawn(opts.whisperBin, args, { stdio: ["ignore", "pipe", "pipe"] })
  let stderr = ""
  child.stdout.on("data", () => {})
  child.stderr.on("data", (b: Buffer) => {
    stderr += b.toString()
  })
  const exitCode: number = await new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("exit", (code) => resolve(code ?? -1))
  })
  if (exitCode !== 0) {
    rm(dir, { recursive: true, force: true }).catch(() => {})
    throw new Error(
      `whisper-cli exited with code ${exitCode}: ${stderr.trim() || "(no stderr)"}`,
    )
  }

  let text = ""
  try {
    text = await readFile(`${outPrefix}.txt`, "utf8")
  } catch (err) {
    log.warn(`whisper produced no output file: ${String(err)}`)
  }
  rm(dir, { recursive: true, force: true }).catch(() => {})
  return cleanWhisperOutput(text)
}

/**
 * Strip whisper.cpp's well-known "I heard nothing real" hallucinations.
 *
 * When whisper is fed silence or pure noise it doesn't return an empty
 * string — its training data contains transcript markers like [BLANK_AUDIO],
 * (music playing), and "Thanks for watching!" (yes really, from YouTube
 * captions), so it confidently emits those instead. We don't want any of
 * those reaching the LLM as "the user said".
 *
 * We're conservative: if the whole utterance reduces to nothing after
 * stripping markers, return "". The empty-utterance path in the front-end
 * handles that gracefully.
 */
function cleanWhisperOutput(raw: string): string {
  let s = raw.trim()
  if (!s) return ""

  // Bracketed annotations: [BLANK_AUDIO], [Music], [silence], (Applause), etc.
  // Both ASCII and full-width brackets — whisper occasionally emits the
  // latter on Chinese audio.
  s = s.replace(/[\[\(【(][^\]\)】)]*[\]\)】)]/g, " ")

  // Common standalone hallucinations seen in YouTube-style training data.
  // Match as a *whole utterance* only (^...$ after trim) — we don't want to
  // chop out a real "thank you" the user actually said mid-sentence.
  const standaloneJunk = [
    /^\s*thank(s| you)( for watching)?[.!?]?\s*$/i,
    /^\s*subscribe[.!?]?\s*$/i,
    /^\s*you[.!?]?\s*$/i,
    /^\s*\.{1,3}\s*$/,
    /^\s*(谢谢观看|請訂閱|请订阅|多謝收看|多谢收看)[。.!?]?\s*$/,
  ]
  const collapsed = s.replace(/\s+/g, " ").trim()
  for (const pat of standaloneJunk) {
    if (pat.test(collapsed)) return ""
  }

  return s.replace(/\s+/g, " ").trim()
}

// ----------------------------------------------------------------------------
// Server-side TTS (macOS `say`)
// ----------------------------------------------------------------------------

interface SayOpts {
  voice?: string
  /** words-per-minute, passed to `say -r`. */
  rate?: number
  log: { debug: (m: string, ...r: unknown[]) => void; warn: (m: string, ...r: unknown[]) => void }
}

/**
 * Render `text` with macOS `say` and return WAV bytes ready to ship to the
 * browser.
 *
 * Implementation note: macOS `say` derives the on-disk format from the
 * output path's *extension*. With `-o <name>.wav` plus
 * `--data-format=LEI16@16000`, say writes a complete RIFF/WAVE file we can
 * stream straight to the client — no AIFF parsing or format conversion
 * needed. (`-o foo.aiff` with the same data-format flag fails with
 * "Opening output file failed: fmt?" because AIFF can't store little-endian
 * PCM.)
 *
 * Audio params: 16 kHz mono signed 16-bit. Plenty for speech and matches
 * what Apple's voices natively render.
 */
async function sayToWav(text: string, opts: SayOpts): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "vt-tts-"))
  const wavPath = join(dir, "out.wav")

  const args: string[] = []
  if (opts.voice) args.push("-v", opts.voice)
  if (opts.rate && opts.rate > 0) args.push("-r", String(Math.round(opts.rate)))
  args.push("--data-format=LEI16@16000", "-o", wavPath, text)

  opts.log.debug(`say ${args.slice(0, 6).join(" ")}...`)
  const sayBin = process.env.SAY_BIN ?? "/usr/bin/say"
  const child = spawn(sayBin, args, { stdio: ["ignore", "ignore", "pipe"] })
  let stderr = ""
  child.stderr.on("data", (b: Buffer) => {
    stderr += b.toString()
  })
  const exitCode: number = await new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("exit", (code) => resolve(code ?? -1))
  })
  if (exitCode !== 0) {
    rm(dir, { recursive: true, force: true }).catch(() => {})
    throw new Error(`say exited with code ${exitCode}: ${stderr.trim() || "(no stderr)"}`)
  }

  const wav = await readFile(wavPath)
  rm(dir, { recursive: true, force: true }).catch(() => {})
  return wav
}

interface SayVoice {
  name: string
  language: string
  /** True iff the voice ID happens to look like a Premium / Enhanced one
   *  — purely a UI hint so the user can spot the higher-quality voices in
   *  the dropdown. */
  premium: boolean
}

async function listSayVoices(): Promise<SayVoice[]> {
  const sayBin = process.env.SAY_BIN ?? "/usr/bin/say"
  const out: string[] = []
  await new Promise<void>((resolve, reject) => {
    const child = spawn(sayBin, ["-v", "?"], { stdio: ["ignore", "pipe", "pipe"] })
    child.stdout.on("data", (b: Buffer) => out.push(b.toString()))
    child.on("error", reject)
    child.on("exit", () => resolve())
  })
  // `say -v ?` lines look like:
  //   "Tingting            zh_CN    # 你好!我叫婷婷。"
  //   "Eddy (Chinese (China mainland)) zh_CN    # 你好!我叫Eddy。"
  // Voice name is everything before the language tag (which always matches
  // /^[a-z]{2,3}_[A-Z]{2}$/), and may contain spaces / parens.
  const voices: SayVoice[] = []
  for (const line of out.join("").split("\n")) {
    const m = /^(.+?)\s+([a-z]{2,3}_[A-Z]{2})\s+#/.exec(line)
    if (!m || !m[1] || !m[2]) continue
    const name = m[1].trim()
    const language = m[2]
    voices.push({
      name,
      language,
      premium: /(premium|enhanced)/i.test(name),
    })
  }
  return voices
}
