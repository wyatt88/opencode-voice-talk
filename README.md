# voice-talk

[![typecheck](https://github.com/wyatt88/opencode-voice-talk/actions/workflows/typecheck.yml/badge.svg)](https://github.com/wyatt88/opencode-voice-talk/actions/workflows/typecheck.yml)
[![release](https://github.com/wyatt88/opencode-voice-talk/actions/workflows/release.yml/badge.svg)](https://github.com/wyatt88/opencode-voice-talk/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Voice frontends for [opencode](https://opencode.ai). Three flavours:

- **macOS App** (`Voice Talk.app`) — double-click, microphone orb shows up.
  Bundles the web UI + a Node bridge in an Electron shell. Spawns
  `opencode serve` itself, so all you need on the system is the `opencode`
  CLI installed somewhere on PATH (plus `whisper-cli` for STT).
- **Web** — same UI, runs in Chrome / Electron by pointing at a separately-
  running `npm run web`. Useful for development.
- **CLI** — push-to-talk in the terminal.

All three connect to a running `opencode serve` over its HTTP API.

Speech-to-text uses [whisper.cpp](https://github.com/ggerganov/whisper.cpp)
running locally — never leaves your machine. Text-to-speech can use the
browser's `speechSynthesis` (default-quality) or macOS's `say` with any
installed Premium voice (much better quality), selectable from the settings
panel.

Inspired by [dcartertwo/opencode-talk](https://github.com/dcartertwo/opencode-talk).

## Download

The fastest way to try it: grab a pre-built `.dmg` from the
**[Releases page](https://github.com/wyatt88/opencode-voice-talk/releases/latest)**.

- `Voice Talk-X.Y.Z-arm64.dmg` — Apple Silicon Macs (M1/M2/M3/M4)
- `Voice Talk-X.Y.Z.dmg` — Intel Macs

Builds are unsigned to keep them free, so the first launch needs
**right-click → Open → Open** to convince Gatekeeper. After that it just
runs.

If you'd rather build it yourself, see the [Install](#install) section
below.

## What it does

### Web mode

```
loop:
  click the orb once       → starts continuous listening
  speak                    → VAD detects speech, RMS drives the orb's pulse
  pause for ~1 second      → utterance bundled and POSTed to /api/transcribe
  whisper.cpp transcribes  → text shows as a "you:" bubble
  opencode reply streams   → text appears in a bubble + sentence-by-sentence TTS
  TTS finishes             → automatically resumes listening for next utterance
  click orb again          → interrupt + go back to listening
```

### CLI mode

```
loop:
  press Enter to start recording
  speak
  press Enter to stop
  → whisper.cpp transcribes
  → text is sent to opencode session
  → assistant reply streams back; each sentence is spoken via `say`
```

Or, with `VOICE_TALK_STT=manual`, just type instead of recording — useful when you don't have a mic, want to test, or want to use macOS Dictation (invoke it with the system shortcut, type/dictate into the terminal, press Enter).

## Requirements

| Required for | Tool | How to get it |
| --- | --- | --- |
| Always | Node.js 20+ | `brew install node` |
| Always | a running `opencode serve` | `opencode serve` (the desktop app and the macOS App below spawn one automatically) |
| Web / macOS App STT | `whisper-cli` from whisper.cpp | `brew install whisper-cpp` |
| Web / macOS App STT | a ggml model | `mkdir -p ~/.cache/whisper.cpp && curl -L -o ~/.cache/whisper.cpp/ggml-base.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin` |
| CLI `stt=whisper` (push-to-talk) | `sox` | `brew install sox` |
| TTS (any flavour) | `say` (system) or browser `speechSynthesis` | ships with macOS / built into the browser |

`stt=manual` (CLI fallback) only needs Node.

## Install

```sh
git clone <this-repo>
cd voice-talk
npm install
```

There's no compile step — the entry point runs through `tsx`.

## Run

### macOS App (recommended)

Easiest path is to grab a `.dmg` from the
[Releases](https://github.com/wyatt88/opencode-voice-talk/releases/latest)
page and drag the app into `/Applications`. If you'd rather build from
source:

```sh
npm install
npm run app:install   # builds + installs to /Applications + launches
```

Or pick the build step apart:

| Command | What it does |
| --- | --- |
| `npm run app` | Run the unbuilt app via `electron .` (dev iteration). |
| `npm run app:build` | Build `release/mac-arm64/Voice Talk.app` (no DMG). |
| `npm run app:dist` | Build full `.dmg` + `.zip` for arm64 + x64 (this is what CI runs on tag). |
| `npm run app:install` | `app:build` + copy to `/Applications` + clear quarantine + launch. |

Built apps are unsigned, so the very first launch needs **right-click →
Open → Open** to dismiss Gatekeeper.

### Web

In one terminal, make sure opencode's server is up:

```sh
opencode serve --port 4096
```

If you're already running the opencode desktop app, it has spawned a server for you on a random port. Check the env var it injected:

```sh
echo $OPENCODE_SERVER_PASSWORD   # set when the desktop app spawned serve
```

### Web (recommended)

```sh
OPENCODE_SERVER_PASSWORD="$OPENCODE_SERVER_PASSWORD" npm run web
```

Then open <http://127.0.0.1:5173> in **Chrome or Edge**. Click the microphone
orb, allow microphone permission when prompted, and start talking.

UI states:

- **🎙️ idle (grey)** — not listening. Click to start.
- **👂 listening (sky blue, breathing)** — recognising speech in real time;
  you'll see your interim transcript below the orb.
- **💭 thinking (yellow, spinning)** — utterance sent, waiting on opencode.
- **🗣️ speaking (green, pulsing)** — streaming reply + TTS playback. Click
  the orb to interrupt and resume listening immediately.

### CLI

```sh
npm start
```

Or with explicit settings:

```sh
OPENCODE_SERVER_URL=http://127.0.0.1:4096 \
OPENCODE_SERVER_PASSWORD="$OPENCODE_SERVER_PASSWORD" \
VOICE_TALK_STT=whisper \
VOICE_TALK_TTS=macos \
WHISPER_MODEL=$HOME/.cache/whisper.cpp/ggml-base.bin \
npm start
```

You should see something like:

```
[info] stt=whisper tts=macos server=http://127.0.0.1:4096
[info] connected to opencode at http://127.0.0.1:4096
[info] created session ses_...

ready. session=ses_...
  stt=whisper (Enter to start/stop; 120s safety stop)
  tts=macos
  Ctrl-C interrupts; double Ctrl-C exits.

press Enter to start recording...
```

### Quick test without a mic

```sh
VOICE_TALK_STT=manual VOICE_TALK_TTS=off npm start
```

Type messages, press Enter, get text-only replies.

## Configuration

Everything is via env vars. Defaults in parentheses.

### Connection (both modes)

| Var | Description |
| --- | --- |
| `OPENCODE_SERVER_URL` | (`http://127.0.0.1:4096`) where opencode serve is listening |
| `OPENCODE_SERVER_USERNAME` | (`opencode`) basic-auth username |
| `OPENCODE_SERVER_PASSWORD` | basic-auth password. **Required** when serve was started with `OPENCODE_SERVER_PASSWORD` set — including the auto-spawned server from the opencode desktop app. |
| `VOICE_TALK_SESSION_ID` | reuse an existing session id instead of creating one |
| `VOICE_TALK_SESSION_TITLE` | (`voice-talk`) title for new sessions |

### Web mode

| Var | Description |
| --- | --- |
| `VOICE_TALK_WEB_HOST` | (`127.0.0.1`) bind address |
| `VOICE_TALK_WEB_PORT` | (`5173`) port |

### STT

| Var | Description |
| --- | --- |
| `VOICE_TALK_STT` | `whisper` \| `manual` \| `macos-dictation` (default `whisper`). `macos-dictation` is currently identical to `manual` — you trigger system Dictation yourself and type/dictate into the terminal. |
| `WHISPER_BIN` | (`whisper-cli`) path to the whisper.cpp binary |
| `WHISPER_MODEL` | (`~/.cache/whisper.cpp/ggml-base.bin`) path to a ggml model file |
| `WHISPER_LANG` | (`auto`) e.g. `en`, `zh`, `auto` |
| `SOX_BIN` | (`sox`) path to `sox` |
| `VOICE_TALK_SAMPLE_RATE` | (`16000`) recording sample rate. whisper.cpp expects 16k. |
| `VOICE_TALK_MAX_RECORD_SECONDS` | (`120`) hard stop on a single recording |

### TTS

| Var | Description |
| --- | --- |
| `VOICE_TALK_TTS` | `macos` \| `off` (default `macos`) |
| `SAY_BIN` | (`/usr/bin/say`) path to `say` |
| `SAY_VOICE` | (unset) e.g. `Samantha`, `Tingting`. Leave blank for the system default. List voices with `say -v ?`. |
| `SAY_RATE` | (`0` = default) words per minute. e.g. `220` for fast. |

### Misc

| Var | Description |
| --- | --- |
| `VOICE_TALK_DEBUG` | (`0`) set to `1` for debug logging |

## Hotkeys

While the CLI is running:

- `Enter` — start / stop recording (whisper STT mode); submit a typed line (manual mode)
- `Ctrl-C` — interrupt the current TTS playback and abort the running assistant turn
- `Ctrl-C` twice within ~1.5s — exit

## Architecture

```
                  ┌──────────────────┐
                  │  voice-talk CLI  │
                  └────────┬─────────┘
                           │
           ┌───────────────┼────────────────┐
           ▼               ▼                ▼
      ┌──────────┐   ┌──────────┐   ┌────────────────┐
      │   STT    │   │   TTS    │   │ OpenCode SDK   │
      │ (sox +   │   │ (macOS   │   │ (HTTP +        │
      │  whisper │   │  say)    │   │  SSE events)   │
      │  .cpp)   │   │          │   │                │
      └──────────┘   └──────────┘   └───────┬────────┘
                                            │
                                            ▼
                                  ┌────────────────────┐
                                  │  opencode serve    │
                                  └────────────────────┘
```

- Recording uses `sox` to write a 16 kHz mono WAV. Press Enter again to stop; sox is killed and the WAV is finalised.
- Transcription invokes `whisper-cli -m <model> -f clip.wav -nt -otxt -of <prefix>` and reads the `.txt` it writes (parsing stdout is fragile because of timestamps and ANSI colour).
- The opencode session uses a long-lived `client.event.subscribe()` SSE stream and `client.session.promptAsync()` to send prompts. Streamed text comes from `message.part.delta` events (`{ sessionID, messageID, partID, field: "text", delta }`); the assistant turn is "done" when `session.idle` arrives for the same `sessionID`.
- TTS splits the streaming text at sentence boundaries (`.!?。!?;;\n`) and feeds each completed sentence to `say`, so playback starts after the first sentence rather than after the whole reply lands.

## Known issues / not done

- **macOS only.** TTS depends on `say`, recording defaults assume `sox`. Linux would need a different tts (`espeak-ng`, etc.) and `arecord`.
- **No VAD.** You explicitly asked for push-to-talk; auto-cutoff on silence isn't here.
- **No barge-in.** You can hit Ctrl-C to interrupt, but you can't talk over the assistant to cut it off.
- **System Dictation can't be auto-triggered.** `macos-dictation` is only useful if you already use the OS shortcut to start Dictation.
- **Whisper-cli error messages are passed through verbatim** — first-time setup mistakes (missing model, wrong path, etc.) will show whisper.cpp's own error.

## Releasing

This is what I run when cutting a new version (other contributors don't
need to know any of this; just put up a PR).

```sh
# 1. Bump the version in package.json (manual edit, or `npm version 0.2.0`).
# 2. Tag and push.
git tag v0.2.0
git push origin v0.2.0
```

The [release workflow](.github/workflows/release.yml) builds `.dmg` + `.zip`
for arm64 and x64 on macOS CI, then attaches them to a GitHub Release with
auto-generated changelog notes. ~6 minutes end-to-end. After it finishes,
the [Releases page](https://github.com/wyatt88/opencode-voice-talk/releases)
has the downloadable artifacts.

If a release flakes (e.g. macOS runner queue full), re-run it via the
GitHub Actions UI — the workflow accepts `workflow_dispatch` with an
optional `tag` input.

## Files

```
src/
  config.ts            env-driven config
  logger.ts            tiny stderr logger
  line-reader.ts       single shared stdin readline (with abort + buffering)
  stt.ts               whisper / manual STT engines (CLI)
  tts.ts               macOS `say` queue with sentence streaming (CLI)
  opencode-client.ts   thin SDK wrapper: connect, openSession, ask(), abort()
  index.ts             CLI main loop
  web.ts               web bridge: HTTP /api/ask + SSE /api/events + static files
public/
  index.html           web UI
  styles.css           orb animations + bubble styles
  app.js               browser logic: SpeechRecognition + speechSynthesis + SSE
electron/
  main.cjs             Electron main process: spawns opencode serve + web bridge
  icon.svg / icon.png  app icon (electron-builder produces .icns from these)
bin/
  voice-talk.mjs       node shim that runs src/index.ts via tsx
dist/                  generated by `npm run build`; consumed by the .app
release/               generated by `npm run app:build` / `npm run app:dist`
```

## License

MIT (or whatever you'd like — this is a starter).
