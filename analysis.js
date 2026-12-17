// The voice portrait: what a take sounds like, in numbers and plain words. Pitch and note,
// vibrato, tone balance and dynamics. Pure functions, no DOM: runs in the worker on the
// phone and under Node for the tests. voice_comp/analysis.py measures the same things the
// same way (mobile/test/parity.mjs holds the two together), so keep them in step.

import { fft, octaveSmooth, welch } from './dsp.js';

// Every number a measure or a verdict depends on. voice_comp/config.py has the same values
// under the same names with a PORTRAIT_ prefix; parity.mjs fails when they differ.
export const CONSTANTS = Object.freeze({
  PITCH_HOP_S: 0.01,          // one pitch value per 10 ms
  PITCH_MIN_HZ: 60,           // below a bass's low B
  PITCH_MAX_HZ: 1100,         // above a soprano's high C
  PITCH_RATE_HZ: 12000,       // the tracker works on the take brought down to about this rate
  PITCH_THRESHOLD: 0.2,       // YIN: a period counts when the difference falls below this
  PITCH_RANGE_DB: 30,         // a frame this far below the loud frames of the take is not sung (as SPEECH_RANGE_DB)
  PITCH_FLOOR_DB: -70,        // and neither is one below this
  VIBRATO_MIN_HZ: 4,
  VIBRATO_MAX_HZ: 8.5,
  VIBRATO_STEP_HZ: 0.1,       // rates that are tried (the peak is then placed between them)
  VIBRATO_MIN_RUN_S: 0.5,     // a note shorter than this does not show its vibrato
  VIBRATO_JUMP_CENTS: 200,    // a step this large between two frames is a new note
  VIBRATO_MIN_CENTS: 15,      // shallower than this is not heard as vibrato
  VIBRATO_MIN_SHARE: 0.4,     // how much of the note's movement has to be at the one rate
  VIBRATO_MIN_HELD_S: 1,      // with less held note than this, "no vibrato" is not said
  VIBRATO_SLOW_HZ: 4.8,       // slower is heard as a wobble,
  VIBRATO_FAST_HZ: 7,         // faster as a flutter,
  VIBRATO_WIDE_CENTS: 100,    // and more than a semitone each way as wide
  PITCH_MIN_VOICED_S: 0.3,    // less sung than this in the whole take: no note is named
  // tone: the long-term spectrum, smoothed over an octave, read on a grid of semitones
  TONE_NFFT: 8192,
  TONE_SMOOTH_OCTAVES: 1,
  TONE_GRID_HZ: [100, 16000],
  TONE_GRID_PER_OCTAVE: 12,
  TONE_MAX_SHARE: 0.45,       // of the sample rate: above it a recording holds nothing to read
  TONE_REFERENCE_HZ: [100, 8000], // each band is given against the median level in here
  TONE_BANDS: { warmth: [120, 250], mud: [250, 500], presence: [2000, 5000], sibilance: [5000, 9000], air: [9000, 16000] },
  // dB against that median: [too little below this, too much above this]. Ordinary speech
  // sits near warmth +9, mud +10, presence -13, sibilance -20, air -28.
  TONE_LIMITS: { warmth: [2, 16], mud: [null, 16], presence: [-21, -6], sibilance: [null, -12], air: [-38, -20] },
  TONE_WORDS: { warmth: ['thin', 'boomy'], mud: [null, 'muddy'], presence: ['dull', 'harsh'], sibilance: [null, 'sharp'], air: ['dark', 'airy'] },
  // dynamics: as speechLevel in dsp.js counts what is spoken
  LEVEL_FRAME_S: 0.01,
  SPEECH_RANGE_DB: 30,
  SPEECH_FLOOR_DB: -70,
  PHRASE_BLOCK_S: 0.4,        // the level of a phrase is read in blocks this long
  RANGE_EVEN_DB: 6,           // phrases within this of each other: even
  RANGE_WIDE_DB: 12,          // further apart than this: uneven
  CREST_LOW_DB: 5,            // peaks this little above the spoken level: squashed (a held note alone is 6 to 9)
  CREST_HIGH_DB: 24,          // this far above: peaky
});
/** The picture of the take over time (phone only): cells across and up, and what they span. */
export const SPECTROGRAM = Object.freeze({ COLS: 240, ROWS: 56, MIN_HZ: 60, MAX_HZ: 8000, RANGE_DB: 70, COL_S: 0.01 });
const C = CONSTANTS;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const DECIMATE_TAPS = 16; // per unit of the factor, each side of the centre: 8

// ---------------------------------------------------------------------------
// Note names
// ---------------------------------------------------------------------------
/** The note nearest to `hz` ({name: 'A4', midi: 69, cents: how far `hz` is above it, hz: the
 *  note's own frequency}), or null when there is no pitch. A4 = 440 Hz, equal temperament. */
export function noteName(hz) {
  if (!(hz > 0) || !Number.isFinite(hz)) return null;
  const exact = 69 + 12 * Math.log2(hz / 440);
  const midi = Math.round(exact);
  return {
    name: `${NOTE_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`,
    midi,
    cents: 100 * (exact - midi) + 0, // + 0: never -0
    hz: 440 * 2 ** ((midi - 69) / 12),
  };
}

// ---------------------------------------------------------------------------
// Pitch (YIN: de Cheveigné and Kawahara, 2002)
// ---------------------------------------------------------------------------
/** `audio` at 1/factor of its rate, low-passed first (windowed sinc, no delay). */
function decimate(audio, factor) {
  if (factor <= 1) return Float64Array.from(audio);
  const half = (DECIMATE_TAPS / 2) * factor;
  const taps = 2 * half + 1;
  const h = new Float64Array(taps);
  const fc = 0.45 / factor; // of the sample rate: just under the new half rate
  let sum = 0;
  for (let k = 0; k < taps; k++) {
    const m = k - half;
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
    h[k] = sinc * (0.5 - 0.5 * Math.cos((2 * Math.PI * (k + 1)) / (taps + 1)));
    sum += h[k];
  }
  for (let k = 0; k < taps; k++) h[k] /= sum;
  const n = Math.ceil(audio.length / factor);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const centre = i * factor;
    const from = Math.max(0, half - centre), to = Math.min(taps, audio.length + half - centre);
    let acc = 0;
    for (let k = from; k < to; k++) acc += h[k] * audio[centre + k - half];
    out[i] = acc;
  }
  return out;
}

/**
 * The pitch of a voice over time: {hopS, t0, f0}. f0[i] is the fundamental in Hz at
 * t0 + i * hopS seconds, or 0 where nothing is sung (a pause, a breath, an "s").
 * It is the period that is looked for, not the loudest overtone, so a weak fundamental or
 * hum under the voice does not move the note.
 */
export function pitchTrack(audio, sr) {
  const factor = Math.max(1, Math.floor(sr / C.PITCH_RATE_HZ));
  const rate = sr / factor;
  const hop = Math.max(1, Math.round(C.PITCH_HOP_S * rate));
  const maxLag = Math.floor(rate / C.PITCH_MIN_HZ);
  const minLag = Math.max(2, Math.floor(rate / C.PITCH_MAX_HZ));
  const win = Math.floor(1.5 * maxLag); // what is compared: a period and a half of the lowest note
  const span = win + maxLag;
  const empty = { hopS: hop / rate, t0: span / 2 / rate, f0: new Float32Array(0) };
  if (audio.length < span * factor) return empty;
  const x = decimate(audio, factor);
  if (x.length < span) return empty;
  const count = Math.floor((x.length - span) / hop) + 1;
  const f0 = new Float32Array(count);

  // which frames are loud enough to be sung at all
  const power = new Float64Array(count);
  for (let f = 0; f < count; f++) {
    let e = 0;
    for (let i = f * hop, end = i + span; i < end; i++) e += x[i] * x[i];
    power[f] = e / span;
  }
  const loud = Float64Array.from(power).sort()[Math.floor((count - 1) * 0.95)];
  const floor = Math.max(10 ** (C.PITCH_FLOOR_DB / 10), loud * 10 ** (-C.PITCH_RANGE_DB / 10));

  const d = new Float64Array(maxLag + 1);
  for (let f = 0; f < count; f++) {
    if (!(power[f] >= floor)) continue;
    const start = f * hop;
    // the difference between the frame and itself `lag` later, as a share of the average so far
    let running = 0;
    d[0] = 1;
    for (let lag = 1; lag <= maxLag; lag++) {
      let s = 0;
      for (let j = start, end = start + win; j < end; j++) { const v = x[j] - x[j + lag]; s += v * v; }
      running += s;
      d[lag] = running > 0 ? (s * lag) / running : 1;
    }
    // the first dip below the threshold, followed down to its lowest point
    let lag = minLag;
    while (lag < maxLag && d[lag] >= C.PITCH_THRESHOLD) lag++;
    if (lag >= maxLag) continue;
    while (lag + 1 < maxLag && d[lag + 1] < d[lag]) lag++;
    // between the samples: a parabola through the dip and its neighbours
    const a = d[lag - 1], b = d[lag], c = d[lag + 1];
    const bend = a - 2 * b + c;
    const shift = bend > 0 ? Math.min(1, Math.max(-1, (0.5 * (a - c)) / bend)) : 0;
    let period = lag + shift;
    // a short period is placed more exactly at a multiple of itself: the dip is there too
    const times = Math.floor((maxLag - 2) / period);
    if (times >= 2) {
      let far = Math.round(times * period);
      for (let m = Math.max(2, far - 2), end = Math.min(maxLag - 1, far + 2), low = Infinity; m <= end; m++) if (d[m] < low) { low = d[m]; far = m; }
      const a2 = d[far - 1], b2 = d[far], c2 = d[far + 1];
      const bend2 = a2 - 2 * b2 + c2;
      if (bend2 > 0 && b2 < 2 * C.PITCH_THRESHOLD) period = (far + Math.min(1, Math.max(-1, (0.5 * (a2 - c2)) / bend2))) / times;
    }
    const hz = rate / period;
    if (hz >= C.PITCH_MIN_HZ && hz <= C.PITCH_MAX_HZ) f0[f] = hz;
  }
  return { hopS: hop / rate, t0: span / 2 / rate, f0 };
}

// ---------------------------------------------------------------------------
// Vibrato
// ---------------------------------------------------------------------------
/**
 * The vibrato in a pitch track (`f0` in Hz, 0 = unvoiced, one value per `hopS` seconds):
 * {present, rateHz, depthCents, share, seconds}. depthCents is how far the pitch swings to
 * each side of the note; share is how much of the note's movement is at that one rate; seconds
 * is how much held note there was to look at. Each held note has its own slope taken out
 * first, so a slide or a slow drift is not counted.
 */
export function vibrato(f0, hopS) {
  const none = { present: false, rateHz: 0, depthCents: 0, share: 0, seconds: 0 };
  const minRun = Math.max(8, Math.round(C.VIBRATO_MIN_RUN_S / hopS));
  const rates = [];
  for (let k = 0; C.VIBRATO_MIN_HZ + k * C.VIBRATO_STEP_HZ <= C.VIBRATO_MAX_HZ + 1e-9; k++) rates.push(C.VIBRATO_MIN_HZ + k * C.VIBRATO_STEP_HZ);
  const power = new Float64Array(rates.length);
  let weight = 0, window = 0, moved = 0, frames = 0;

  const cents = new Float64Array(f0.length);
  for (let i = 0; i < f0.length; i++) cents[i] = f0[i] > 0 ? 1200 * Math.log2(f0[i] / 440) : NaN;
  const piece = (from, to) => {
    const n = to - from;
    // take out the note and its slope (least squares), then a Hann window
    let sy = 0, sty = 0;
    const mid = (n - 1) / 2;
    for (let i = 0; i < n; i++) { sy += cents[from + i]; sty += (i - mid) * cents[from + i]; }
    const slope = sty / ((n * (n * n - 1)) / 12), mean = sy / n;
    const r = new Float64Array(n);
    let s = 0;
    for (let i = 0; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n);
      r[i] = w * (cents[from + i] - mean - slope * (i - mid));
      s += w;
      window += w * w;
      moved += r[i] * r[i];
    }
    weight += s * s;
    frames += n;
    for (let k = 0; k < rates.length; k++) {
      const step = 2 * Math.PI * rates[k] * hopS;
      let re = 0, im = 0;
      for (let i = 0; i < n; i++) { re += r[i] * Math.cos(step * i); im -= r[i] * Math.sin(step * i); }
      power[k] += re * re + im * im;
    }
  };
  // a held note, [from, to), in pieces of half a second to a second: over so short a time a
  // drift in pitch is all but a straight line, and comes out with the slope
  const run = (from, to) => {
    const pieces = Math.floor((to - from) / minRun);
    for (let p = 0; p < pieces; p++) piece(from + Math.round((p * (to - from)) / pieces), from + Math.round(((p + 1) * (to - from)) / pieces));
  };
  let from = -1;
  for (let i = 0; i <= f0.length; i++) {
    const on = i < f0.length && f0[i] > 0;
    const joined = on && from >= 0 && Math.abs(cents[i] - cents[i - 1]) <= C.VIBRATO_JUMP_CENTS;
    if (from >= 0 && !joined) { run(from, i); from = -1; }
    if (on && from < 0) from = i;
  }
  if (!(weight > 0) || !(moved > 0)) return { ...none, seconds: frames * hopS };

  let best = 0;
  for (let k = 1; k < rates.length; k++) if (power[k] > power[best]) best = k;
  // strongest at the edge of the range: the movement is slower or faster than vibrato
  if (best === 0 || best === rates.length - 1) return { ...none, seconds: frames * hopS };
  const a = power[best - 1], b = power[best], c = power[best + 1];
  const bend = a - 2 * b + c;
  const shift = bend < 0 ? Math.min(1, Math.max(-1, (0.5 * (a - c)) / bend)) : 0;
  const peak = b - 0.25 * (a - c) * shift;
  const depth = 2 * Math.sqrt(peak / weight);
  const share = Math.min(1, (0.5 * depth * depth * window) / moved);
  if (depth < C.VIBRATO_MIN_CENTS || share < C.VIBRATO_MIN_SHARE) return { ...none, share, seconds: frames * hopS };
  return { present: true, rateHz: rates[best] + shift * C.VIBRATO_STEP_HZ, depthCents: depth, share, seconds: frames * hopS };
}

// ---------------------------------------------------------------------------
// Tone balance
// ---------------------------------------------------------------------------
const percentile = (sorted, q) => sorted[Math.floor((sorted.length - 1) * q)];

/**
 * How the voice is spread over the spectrum: {bands: {warmth, mud, presence, sibilance, air},
 * medianDb}. Each band is its level in dB against the median level of this same take between
 * 100 Hz and 8 kHz, so a loud take and a quiet one read the same. A band the sample rate
 * cannot hold is null; so are all of them for silence.
 */
export function toneBalance(audio, sr) {
  const bands = Object.fromEntries(Object.keys(C.TONE_BANDS).map((k) => [k, null]));
  const none = { bands, medianDb: null };
  if (audio.length < 256) return none;
  const { freqs, power } = welch(audio, sr, C.TONE_NFFT);
  if (!(power.reduce((a, v) => a + v, 0) > 0)) return none;
  const smooth = octaveSmooth(freqs, power, C.TONE_SMOOTH_OCTAVES);
  const top = Math.min(C.TONE_GRID_HZ[1], C.TONE_MAX_SHARE * sr);
  const binHz = freqs[1] - freqs[0];
  const grid = [], level = [];
  for (let i = 0; ; i++) {
    const hz = C.TONE_GRID_HZ[0] * 2 ** (i / C.TONE_GRID_PER_OCTAVE);
    if (hz > top) break;
    const at = hz / binHz, k = Math.min(freqs.length - 2, Math.floor(at));
    grid.push(hz);
    level.push(10 * Math.log10(smooth[k] + (smooth[k + 1] - smooth[k]) * (at - k) + 1e-30));
  }
  const inside = ([lo, hi]) => level.filter((_, i) => grid[i] >= lo && grid[i] < hi);
  const reference = inside([C.TONE_REFERENCE_HZ[0], C.TONE_REFERENCE_HZ[1] * (1 + 1e-9)]).sort((a, b) => a - b);
  if (!reference.length) return none;
  const medianDb = percentile(reference, 0.5);
  for (const [name, band] of Object.entries(C.TONE_BANDS)) {
    const values = inside(band);
    if (band[1] <= top && values.length) bands[name] = values.reduce((a, v) => a + v, 0) / values.length - medianDb;
  }
  return { bands, medianDb };
}

// ---------------------------------------------------------------------------
// Dynamics
// ---------------------------------------------------------------------------
/**
 * How the level moves: {levelDb, peakDb, crestDb, rangeDb, spokenShare}. levelDb is the RMS of
 * the spoken parts (speechLevel in dsp.js), crestDb how far the highest peak is above it,
 * rangeDb how far apart the quiet and the loud phrases are, spokenShare how much of the take
 * is voice and not pause.
 */
export function dynamics(audio, sr) {
  const frame = Math.max(1, Math.floor(C.LEVEL_FRAME_S * sr));
  const count = Math.max(1, Math.ceil(audio.length / frame));
  const power = new Float64Array(count);
  let peak = 0;
  for (let f = 0; f < count; f++) {
    let e = 0;
    for (let i = f * frame, end = Math.min(audio.length, i + frame); i < end; i++) { e += audio[i] * audio[i]; if (Math.abs(audio[i]) > peak) peak = Math.abs(audio[i]); }
    power[f] = e / frame;
  }
  const loud = percentile(Float64Array.from(power).sort(), 0.95);
  const floor = Math.max(10 ** (C.SPEECH_FLOOR_DB / 10), loud * 10 ** (-C.SPEECH_RANGE_DB / 10));
  let sum = 0, spoken = 0;
  for (let f = 0; f < count; f++) if (power[f] >= floor) { sum += power[f]; spoken++; }
  // the level of each stretch of 0.4 s that is mostly voice
  const block = Math.max(1, Math.round(C.PHRASE_BLOCK_S / C.LEVEL_FRAME_S));
  const levels = [];
  for (let b = 0; b + block <= count; b += block) {
    let s = 0, n = 0;
    for (let f = b; f < b + block; f++) if (power[f] >= floor) { s += power[f]; n++; }
    if (2 * n >= block) levels.push(10 * Math.log10(s / n));
  }
  levels.sort((a, b) => a - b);
  const levelDb = 10 * Math.log10((spoken ? sum / spoken : 0) + 1e-12);
  const peakDb = 20 * Math.log10(peak + 1e-12);
  return {
    levelDb, peakDb, crestDb: peakDb - levelDb,
    rangeDb: levels.length >= 2 ? percentile(levels, 0.95) - percentile(levels, 0.05) : 0,
    spokenShare: audio.length ? spoken / count : 0,
  };
}

// ---------------------------------------------------------------------------
// Verdicts: the measures in plain words
// ---------------------------------------------------------------------------
const TONE_TEXT = {
  thin: 'Thin: little body below 250 Hz.',
  boomy: 'Boomy: a lot of low end between 120 and 250 Hz.',
  muddy: 'Muddy: a build-up between 250 and 500 Hz.',
  dull: 'Dull: little presence between 2 and 5 kHz, so words are harder to make out.',
  harsh: 'Harsh: a lot between 2 and 5 kHz.',
  sharp: 'Sharp esses: a lot between 5 and 9 kHz (the de-esser tames it).',
  dark: 'Dark: little air above 9 kHz.',
  airy: 'Airy: a bright top end above 9 kHz.',
};

/**
 * What the measures of a portrait mean, as [{kind, key, text}] in the order pitch, vibrato,
 * tone, dynamics. Takes {pitch, vibrato, tone, dynamics} as portrait() returns them; a part
 * that is missing, or has nothing to go on, says nothing.
 */
export function verdicts({ pitch, vibrato: vib, tone, dynamics: dyn } = {}) {
  const out = [];
  const say = (kind, key, text) => out.push({ kind, key, text });
  if (pitch) {
    const note = noteName(pitch.medianHz);
    if (!note) say('pitch', 'pitch-none', 'No clear pitch: nothing is sung or spoken for long enough to name a note.');
    else {
      const low = noteName(pitch.lowHz), high = noteName(pitch.highHz);
      const span = low && high && low.midi !== high.midi ? `mostly between ${low.name} and ${high.name}` : 'held there';
      say('pitch', 'pitch', `Centred on ${note.name} (${Math.round(pitch.medianHz)} Hz), ${span}.`);
    }
  }
  if (vib) {
    const what = `${vib.rateHz.toFixed(1)} Hz, ${Math.round(vib.depthCents)} cents each way`;
    if (!vib.present) {
      if (vib.seconds >= C.VIBRATO_MIN_HELD_S) say('vibrato', 'vibrato-none', 'No vibrato: held notes stay straight.');
    } else if (vib.rateHz < C.VIBRATO_SLOW_HZ) say('vibrato', 'vibrato-slow', `Slow vibrato (${what}): it can sound like a wobble.`);
    else if (vib.rateHz > C.VIBRATO_FAST_HZ) say('vibrato', 'vibrato-fast', `Fast vibrato (${what}): it can sound like a flutter.`);
    else if (vib.depthCents > C.VIBRATO_WIDE_CENTS) say('vibrato', 'vibrato-wide', `Wide vibrato (${what}): more than a semitone to each side.`);
    else say('vibrato', 'vibrato-natural', `Vibrato of ${what}: an even, natural rate.`);
  }
  if (tone) {
    let measured = 0, named = 0;
    for (const [band, [low, high]] of Object.entries(C.TONE_LIMITS)) {
      const value = tone.bands[band];
      if (value === null || value === undefined) continue;
      measured++;
      const key = low !== null && value < low ? C.TONE_WORDS[band][0] : high !== null && value > high ? C.TONE_WORDS[band][1] : null;
      if (key) { named++; say('tone', key, TONE_TEXT[key]); }
    }
    if (measured && !named) say('tone', 'balanced', 'Balanced tone: no part of the voice stands out or is missing.');
  }
  if (dyn && dyn.spokenShare > 0) {
    const range = Math.round(dyn.rangeDb), crest = Math.round(dyn.crestDb);
    if (dyn.rangeDb < C.RANGE_EVEN_DB) say('dynamics', 'even', `Even level: phrases stay within ${range} dB of each other.`);
    else if (dyn.rangeDb > C.RANGE_WIDE_DB) say('dynamics', 'uneven', `Uneven level: phrases are ${range} dB apart (the leveller evens them out).`);
    else say('dynamics', 'natural', `Natural dynamics: phrases move over ${range} dB.`);
    if (dyn.crestDb < C.CREST_LOW_DB) say('dynamics', 'squashed', `Squashed: peaks are only ${crest} dB above the voice, as after heavy limiting.`);
    else if (dyn.crestDb > C.CREST_HIGH_DB) say('dynamics', 'peaky', `Peaky: peaks are ${crest} dB above the voice, so it cannot be made loud without limiting.`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The portrait
// ---------------------------------------------------------------------------
/** A small picture of the take: {cols, rows, minHz, maxHz, duration, data}. data[col * rows +
 *  row] is 0-255 (255 = the loudest cell, 0 = 70 dB below it or less), rows from low to high
 *  on a log frequency scale, columns evenly over the take. */
function spectrogram(audio, sr) {
  const { ROWS: rows, MIN_HZ: minHz, MAX_HZ: maxHz } = SPECTROGRAM;
  const duration = audio.length / sr;
  const cols = Math.min(SPECTROGRAM.COLS, Math.max(1, Math.round(duration / SPECTROGRAM.COL_S)));
  const nfft = 2 ** Math.round(Math.log2(sr * 0.085)); // about 85 ms: 4096 at 48 kHz
  const win = Float64Array.from({ length: nfft }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nfft));
  const re = new Float64Array(nfft), im = new Float64Array(nfft);
  const cells = new Float64Array(cols * rows);
  const edge = (r) => (minHz * (maxHz / minHz) ** (r / rows) * nfft) / sr; // in bins
  let max = 0;
  for (let c = 0; c < cols; c++) {
    const start = Math.round(((c + 0.5) * audio.length) / cols - nfft / 2);
    im.fill(0);
    let any = false;
    for (let i = 0; i < nfft; i++) {
      const v = start + i >= 0 && start + i < audio.length ? audio[start + i] : 0;
      re[i] = v * win[i];
      if (v) any = true;
    }
    if (!any) continue;
    fft(re, im);
    const power = (k) => (k < nfft / 2 ? re[k] * re[k] + im[k] * im[k] : 0);
    for (let r = 0; r < rows; r++) {
      const lo = edge(r), hi = edge(r + 1);
      let p = 0;
      for (let k = Math.ceil(lo); k < hi; k++) p = Math.max(p, power(k));
      if (Math.ceil(lo) >= hi) { // narrower than a bin: between the two it lies in
        const at = (lo + hi) / 2, k = Math.floor(at);
        p = power(k) + (power(k + 1) - power(k)) * (at - k);
      }
      cells[c * rows + r] = p;
      if (p > max) max = p;
    }
  }
  const data = new Uint8Array(cols * rows);
  if (max > 0) {
    for (let i = 0; i < data.length; i++) {
      const db = 10 * Math.log10(cells[i] / max + 1e-30);
      data[i] = Math.round(255 * Math.min(1, Math.max(0, 1 + db / SPECTROGRAM.RANGE_DB)));
    }
  }
  return { cols, rows, minHz, maxHz, duration, data };
}

/** Where a track sits: its median, the range most of it stays in, and how much is voiced. */
export function pitchSummary(track) {
  const voiced = Float64Array.from(track.f0).filter((f) => f > 0).sort();
  const enough = voiced.length * track.hopS >= C.PITCH_MIN_VOICED_S;
  const medianHz = enough ? percentile(voiced, 0.5) : 0;
  return {
    voicedShare: track.f0.length ? voiced.length / track.f0.length : 0,
    medianHz,
    lowHz: enough ? percentile(voiced, 0.05) : 0,
    highHz: enough ? percentile(voiced, 0.95) : 0,
    note: noteName(medianHz),
  };
}

/**
 * Everything about one take in one call: {sr, duration, pitch, vibrato, tone, dynamics,
 * spectrogram, verdicts}. pitch holds the track itself (hopS, t0, f0) and where it sits
 * (medianHz, lowHz, highHz, note, voicedShare).
 */
export function portrait(audio, sr) {
  const track = pitchTrack(audio, sr);
  const measures = {
    pitch: { ...track, ...pitchSummary(track) },
    vibrato: vibrato(track.f0, track.hopS),
    tone: toneBalance(audio, sr),
    dynamics: dynamics(audio, sr),
  };
  return { sr, duration: audio.length / sr, ...measures, spectrogram: spectrogram(audio, sr), verdicts: verdicts(measures) };
}

// ---------------------------------------------------------------------------
// The read-outs of the card
// ---------------------------------------------------------------------------
const signed = (v, digits = 0) => `${v < 0 ? '−' : '+'}${Math.abs(v).toFixed(digits)}`;
const listed = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : `${xs[0]}`);

/**
 * The hum line: what detectHum measured in the take (`found`: {hz, db, harmonics}) and what
 * the hum setting (`humHz`: 0 or nothing = off, 50, 60 or 'auto') does about it, as
 * {key, text}. It is the measurement that is reported, never the setting alone; null when
 * nothing was measured.
 */
export function humReport(found, humHz) {
  if (!found) return null;
  const set = humHz === 'auto' ? 'auto' : Number(humHz) || 0;
  if (!(found.hz > 0)) {
    return set && set !== 'auto'
      ? { key: 'hum-none-removing', text: `No mains hum found in the take, though hum removal is set to ${set} Hz.` }
      : { key: 'hum-none', text: 'No mains hum found in the take.' };
  }
  const lines = (found.harmonics?.length ? found.harmonics : [1]).map((h) => h * found.hz);
  const what = `${found.hz} Hz mains hum found in the take, ${Math.round(found.db)} dB above what surrounds it (at ${listed(lines)} Hz)`;
  if (set === 'auto' || set === found.hz) return { key: 'hum-removed', text: `${what}: it is being removed.` };
  if (set) return { key: 'hum-other', text: `${what}, but hum removal is set to ${set} Hz and misses it.` };
  return { key: 'hum-found', text: `${what}: it is not being removed.` };
}

/**
 * The numbers of a portrait as rows of {label, text} for the card. `hum` is detectHum of the
 * take and `humHz` the hum setting (see humReport); `speechDb` the level of the spoken parts,
 * when it was measured apart from the portrait. A dash where there is nothing to show.
 */
export function facts(p, { hum, humHz, speechDb } = {}) {
  const rows = [];
  const row = (label, text) => rows.push({ label, text });
  const note = p.pitch?.note;
  row('Note', note ? `${note.name} ${signed(note.cents)} cents · ${Math.round(p.pitch.medianHz)} Hz` : '—');
  const low = noteName(p.pitch?.lowHz), high = noteName(p.pitch?.highHz);
  row('Range', note && low && high ? `${low.name} to ${high.name}` : '—');
  const vib = p.vibrato;
  row('Vibrato', vib?.present ? `${vib.rateHz.toFixed(1)} Hz, ±${Math.round(vib.depthCents)} cents` : vib && vib.seconds >= C.VIBRATO_MIN_HELD_S ? 'none' : '—');
  const bands = Object.entries(p.tone?.bands || {}).filter(([, v]) => v !== null);
  row('Tone', bands.length ? `${bands.map(([name, v]) => `${name} ${signed(v)}`).join(', ')} dB` : '—');
  const dyn = p.dynamics;
  row('Level', dyn && dyn.spokenShare > 0
    ? `${signed(speechDb ?? dyn.levelDb, 1).replace('+', '')} dBFS, peaks ${Math.round(dyn.crestDb)} dB above, phrases ${Math.round(dyn.rangeDb)} dB apart` : '—');
  const humLine = humReport(hum, humHz);
  if (humLine) row('Hum', humLine.text);
  return rows;
}
