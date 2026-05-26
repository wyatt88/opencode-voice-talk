# Contributing to voice-talk

Thanks for taking a look. This document covers how to set up a dev
environment, what each piece does, and the conventions I follow when
making changes.

## Setup

```sh
git clone https://github.com/wyatt88/opencode-voice-talk.git
cd opencode-voice-talk
npm install
```

You also need:

- **`opencode` CLI** somewhere on `PATH` (`brew install opencode`).
- For STT: **`whisper-cli`** + a ggml model.
  ```sh
  brew install whisper-cpp
  mkdir -p ~/.cache/whisper.cpp
  curl -L -o ~/.cache/whisper.cpp/ggml-base.bin \
    https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin
  ```
- For CLI push-to-talk only: `brew install sox`.

## How to run each flavour

In one terminal, make sure an `opencode serve` is reachable. Either:

- **You let the desktop app or `Voice Talk.app` spawn one** (they generate
  a random port + password into the child env and detect each other), or
- **You run it yourself**: `OPENCODE_SERVER_PASSWORD=secret opencode serve --port 4096`,
  then export the same `OPENCODE_SERVER_PASSWORD` when running the bridge.

Then:

| Flavour | Command | What it does |
| --- | --- | --- |
| Web (dev loop) | `npm run web` | Starts the Node bridge at `http://127.0.0.1:5173`; open it in Chrome. |
| Electron App (dev) | `npm run app` | Same, but inside the Electron shell; doesn't require an outside `opencode serve` because main.cjs spawns one. |
| Electron App (release) | `npm run app:build` | Produces `release/mac-arm64/Voice Talk.app` (unsigned). |
| CLI | `npm start` | Push-to-talk in the terminal. |
| Type-check | `npm run typecheck` | `tsc --noEmit` over the whole repo. |
| Build TS to JS | `npm run build` | Emits to `dist/`. The packaged app needs this; web/CLI dev runs through tsx. |

## Architecture

```
                          ┌──────────────────────┐
                          │  Voice Talk.app       │
                          │  electron/main.cjs    │
                          │   ↓ spawns            │
                          │  opencode serve  ──┐  │
                          │  dist/web.js (Node)│  │ <─ also runnable as
                          └────────┬───────────┴──┘     `npm run web`
                                   │ HTTP
                                   ▼
                          ┌──────────────────────┐
                          │  public/  (browser)   │
                          │  app.js + index.html  │
                          └──────────────────────┘
```

Source layout:

```
src/                   Shared TypeScript
  config.ts            Env-driven config used by CLI + web.ts
  logger.ts            Tiny stderr logger
  line-reader.ts       Shared stdin readline (CLI only)
  stt.ts               whisper / manual STT (CLI only)
  tts.ts               macOS `say` queue (CLI only)
  opencode-client.ts   SDK wrapper: connect, openSession, ask(), abort(), recreate()
  index.ts             CLI entry
  web.ts               Web bridge (HTTP+SSE+static files); compiled to dist/web.js
public/                Browser frontend (no bundler — static files served by web.ts)
  index.html           Tailwind via CDN, <select>s, the orb DOM
  styles.css           Orb animations + bubble styles
  app.js               VadRecorder, sentence-streaming TTS, SSE listener,
                       settings panel, /api/* fetch calls
electron/
  main.cjs             Electron main process: finds opencode + whisper, spawns
                       both children, opens BrowserWindow.
  icon.svg / icon.png  App icon (electron-builder generates .icns)
bin/
  voice-talk.mjs       Node shim that runs src/index.ts via tsx
```

### Key invariants

- **Voice Talk frontend never talks to opencode directly.** Everything goes
  through the bridge in `src/web.ts`. Two reasons: (1) `opencode serve`
  expects HTTP basic auth and we don't want to ship the password to the
  browser, (2) the SDK's SSE event types drift from the served events
  (e.g. real opencode emits `message.part.delta`, the SDK type is
  `message.part.updated`), and we paper over that in one place.
- **Whisper-cli is fed raw 16 kHz PCM wrapped in a WAV header.** The
  browser produces exactly that with the `VadRecorder` class. Don't add
  webm/opus or ffmpeg dependencies.
- **TTS is sentence-queued.** Streaming assistant text is split at
  `[.!?。!?;;\n]` and each sentence is sent independently. This is what
  gives the "starts speaking before the LLM finishes" feel.
- **`MessageAbortedError` is normal.** When we abort a turn (e.g. the user
  speaks while the assistant is still speaking), opencode emits a
  `session.error` event with `name: "MessageAbortedError"`. Treat this as
  a clean turn end (`resolve`), not a failure (`reject`). Otherwise an
  unhandledRejection kills the bridge process.
- **Whisper's hallucinations get filtered.** `cleanWhisperOutput()` in
  `src/web.ts` drops `[BLANK_AUDIO]`, `Thank you for watching!`, etc.
  before they reach the LLM. If you see new ones in practice, add patterns
  there rather than tightening VAD thresholds.

## Conventions

- **TypeScript strict everything.** `noUncheckedIndexedAccess`, `strict`.
  If `tsc --noEmit` is dirty, the change isn't done.
- **Comments explain *why*, not what.** Code shows what; comments are for
  the non-obvious decisions and for surprises (the SDK type mismatch above
  is an example).
- **Errors have actionable messages.** "transcribe failed: spawn ENOTDIR"
  is useless to a user; "whisper-cli not found at /opt/homebrew/bin/whisper-cli
  — install with `brew install whisper-cpp`" is not. Steal language from
  the existing error sites.
- **No new external dependencies casually.** This project deliberately runs
  with very few npm packages; adding one is a real cost (electron-builder
  packaging, asar layout, etc.). Justify it in the PR.
- **No bundler in the browser path.** `public/app.js` is hand-written ES
  modules. Tailwind via CDN. This keeps "open it in Chrome and hit refresh"
  as a real workflow.

## Filing changes

1. Open an issue first if it's a behaviour change or new feature.
   Bug fixes can go straight to PR.
2. Keep PRs focused. One concern per PR.
3. Run `npm run typecheck` and `npm run build` before pushing.
4. If you touched the .app code path, also `npm run app:build` and
   double-click the resulting `Voice Talk.app` to confirm it boots.
5. Update README if user-visible behaviour changed.

## Common gotchas when developing

- **`spawn ENOTDIR` after running `npm run app`.** The packaged app puts
  scripts in `app.asar.unpacked`, not `app.asar`. main.cjs has logic to
  rewrite the path. If you move things around, double-check.
- **App seems alive but the window is blank.** Almost always the web
  bridge crashed before the BrowserWindow finished loading. Run with
  `npm run app` (not `Voice Talk.app`) in dev so you can see stderr.
- **Voice Talk hears its own TTS as your next utterance.** Look at
  `setState()` in `app.js`; the VAD must be suppressed during the
  `speaking` state. That's the only thing standing between us and infinite
  feedback loops.
- **Whisper transcription suddenly takes 10+ seconds.** First call after
  process start loads the model (~2–3s). Subsequent calls should be
  ~0.5s on M-series. If it's slower, check `WHISPER_MODEL` is pointing
  at `ggml-base.bin` (~140MB) and not, say, `ggml-large-v3.bin` (~2.9GB).

## License

By contributing you agree your changes will be released under the same MIT
license as the rest of the project.
