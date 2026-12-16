"use strict";
/*
 * Synthwave Beat Lab
 * ------------------
 * A 16-step drum machine + playable synth. Every sound is synthesized with
 * the Web Audio API (oscillators, filtered noise, envelopes) — no samples.
 *
 * Timing uses the standard lookahead scheduler pattern (Chris Wilson,
 * "A Tale of Two Clocks"): a short setInterval wakes up regularly and
 * schedules notes slightly ahead of time on the audio clock, while a
 * requestAnimationFrame loop draws the playhead from the scheduled queue.
 * A naive setInterval-per-step would drift and jitter; this does not.
 */

/* ------------------------------------------------------------------ state */

const STEPS = 16;
const TRACKS = [
  { id: "kick",  label: "Kick"  },
  { id: "snare", label: "Snare" },
  { id: "hihat", label: "Hi-Hat" },
  { id: "clap",  label: "Clap"  },
];

/** pattern[trackIndex][step] -> boolean */
let pattern = TRACKS.map(() => Array(STEPS).fill(false));

const state = {
  playing: false,
  bpm: 112,
  swing: 0,          // 0..0.5, fraction of a 16th note applied to odd steps
  currentStep: 0,
  nextNoteTime: 0,   // audio-clock time of the next step to schedule
  timerID: null,
  drawQueue: [],     // { step, time } already scheduled, waiting to be drawn
};

/* ------------------------------------------------------------- audio graph */

let audioCtx = null;
let masterGain, drumBus, synthFilter, delayNode, delayWet;

function initAudio() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();

  const comp = audioCtx.createDynamicsCompressor();
  comp.threshold.value = -18;
  comp.connect(audioCtx.destination);

  masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.8;
  masterGain.connect(comp);

  drumBus = audioCtx.createGain();
  drumBus.gain.value = 0.9;
  drumBus.connect(masterGain);

  // Synth chain: voices -> filter -> (dry -> master) + (delay send)
  synthFilter = audioCtx.createBiquadFilter();
  synthFilter.type = "lowpass";
  synthFilter.frequency.value = 3200;
  synthFilter.Q.value = 4;
  synthFilter.connect(masterGain);

  delayNode = audioCtx.createDelay(1.0);
  delayNode.delayTime.value = 0.28; // dotted-eighth-ish at lab tempos
  const feedback = audioCtx.createGain();
  feedback.gain.value = 0.35;
  delayWet = audioCtx.createGain();
  delayWet.gain.value = 0.25;
  synthFilter.connect(delayNode);
  delayNode.connect(feedback);
  feedback.connect(delayNode);
  delayNode.connect(delayWet);
  delayWet.connect(masterGain);
}

/**
 * White-noise buffers, one per context (live + offline renders), created
 * once and reused by snare / hat / clap. Keyed by context so an
 * OfflineAudioContext gets a buffer that belongs to it.
 */
const noiseBuffers = new WeakMap();
function getNoiseBuffer(ctx) {
  let buf = noiseBuffers.get(ctx);
  if (buf) return buf;
  const len = ctx.sampleRate * 1;
  buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  noiseBuffers.set(ctx, buf);
  return buf;
}

function noiseSource(ctx) {
  const src = ctx.createBufferSource();
  src.buffer = getNoiseBuffer(ctx);
  return src;
}

/* --------------------------------------------------------- drum synthesis */

/*
 * Drum voices take (ctx, dest, time) so the exact same synthesis runs on
 * the live AudioContext during playback and on an OfflineAudioContext
 * when exporting to WAV.
 */

function playKick(ctx, dest, time) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(150, time);
  osc.frequency.exponentialRampToValueAtTime(48, time + 0.11);
  gain.gain.setValueAtTime(1.0, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.28);
  osc.connect(gain).connect(dest);
  osc.start(time);
  osc.stop(time + 0.3);
}

function playSnare(ctx, dest, time) {
  // Body: short triangle blip. Snap: band-passed noise.
  const body = ctx.createOscillator();
  const bodyGain = ctx.createGain();
  body.type = "triangle";
  body.frequency.setValueAtTime(190, time);
  bodyGain.gain.setValueAtTime(0.5, time);
  bodyGain.gain.exponentialRampToValueAtTime(0.001, time + 0.11);
  body.connect(bodyGain).connect(dest);
  body.start(time);
  body.stop(time + 0.12);

  const noise = noiseSource(ctx);
  const bp = ctx.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = 1800;
  bp.Q.value = 0.8;
  const nGain = ctx.createGain();
  nGain.gain.setValueAtTime(0.7, time);
  nGain.gain.exponentialRampToValueAtTime(0.001, time + 0.18);
  noise.connect(bp).connect(nGain).connect(dest);
  noise.start(time);
  noise.stop(time + 0.2);
}

function playHiHat(ctx, dest, time) {
  const noise = noiseSource(ctx);
  const hp = ctx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 7200;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.32, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.05);
  noise.connect(hp).connect(gain).connect(dest);
  noise.start(time);
  noise.stop(time + 0.06);
}

function playClap(ctx, dest, time) {
  // Three quick noise bursts + a short tail reads as a handclap.
  const bp = ctx.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = 1500;
  bp.Q.value = 1.6;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, time);
  for (let i = 0; i < 3; i++) {
    const t = time + i * 0.012;
    gain.gain.exponentialRampToValueAtTime(0.65, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.12, t + 0.011);
  }
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.28);
  const noise = noiseSource(ctx);
  noise.connect(bp).connect(gain).connect(dest);
  noise.start(time);
  noise.stop(time + 0.3);
}

const DRUM_VOICES = [playKick, playSnare, playHiHat, playClap];

/* -------------------------------------------------------------- scheduler */

function secondsPerStep() {
  return 60 / state.bpm / 4; // 16th notes
}

function scheduleStep(step, time) {
  // Swing: push every odd 16th a little later.
  const when = step % 2 === 1 ? time + state.swing * secondsPerStep() : time;
  for (let t = 0; t < TRACKS.length; t++) {
    if (pattern[t][step]) DRUM_VOICES[t](audioCtx, drumBus, when);
  }
  state.drawQueue.push({ step, time: when });
}

function scheduler() {
  const lookahead = 0.12; // seconds scheduled ahead of the audio clock
  while (state.nextNoteTime < audioCtx.currentTime + lookahead) {
    scheduleStep(state.currentStep, state.nextNoteTime);
    state.nextNoteTime += secondsPerStep();
    state.currentStep = (state.currentStep + 1) % STEPS;
  }
}

/** Highlight the step whose scheduled time the audio clock has reached. */
function drawPlayhead() {
  if (!state.playing) return;
  const now = audioCtx.currentTime;
  while (state.drawQueue.length && state.drawQueue[0].time <= now) {
    const { step } = state.drawQueue.shift();
    document.querySelectorAll(".step.playing").forEach((el) => el.classList.remove("playing"));
    document.querySelectorAll(`.step[data-step="${step}"]`).forEach((el) => el.classList.add("playing"));
  }
  requestAnimationFrame(drawPlayhead);
}

function startStop() {
  initAudio();
  if (audioCtx.state === "suspended") audioCtx.resume();

  const btn = document.getElementById("playBtn");
  if (state.playing) {
    state.playing = false;
    clearInterval(state.timerID);
    state.drawQueue = [];
    document.querySelectorAll(".step.playing").forEach((el) => el.classList.remove("playing"));
    btn.textContent = "▶ Play";
    btn.classList.remove("playing");
  } else {
    state.playing = true;
    state.currentStep = 0;
    state.nextNoteTime = audioCtx.currentTime + 0.06;
    state.timerID = setInterval(scheduler, 25);
    btn.textContent = "⏸ Pause";
    btn.classList.add("playing");
    requestAnimationFrame(drawPlayhead);
  }
}

/* ------------------------------------------------------------ WAV export */

const EXPORT_BARS = 4; // the pattern is rendered this many times, back to back

/**
 * Render the current pattern offline — same drum voices, same BPM/swing
 * math as live playback — through a bus/compressor chain mirroring the
 * live graph, then download the result as a 16-bit PCM WAV.
 */
async function exportWav() {
  const btn = document.getElementById("exportBtn");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Rendering…";
  try {
    const sampleRate = 44100;
    const stepDur = secondsPerStep();
    const totalSteps = STEPS * EXPORT_BARS;
    // A little extra room so the last bar's hits can finish decaying.
    const duration = totalSteps * stepDur + 0.35;
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const offline = new OfflineCtx(2, Math.ceil(duration * sampleRate), sampleRate);

    // Mirror the live chain: drum bus (0.9) -> master (slider volume) -> compressor.
    const comp = offline.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.connect(offline.destination);
    const master = offline.createGain();
    master.gain.value = Number(document.getElementById("volumeSlider").value) / 100;
    master.connect(comp);
    const bus = offline.createGain();
    bus.gain.value = 0.9;
    bus.connect(master);

    for (let i = 0; i < totalSteps; i++) {
      const step = i % STEPS;
      const time = i * stepDur;
      // Same swing rule as scheduleStep: odd 16ths are pushed later.
      const when = step % 2 === 1 ? time + state.swing * stepDur : time;
      for (let t = 0; t < TRACKS.length; t++) {
        if (pattern[t][step]) DRUM_VOICES[t](offline, bus, when);
      }
    }

    const rendered = await offline.startRendering();
    const url = URL.createObjectURL(audioBufferToWavBlob(rendered));
    const a = document.createElement("a");
    a.href = url;
    a.download = "synthwave-beat-lab.wav";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/** Encode an AudioBuffer as a 16-bit PCM WAV Blob (interleaved). */
function audioBufferToWavBlob(buffer) {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const frames = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const out = new ArrayBuffer(44 + dataSize);
  const view = new DataView(out);
  const writeString = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);                       // fmt chunk size
  view.setUint16(20, 1, true);                        // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);  // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);                       // bits per sample
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  const channels = [];
  for (let c = 0; c < numChannels; c++) channels.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += bytesPerSample;
    }
  }
  return new Blob([out], { type: "audio/wav" });
}

/* -------------------------------------------------------- sequencer UI */

function buildSequencer() {
  const root = document.getElementById("sequencer");
  TRACKS.forEach((track, ti) => {
    const row = document.createElement("div");
    row.className = "track-row";
    const label = document.createElement("div");
    label.className = "track-label";
    label.textContent = track.label;
    row.appendChild(label);
    for (let s = 0; s < STEPS; s++) {
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "step" + (s % 4 === 0 ? " beat-start" : "");
      cell.dataset.track = track.id;
      cell.dataset.step = String(s);
      cell.setAttribute("aria-label", `${track.label} step ${s + 1}`);
      cell.setAttribute("aria-pressed", "false");
      cell.addEventListener("click", () => {
        pattern[ti][s] = !pattern[ti][s];
        cell.classList.toggle("on", pattern[ti][s]);
        cell.setAttribute("aria-pressed", String(pattern[ti][s]));
        // Audition the sound when switching a step on.
        if (pattern[ti][s]) {
          initAudio();
          if (audioCtx.state === "suspended") audioCtx.resume();
          DRUM_VOICES[ti](audioCtx, drumBus, audioCtx.currentTime);
        }
      });
      row.appendChild(cell);
    }
    root.appendChild(row);
  });
}

function refreshGrid() {
  document.querySelectorAll(".step").forEach((cell) => {
    const ti = TRACKS.findIndex((t) => t.id === cell.dataset.track);
    const s = Number(cell.dataset.step);
    cell.classList.toggle("on", pattern[ti][s]);
    cell.setAttribute("aria-pressed", String(pattern[ti][s]));
  });
}

function setPattern(preset) {
  pattern = TRACKS.map((_, ti) =>
    Array.from({ length: STEPS }, (_, s) => preset[ti].includes(s))
  );
  refreshGrid();
}

const PRESETS = {
  midnight: [
    [0, 4, 8, 12],          // kick: four on the floor
    [4, 12],                // snare: backbeat
    [2, 6, 10, 14],         // hi-hat: offbeats
    [4, 12],                // clap: layered on the snare
  ],
  neon: [
    [0, 7, 10],             // kick: syncopated
    [4, 12],                // snare
    [0, 2, 4, 6, 8, 10, 12, 14, 15], // hi-hat: driving 8ths + pickup
    [15],                   // clap: pickup into the next bar
  ],
};

function randomize() {
  const density = [0.32, 0.18, 0.5, 0.12]; // per-track probability
  pattern = TRACKS.map((_, ti) =>
    Array.from({ length: STEPS }, () => Math.random() < density[ti])
  );
  pattern[0][0] = true; // always anchor the downbeat kick
  refreshGrid();
}

/* --------------------------------------------------------- beat generator */

/*
 * Local generative beat engine — no cloud model, no API key.
 * The prompt picks a style archetype (keyword match, English + Chinese),
 * a tempo and a swing; a seeded RNG then humanizes the archetype's base
 * pattern with extra and dropped hits. The seed is derived from the
 * prompt text, so the same words always regenerate the same groove;
 * a variation index bumps the seed for a sibling groove in the same style.
 */

function hashSeed(str) {
  let h = 0x811c9dc5; // FNV-1a offset basis
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193); // FNV prime
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/*
 * Per-track arrays follow TRACKS order: [kick, snare, hihat, clap].
 * base: the archetype's hits. add/addP: candidate steps that may gain a
 * hit, with per-track probability. dropP: probability of dropping a
 * non-anchor base hit. anchors: hits that are never dropped.
 */
const GEN_STYLES = [
  {
    id: "drive", label: "Synthwave Drive",
    keywords: ["drive", "driving", "highway", "road trip", "neon", "retro", "synthwave", "outrun", "80s", "midnight", "city", "night drive",
               "开车", "夜驾", "高速", "霓虹", "复古", "城市", "公路"],
    bpm: [100, 122], swing: [0, 0.08],
    base:    [[0, 4, 8, 12], [4, 12], [2, 6, 10, 14], [4, 12]],
    add:     [[], [], [0, 4, 8, 12], []],
    addP:    [0, 0, 0.5, 0],
    dropP:   [0, 0, 0.1, 0],
    anchors: [[0, 4, 8, 12], [4, 12], [], [4, 12]],
  },
  {
    id: "chill", label: "Lo-Fi Rain",
    keywords: ["rain", "rainy", "chill", "lofi", "lo-fi", "calm", "coffee", "sunday", "lazy", "sleep", "dream", "cozy",
               "雨", "放松", "咖啡", "慢", "安静", "慵懒", "睡", "梦"],
    bpm: [72, 90], swing: [0.18, 0.32],
    base:    [[0, 7, 10], [4, 12], [0, 4, 8, 12], []],
    add:     [[3, 6, 14], [], [2, 6, 10, 14], [12]],
    addP:    [0.3, 0, 0.35, 0.25],
    dropP:   [0, 0, 0.15, 0],
    anchors: [[0], [4, 12], [], []],
  },
  {
    id: "techno", label: "Warehouse Techno",
    keywords: ["techno", "club", "rave", "warehouse", "berlin", "party", "dance", "edm",
               "蹦迪", "派对", "俱乐部", "狂欢", "舞池"],
    bpm: [124, 135], swing: [0, 0.05],
    base:    [[0, 4, 8, 12], [4, 12], [2, 6, 10, 14], [4, 12]],
    add:     [[], [], [0, 1, 3, 4, 5, 7, 8, 9, 11, 12, 13, 15], []],
    addP:    [0, 0, 0.35, 0],
    dropP:   [0, 0, 0.05, 0],
    anchors: [[0, 4, 8, 12], [4, 12], [2, 6, 10, 14], [4, 12]],
  },
  {
    id: "hiphop", label: "Boom Bap",
    keywords: ["hiphop", "hip-hop", "hip hop", "rap", "trap", "boom bap",
               "说唱", "嘻哈"],
    bpm: [84, 96], swing: [0.22, 0.35],
    base:    [[0, 6, 10], [4, 12], [0, 2, 4, 6, 8, 10, 12, 14], []],
    add:     [[3, 7, 11, 14], [], [15], []],
    addP:    [0.3, 0, 0.4, 0],
    dropP:   [0, 0, 0.1, 0],
    anchors: [[0], [4, 12], [], []],
  },
  {
    id: "ambient", label: "Deep Space",
    keywords: ["space", "ambient", "cosmic", "stars", "star", "galaxy", "float",
               "太空", "宇宙", "星", "漂浮", "空灵"],
    bpm: [64, 80], swing: [0.05, 0.15],
    base:    [[0, 8], [], [4, 12], [8]],
    add:     [[], [], [0, 6, 10, 14], []],
    addP:    [0, 0, 0.25, 0],
    dropP:   [0, 0, 0, 0],
    anchors: [[0, 8], [], [], [8]],
  },
  {
    id: "pop", label: "Sunset Pop",
    keywords: ["summer", "sun", "sunny", "happy", "beach", "sunset",
               "夏", "阳光", "开心", "快乐", "海滩", "日落", "元气"],
    bpm: [104, 120], swing: [0.06, 0.14],
    base:    [[0, 4, 8, 12], [4, 12], [0, 2, 4, 6, 8, 10, 12, 14], [4, 12]],
    add:     [[14], [], [15], []],
    addP:    [0.3, 0, 0.3, 0],
    dropP:   [0, 0, 0, 0],
    anchors: [[0, 4, 8, 12], [4, 12], [], [4, 12]],
  },
];

/** Pure: prompt text (+ variation, optional explicit BPM) -> { styleId, styleLabel, bpm, swing, pattern }. */
function generatePattern(promptText, variation = 0, bpmOverride = null) {
  const text = (promptText || "").trim().toLowerCase();
  const rng = mulberry32(hashSeed((text || "synthwave") + "#" + variation));

  let style = null;
  let bestScore = 0;
  for (const st of GEN_STYLES) {
    let score = 0;
    for (const kw of st.keywords) if (text.includes(kw)) score++;
    if (score > bestScore) { bestScore = score; style = st; }
  }
  if (!style) style = GEN_STYLES.find((s) => s.id === "drive");

  let bpm = Math.round(style.bpm[0] + rng() * (style.bpm[1] - style.bpm[0]));
  if (/(fast|turbo|intense|快|狂)/.test(text)) bpm = Math.min(180, bpm + 10);
  if (/(slow|慢)/.test(text)) bpm = Math.max(60, bpm - 10);
  // An explicit BPM from the user always wins over the style's tempo range.
  if (bpmOverride) bpm = Math.min(180, Math.max(60, Math.round(bpmOverride)));
  const swing = style.swing[0] + rng() * (style.swing[1] - style.swing[0]);

  const pat = TRACKS.map((_, ti) => {
    const on = new Set(style.base[ti]);
    for (const s of style.add[ti]) if (rng() < style.addP[ti]) on.add(s);
    for (const s of [...on]) {
      if (style.anchors[ti].includes(s)) continue;
      if (rng() < style.dropP[ti]) on.delete(s);
    }
    return Array.from({ length: STEPS }, (_, s) => on.has(s));
  });
  pat[0][0] = true; // the downbeat kick always lands
  return { styleId: style.id, styleLabel: style.label, bpm, swing, pattern: pat };
}

let genPromptText = "";
let genVariation = 0;

function applyGenerated(res, displayPrompt, tempoNote = "") {
  pattern = res.pattern;
  refreshGrid();

  state.bpm = res.bpm;
  document.getElementById("bpmSlider").value = String(res.bpm);
  document.getElementById("bpmValue").textContent = String(res.bpm);

  state.swing = res.swing;
  const swingPct = Math.round(res.swing * 100);
  document.getElementById("swingSlider").value = String(swingPct);
  document.getElementById("swingValue").textContent = `${swingPct}%`;

  // Auto-play so first-timers hear the beat right away instead of hunting for Play.
  if (!state.playing) startStop();

  document.getElementById("genStatus").textContent =
    `Generated “${displayPrompt}” → ${res.styleLabel} · ${res.bpm} BPM${tempoNote} · swing ${swingPct}%` +
    (genVariation ? ` · variation ${genVariation}` : "") +
    ". Now playing — hit Variation for a sibling groove at the same tempo.";
}

/* ------------------------------------------------------------------ synth */

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const FIRST_MIDI = 60; // C4
const LAST_MIDI = 76;  // E5 — one octave plus a third
const KEY_MAP = {
  a: 60, w: 61, s: 62, e: 63, d: 64, f: 65, t: 66, g: 67,
  y: 68, h: 69, u: 70, j: 71, k: 72, o: 73, l: 74, p: 75, ";": 76,
};

const activeVoices = new Map(); // midi -> { osc, gain }

function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function noteOn(midi) {
  initAudio();
  if (audioCtx.state === "suspended") audioCtx.resume();
  if (activeVoices.has(midi)) return;

  const osc = audioCtx.createOscillator();
  osc.type = document.getElementById("waveSelect").value;
  osc.frequency.value = midiToFreq(midi);

  const gain = audioCtx.createGain();
  const now = audioCtx.currentTime;
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.28, now + 0.015); // fast attack
  gain.gain.exponentialRampToValueAtTime(0.18, now + 0.25);  // settle to sustain

  osc.connect(gain).connect(synthFilter);
  osc.start();
  activeVoices.set(midi, { osc, gain });

  const key = document.querySelector(`[data-midi="${midi}"]`);
  if (key) key.classList.add("active");
}

function noteOff(midi) {
  const voice = activeVoices.get(midi);
  if (!voice) return;
  activeVoices.delete(midi);
  const now = audioCtx.currentTime;
  voice.gain.gain.cancelScheduledValues(now);
  voice.gain.gain.setValueAtTime(Math.max(voice.gain.gain.value, 0.0001), now);
  voice.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18); // release
  voice.osc.stop(now + 0.2);

  const key = document.querySelector(`[data-midi="${midi}"]`);
  if (key) key.classList.remove("active");
}

function buildKeyboard() {
  const kb = document.getElementById("keyboard");
  const whites = [];
  for (let m = FIRST_MIDI; m <= LAST_MIDI; m++) {
    if (!NOTE_NAMES[m % 12].includes("#")) whites.push(m);
  }
  const whiteWidthPct = 100 / whites.length;

  const noteLabel = (m) => {
    const n = NOTE_NAMES[m % 12];
    const octave = Math.floor(m / 12) - 1;
    return n.includes("#") ? `${n[0]} sharp ${octave}` : `${n}${octave}`;
  };

  whites.forEach((midi, wi) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "key-white";
    el.dataset.midi = String(midi);
    el.setAttribute("aria-label", `Play note ${noteLabel(midi)}`);
    const label = document.createElement("span");
    label.className = "key-label";
    label.textContent = NOTE_NAMES[midi % 12] + (Math.floor(midi / 12) - 1);
    el.appendChild(label);
    kb.appendChild(el);

    // A black key sits on the boundary after every white key except E and B.
    const name = NOTE_NAMES[midi % 12];
    if (name !== "E" && name !== "B" && midi + 1 <= LAST_MIDI) {
      const black = document.createElement("button");
      black.type = "button";
      black.className = "key-black";
      black.dataset.midi = String(midi + 1);
      black.setAttribute("aria-label", `Play note ${noteLabel(midi + 1)}`);
      black.style.left = `${(wi + 1) * whiteWidthPct}%`;
      black.style.width = `${whiteWidthPct * 0.62}%`;
      kb.appendChild(black);
    }
  });

  // Pointer events cover mouse + touch uniformly.
  kb.querySelectorAll("[data-midi]").forEach((el) => {
    const midi = Number(el.dataset.midi);
    el.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      el.setPointerCapture(ev.pointerId);
      noteOn(midi);
    });
    for (const evt of ["pointerup", "pointercancel", "lostpointercapture"]) {
      el.addEventListener(evt, () => noteOff(midi));
    }
    // Keyboard activation for a focused key (the keys are real <button>s):
    // hold Enter/Space to sound the note, release to stop it.
    el.addEventListener("keydown", (ev) => {
      if (ev.repeat) return;
      if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
        ev.preventDefault();
        noteOn(midi);
      }
    });
    el.addEventListener("keyup", (ev) => {
      if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
        ev.preventDefault();
        noteOff(midi);
      }
    });
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.repeat || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (/INPUT|SELECT|TEXTAREA/.test(ev.target.tagName)) return; // typing, e.g. in the generator prompt
    const midi = KEY_MAP[ev.key.toLowerCase()];
    if (midi !== undefined) noteOn(midi);
  });
  window.addEventListener("keyup", (ev) => {
    if (/INPUT|SELECT|TEXTAREA/.test(ev.target.tagName)) return;
    const midi = KEY_MAP[ev.key.toLowerCase()];
    if (midi !== undefined) noteOff(midi);
  });
}

/* ------------------------------------------------------------ share link */

/**
 * Pure: pattern + tempo/swing (+ optional generator prompt) -> URL hash.
 * Each track is 16 steps = one 16-bit word = 4 hex chars, so a whole beat
 * fits in a short, copyable link. No server, no storage.
 */
function encodeBeat(pat, bpm, swingPct, prompt) {
  const tracks = pat.map((row) => {
    let bits = 0;
    row.forEach((on, s) => { if (on) bits |= (1 << s); });
    return bits.toString(16).padStart(4, "0");
  });
  let hash = `#b=${tracks.join("-")}&bpm=${Math.round(bpm)}&swing=${Math.round(swingPct)}`;
  if (prompt && prompt.trim()) hash += `&p=${encodeURIComponent(prompt.trim().slice(0, 80))}`;
  return hash;
}

/** Pure: URL hash -> { pattern, bpm, swingPct, prompt } or null if invalid. */
function decodeBeat(hash) {
  if (!hash || hash[0] !== "#") return null;
  const params = new URLSearchParams(hash.slice(1));
  const parts = (params.get("b") || "").split("-");
  if (parts.length !== TRACKS.length) return null;
  const pat = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{4}$/i.test(part)) return null;
    const bits = parseInt(part, 16);
    pat.push(Array.from({ length: STEPS }, (_, s) => Boolean(bits & (1 << s))));
  }
  const bpm = Math.min(180, Math.max(60, Number(params.get("bpm")) || 112));
  const swingPct = Math.min(50, Math.max(0, Number(params.get("swing")) || 0));
  return { pattern: pat, bpm, swingPct, prompt: (params.get("p") || "").slice(0, 80) };
}

function applyBeat(beat) {
  pattern = beat.pattern;
  refreshGrid();
  state.bpm = beat.bpm;
  document.getElementById("bpmSlider").value = String(beat.bpm);
  document.getElementById("bpmValue").textContent = String(beat.bpm);
  state.swing = beat.swingPct / 100;
  document.getElementById("swingSlider").value = String(beat.swingPct);
  document.getElementById("swingValue").textContent = `${beat.swingPct}%`;
  if (beat.prompt) {
    genPromptText = beat.prompt;
    document.getElementById("genPrompt").value = beat.prompt;
    document.getElementById("genStatus").textContent =
      `Loaded a shared beat${beat.prompt ? ` from “${beat.prompt}”` : ""} · ${beat.bpm} BPM · swing ${beat.swingPct}%. Press Play to hear it.`;
  }
}

async function copyShareLink() {
  const hash = encodeBeat(pattern, state.bpm, state.swing * 100, genPromptText);
  const url = `${location.href.split("#")[0]}${hash}`;
  history.replaceState(null, "", hash);
  const status = document.getElementById("shareStatus");
  try {
    await navigator.clipboard.writeText(url);
    status.textContent = "Link copied — it restores this exact beat.";
  } catch {
    status.textContent = "Copy this link from the address bar — it restores this exact beat.";
  }
}

/* --------------------------------------------------------------- controls */

function bindControls() {
  document.getElementById("playBtn").addEventListener("click", startStop);
  document.getElementById("exportBtn").addEventListener("click", exportWav);
  document.getElementById("shareBtn").addEventListener("click", copyShareLink);

  const bpm = document.getElementById("bpmSlider");
  bpm.addEventListener("input", () => {
    state.bpm = Number(bpm.value);
    document.getElementById("bpmValue").textContent = bpm.value;
  });

  const swing = document.getElementById("swingSlider");
  swing.addEventListener("input", () => {
    state.swing = Number(swing.value) / 100;
    document.getElementById("swingValue").textContent = `${swing.value}%`;
  });

  const volume = document.getElementById("volumeSlider");
  volume.addEventListener("input", () => {
    initAudio();
    masterGain.gain.setTargetAtTime(Number(volume.value) / 100, audioCtx.currentTime, 0.02);
  });

  document.getElementById("presetMidnight").addEventListener("click", () => setPattern(PRESETS.midnight));
  document.getElementById("presetNeon").addEventListener("click", () => setPattern(PRESETS.neon));
  document.getElementById("randomBtn").addEventListener("click", randomize);

  document.getElementById("genForm").addEventListener("submit", (ev) => {
    ev.preventDefault();
    genPromptText = document.getElementById("genPrompt").value;
    genVariation = 0;
    const bpmInput = document.getElementById("genBpm").value.trim();
    const bpmOverride = bpmInput ? Number(bpmInput) : null;
    applyGenerated(
      generatePattern(genPromptText, genVariation, bpmOverride),
      genPromptText.trim() || "synthwave drive",
      bpmOverride ? " (your BPM)" : " (picked from the style — set BPM to lock your own)"
    );
  });
  document.getElementById("genVariationBtn").addEventListener("click", () => {
    genVariation++;
    // Variation re-rolls the groove only: tempo stays locked at the current BPM.
    applyGenerated(
      generatePattern(genPromptText, genVariation, state.bpm),
      genPromptText.trim() || "synthwave drive",
      " (tempo locked)"
    );
  });
  document.getElementById("clearBtn").addEventListener("click", () => {
    pattern = TRACKS.map(() => Array(STEPS).fill(false));
    refreshGrid();
  });

  const filter = document.getElementById("filterSlider");
  filter.addEventListener("input", () => {
    document.getElementById("filterValue").textContent = `${filter.value} Hz`;
    if (audioCtx) synthFilter.frequency.setTargetAtTime(Number(filter.value), audioCtx.currentTime, 0.02);
  });

  const delay = document.getElementById("delaySlider");
  delay.addEventListener("input", () => {
    document.getElementById("delayValue").textContent = `${delay.value}%`;
    if (audioCtx) delayWet.gain.setTargetAtTime(Number(delay.value) / 100, audioCtx.currentTime, 0.02);
  });

  // Spacebar toggles playback when not typing in a form control.
  window.addEventListener("keydown", (ev) => {
    if (ev.code === "Space" && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement.tagName)) {
      ev.preventDefault();
      startStop();
    }
  });
}

/* ------------------------------------------------------------------- init */

if (typeof document !== "undefined") {
  buildSequencer();
  buildKeyboard();
  bindControls();
  setPattern(PRESETS.midnight); // load up something fun immediately
  const shared = decodeBeat(location.hash);
  if (shared) applyBeat(shared); // a share link overrides the preset
}

// Node-only hook so the pure generator can be unit-tested headlessly.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { generatePattern, encodeBeat, decodeBeat };
}
