/**
 * Push-to-talk voice CLI for opencode.
 *
 *   loop:
 *     STT.transcribeOnce()             -> user utterance
 *     opencode.session.ask(utterance)  -> stream chunks
 *       on each chunk -> TTS.enqueueText(delta)
 *     TTS.flush()                      -> speak any trailing partial sentence
 *
 * Ctrl-C interrupts whatever's happening (recording / transcribing / talking)
 * and gives the user back the prompt. A second Ctrl-C within ~1.5s exits.
 */

import { loadConfig } from "./config.js"
import { StdinLineReader } from "./line-reader.js"
import { createLogger } from "./logger.js"
import { connectOpencode, openSession } from "./opencode-client.js"
import { createSttEngine } from "./stt.js"
import { createTts } from "./tts.js"

async function main(): Promise<void> {
  const cfg = loadConfig()
  const log = createLogger(cfg.debug)

  log.info(`stt=${cfg.stt} tts=${cfg.tts} server=${cfg.serverUrl}`)

  const reader = new StdinLineReader()
  const stt = createSttEngine(cfg, log)
  const tts = createTts(cfg, log)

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

  let exiting = false
  let lastSigint = 0
  const onSigint = () => {
    const now = Date.now()
    // Double Ctrl-C within 1.5s -> hard exit.
    if (now - lastSigint < 1500) {
      exiting = true
      log.info("exiting")
      void shutdown(0)
      return
    }
    lastSigint = now
    log.info("interrupted (press Ctrl-C again to exit)")
    tts.interrupt()
    void session.abort().catch((err) => log.warn("abort failed", err))
  }
  process.on("SIGINT", onSigint)

  const shutdown = async (code: number) => {
    process.off("SIGINT", onSigint)
    try {
      await tts.close()
    } catch (err) {
      log.debug("tts close error", err)
    }
    try {
      await stt.close()
    } catch (err) {
      log.debug("stt close error", err)
    }
    try {
      await session.close()
    } catch (err) {
      log.debug("session close error", err)
    }
    reader.close()
    process.exit(code)
  }

  process.stderr.write(
    `\nready. session=${session.id}\n` +
      `  stt=${cfg.stt}` +
      (cfg.stt === "whisper"
        ? ` (Enter to start/stop; ${cfg.maxRecordSeconds}s safety stop)\n`
        : ` (type your message and press Enter)\n`) +
      `  tts=${cfg.tts}\n` +
      `  Ctrl-C interrupts; double Ctrl-C exits.\n\n`,
  )

  // Main loop. Each iteration is one turn.
  while (!exiting) {
    let utterance: string
    try {
      utterance = await stt.transcribeOnce(reader)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // stdin EOF means we lost the only way to get user input — bail out
      // rather than spinning on the same error forever.
      if (msg === "stdin closed") {
        log.info("stdin closed, exiting")
        break
      }
      log.error(`stt failed: ${String(err)}`)
      continue
    }

    if (!utterance) {
      // Most often this means whisper transcribed silence to "" — the user
      // pressed Enter twice without saying anything, or said something the
      // model couldn't pick up. Tell them so they're not left wondering.
      process.stderr.write(
        "(empty transcript — silence, mic permission, or too quiet; try again)\n",
      )
      continue
    }

    process.stderr.write(`\nyou: ${utterance}\n\nassistant: `)

    let assistantWroteAnything = false
    try {
      await session.ask(utterance, (chunk) => {
        process.stdout.write(chunk.delta)
        tts.enqueueText(chunk.delta)
        assistantWroteAnything = true
      })
    } catch (err) {
      log.error(`opencode error: ${String(err)}`)
      tts.interrupt()
      continue
    }

    if (!assistantWroteAnything) {
      process.stderr.write("(no response)\n")
    } else {
      process.stdout.write("\n")
    }

    await tts.flush()
  }

  await shutdown(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
