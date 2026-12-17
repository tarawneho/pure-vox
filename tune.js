// Tune: pulls each sung note toward the nearest note of a key (pitch correction, "autotune").
// Off by default. Built on the voice portrait's pitch tracker (analysis.js pitchTrack); the
// shift itself is pitch-synchronous overlap-add (TD-PSOLA), so the length of the take is kept.
// Pure, no DOM: runs in the worker on the phone and under Node (test/tune.mjs).
// Phone only, and checked on synthetic tones, not by ear on a real voice.

import { pitchTrack } from './analysis.js';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const CHROMATIC = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const MAJOR = [0, 2, 4, 5, 7, 9, 11];
const MINOR = [0, 2, 3, 5, 7, 8, 10]; // natural minor
const MAX_GLIDE_S = 0.25;   // speed 0: the correction gets there with this time constant
const UNVOICED_HOP_S = 0.005; // grain spacing where nothing is sung (the audio is copied there)
const BRIDGE_S = 0.05;        // a gap in the pitch this short, inside a note, is bridged: the tracker drops frames
const DEAD_CENTS = 5;         // a smaller correction is not made: the tracker itself wobbles by a few cents

/** Every key Tune accepts: 'chromatic', then 'C major'…'B major', then 'C minor'…'B minor'. */
export const TUNE_KEY_NAMES = Object.freeze([
  'chromatic', ...NOTE_NAMES.map((n) => `${n} major`), ...NOTE_NAMES.map((n) => `${n} minor`),
]);

/** The pitch classes (0 = C) of a key, sorted, or null for a name Tune does not know. */
export function scaleFor(name) {
  if (name === 'chromatic') return CHROMATIC.slice();
  const m = /^([A-G]#?) (major|minor)$/.exec(typeof name === 'string' ? name : '');
  const root = m ? NOTE_NAMES.indexOf(m[1]) : -1;
  if (root < 0) return null;
  return (m[2] === 'major' ? MAJOR : MINOR).map((i) => (i + root) % 12).sort((a, b) => a - b);
}

/** The MIDI note of `key` nearest to `midi` (a fractional MIDI number). */
export function targetNote(midi, key) {
  const scale = scaleFor(key) ?? CHROMATIC;
  let best = Math.round(midi), bestD = Infinity;
  // no scale has a gap wider than two semitones
  for (let m = Math.floor(midi) - 2; m <= Math.ceil(midi) + 2; m++) {
    if (!scale.includes(((m % 12) + 12) % 12)) continue;
    const d = Math.abs(m - midi);
    if (d < bestD) { bestD = d; best = m; }
  }
  return best;
}

const clip = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sample = (x, p) => { // x at a fractional position, 0 outside
  const i = Math.floor(p), f = p - i;
  const a = i >= 0 && i < x.length ? x[i] : 0;
  if (f === 0) return a;
  const b = i + 1 >= 0 && i + 1 < x.length ? x[i + 1] : 0;
  return a + f * (b - a);
};

/**
 * `audio` with its sung notes pulled toward `key`. amount 0-1 (0: the same array back),
 * speed 0-1 (1: at once; 0: a glide of about MAX_GLIDE_S). Never writes to `audio`.
 */
export function tune(audio, sr, { amount = 0, speed = 0.5, key = 'chromatic' } = {}) {
  amount = clip(Number(amount) || 0, 0, 1);
  if (!(amount > 0) || !audio.length) return audio;
  const track = pitchTrack(audio, sr);
  const { hopS, t0 } = track;
  const frames = track.f0.length;
  if (!frames) return audio;
  // bridge short gaps between sung frames (geometric in between), so a frame the tracker
  // drops mid-note does not let go of the note and start the glide again
  const f0 = Float32Array.from(track.f0);
  const bridge = Math.round(BRIDGE_S / hopS);
  for (let i = 1; i < frames; i++) {
    if (f0[i] > 0 || !(f0[i - 1] > 0)) continue;
    let j = i;
    while (j < frames && !(f0[j] > 0)) j++;
    if (j < frames && j - i <= bridge) {
      for (let k = i; k < j; k++) f0[k] = f0[i - 1] * (f0[j] / f0[i - 1]) ** ((k - i + 1) / (j - i + 1));
    }
    i = j;
  }

  // how far to move each frame, in semitones, smoothed by the speed
  const tau = MAX_GLIDE_S * (1 - clip(Number(speed) || 0, 0, 1));
  const alpha = tau > 0 ? 1 - Math.exp(-hopS / tau) : 1;
  const shift = new Float64Array(frames);
  let y = 0;
  for (let i = 0; i < frames; i++) {
    if (!(f0[i] > 0)) { y = 0; continue; }
    const exact = 69 + 12 * Math.log2(f0[i] / 440);
    y += alpha * (amount * (targetNote(exact, key) - exact) - y);
    shift[i] = Math.abs(y) * 100 < DEAD_CENTS ? 0 : y;
  }
  const frameAt = (p) => {
    const i = Math.round((p / sr - t0) / hopS);
    return i >= 0 && i < frames && f0[i] > 0 ? i : -1;
  };
  const unvoiced = UNVOICED_HOP_S * sr;
  const periodAt = (p) => { const i = frameAt(p); return i < 0 ? unvoiced : sr / f0[i]; };

  // Overlap-add: grains of the input, two periods long, placed one shifted period apart.
  // Where something is sung the grains are cut at analysis marks one input period apart,
  // anchored where the singing starts, so with no correction each grain goes back where it
  // came from and the audio is unchanged.
  const n = audio.length;
  const out = new Float64Array(n);
  const weight = new Float64Array(n);
  let mark = -1; // the current analysis mark; -1 when nothing is sung
  for (let s = 0; s < n + unvoiced;) {
    const i = frameAt(s);
    let centre, half;
    if (i < 0) { // nothing sung: the grain is the audio where it is
      mark = -1; centre = s; half = unvoiced;
    } else {
      if (mark < 0) mark = s;
      // move on to the next mark while it is nearer to where this grain goes
      for (let next = mark + periodAt(mark); Math.abs(next - s) <= Math.abs(mark - s); next = mark + periodAt(mark)) mark = next;
      centre = mark; half = periodAt(mark);
    }
    const from = Math.max(0, Math.ceil(s - half)), to = Math.min(n - 1, Math.floor(s + half));
    for (let d = from; d <= to; d++) {
      const j = d - s;
      const w = 0.5 + 0.5 * Math.cos((Math.PI * j) / half);
      out[d] += w * sample(audio, centre + j);
      weight[d] += w;
    }
    s += i < 0 ? unvoiced : half / 2 ** (shift[i] / 12);
  }
  const result = new Float32Array(n);
  for (let d = 0; d < n; d++) result[d] = weight[d] > 1e-6 ? out[d] / weight[d] : audio[d];
  return result;
}
