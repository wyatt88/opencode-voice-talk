/**
 * voice-talk web client.
 *
 * Pieces:
 *   - SpeechRecognition (browser STT) in continuous mode. Each `final` result
 *     is sent to /api/ask. While speaking, `interim` shows below the orb.
 *   - speechSynthesis (browser TTS). The /api/events SSE stream pushes
 *     assistant deltas; we accumulate a buffer, slice off completed
 *     sentences at punctuation, and queue them with `speechSynthesis.speak`.
 *   - Web Audio AnalyserNode pulls live RMS from the same MediaStream the
 *     recognizer is using, and we write it to `--vol` on the orb so it
 *     visibly breathes with the user's voice.
 *
 * State machine:
 *   idle       no mic, no listener
 *   listening  recognizer running, waiting for speech
 *   thinking   user finished, waiting for opencode reply to start
 *   speaking   reply is streaming and TTS is talking
 *
 * Transitions are driven by:
 *   - user clicks orb: idle <-> listening
 *   - recognizer fires final result: -> thinking, send /api/ask
 *   - first chunk arrives: thinking -> speaking
 *   - turn-end + tts queue empty: speaking -> listening (continuous mode)
 */

const $ = (id) => document.getElementById(id);

const els = {
  orb: $("orb"),
  orbIcon: $("orb-icon"),
  orbHint: $("orb-hint"),
  status: $("status-text"),
  connDot: $("conn-dot"),
  sessionId: $("session-id"),
  messages: $("messages"),
  emptyHint: $("empty-hint"),
  interim: $("interim"),
  // Settings UI
  modelChip: $("model-chip"),
  settingsBtn: $("settings-btn"),
  settingsClose: $("settings-close"),
  settingsPanel: $("settings-panel"),
  settingsOverlay: $("settings-overlay"),
  settingsSession: $("settings-session"),
  modelSelect: $("model-select"),
  langSelect: $("lang-select"),
  rateInput: $("rate-input"),
  rateValue: $("rate-value"),
  ttsToggle: $("tts-toggle"),
  ttsEngineSelect: $("tts-engine-select"),
  voiceSelect: $("voice-select"),
  newSessionBtn: $("new-session-btn"),
};

// ---------------- persistent settings ----------------

const SETTINGS_KEY = "voice-talk-settings-v1";
const defaultSettings = {
  model: null, // { providerID, modelID, label } — null means "let opencode decide"
  lang: navigator.language && navigator.language.startsWith("zh") ? "zh-CN" : "en-US",
  rate: 1.05,
  ttsEnabled: true,
  // "system" goes through /api/tts (server-side macOS `say`); "browser"
  // uses the renderer's speechSynthesis API. system is preferred because
  // browser-side speechSynthesis in packaged Electron sometimes returns
  // silent/blank utterances and can't reach Apple's higher-quality voices.
  ttsEngine: "system",
  // Voice ID. Format depends on engine:
  //   system  -> a name from `say -v ?`, e.g. "Tingting", "Eddy"
  //   browser -> a SpeechSynthesisVoice.name
  // "" / null means "auto-pick by language".
  ttsVoice: "",
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...defaultSettings };
    const stored = JSON.parse(raw);
    // Merge over defaults so newly-added fields pick up sensible values for
    // users who installed an older build.
    return { ...defaultSettings, ...stored };
  } catch {
    return { ...defaultSettings };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // localStorage can throw in private mode — non-fatal.
  }
}

const settings = loadSettings();

// ---------------- state ----------------

let state = "idle"; // idle | listening | thinking | speaking
let userWantsListening = false; // sticky toggle: user pressed orb
let currentAssistantBubble = null; // <div> we're appending streamed text into

// TTS sentence streaming
let ttsBuffer = "";
const SENTENCE_BOUNDARY = /[.!?。!?;;\n]/;
let ttsActive = false; // a speak() is currently playing
let ttsQueue = [];
let ttsTurnEnded = false; // turn-end arrived; flush remaining buffer when queue drains

// Audio level animation is driven by the VadRecorder's onLevel callback,
// which writes RMS straight into the orb's `--vol` CSS variable. No
// separate analyser plumbing needed.

// SSE
let eventsSource = null;

// ---------------- UI helpers ----------------

function setState(next) {
  state = next;
  els.orb.classList.remove("idle", "listening", "thinking", "speaking");
  els.orb.classList.add(next);

  const map = {
    idle: { icon: "🎙️", hint: "点一下 → 开始持续聆听", status: "待机" },
    listening: { icon: "👂", hint: "在听… 说话停顿即自动发送", status: "聆听中" },
    thinking: { icon: "💭", hint: "opencode 正在思考…", status: "思考中" },
    speaking: { icon: "🗣️", hint: "正在朗读 — 再点圆球可打断", status: "朗读中" },
  };
  const m = map[next];
  els.orbIcon.textContent = m.icon;
  els.orbHint.textContent = m.hint;
  els.status.textContent = m.status;

  // Suppress VAD whenever we're not actively listening for the user. This
  // is what stops the assistant's own TTS from being captured and looped
  // back as the next user utterance.
  if (vad) {
    vad.setSuppressed(next !== "listening");
  }
}

function setConnected(ok) {
  els.connDot.classList.toggle("bg-emerald-400", ok);
  els.connDot.classList.toggle("bg-rose-500", !ok);
  els.connDot.classList.toggle("animate-pulse", !ok);
}

function addUserBubble(text) {
  if (els.emptyHint) els.emptyHint.remove();
  const div = document.createElement("div");
  div.className = "bubble bubble-user";
  div.textContent = text;
  els.messages.appendChild(div);
  scrollToBottom();
}

function startAssistantBubble() {
  if (els.emptyHint) els.emptyHint.remove();
  const div = document.createElement("div");
  div.className = "bubble bubble-assistant streaming";
  div.textContent = "";
  els.messages.appendChild(div);
  currentAssistantBubble = div;
  scrollToBottom();
}

function appendAssistant(delta) {
  if (!currentAssistantBubble) startAssistantBubble();
  currentAssistantBubble.textContent += delta;
  scrollToBottom();
}

function finishAssistantBubble() {
  if (currentAssistantBubble) {
    currentAssistantBubble.classList.remove("streaming");
    currentAssistantBubble = null;
  }
}

function scrollToBottom() {
  els.messages.scrollTo({ top: els.messages.scrollHeight, behavior: "smooth" });
}

/** Wipe the conversation column and bring the empty hint back. Used after
 *  the server confirms a session was recreated. */
function resetConversationUI() {
  els.messages.innerHTML = "";
  const hint = document.createElement("div");
  hint.id = "empty-hint";
  hint.className = "max-w-2xl mx-auto text-center text-zinc-500 text-sm py-12";
  hint.innerHTML =
    "新会话已开始。<br />点下方按钮开始说话,LLM 不会记得之前的对话。";
  els.messages.appendChild(hint);
  els.emptyHint = hint;
  currentAssistantBubble = null;
  els.interim.textContent = "";
}

// ---------------- TTS ----------------

function ttsEnqueueText(chunk) {
  if (!chunk) return;
  ttsBuffer += chunk;
  while (true) {
    const m = SENTENCE_BOUNDARY.exec(ttsBuffer);
    if (!m) break;
    const end = m.index + m[0].length;
    const sentence = ttsBuffer.slice(0, end).trim();
    ttsBuffer = ttsBuffer.slice(end);
    if (sentence) ttsQueue.push(sentence);
  }
  ttsKick();
}

function ttsFlush() {
  const tail = ttsBuffer.trim();
  ttsBuffer = "";
  if (tail) ttsQueue.push(tail);
  ttsTurnEnded = true;
  ttsKick();
}

// Currently-playing HTMLAudioElement when ttsEngine="system". Tracked so
// interrupt() can cancel it cleanly.
let currentSystemAudio = null;
// Token incremented on every interrupt(). The async fetch loop in the
// system path checks the token to bail out if it was kicked off before
// being interrupted.
let ttsToken = 0;

function ttsInterrupt() {
  ttsBuffer = "";
  ttsQueue = [];
  ttsTurnEnded = false;
  ttsToken++;
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  if (currentSystemAudio) {
    try {
      currentSystemAudio.pause();
      currentSystemAudio.src = "";
    } catch {
      // ignore
    }
    currentSystemAudio = null;
  }
  ttsActive = false;
}

function ttsKick() {
  if (ttsActive) return;
  if (ttsQueue.length === 0) {
    if (ttsTurnEnded) {
      ttsTurnEnded = false;
      onSpeakingDone();
    }
    return;
  }
  if (!settings.ttsEnabled) {
    // TTS disabled by user — drop the queue silently. The text bubble still
    // updates; the turn just doesn't speak.
    ttsQueue = [];
    if (ttsTurnEnded) {
      ttsTurnEnded = false;
      onSpeakingDone();
    }
    return;
  }
  const sentence = ttsQueue.shift();
  // Skip vacuous chunks. SpeechSynthesisUtterance("") in Electron sometimes
  // produces a brief "blank" sound, then immediately fires onend, so we
  // never want to hand it an empty string.
  if (!sentence || !sentence.trim() || /^[\s\p{P}\p{S}]+$/u.test(sentence)) {
    ttsKick();
    return;
  }

  ttsActive = true;
  if (state !== "speaking") setState("speaking");

  if (settings.ttsEngine === "system") {
    speakSystem(sentence);
  } else {
    speakBrowser(sentence);
  }
}

/** Browser TTS path: `speechSynthesis.speak()`. Cheap, no network, but in
 *  packaged Electron the audio quality is poor and occasionally silent. */
function speakBrowser(sentence) {
  if (!("speechSynthesis" in window)) {
    // Engine unsupported — pretend we spoke and move on. (Settings UI
    // shouldn't let the user pick this in such a browser, but be safe.)
    ttsActive = false;
    ttsKick();
    return;
  }
  const u = new SpeechSynthesisUtterance(sentence);
  // Voice picking: explicit setting wins, else first voice matching language.
  const voices = speechSynthesis.getVoices();
  let voice = null;
  if (settings.ttsVoice) {
    voice = voices.find((v) => v.name === settings.ttsVoice) || null;
  }
  if (!voice) {
    const targetLang = settings.lang || "zh-CN";
    const langPrefix = targetLang.split("-")[0];
    voice =
      voices.find((v) => v.lang === targetLang) ||
      voices.find((v) => v.lang && v.lang.startsWith(langPrefix)) ||
      null;
  }
  if (voice) u.voice = voice;
  u.rate = settings.rate || 1.0;
  u.onend = () => {
    ttsActive = false;
    ttsKick();
  };
  u.onerror = () => {
    ttsActive = false;
    ttsKick();
  };
  speechSynthesis.speak(u);
}

/** System TTS path: POST to /api/tts, get a WAV back, play with HTMLAudio. */
async function speakSystem(sentence) {
  const myToken = ttsToken;
  let url = null;
  try {
    const body = { text: sentence };
    if (settings.ttsVoice) body.voice = settings.ttsVoice;
    // map the rate slider (~0.6..1.6) onto `say -r` words-per-minute. Apple's
    // default is around 175 wpm; we scale around that.
    if (settings.rate) body.rate = Math.round(175 * settings.rate);

    const res = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (myToken !== ttsToken) return; // interrupted while fetching
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      console.warn("tts http error", res.status, errText);
      ttsActive = false;
      ttsKick();
      return;
    }
    const blob = await res.blob();
    if (myToken !== ttsToken) return;
    url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    currentSystemAudio = audio;
    const cleanup = () => {
      if (url) URL.revokeObjectURL(url);
      url = null;
      if (currentSystemAudio === audio) currentSystemAudio = null;
      ttsActive = false;
      ttsKick();
    };
    audio.addEventListener("ended", cleanup, { once: true });
    audio.addEventListener("error", () => {
      console.warn("tts audio error", audio.error);
      cleanup();
    }, { once: true });
    try {
      await audio.play();
    } catch (err) {
      console.warn("tts play() rejected", err);
      cleanup();
    }
  } catch (err) {
    console.warn("tts fetch failed", err);
    if (url) URL.revokeObjectURL(url);
    ttsActive = false;
    ttsKick();
  }
}

function onSpeakingDone() {
  // Finished reading the assistant's reply. Resume listening if the user
  // still has the microphone toggled on. The state transition handles
  // re-enabling the VAD via setState's suppression policy.
  finishAssistantBubble();
  if (userWantsListening) {
    setState("listening");
  } else {
    setState("idle");
  }
}

// ---------------- Speech recognition (server-side whisper) ----------------
//
// We replaced browser SpeechRecognition with our own pipeline because
// Electron-packaged Chromium ships without a Google Speech API key, so the
// SpeechRecognition object exists but produces no results. Instead:
//
//   1. getUserMedia() -> MediaStream
//   2. AudioContext + AudioWorklet/ScriptProcessor downsamples to 16kHz mono
//      and yields Int16 frames.
//   3. We accumulate frames into an utterance buffer and watch RMS level.
//      A "speech" segment starts when RMS crosses START_THRESHOLD; it ends
//      when RMS stays below END_THRESHOLD for SILENCE_HANG_MS.
//   4. On end-of-utterance we POST the raw PCM bytes to /api/transcribe,
//      get text back, hand it to submit() — same downstream flow as before.
//
// This works identically in regular Chrome and in Electron, because none of
// it relies on Web Speech.

const VAD_CONFIG = {
  // Sample rate we feed whisper. whisper.cpp expects 16kHz; the AudioContext
  // is whatever the OS gives us (usually 44.1k/48k) and we downsample.
  targetSampleRate: 16000,
  // RMS thresholds (0..1). Tuned conservatively — better to swallow a quiet
  // word than to send a tap on the desk.
  startThreshold: 0.025,
  endThreshold: 0.015,
  // After RMS dips below endThreshold, how long of continued quiet means
  // "user finished speaking"?
  silenceHangMs: 900,
  // Drop utterances shorter than this — usually a click or a sigh.
  minUtteranceMs: 350,
  // Ignore everything if total recording > this. Whisper time grows with
  // length, and humans don't monologue at agents.
  maxUtteranceMs: 30000,
  // While not in a "speech" segment, we still keep the last N ms so the very
  // first phoneme isn't clipped.
  preRollMs: 250,
};

let vad = null; // active VadRecorder, or null when not listening
let micStream = null; // MediaStream we own — used by both VAD and the orb meter

class VadRecorder {
  constructor({ stream, onUtterance, onLevel }) {
    this.stream = stream;
    this.onUtterance = onUtterance;
    this.onLevel = onLevel;
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.source = this.ctx.createMediaStreamSource(stream);
    this.processor = this.ctx.createScriptProcessor(4096, 1, 1);
    this.source.connect(this.processor);
    // Connect to a silent destination so the processor actually runs in
    // older Chromium versions; the connect-then-zero-gain trick avoids
    // monitoring our own mic to the speakers.
    const silent = this.ctx.createGain();
    silent.gain.value = 0;
    this.processor.connect(silent);
    silent.connect(this.ctx.destination);

    this.inputRate = this.ctx.sampleRate;
    this.targetRate = VAD_CONFIG.targetSampleRate;
    this.ratio = this.inputRate / this.targetRate;

    // Rolling buffers and state.
    this.preRoll = []; // arrays of Float32 frames (post-downsample)
    this.utterance = []; // collecting during a speech segment
    this.utteranceSamples = 0;
    this.inSpeech = false;
    this.lastSpeechAt = 0;
    this.startedAt = 0;

    this.suppressed = false; // when true, audio is dropped (e.g. AI is speaking)

    this.processor.onaudioprocess = (ev) => this.handleFrame(ev.inputBuffer.getChannelData(0));
  }

  setSuppressed(v) {
    this.suppressed = v;
    if (v) {
      // Drop anything we were collecting — don't transcribe AI's own voice.
      this.utterance = [];
      this.utteranceSamples = 0;
      this.preRoll = [];
      this.inSpeech = false;
    }
  }

  handleFrame(input) {
    // Downsample by simple decimation. Good enough for speech (whisper does
    // its own resampling internally too).
    const outLen = Math.floor(input.length / this.ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) out[i] = input[Math.floor(i * this.ratio)] || 0;

    // RMS
    let sumSq = 0;
    for (let i = 0; i < out.length; i++) sumSq += out[i] * out[i];
    const rms = Math.sqrt(sumSq / out.length || 1);
    if (this.onLevel) this.onLevel(rms);

    if (this.suppressed) return;

    const now = performance.now();
    const samplesPerMs = this.targetRate / 1000;

    if (this.inSpeech) {
      this.utterance.push(out);
      this.utteranceSamples += out.length;

      if (rms > VAD_CONFIG.endThreshold) {
        this.lastSpeechAt = now;
      }
      const totalMs = this.utteranceSamples / samplesPerMs;
      const silentMs = now - this.lastSpeechAt;
      if (silentMs >= VAD_CONFIG.silenceHangMs || totalMs >= VAD_CONFIG.maxUtteranceMs) {
        this.endUtterance();
      }
    } else {
      // Maintain pre-roll buffer.
      this.preRoll.push(out);
      const preRollSamples = this.preRoll.reduce((s, f) => s + f.length, 0);
      const maxPreRollSamples = (VAD_CONFIG.preRollMs * this.targetRate) / 1000;
      while (
        this.preRoll.length > 0 &&
        preRollSamples - (this.preRoll[0]?.length ?? 0) >= maxPreRollSamples
      ) {
        this.preRoll.shift();
      }

      if (rms > VAD_CONFIG.startThreshold) {
        // Speech starting. Snap pre-roll into the utterance buffer.
        this.inSpeech = true;
        this.startedAt = now;
        this.lastSpeechAt = now;
        this.utterance = this.preRoll.slice();
        this.utteranceSamples = this.utterance.reduce((s, f) => s + f.length, 0);
        this.preRoll = [];
      }
    }
  }

  endUtterance() {
    const totalSamples = this.utteranceSamples;
    const frames = this.utterance;
    const totalMs = (totalSamples / this.targetRate) * 1000;
    this.utterance = [];
    this.utteranceSamples = 0;
    this.inSpeech = false;
    this.preRoll = [];

    if (totalMs < VAD_CONFIG.minUtteranceMs) return;

    // Concatenate Float32 frames into a single Int16 PCM buffer.
    const out = new Int16Array(totalSamples);
    let offset = 0;
    for (const f of frames) {
      for (let i = 0; i < f.length; i++) {
        const s = Math.max(-1, Math.min(1, f[i]));
        out[offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
    }
    this.onUtterance(out.buffer);
  }

  async close() {
    try {
      this.processor.disconnect();
      this.source.disconnect();
    } catch {
      // ignore
    }
    try {
      await this.ctx.close();
    } catch {
      // ignore
    }
  }
}

async function ensureMicStream() {
  if (micStream) return micStream;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    return micStream;
  } catch (err) {
    micStream = null;
    throw err;
  }
}

function releaseMicStream() {
  if (!micStream) return;
  for (const t of micStream.getTracks()) t.stop();
  micStream = null;
}

async function startListening() {
  userWantsListening = true;
  try {
    const stream = await ensureMicStream();
    if (!vad) {
      vad = new VadRecorder({
        stream,
        onUtterance: handleUtterance,
        onLevel: (rms) => {
          // Map RMS to the orb's --vol var so it visibly breathes.
          const vol = Math.min(1, rms * 4);
          els.orb.style.setProperty("--vol", vol.toFixed(3));
        },
      });
    }
    vad.setSuppressed(false);
    setState("listening");
  } catch (err) {
    console.warn("getUserMedia failed", err);
    const msg =
      err && err.name === "NotAllowedError"
        ? "麦克风权限被拒。系统设置 → 隐私与安全 → 麦克风,允许 Voice Talk。"
        : `无法获取麦克风: ${String(err && err.message ? err.message : err)}`;
    els.status.textContent = msg;
    els.interim.textContent = `⚠ ${msg}`;
    userWantsListening = false;
    setState("idle");
  }
}

async function stopListening() {
  userWantsListening = false;
  if (vad) {
    await vad.close();
    vad = null;
  }
  releaseMicStream();
  els.interim.textContent = "";
  ttsInterrupt();
  finishAssistantBubble();
  setState("idle");
}

async function handleUtterance(pcmArrayBuffer) {
  // Block re-entry: while we're transcribing or asking, drop further audio
  // (the AI is about to speak anyway, and VAD will be suppressed).
  if (vad) vad.setSuppressed(true);
  els.interim.textContent = "识别中…";
  setState("thinking");

  let text = "";
  try {
    const res = await fetch("/api/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: pcmArrayBuffer,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`HTTP ${res.status}: ${errText}`);
    }
    const data = await res.json();
    text = (data.text || "").trim();
  } catch (err) {
    console.warn("transcribe failed", err);
    els.interim.textContent = `⚠ 识别失败: ${String(err && err.message ? err.message : err)}`;
    if (vad) vad.setSuppressed(false);
    if (userWantsListening) setState("listening");
    else setState("idle");
    return;
  }

  els.interim.textContent = "";

  if (!text) {
    // Whisper sometimes returns empty for very quiet / silent clips. Just
    // resume listening, no need to bother opencode.
    if (vad) vad.setSuppressed(false);
    if (userWantsListening) setState("listening");
    else setState("idle");
    return;
  }

  // Reuse the existing flow: this kicks off /api/ask and updates the UI.
  // VAD stays suppressed until TTS playback finishes, where onSpeakingDone
  // re-enables it for the next utterance.
  await submit(text);
}

// ---------------- Submit ----------------

async function submit(text) {
  // Don't echo our own TTS back into a new prompt.
  if (state === "speaking") {
    ttsInterrupt();
  }
  addUserBubble(text);
  startAssistantBubble();
  setState("thinking");

  try {
    const body = { text };
    if (settings.model) {
      body.model = {
        providerID: settings.model.providerID,
        modelID: settings.model.modelID,
      };
    }
    const res = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.text();
      currentAssistantBubble.textContent = `(发送失败: ${err})`;
      finishAssistantBubble();
      if (userWantsListening) setState("listening");
      else setState("idle");
    }
  } catch (err) {
    currentAssistantBubble.textContent = `(网络错误: ${String(err)})`;
    finishAssistantBubble();
    if (userWantsListening) setState("listening");
    else setState("idle");
  }
}

// ---------------- Server-sent events ----------------

function connectEvents() {
  eventsSource = new EventSource("/api/events");

  eventsSource.addEventListener("hello", (e) => {
    try {
      const { sessionId } = JSON.parse(e.data);
      els.sessionId.textContent = sessionId;
      els.settingsSession.textContent = sessionId;
    } catch {
      // ignore
    }
    setConnected(true);
    if (state === "idle") els.status.textContent = "待机 · 已连接";
  });

  eventsSource.addEventListener("turn-start", () => {
    // Server confirmed our prompt is in flight. Already in "thinking".
  });

  eventsSource.addEventListener("chunk", (e) => {
    try {
      const { delta } = JSON.parse(e.data);
      if (state === "thinking") setState("speaking");
      appendAssistant(delta);
      ttsEnqueueText(delta);
    } catch {
      // ignore
    }
  });

  eventsSource.addEventListener("turn-end", () => {
    ttsFlush();
    // If TTS isn't active (text-only path or empty reply), advance now.
    if (!ttsActive && ttsQueue.length === 0) onSpeakingDone();
  });

  eventsSource.addEventListener("session-reset", (e) => {
    // Server (or another tab) created a new session — wipe local UI and
    // pick up the new id.
    try {
      const { sessionId } = JSON.parse(e.data);
      els.sessionId.textContent = sessionId;
      els.settingsSession.textContent = sessionId;
    } catch {
      // ignore
    }
    ttsInterrupt();
    resetConversationUI();
    if (userWantsListening) setState("listening");
    else setState("idle");
  });

  eventsSource.onerror = () => {
    setConnected(false);
    els.status.textContent = "连接断开,正在重连…";
    // EventSource reconnects automatically.
  };
}

// ---------------- Settings panel ----------------

function modelLabel(m) {
  // m is the stored { providerID, modelID, label }; falls back to the IDs
  // when label is missing (e.g. older saved state).
  if (!m) return "默认";
  return m.label || `${m.providerID}/${m.modelID}`;
}

function refreshModelChip() {
  els.modelChip.textContent = modelLabel(settings.model);
  els.modelChip.title = settings.model
    ? `${settings.model.providerID} / ${settings.model.modelID}`
    : "由 opencode 默认决定";
}

async function loadModels() {
  try {
    const res = await fetch("/api/models");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    populateModelSelect(data);
  } catch (err) {
    console.warn("loadModels failed", err);
    els.modelSelect.innerHTML =
      '<option value="">(加载失败,刷新重试)</option>';
  }
}

function populateModelSelect(data) {
  // data: { providers: [{providerID, providerName, models: [{modelID, name}]}], default: {[providerID]: modelID} }
  els.modelSelect.innerHTML = "";

  // First option: let opencode use whatever its default is.
  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = "默认(由 opencode 配置决定)";
  els.modelSelect.appendChild(defOpt);

  for (const p of data.providers || []) {
    if (!p.models || p.models.length === 0) continue;
    const group = document.createElement("optgroup");
    group.label = p.providerName || p.providerID;
    // Stable ordering: name asc.
    const sorted = [...p.models].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    for (const m of sorted) {
      const opt = document.createElement("option");
      const value = `${p.providerID}::${m.modelID}`;
      opt.value = value;
      opt.textContent = m.name || m.modelID;
      opt.dataset.label = m.name || m.modelID;
      group.appendChild(opt);
    }
    els.modelSelect.appendChild(group);
  }

  // Restore current selection.
  if (settings.model) {
    const value = `${settings.model.providerID}::${settings.model.modelID}`;
    if ([...els.modelSelect.options].some((o) => o.value === value)) {
      els.modelSelect.value = value;
    } else {
      // The previously-saved model is no longer offered — fall back to default
      // and clear the saved value so we don't keep referencing a dead model.
      settings.model = null;
      saveSettings();
      refreshModelChip();
    }
  } else {
    els.modelSelect.value = "";
  }
}

/** Fill the voice <select> with whatever the current ttsEngine offers.
 *
 *  System engine: hits /api/tts/voices → list of `{name, language, premium}`.
 *  Browser engine: reads window.speechSynthesis.getVoices() — note this can
 *  be empty until the browser fires `voiceschanged`, so we re-call this
 *  function on that event for a clean second pass. */
async function populateVoiceSelect() {
  const sel = els.voiceSelect;
  sel.innerHTML = "";

  // First option: auto-pick by language.
  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = "默认(按语言自动选)";
  sel.appendChild(auto);

  if (settings.ttsEngine === "system") {
    let voices = [];
    try {
      const res = await fetch("/api/tts/voices");
      if (res.ok) {
        const data = await res.json();
        voices = Array.isArray(data.voices) ? data.voices : [];
      }
    } catch (err) {
      console.warn("loadVoices failed", err);
    }
    if (voices.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(加载失败)";
      sel.appendChild(opt);
      return;
    }

    // Group by language. Sort within each group: premium first, then name.
    const byLang = new Map();
    for (const v of voices) {
      if (!byLang.has(v.language)) byLang.set(v.language, []);
      byLang.get(v.language).push(v);
    }
    // Show the user's preferred language first, then the rest alphabetically.
    const targetLang = settings.lang || "zh-CN";
    const langs = [...byLang.keys()].sort((a, b) => {
      const aPref = a.startsWith(targetLang.split("-")[0]) ? 0 : 1;
      const bPref = b.startsWith(targetLang.split("-")[0]) ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
      return a.localeCompare(b);
    });
    for (const lang of langs) {
      const group = document.createElement("optgroup");
      group.label = lang;
      const list = byLang.get(lang).sort((a, b) => {
        if (a.premium !== b.premium) return a.premium ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const v of list) {
        const opt = document.createElement("option");
        opt.value = v.name;
        opt.textContent = v.premium ? `${v.name} ★` : v.name;
        group.appendChild(opt);
      }
      sel.appendChild(group);
    }
  } else {
    // Browser engine.
    const voices = "speechSynthesis" in window ? window.speechSynthesis.getVoices() : [];
    if (voices.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(浏览器没提供 voice 列表)";
      sel.appendChild(opt);
      return;
    }
    const byLang = new Map();
    for (const v of voices) {
      const key = v.lang || "?";
      if (!byLang.has(key)) byLang.set(key, []);
      byLang.get(key).push(v);
    }
    const targetLang = settings.lang || "zh-CN";
    const langs = [...byLang.keys()].sort((a, b) => {
      const aPref = a.startsWith(targetLang.split("-")[0]) ? 0 : 1;
      const bPref = b.startsWith(targetLang.split("-")[0]) ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
      return a.localeCompare(b);
    });
    for (const lang of langs) {
      const group = document.createElement("optgroup");
      group.label = lang;
      for (const v of byLang.get(lang).sort((a, b) => a.name.localeCompare(b.name))) {
        const opt = document.createElement("option");
        opt.value = v.name;
        opt.textContent = v.name + (v.default ? " (default)" : "");
        group.appendChild(opt);
      }
      sel.appendChild(group);
    }
  }

  // Restore current selection if still in the list.
  if (settings.ttsVoice) {
    const found = [...sel.options].some((o) => o.value === settings.ttsVoice);
    if (found) sel.value = settings.ttsVoice;
  }
}

function openSettings() {
  els.settingsPanel.classList.remove("hidden");
  els.settingsOverlay.classList.remove("hidden");
}

function closeSettings() {
  els.settingsPanel.classList.add("hidden");
  els.settingsOverlay.classList.add("hidden");
}

function wireSettings() {
  els.settingsBtn.addEventListener("click", openSettings);
  els.settingsClose.addEventListener("click", closeSettings);
  els.settingsOverlay.addEventListener("click", closeSettings);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeSettings();
  });

  // Model selection.
  els.modelSelect.addEventListener("change", () => {
    const v = els.modelSelect.value;
    if (!v) {
      settings.model = null;
    } else {
      const [providerID, ...rest] = v.split("::");
      const modelID = rest.join("::"); // model IDs may legitimately contain ":"
      const opt = els.modelSelect.options[els.modelSelect.selectedIndex];
      settings.model = {
        providerID,
        modelID,
        label: opt?.dataset.label || modelID,
      };
    }
    saveSettings();
    refreshModelChip();
  });

  // Language.
  els.langSelect.value = settings.lang;
  els.langSelect.addEventListener("change", () => {
    settings.lang = els.langSelect.value;
    saveSettings();
    // Affects TTS voice selection. Server-side whisper auto-detects language
    // from the audio, so we don't need to pass it through.
  });

  // Rate.
  els.rateInput.value = settings.rate;
  els.rateValue.textContent = `${settings.rate.toFixed(2)}×`;
  els.rateInput.addEventListener("input", () => {
    settings.rate = parseFloat(els.rateInput.value);
    els.rateValue.textContent = `${settings.rate.toFixed(2)}×`;
    saveSettings();
  });

  // TTS toggle.
  els.ttsToggle.checked = settings.ttsEnabled;
  els.ttsToggle.addEventListener("change", () => {
    settings.ttsEnabled = els.ttsToggle.checked;
    saveSettings();
    if (!settings.ttsEnabled) ttsInterrupt();
  });

  // TTS engine.
  els.ttsEngineSelect.value = settings.ttsEngine;
  els.ttsEngineSelect.addEventListener("change", () => {
    settings.ttsEngine = els.ttsEngineSelect.value;
    settings.ttsVoice = ""; // voice ids aren't comparable across engines
    saveSettings();
    void populateVoiceSelect();
    ttsInterrupt(); // any in-flight playback was using the old engine
  });

  // Voice.
  els.voiceSelect.addEventListener("change", () => {
    settings.ttsVoice = els.voiceSelect.value || "";
    saveSettings();
  });

  // New session button.
  els.newSessionBtn.addEventListener("click", async () => {
    const ok = window.confirm(
      "新建会话会清空当前对话,LLM 不会记得之前聊过什么。要继续吗?",
    );
    if (!ok) return;
    els.newSessionBtn.disabled = true;
    els.newSessionBtn.textContent = "创建中…";
    try {
      const res = await fetch("/api/session/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const t = await res.text();
        alert(`新建失败: ${t}`);
      } else {
        // The actual UI reset happens in the "session-reset" SSE handler so
        // every connected tab stays in sync. Closing the drawer is just
        // polish — the user clearly wants to get back to talking.
        closeSettings();
      }
    } catch (err) {
      alert(`网络错误: ${String(err)}`);
    } finally {
      els.newSessionBtn.disabled = false;
      els.newSessionBtn.textContent = "🗑️ 新建会话(清空对话)";
    }
  });
}

// ---------------- Wire up ----------------

els.orb.addEventListener("click", async () => {
  if (state === "idle") {
    await startListening();
  } else if (state === "speaking") {
    // Tap during AI playback = interrupt, go straight to listening for next utterance.
    ttsInterrupt();
    finishAssistantBubble();
    if (userWantsListening) setState("listening");
    else await startListening();
  } else {
    await stopListening();
  }
});

setState("idle");
setConnected(false);
wireSettings();
refreshModelChip();
void loadModels();
void populateVoiceSelect();
connectEvents();

// Pre-warm voice list (some browsers populate asynchronously). When the
// browser finally fires voiceschanged we re-populate the dropdown so the
// user has the full list available — only relevant if they pick the
// browser TTS engine.
if ("speechSynthesis" in window) {
  speechSynthesis.getVoices();
  speechSynthesis.onvoiceschanged = () => {
    speechSynthesis.getVoices();
    if (settings.ttsEngine === "browser") void populateVoiceSelect();
  };
}
