/**
 * Single readline shared by the whole CLI. Engines (STT, main loop, etc.)
 * call `nextLine()` whenever they want to consume one keypress-Enter.
 *
 * AbortSignal support lets a caller withdraw their wait if they no longer
 * need the line — e.g. the recording stop logic that races a sox exit
 * against a user keypress.
 */

import { createInterface, type Interface } from "node:readline"

import type { LineReader } from "./stt.js"

/**
 * Implementation note: we don't use readline's `question()` because it
 * insists on terminal mode, and we want the same interface to work when
 * stdin is a pipe (e.g. for tests).
 *
 * We keep a FIFO of pending waiters AND a FIFO of lines received before any
 * waiter was registered. This buffering matters because the reader is
 * created early (before the network handshake with opencode) but the first
 * `nextLine()` call doesn't happen until the main loop starts — without
 * buffering, anything the user types in that gap would be silently dropped.
 */
export class StdinLineReader implements LineReader {
  private rl: Interface
  private waiters: Array<{
    resolve: (line: string) => void
    reject: (err: Error) => void
    aborted: boolean
  }> = []
  private pending: string[] = []
  private closed = false

  constructor() {
    this.rl = createInterface({ input: process.stdin })
    this.rl.on("line", (line) => this.dispatch(line))
    this.rl.on("close", () => {
      this.closed = true
      for (const w of this.waiters.splice(0)) {
        if (!w.aborted) w.reject(new Error("stdin closed"))
      }
    })
  }

  nextLine(signal?: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      // If a line is already buffered, deliver it synchronously.
      if (this.pending.length > 0) {
        resolve(this.pending.shift()!)
        return
      }
      if (this.closed) {
        reject(new Error("stdin closed"))
        return
      }

      const waiter = { resolve, reject, aborted: false }
      this.waiters.push(waiter)

      if (signal) {
        if (signal.aborted) {
          waiter.aborted = true
          reject(new DOMException("aborted", "AbortError"))
          return
        }
        const onAbort = () => {
          waiter.aborted = true
          reject(new DOMException("aborted", "AbortError"))
          // Don't remove from queue — `dispatch()` skips aborted waiters.
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
    })
  }

  private dispatch(line: string): void {
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!
      if (w.aborted) continue
      w.resolve(line)
      return
    }
    // No live waiter — buffer for the next nextLine() call.
    this.pending.push(line)
  }

  close(): void {
    this.rl.close()
  }
}
