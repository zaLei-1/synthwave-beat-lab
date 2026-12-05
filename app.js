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

/** White-noise buffer, created once and reused by snare / hat / clap. */
let noiseBuffer = null;
function getNoiseBuffer() {
  if (noiseBuffer) return noiseBuffer;
  const len = audioCtx.sampleRate * 1;
  noiseBuffer = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const data = noiseBuffer.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  return noiseBuffer;
}

function noiseSource() {
  const src = audioCtx.createBufferSource();
  src.buffer = getNoiseBuffer();
  return src;
}

/* --------------------------------------------------------- drum synthesis */

function playKick(time) {
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(150, time);
  osc.frequency.exponentialRampToValueAtTime(48, time + 0.11);
  gain.gain.setValueAtTime(1.0, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.28);
  osc.connect(gain).connect(drumBus);
  osc.start(time);
  osc.stop(time + 0.3);
}

function playSnare(time) {
  // Body: short triangle blip. Snap: band-passed noise.
  const body = audioCtx.createOscillator();
  const bodyGain = audioCtx.createGain();
  body.type = "triangle";
  body.frequency.setValueAtTime(190, time);
  bodyGain.gain.setValueAtTime(0.5, time);
  bodyGain.gain.exponentialRampToValueAtTime(0.001, time + 0.11);
  body.connect(bodyGain).connect(drumBus);
  body.start(time);
  body.stop(time + 0.12);

  const noise = noiseSource();
  const bp = audioCtx.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = 1800;
  bp.Q.value = 0.8;
  const nGain = audioCtx.createGain();
  nGain.gain.setValueAtTime(0.7, time);
  nGain.gain.exponentialRampToValueAtTime(0.001, time + 0.18);
  noise.connect(bp).connect(nGain).connect(drumBus);
  noise.start(time);
  noise.stop(time + 0.2);
}

function playHiHat(time) {
  const noise = noiseSource();
  const hp = audioCtx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 7200;
  const gain = audioCtx.createGain();
  gain.gain.setValueAtTime(0.32, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.05);
  noise.connect(hp).connect(gain).connect(drumBus);
  noise.start(time);
  noise.stop(time + 0.06);
}

function playClap(time) {
  // Three quick noise bursts + a short tail reads as a handclap.
  const bp = audioCtx.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = 1500;
  bp.Q.value = 1.6;
  const gain = audioCtx.createGain();
  gain.gain.setValueAtTime(0.0001, time);
  for (let i = 0; i < 3; i++) {
    const t = time + i * 0.012;
    gain.gain.exponentialRampToValueAtTime(0.65, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.12, t + 0.011);
  }
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.28);
  const noise = noiseSource();
  noise.connect(bp).connect(gain).connect(drumBus);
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
    if (pattern[t][step]) DRUM_VOICES[t](when);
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
      cell.addEventListener("click", () => {
        pattern[ti][s] = !pattern[ti][s];
        cell.classList.toggle("on", pattern[ti][s]);
        // Audition the sound when switching a step on.
        if (pattern[ti][s]) {
          initAudio();
          if (audioCtx.state === "suspended") audioCtx.resume();
          DRUM_VOICES[ti](audioCtx.currentTime);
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

  whites.forEach((midi, wi) => {
    const el = document.createElement("div");
    el.className = "key-white";
    el.dataset.midi = String(midi);
    const label = document.createElement("span");
    label.className = "key-label";
    label.textContent = NOTE_NAMES[midi % 12] + (Math.floor(midi / 12) - 1);
    el.appendChild(label);
    kb.appendChild(el);

    // A black key sits on the boundary after every white key except E and B.
    const name = NOTE_NAMES[midi % 12];
    if (name !== "E" && name !== "B" && midi + 1 <= LAST_MIDI) {
      const black = document.createElement("div");
      black.className = "key-black";
      black.dataset.midi = String(midi + 1);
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
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.repeat || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const midi = KEY_MAP[ev.key.toLowerCase()];
    if (midi !== undefined) noteOn(midi);
  });
  window.addEventListener("keyup", (ev) => {
    const midi = KEY_MAP[ev.key.toLowerCase()];
    if (midi !== undefined) noteOff(midi);
  });
}

/* --------------------------------------------------------------- controls */

function bindControls() {
  document.getElementById("playBtn").addEventListener("click", startStop);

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

buildSequencer();
buildKeyboard();
bindControls();
setPattern(PRESETS.midnight); // load up something fun immediately
