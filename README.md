# Synthwave Beat Lab 🎹🌆

A neon **synthwave music lab in the browser**: a 16-step drum machine plus a playable synth.
Every sound is **synthesized live with the Web Audio API** — oscillators, filtered noise and
envelopes. There are no audio samples, no dependencies and no build step.

![style](https://img.shields.io/badge/style-synthwave-ff2a6d) ![dependencies](https://img.shields.io/badge/dependencies-none-05d9e8) ![license](https://img.shields.io/badge/license-MIT-b967ff)

## ▶️ Play it

- **GitHub Pages:** enable Pages for this repo (Settings → Pages → deploy from `main`, root) and open the page.
- **Locally:** just open `index.html` in any modern browser. That's it.

## Features

- **16-step sequencer** with 4 synthesized drum tracks — Kick, Snare, Hi-Hat, Clap
- **Lookahead audio scheduler** (the "two clocks" pattern): notes are scheduled ahead on the
  audio clock, so timing stays tight instead of drifting like a naive `setInterval` loop,
  while a `requestAnimationFrame` loop draws the glowing playhead in sync
- **Play / pause, tempo (60–180 BPM), swing and master volume**
- **Two preset patterns** — *Midnight Drive* (four-on-the-floor) and *Neon Rain* (syncopated) —
  plus **Randomize** and **Clear**
- **Playable synth keyboard** (C4–E5) with mouse, touch and computer-keyboard input
  (`A`–`K` white keys, `W E T Y U` black keys, full mapping in code)
- **Waveform selector** (sawtooth / square / triangle), **low-pass filter** cutoff and a
  **feedback delay** you can dial in
- Synthwave look: striped retro sun, perspective grid floor, neon pink/cyan glow —
  responsive and tappable on mobile
- Pressing a sequencer cell auditions the drum sound; spacebar toggles playback

## How the drums are made (no samples!)

| Sound  | Recipe |
|--------|--------|
| Kick   | Sine oscillator with a pitch envelope 150 Hz → 48 Hz and a fast amp decay |
| Snare  | Triangle "body" blip + band-passed noise snap |
| Hi-Hat | High-passed noise burst, ~50 ms |
| Clap   | Band-passed noise with three quick envelope bursts + tail |

The synth voices run through a shared low-pass filter and a feedback-delay send,
so melodies smear into proper outrun haze.

## Project layout

```
index.html   markup: transport, sequencer, synth sections
style.css    synthwave theme: sun, grid floor, neon glow, responsive layout
app.js       Web Audio engine: drum synthesis, lookahead scheduler, synth, UI
```

## Tech notes

- Pure front-end: HTML + CSS + vanilla JS, Web Audio API only.
- The scheduler wakes every 25 ms and schedules all steps up to 120 ms ahead
  on `AudioContext.currentTime`; scheduled steps are queued so the visual
  playhead highlights exactly the step you hear.
- Swing delays every odd 16th note by a fraction of a step.

## Roadmap

- [ ] More drum tracks (open hat, tom, crash)
- [ ] Bass sequencer lane driving the synth
- [ ] Save / share patterns in the URL
- [ ] Record and export a loop as WAV

## License

MIT © 2026 azLei
