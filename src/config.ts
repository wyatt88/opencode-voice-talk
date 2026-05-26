/**
 * Configuration loaded from env vars / CLI flags.
 * Single source of truth for tunable knobs.
 */

export interface Config {
  /** opencode serve base URL, e.g. http://127.0.0.1:4096 */
  serverUrl: string
  /** Optional HTTP basic auth username (defaults to "opencode"). */
  serverUsername: string
  /** Optional HTTP basic auth password. Set when `opencode serve` requires it. */
  serverPassword?: string
  /** opencode session title to create on first run. */
  sessionTitle: string
  /** Reuse an existing session ID instead of creating one. Optional. */
  sessionId?: string
  /** STT engine. */
  stt: "whisper" | "macos-dictation" | "manual"
  /** TTS engine. */
  tts: "macos" | "off"

  // --- whisper.cpp ---
  /** Path to whisper-cli binary (whisper.cpp). */
  whisperBin: string
  /** Path to ggml model file. */
  whisperModel: string
  /** Whisper transcription language. */
  whisperLang: string

  // --- recording (sox) ---
  /** Path to `sox` binary. */
  soxBin: string
  /** Sample rate, must match whisper.cpp expectations (16000). */
  sampleRate: number
  /** Max recording duration in seconds (safety stop). */
  maxRecordSeconds: number

  // --- macOS say ---
  sayBin: string
  /** Optional voice name passed to `say -v`. */
  sayVoice?: string
  /** Speech rate (words per minute) for `say -r`. 0 means default. */
  sayRate: number

  /** Verbose logging. */
  debug: boolean
}

function envBool(name: string, fallback: boolean): boolean {
  const v = process.env[name]
  if (v === undefined) return fallback
  return v === "1" || v.toLowerCase() === "true"
}

function envInt(name: string, fallback: number): number {
  const v = process.env[name]
  if (v === undefined) return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export function loadConfig(): Config {
  const stt = (process.env.VOICE_TALK_STT ?? "whisper") as Config["stt"]
  if (!["whisper", "macos-dictation", "manual"].includes(stt)) {
    throw new Error(`VOICE_TALK_STT must be whisper|macos-dictation|manual, got ${stt}`)
  }
  const tts = (process.env.VOICE_TALK_TTS ?? "macos") as Config["tts"]
  if (!["macos", "off"].includes(tts)) {
    throw new Error(`VOICE_TALK_TTS must be macos|off, got ${tts}`)
  }

  return {
    serverUrl: process.env.OPENCODE_SERVER_URL ?? "http://127.0.0.1:4096",
    serverUsername: process.env.OPENCODE_SERVER_USERNAME ?? "opencode",
    serverPassword: process.env.OPENCODE_SERVER_PASSWORD,
    sessionTitle: process.env.VOICE_TALK_SESSION_TITLE ?? "voice-talk",
    sessionId: process.env.VOICE_TALK_SESSION_ID,

    stt,
    tts,

    whisperBin: process.env.WHISPER_BIN ?? "whisper-cli",
    whisperModel:
      process.env.WHISPER_MODEL ??
      `${process.env.HOME}/.cache/whisper.cpp/ggml-base.bin`,
    whisperLang: process.env.WHISPER_LANG ?? "auto",

    soxBin: process.env.SOX_BIN ?? "sox",
    sampleRate: envInt("VOICE_TALK_SAMPLE_RATE", 16000),
    maxRecordSeconds: envInt("VOICE_TALK_MAX_RECORD_SECONDS", 120),

    sayBin: process.env.SAY_BIN ?? "/usr/bin/say",
    sayVoice: process.env.SAY_VOICE,
    sayRate: envInt("SAY_RATE", 0),

    debug: envBool("VOICE_TALK_DEBUG", false),
  }
}
