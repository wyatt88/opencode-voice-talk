/**
 * Text-to-speech queue around macOS `say`.
 *
 * Streaming text chunks land in `enqueueText`. We split the running buffer
 * at sentence boundaries (Chinese and English punctuation) and push completed
 * sentences onto a queue. A worker consumes the queue one sentence at a time
 * by spawning `say`, so playback starts as soon as the first sentence is
 * ready instead of waiting for the whole assistant turn.
 *
 * `flush()` forces any trailing partial sentence to be spoken (caller signals
 * "no more text coming"). `interrupt()` kills the current `say` process and
 * drops everything in the queue; the next utterance starts clean.
 */

import { spawn, type ChildProcess } from "node:child_process"

import type { Config } from "./config.js"
import type { Logger } from "./logger.js"

export interface Tts {
  /** Append more text. Sentences may or may not be spoken immediately. */
  enqueueText(chunk: string): void
  /** Flush any trailing buffer as a final sentence. */
  flush(): Promise<void>
  /** Kill the active say process and drop the queue. */
  interrupt(): void
  /** Wait until the queue is fully drained. */
  drained(): Promise<void>
  close(): Promise<void>
}

/** Punctuation that we treat as a sentence boundary. */
const SENTENCE_BOUNDARY = /[.!?。!?;;\n]/

export function createTts(cfg: Config, log: Logger): Tts {
  if (cfg.tts === "off") return new NullTts()
  return new MacSayTts(cfg, log)
}

class NullTts implements Tts {
  enqueueText(): void {}
  async flush(): Promise<void> {}
  interrupt(): void {}
  async drained(): Promise<void> {}
  async close(): Promise<void> {}
}

class MacSayTts implements Tts {
  private buffer = ""
  private queue: string[] = []
  private current: ChildProcess | null = null
  /** Resolves once the queue and the active utterance are both empty. */
  private idleWaiters: Array<() => void> = []
  private workerRunning = false

  constructor(
    private cfg: Config,
    private log: Logger,
  ) {}

  enqueueText(chunk: string): void {
    if (!chunk) return
    this.buffer += chunk

    // Repeatedly carve completed sentences off the front of the buffer.
    // We keep the matched punctuation as part of the spoken sentence so
    // `say` produces natural intonation.
    while (true) {
      const m = SENTENCE_BOUNDARY.exec(this.buffer)
      if (!m) break
      const end = m.index + m[0].length
      const sentence = this.buffer.slice(0, end).trim()
      this.buffer = this.buffer.slice(end)
      if (sentence) this.queue.push(sentence)
    }

    this.kickWorker()
  }

  async flush(): Promise<void> {
    const tail = this.buffer.trim()
    this.buffer = ""
    if (tail) this.queue.push(tail)
    this.kickWorker()
    await this.drained()
  }

  interrupt(): void {
    this.queue.length = 0
    this.buffer = ""
    if (this.current) {
      try {
        this.current.kill("SIGTERM")
      } catch (err) {
        this.log.debug("interrupt: kill failed", err)
      }
    }
  }

  drained(): Promise<void> {
    if (!this.workerRunning && this.queue.length === 0 && !this.current) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve))
  }

  async close(): Promise<void> {
    this.interrupt()
    await this.drained()
  }

  private kickWorker(): void {
    if (this.workerRunning) return
    this.workerRunning = true
    void this.runWorker()
  }

  private async runWorker(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const sentence = this.queue.shift()!
        await this.speakOne(sentence)
      }
    } finally {
      this.workerRunning = false
      // If `interrupt()` cleared the queue mid-sentence, current may still
      // be set — speakOne's `exit` handler will null it out, then a fresh
      // kickWorker (or the empty-queue check above) drains the waiters.
      if (this.queue.length === 0 && !this.current) {
        for (const w of this.idleWaiters.splice(0)) w()
      }
    }
  }

  private speakOne(sentence: string): Promise<void> {
    return new Promise((resolve) => {
      const args: string[] = []
      if (this.cfg.sayVoice) args.push("-v", this.cfg.sayVoice)
      if (this.cfg.sayRate > 0) args.push("-r", String(this.cfg.sayRate))
      args.push(sentence)

      this.log.debug(`say: ${sentence.slice(0, 60)}${sentence.length > 60 ? "..." : ""}`)
      const child = spawn(this.cfg.sayBin, args, { stdio: "ignore" })
      this.current = child
      child.on("exit", () => {
        if (this.current === child) this.current = null
        resolve()
      })
      child.on("error", (err) => {
        this.log.warn(`say spawn error: ${String(err)}`)
        if (this.current === child) this.current = null
        resolve()
      })
    })
  }
}
