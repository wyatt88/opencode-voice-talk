/**
 * Thin wrapper over `@opencode-ai/sdk`. Connects to a running `opencode serve`,
 * creates (or reuses) a session, sends a prompt asynchronously, and exposes
 * an async generator that yields each new chunk of assistant text as it
 * streams in. Closes the chunk stream on `session.idle`.
 */

import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk"

import type { Logger } from "./logger.js"

export interface AssistantChunk {
  /** ID of the part this chunk belongs to. */
  partID: string
  /** Newly-arrived text since the previous chunk for this part. */
  delta: string
  /** Full accumulated text for this part so far. */
  text: string
}

export interface AskOptions {
  /** Override model for this turn. Format: { providerID, modelID }. */
  model?: { providerID: string; modelID: string }
  /** Override agent for this turn. */
  agent?: string
}

export interface OpencodeSession {
  /** Current underlying opencode session id. May change after `recreate()`. */
  readonly id: string
  /** Send a user message and stream the assistant text reply.
   *  Resolves when the session goes idle. */
  ask(
    text: string,
    onChunk: (chunk: AssistantChunk) => void,
    options?: AskOptions,
  ): Promise<string>
  /** Abort the currently running assistant turn, if any. */
  abort(): Promise<void>
  /** Replace the underlying session with a freshly-created one and return
   *  its id. Drops any in-flight turn cleanly first. The SSE subscription
   *  is *not* torn down — it's server-wide and continues to feed events
   *  for the new session. */
  recreate(title?: string): Promise<string>
  /** Tear down the event subscription. */
  close(): Promise<void>
}

export async function connectOpencode(
  serverUrl: string,
  log: Logger,
  auth?: { username: string; password: string },
): Promise<{ client: OpencodeClient; close: () => Promise<void> }> {
  // Inject HTTP basic auth via the SDK's `headers` option rather than via a
  // custom `fetch`. The SDK's SSE client (event subscription) does NOT route
  // through the custom fetch — it calls the global `fetch` directly — but it
  // *does* honour the configured headers. Passing the header here is the
  // only way to make event.subscribe() authenticate against a serve that has
  // OPENCODE_SERVER_PASSWORD set (which is the default when the opencode
  // desktop app spawns serve as a child).
  const headers: Record<string, string> = {}
  if (auth) {
    const token = Buffer.from(`${auth.username}:${auth.password}`).toString("base64")
    headers["Authorization"] = `Basic ${token}`
  }
  const client = createOpencodeClient({ baseUrl: serverUrl, headers })

  // The SDK doesn't expose /global/health, so probe with a cheap call. The
  // probe distinguishes three failure modes:
  //   - fetch throws        -> server unreachable / wrong URL
  //   - { error } returned  -> reached the server but it rejected (often 401
  //                            because `opencode serve` requires basic auth)
  //   - ok                  -> good
  try {
    const probe = await client.path.get()
    if (probe.error || (probe.response && !probe.response.ok)) {
      const status = probe.response?.status
      if (status === 401) {
        throw new Error(
          `opencode server at ${serverUrl} requires authentication.\n` +
            `  set OPENCODE_SERVER_PASSWORD (and optionally OPENCODE_SERVER_USERNAME, default "opencode")\n` +
            `  to match the server's OPENCODE_SERVER_PASSWORD.`,
        )
      }
      throw new Error(
        `opencode server at ${serverUrl} returned ${status ?? "an error"}: ${JSON.stringify(probe.error)}`,
      )
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("opencode server")) throw err
    throw new Error(
      `cannot reach opencode server at ${serverUrl} — is \`opencode serve\` running?\n  cause: ${String(err)}`,
    )
  }
  log.info(`connected to opencode at ${serverUrl}`)

  return {
    client,
    close: async () => {
      // The HTTP client has nothing to clean up itself; the session-level
      // close is what tears down the SSE stream.
    },
  }
}

export async function openSession(
  client: OpencodeClient,
  opts: { sessionId?: string; title: string },
  log: Logger,
): Promise<OpencodeSession> {
  let sessionId = opts.sessionId
  if (sessionId) {
    const existing = await client.session.get({ path: { id: sessionId } })
    if (existing.error) {
      throw new Error(`session ${sessionId} not found: ${JSON.stringify(existing.error)}`)
    }
    log.info(`reusing session ${sessionId}`)
  } else {
    const created = await client.session.create({ body: { title: opts.title } })
    if (created.error || !created.data) {
      throw new Error(`failed to create session: ${JSON.stringify(created.error)}`)
    }
    sessionId = created.data.id
    log.info(`created session ${sessionId}`)
  }

  // One long-lived SSE subscription drives every assistant turn.
  const sub = await client.event.subscribe()
  let closed = false

  // Per-part accumulator so we can compute deltas robustly even when the
  // server doesn't fill in event.properties.delta.
  const partText = new Map<string, string>()

  // Listeners for the *currently active* turn. Each call to ask() registers a
  // pair and the SSE loop dispatches to whichever pair is active.
  type Turn = {
    onChunk: (c: AssistantChunk) => void
    resolve: (full: string) => void
    reject: (err: Error) => void
    /** Concatenation of every text part for this turn, in arrival order. */
    fullText: string
    /** Set of partIDs known to belong to this turn. */
    partIDs: Set<string>
  }
  let active: Turn | null = null
  // Helper that reads `active` while preserving its declared union type.
  // TS's control-flow analysis narrows the closed-over `let` to `null`
  // because it only ever sees the initialiser; the wrapper opts out of that.
  const getActive = (): Turn | null => active

  // Drive the SSE loop in the background. Errors here are fatal for the
  // session — we surface them to whichever turn is active.
  //
  // Event-type note: opencode emits `message.part.delta` (with
  // { sessionID, messageID, partID, field, delta }) for streaming text. The
  // generated SDK types only model `message.part.updated`, which we keep
  // around as a fallback in case a future server version restores it. We
  // therefore look at `event.type` as a string and pull fields off
  // `event.properties` with our own narrow typing.
  ;(async () => {
    try {
      // Cast once: we treat the stream as raw events because we need to
      // handle event types that the SDK's static union doesn't cover.
      const stream = sub.stream as AsyncIterable<{
        type: string
        properties: Record<string, unknown>
      }>
      for await (const event of stream) {
        if (closed) break
        const props = event.properties

        if (event.type === "message.part.delta") {
          // Streaming text chunk. Shape: { sessionID, messageID, partID,
          // field: "text" | ..., delta: string }
          if (props.sessionID !== sessionId) continue
          if (props.field !== "text") continue
          const partID = String(props.partID ?? "")
          const delta = typeof props.delta === "string" ? props.delta : ""
          if (!partID || !delta) continue

          const turn = getActive()
          if (!turn) continue

          const prev = partText.get(partID) ?? ""
          const full = prev + delta
          partText.set(partID, full)
          turn.partIDs.add(partID)
          turn.fullText += delta
          turn.onChunk({ partID, delta, text: full })
        } else if (event.type === "message.part.updated") {
          // Older / future event shape: full part object on each update.
          const part = props.part as
            | {
                id: string
                sessionID: string
                type: string
                text?: string
              }
            | undefined
          if (!part || part.sessionID !== sessionId) continue
          if (part.type !== "text") continue
          const turn = getActive()
          if (!turn) continue

          const prev = partText.get(part.id) ?? ""
          const full = part.text ?? ""
          const deltaProp = props.delta
          const delta =
            typeof deltaProp === "string"
              ? deltaProp
              : full.startsWith(prev)
                ? full.slice(prev.length)
                : full
          partText.set(part.id, full)
          turn.partIDs.add(part.id)
          if (delta.length > 0) {
            turn.fullText += delta
            turn.onChunk({ partID: part.id, delta, text: full })
          }
        } else if (event.type === "session.idle") {
          if (props.sessionID !== sessionId) continue
          const turn = getActive()
          if (turn) {
            active = null
            turn.resolve(turn.fullText)
          }
        } else if (event.type === "session.error") {
          if (props.sessionID !== sessionId) continue
          const turn = getActive()
          if (!turn) continue
          active = null

          // MessageAbortedError is what opencode emits when *we* called
          // session.abort() — that's an expected control flow (e.g. the user
          // sent a new message before the previous one finished). Treat it
          // as a clean end-of-turn instead of a hard failure.
          const errInfo = props.error as { name?: unknown } | undefined
          if (errInfo && errInfo.name === "MessageAbortedError") {
            log.debug("turn aborted (expected)")
            turn.resolve(turn.fullText)
          } else {
            turn.reject(new Error(`session error: ${JSON.stringify(props.error)}`))
          }
        }
      }
    } catch (err) {
      log.error("event stream error", err)
      const turn = getActive()
      if (turn) {
        active = null
        turn.reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
  })()

  return {
    get id() {
      return sessionId!
    },
    async ask(text, onChunk, options) {
      if (active) {
        throw new Error("a turn is already in flight; call abort() first")
      }
      const turnPromise = new Promise<string>((resolve, reject) => {
        active = {
          onChunk,
          resolve,
          reject,
          fullText: "",
          partIDs: new Set(),
        }
      })
      // Fire and forget — we wait on session.idle, not on this HTTP call.
      const res = await client.session.promptAsync({
        path: { id: sessionId! },
        body: {
          parts: [{ type: "text", text }],
          ...(options?.model ? { model: options.model } : {}),
          ...(options?.agent ? { agent: options.agent } : {}),
        },
      })
      if (res.error) {
        const turn = getActive()
        if (turn) {
          active = null
          turn.reject(new Error(`promptAsync failed: ${JSON.stringify(res.error)}`))
        }
      }
      return turnPromise
    },
    async abort() {
      if (!sessionId) return
      await client.session.abort({ path: { id: sessionId } })
      const turn = getActive()
      if (turn) {
        active = null
        turn.resolve(turn.fullText)
      }
    },
    async recreate(title?: string): Promise<string> {
      // First, end any in-flight turn cleanly. We resolve (not reject) the
      // current turn so the caller observes a normal end-of-stream rather
      // than a spurious error when starting a new session.
      const turn = getActive()
      if (turn) {
        active = null
        // Fire abort against the *old* session id; ignore errors, the new
        // session is what matters now.
        await client.session.abort({ path: { id: sessionId! } }).catch(() => {})
        turn.resolve(turn.fullText)
      }

      // Forget per-part text accumulators — partIDs from the old session
      // would otherwise pollute deltas in the new one (in the unlikely event
      // of an id collision, but also just hygiene).
      partText.clear()

      const created = await client.session.create({
        body: { title: title ?? "voice-talk" },
      })
      if (created.error || !created.data) {
        throw new Error(`failed to create session: ${JSON.stringify(created.error)}`)
      }
      sessionId = created.data.id
      log.info(`recreated session ${sessionId}`)
      return sessionId
    },
    async close() {
      closed = true
      // The SDK's SSE stream is an AsyncGenerator; closing it is best-effort —
      // we set the flag and the for-await loop will exit on its next event.
    },
  }
}
