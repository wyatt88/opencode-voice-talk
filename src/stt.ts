/**
 * Speech-to-text engines. Each engine implements `transcribeOnce(lineReader): Promise<string>`,
 * which captures one user utterance and returns the transcript.
 *
 * - `whisper`: prompt the user to press Enter, record from the default mic with
 *   `sox` until they press Enter again (or `maxRecordSeconds` elapses), then
 *   pipe the .wav through the `whisper-cli` binary from whisper.cpp.
 *
 * - `manual`: just read a line from stdin. Useful for testing without a mic,
 *   and as the way to consume macOS Dictation output (the user invokes
 *   Dictation themselves with the system shortcut, types into the terminal,
 *   then hits Enter).
 *
 * `macos-dictation` is currently an alias for `manual` because system
 * Dictation cannot be driven over a pipe from a CLI; the user has to type/
 * dictate into the terminal directly. We keep the name in the config to leave
 * room for a future engine that bridges Dictation results.
 *
 * The CLI owns the single readline instance and passes a LineReader in;
 * engines never create their own readlines (multiple readlines on the same
 * stdin produce duplicate / lost line events).
 */

import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Config } from "./config.js"
import type { Logger } from "./logger.js"

/**
 * Single source of "user pressed Enter" events. The CLI creates one of
 * these and shares it with whoever needs to wait on a line.
 *
 * `nextLine` accepts an AbortSignal so callers can cancel a pending wait —
 * critical for the recording loop, which must abandon its line-wait if sox
 * dies first, otherwise the next user keypress gets eaten.
 */
export interface LineReader {
  nextLine(signal?: AbortSignal): Promise<string>
}

export interface SttEngine {
  /** Capture one utterance and return the transcript (no leading/trailing ws). */
  transcribeOnce(reader: LineReader): Promise<string>
  close(): Promise<void>
}

export function createSttEngine(cfg: Config, log: Logger): SttEngine {
  switch (cfg.stt) {
    case "whisper":
      return new WhisperEngine(cfg, log)
    case "manual":
    case "macos-dictation":
      return new ManualEngine()
  }
}

class ManualEngine implements SttEngine {
  async transcribeOnce(reader: LineReader): Promise<string> {
    return (await reader.nextLine()).trim()
  }
  async close(): Promise<void> {}
}

class WhisperEngine implements SttEngine {
  private workdir: string | null = null

  constructor(
    private cfg: Config,
    private log: Logger,
  ) {}

  private async ensureWorkdir(): Promise<string> {
    if (!this.workdir) {
      this.workdir = await mkdtemp(join(tmpdir(), "voice-talk-"))
    }
    return this.workdir
  }

  async transcribeOnce(reader: LineReader): Promise<string> {
    const dir = await this.ensureWorkdir()
    const wavPath = join(dir, `clip-${Date.now()}.wav`)

    // Wait for the user to press Enter to START recording.
    process.stderr.write("press Enter to start recording... ")
    await reader.nextLine()

    process.stderr.write("recording... press Enter to stop\n")
    const sox = spawn(
      this.cfg.soxBin,
      [
        "-q",
        "-d",
        "-c",
        "1",
        "-r",
        String(this.cfg.sampleRate),
        "-b",
        "16",
        "-e",
        "signed-integer",
        wavPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    )

    let soxStderr = ""
    sox.stderr.on("data", (chunk: Buffer) => {
      soxStderr += chunk.toString()
    })

    // Race three things:
    //   - sox exits on its own (mic permission denied, binary missing, ...)
    //   - the user presses Enter (normal stop)
    //   - max-record-seconds elapses (safety stop)
    //
    // Whichever wins must cancel the other two — leaving a pending nextLine()
    // hanging would swallow the user's next keypress in the outer loop.
    const ac = new AbortController()
    const stopReason = await new Promise<"user" | "exit" | "timeout">((resolve) => {
      let resolved = false
      const finish = (r: "user" | "exit" | "timeout") => {
        if (resolved) return
        resolved = true
        ac.abort()
        clearTimeout(timer)
        resolve(r)
      }

      const timer = setTimeout(() => finish("timeout"), this.cfg.maxRecordSeconds * 1000)

      reader.nextLine(ac.signal).then(
        () => finish("user"),
        (err: unknown) => {
          // AbortError is expected when another branch wins — stay silent.
          if (resolved) return
          this.log.warn(`line reader error during recording: ${String(err)}`)
        },
      )

      sox.on("exit", () => finish("exit"))
    })

    if (stopReason !== "exit") {
      sox.kill("SIGINT")
      await new Promise<void>((resolve) => sox.once("exit", () => resolve()))
    }

    if (sox.exitCode !== null && sox.exitCode !== 0 && stopReason === "exit") {
      throw new Error(
        `sox exited with code ${sox.exitCode}: ${soxStderr.trim() || "(no stderr)"}`,
      )
    }

    if (stopReason === "timeout") {
      this.log.warn(`hit max-record-seconds=${this.cfg.maxRecordSeconds}s safety stop`)
    }

    // Surface obvious "nothing was captured" cases up front so the user
    // knows it's a mic / permission problem, not an opencode problem.
    // A 16kHz mono 16-bit WAV runs at ~32kB per second; <8kB means we got
    // less than ~0.25s of audio, which usually means sox couldn't open the
    // input device (mic permission denied, no default device, ...).
    try {
      const st = await stat(wavPath)
      this.log.debug(`captured ${st.size} bytes of audio`)
      if (st.size < 8000) {
        process.stderr.write(
          `(captured only ${st.size} bytes — check mic permission for your terminal in\n` +
            ` System Settings -> Privacy & Security -> Microphone, then try again)\n`,
        )
      }
    } catch {
      // ignore — runWhisper will produce a clearer error if the file is missing
    }

    process.stderr.write("transcribing...\n")
    const text = await this.runWhisper(wavPath)
    // Log the *raw* whisper output (before trim/filter) so the user can tell
    // the difference between "mic captured nothing", "captured noise that
    // whisper decoded as a hallucination", and "captured speech but our code
    // dropped it". Truncated to keep terminal tidy.
    const preview = text.replace(/\s+/g, " ").trim().slice(0, 120)
    process.stderr.write(`whisper -> "${preview}"\n`)

    rm(wavPath, { force: true }).catch((err) => this.log.debug("rm wav failed", err))

    return text.trim()
  }

  /**
   * Runs whisper-cli on the wav file and returns the transcribed text.
   *
   * We force `-otxt -of <prefix>` so we read the result from a deterministic
   * file path rather than parsing stdout, which whisper-cli decorates with
   * timestamps and ANSI colour by default.
   */
  private async runWhisper(wavPath: string): Promise<string> {
    const outPrefix = `${wavPath}.out`
    const args = [
      "-m",
      this.cfg.whisperModel,
      "-f",
      wavPath,
      "-l",
      this.cfg.whisperLang,
      "-nt",
      "-otxt",
      "-of",
      outPrefix,
    ]
    this.log.debug(`spawning ${this.cfg.whisperBin} ${args.join(" ")}`)
    const child = spawn(this.cfg.whisperBin, args, { stdio: ["ignore", "pipe", "pipe"] })

    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.stdout.on("data", () => {})

    const exitCode: number = await new Promise((resolve, reject) => {
      child.on("error", reject)
      child.on("exit", (code) => resolve(code ?? -1))
    })
    if (exitCode !== 0) {
      throw new Error(
        `whisper-cli exited with code ${exitCode}: ${stderr.trim() || "(no stderr)"}`,
      )
    }

    const txt = await readFile(`${outPrefix}.txt`, "utf8")
    rm(`${outPrefix}.txt`, { force: true }).catch(() => {})
    return txt
  }

  async close(): Promise<void> {
    if (this.workdir) {
      await rm(this.workdir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
