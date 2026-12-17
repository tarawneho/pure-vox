// The voice portrait: pitch, note name, vibrato (and, further down, tone, dynamics and the
// plain-words verdicts). Usage: node mobile/test/analysis.mjs
import assert from 'node:assert/strict';
import * as an from '../analysis.js';

const sr = 48000;
const tests = {};

// ---- helpers --------------------------------------------------------------------------------
let seed = 7;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
const sine = (hz, seconds, amp = 0.3, rate = sr) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
const add = (...xs) => Float32Array.from(xs[0], (_, i) => xs.reduce((s, x) => s + (x[i] || 0), 0));
const noise = (seconds, amp = 0.1, rate = sr) => Float32Array.from({ length: Math.round(seconds * rate) }, () => 2 * amp * rand());
const hzOf = (midi) => 440 * 2 ** ((midi - 69) / 12);
const cents = (a, b) => 1200 * Math.log2(a / b);

/**
 * A sung note: a fundamental with harmonics (as voice() in vocal.mjs), at a known pitch with a
 * known vibrato. `rate` Hz and `depth` cents (peak, each side of the note); `glide` cents of slow
 * drift at 0.7 Hz; `weights(h)` is the level of harmonic h; `spread` turns the harmonics against
 * each other, so the wave has the peaks of a voice and not those of a sawtooth.
 */
function note(seconds, f0, { rate = 0, depth = 0, glide = 0, amp = 0.2, harmonics = 12, weights = (h) => 1 / h, at = sr, spread = 0 } = {}) {
  const n = Math.round(seconds * at);
  const out = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / at;
    const off = depth * Math.sin(2 * Math.PI * rate * t) + glide * Math.sin(2 * Math.PI * 0.7 * t);
    const f = f0 * 2 ** (off / 1200);
    phase += (2 * Math.PI * f) / at;
    for (let h = 1; h <= harmonics; h++) if (h * f < 0.45 * at) out[i] += amp * weights(h) * Math.sin(h * phase + spread * h * h);
  }
  return out;
}
/** The voiced frames of a track, and their median. */
const voiced = (track) => Array.from(track.f0).filter((f) => f > 0);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[(s.length - 1) >> 1] : 0; };
const share = (track) => (track.f0.length ? voiced(track).length / track.f0.length : 0);

// ---- note names -----------------------------------------------------------------------------
tests['a frequency is named as its note, with how far off it is in cents'] = () => {
  assert.deepEqual({ ...an.noteName(440) }, { name: 'A4', midi: 69, cents: 0, hz: 440 });
  assert.equal(an.noteName(261.63).name, 'C4');
  assert.equal(an.noteName(82.41).name, 'E2');
  assert.equal(an.noteName(1046.5).name, 'C6');
  assert.equal(an.noteName(hzOf(61)).name, 'C#4');
  const sharp = an.noteName(440 * 2 ** (30 / 1200));
  assert.equal(sharp.name, 'A4');
  assert.ok(Math.abs(sharp.cents - 30) < 1e-6, `${sharp.cents}`);
  const flat = an.noteName(440 * 2 ** (-40 / 1200));
  assert.equal(flat.name, 'A4');
  assert.ok(Math.abs(flat.cents + 40) < 1e-6);
  // past half way it is the next note, flat
  const next = an.noteName(440 * 2 ** (60 / 1200));
  assert.equal(next.name, 'A#4');
  assert.ok(Math.abs(next.cents + 40) < 1e-6);
  assert.ok(Math.abs(next.hz - hzOf(70)) < 1e-9, 'hz is the note itself, not what was sung');
};

tests['no note for no pitch'] = () => {
  assert.equal(an.noteName(0), null);
  assert.equal(an.noteName(-5), null);
  assert.equal(an.noteName(NaN), null);
};

// ---- pitch ----------------------------------------------------------------------------------
tests['the track is one value per 10 ms, at the times it says'] = () => {
  const track = an.pitchTrack(note(2, 220), sr);
  assert.ok(Math.abs(track.hopS - 0.01) < 1e-9, `hop ${track.hopS}`);
  assert.ok(track.f0 instanceof Float32Array);
  assert.ok(track.t0 > 0 && track.t0 < 0.05, `first frame at ${track.t0}`);
  const end = track.t0 + (track.f0.length - 1) * track.hopS;
  assert.ok(end > 1.9 && end <= 2, `last frame at ${end}`);
};

tests['a sung note is found within 5 cents, from a low E2 to a high C6'] = () => {
  for (const midi of [40, 45, 52, 57, 60, 64, 69, 76, 84]) {
    const want = hzOf(midi);
    const track = an.pitchTrack(note(1.5, want), sr);
    assert.ok(share(track) > 0.95, `${an.noteName(want).name}: only ${(100 * share(track)).toFixed(0)}% voiced`);
    const got = median(voiced(track));
    assert.ok(Math.abs(cents(got, want)) < 5, `${an.noteName(want).name}: ${got.toFixed(2)} Hz, ${cents(got, want).toFixed(1)} cents off`);
    assert.equal(an.noteName(got).name, an.noteName(want).name);
    // every frame, not only the middle one: no jumps to the octave
    for (const f of voiced(track)) assert.ok(Math.abs(cents(f, want)) < 20, `a frame at ${f.toFixed(1)} Hz for ${want.toFixed(1)}`);
  }
};

tests['a note sung 30 cents flat is reported 30 cents flat'] = () => {
  const track = an.pitchTrack(note(1.5, 220 * 2 ** (-30 / 1200)), sr);
  const found = an.noteName(median(voiced(track)));
  assert.equal(found.name, 'A3');
  assert.ok(Math.abs(found.cents + 30) < 5, `${found.cents.toFixed(1)} cents`);
};

tests['the note is the fundamental, not its loudest harmonic'] = () => {
  // the 2nd and 3rd harmonics four times the fundamental: the loudest FFT bin is not the note
  const strong = note(1.5, 196, { weights: (h) => (h === 1 ? 0.25 : h <= 3 ? 1 : 1 / h) });
  const got = median(voiced(an.pitchTrack(strong, sr)));
  assert.ok(Math.abs(cents(got, 196)) < 5, `${got.toFixed(1)} Hz`);
};

tests['mains hum under the voice does not become the note'] = () => {
  const take = add(note(1.5, 233.08), sine(60, 1.5, 0.03), sine(120, 1.5, 0.02), noise(1.5, 0.003));
  const got = median(voiced(an.pitchTrack(take, sr)));
  assert.ok(Math.abs(cents(got, 233.08)) < 5, `${got.toFixed(1)} Hz`);
};

tests['silence, hiss and too little audio have no pitch'] = () => {
  assert.equal(voiced(an.pitchTrack(new Float32Array(sr), sr)).length, 0, 'silence');
  assert.ok(share(an.pitchTrack(noise(2, 0.1), sr)) < 0.03, `hiss: ${(100 * share(an.pitchTrack(noise(2, 0.1), sr))).toFixed(1)}% voiced`);
  assert.equal(an.pitchTrack(new Float32Array(100), sr).f0.length, 0);
  assert.equal(an.pitchTrack(new Float32Array(0), sr).f0.length, 0);
};

tests['the pauses between phrases are unvoiced, the phrases are not'] = () => {
  const x = note(4, 175);
  for (let i = 0; i < x.length; i++) { const t = (i / sr) % 2; x[i] *= t < 1.2 ? Math.min(1, t / 0.02, (1.2 - t) / 0.02) : 0; }
  const take = add(x, noise(4, 0.001));
  const track = an.pitchTrack(take, sr);
  const at = (from, to) => Array.from(track.f0).filter((_, i) => { const t = track.t0 + i * track.hopS; return t >= from && t < to; });
  const sung = at(0.1, 1.1), pause = at(1.3, 1.9);
  assert.ok(sung.filter((f) => f > 0).length / sung.length > 0.98, 'the phrase is voiced');
  assert.equal(pause.filter((f) => f > 0).length, 0, 'the pause is not');
};

tests['hum left in the pauses is not read as a low note'] = () => {
  const x = note(4, 175);
  for (let i = 0; i < x.length; i++) { const t = (i / sr) % 2; x[i] *= t < 1.2 ? Math.min(1, t / 0.02, (1.2 - t) / 0.02) : 0; }
  // 60 Hz and its overtones, 35 dB under the voice, all the way through
  const take = add(x, sine(60, 4, 0.004), sine(120, 4, 0.002), sine(180, 4, 0.001));
  const track = an.pitchTrack(take, sr);
  const low = voiced(track).filter((f) => f < 100);
  assert.equal(low.length, 0, `${low.length} frames at ${low[0]?.toFixed(0)} Hz`);
  assert.ok(Math.abs(cents(an.pitchSummary(track).lowHz, 175)) < 10, `the range starts at ${an.pitchSummary(track).lowHz.toFixed(1)} Hz`);
};

tests['pitch is found at other sample rates too'] = () => {
  for (const rate of [16000, 44100, 96000]) {
    const got = median(voiced(an.pitchTrack(note(1.5, 329.63, { at: rate }), rate)));
    assert.ok(Math.abs(cents(got, 329.63)) < 5, `${rate} Hz: ${got.toFixed(2)} Hz`);
  }
};

tests['the input is not written to'] = () => {
  const x = note(1, 220);
  const before = x.slice();
  an.pitchTrack(x, sr);
  assert.deepEqual(x, before);
};

// ---- vibrato --------------------------------------------------------------------------------
tests['vibrato: its rate within 0.2 Hz and its depth within 15%'] = () => {
  for (const [rate, depth] of [[5.5, 50], [4.5, 30], [6.5, 80], [7, 40]]) {
    const track = an.pitchTrack(note(3, 220, { rate, depth }), sr);
    const v = an.vibrato(track.f0, track.hopS);
    assert.equal(v.present, true, `${rate} Hz, ${depth} cents: not found`);
    assert.ok(Math.abs(v.rateHz - rate) < 0.2, `rate ${v.rateHz.toFixed(2)} for ${rate}`);
    assert.ok(Math.abs(v.depthCents - depth) < 0.15 * depth, `depth ${v.depthCents.toFixed(1)} for ${depth}`);
    // and the note is still the note: vibrato goes as far above it as below
    assert.ok(Math.abs(cents(median(voiced(track)), 220)) < 0.6 * depth);
    assert.equal(an.noteName(median(voiced(track))).name, 'A3');
  }
};

tests['a steady note has no vibrato'] = () => {
  const track = an.pitchTrack(note(3, 220), sr);
  const v = an.vibrato(track.f0, track.hopS);
  assert.equal(v.present, false);
  assert.equal(v.rateHz, 0);
  assert.equal(v.depthCents, 0);
};

tests['a slow drift in pitch is not vibrato, and vibrato on top of one is still found'] = () => {
  const drift = an.pitchTrack(note(4, 220, { glide: 120 }), sr);
  assert.equal(an.vibrato(drift.f0, drift.hopS).present, false, 'a 0.7 Hz glide was called vibrato');
  const both = an.pitchTrack(note(4, 220, { glide: 120, rate: 5.5, depth: 50 }), sr);
  const v = an.vibrato(both.f0, both.hopS);
  assert.equal(v.present, true);
  assert.ok(Math.abs(v.rateHz - 5.5) < 0.2, `rate ${v.rateHz.toFixed(2)}`);
  assert.ok(Math.abs(v.depthCents - 50) < 10, `depth ${v.depthCents.toFixed(1)}`);
};

tests['vibrato is found in phrases with pauses between them, and not in what is too short'] = () => {
  const x = note(6, 262, { rate: 6, depth: 45 });
  for (let i = 0; i < x.length; i++) { const t = (i / sr) % 2; x[i] *= t < 1.4 ? Math.min(1, t / 0.02, (1.4 - t) / 0.02) : 0; }
  const track = an.pitchTrack(x, sr);
  const v = an.vibrato(track.f0, track.hopS);
  assert.equal(v.present, true);
  assert.ok(Math.abs(v.rateHz - 6) < 0.2, `rate ${v.rateHz.toFixed(2)}`);
  assert.ok(Math.abs(v.depthCents - 45) < 9, `depth ${v.depthCents.toFixed(1)}`);
  // nothing to go on: no frames, all unvoiced, a note of a fifth of a second
  assert.equal(an.vibrato(new Float32Array(0), 0.01).present, false);
  assert.equal(an.vibrato(new Float32Array(300), 0.01).present, false);
  const short = an.pitchTrack(note(0.2, 220, { rate: 6, depth: 50 }), sr);
  assert.equal(an.vibrato(short.f0, short.hopS).present, false);
};

// ---- tone balance ---------------------------------------------------------------------------
// The long-term spectrum of ordinary speech (dB per Hz, any reference), after Byrne et al. 1994.
const SPEECH = [[100, 34], [250, 36], [500, 35], [1000, 25], [2000, 17], [4000, 11], [8000, 4], [16000, -7], [24000, -14]];
function speechDb(hz) {
  if (hz <= SPEECH[0][0]) return SPEECH[0][1];
  for (let i = 1; i < SPEECH.length; i++) {
    const [f1, d1] = SPEECH[i - 1], [f2, d2] = SPEECH[i];
    if (hz <= f2) return d1 + ((d2 - d1) * Math.log(hz / f1)) / Math.log(f2 / f1);
  }
  return SPEECH[SPEECH.length - 1][1];
}
/** A voice with the spectrum of ordinary speech, then `change(hz)` dB on top of it. */
const made = new Map();
function shaped(name, change = () => 0, { at = sr, seconds = 2 } = {}) {
  if (!made.has(name)) made.set(name, note(seconds, 110, { at, harmonics: 200, amp: 0.02, weights: (h) => 10 ** ((speechDb(110 * h) - 36 + change(110 * h)) / 20) }));
  return made.get(name);
}
const within = (lo, hi, dB) => (hz) => (hz >= lo && hz < hi ? dB : 0);
const toneKeys = (audio, rate = sr) => an.verdicts({ tone: an.toneBalance(audio, rate) }).filter((v) => v.kind === 'tone').map((v) => v.key);

tests['an ordinary voice is balanced, whatever its level'] = () => {
  const x = shaped('plain');
  const tone = an.toneBalance(x, sr);
  assert.deepEqual(Object.keys(tone.bands), ['warmth', 'mud', 'presence', 'sibilance', 'air']);
  assert.deepEqual(toneKeys(x), ['balanced'], JSON.stringify(tone.bands));
  // each band is given against the middle of this voice's own spectrum, so level does not matter
  const quiet = an.toneBalance(x.map((v) => 0.05 * v), sr);
  for (const k of Object.keys(tone.bands)) assert.ok(Math.abs(tone.bands[k] - quiet.bands[k]) < 0.01, `${k} moved with the level`);
  assert.ok(tone.bands.warmth > tone.bands.presence && tone.bands.presence > tone.bands.sibilance && tone.bands.sibilance > tone.bands.air, 'a voice falls away towards the top');
};

tests['too much or too little in a band is named'] = () => {
  const plain = an.toneBalance(shaped('plain'), sr).bands;
  const cases = [
    ['muddy', 'mud', within(250, 500, 12), 1],
    ['boomy', 'warmth', within(100, 250, 12), 1],
    ['thin', 'warmth', within(0, 300, -14), -1],
    ['harsh', 'presence', within(2000, 5000, 12), 1],
    ['dull', 'presence', within(1800, 5500, -14), -1],
    ['sharp', 'sibilance', within(5000, 9000, 14), 1],
    ['airy', 'air', within(9000, 24000, 14), 1],
    ['dark', 'air', within(8000, 24000, -18), -1],
  ];
  for (const [key, band, change, sign] of cases) {
    const x = shaped(key, change);
    const tone = an.toneBalance(x, sr);
    assert.ok(sign * (tone.bands[band] - plain[band]) > 6, `${key}: ${band} moved ${(tone.bands[band] - plain[band]).toFixed(1)} dB`);
    assert.ok(toneKeys(x).includes(key), `${key}: said ${toneKeys(x).join(', ')} (${JSON.stringify(tone.bands)})`);
    assert.ok(!toneKeys(x).includes('balanced'));
  }
};

tests['a band the recording cannot hold is left out, not called dark'] = () => {
  const x = shaped('16k', () => 0, { at: 16000 });
  const tone = an.toneBalance(x, 16000);
  assert.equal(tone.bands.air, null);
  assert.equal(tone.bands.sibilance, null);
  assert.ok(Number.isFinite(tone.bands.presence));
  assert.ok(!toneKeys(x, 16000).includes('dark'));
  // and nothing at all from silence or a few samples
  for (const none of [new Float32Array(sr), new Float32Array(10)]) {
    assert.deepEqual(Object.values(an.toneBalance(none, sr).bands), [null, null, null, null, null]);
    assert.deepEqual(toneKeys(none), []);
  }
};

// ---- dynamics -------------------------------------------------------------------------------
/** Phrases of 1.2 s with 0.5 s pauses, each at its own level (dB), over a little hiss. */
function phrases(levels, f0 = 150) {
  const x = note(levels.length * 1.7, f0, { spread: 2.1 });
  for (let i = 0; i < x.length; i++) {
    const t = (i / sr) % 1.7, k = Math.floor(i / sr / 1.7);
    x[i] *= t < 1.2 ? 10 ** ((levels[k] ?? 0) / 20) * Math.min(1, t / 0.02, (1.2 - t) / 0.02) : 0;
  }
  return add(x, noise(levels.length * 1.7, 0.0005));
}
const dynKeys = (audio) => an.verdicts({ dynamics: an.dynamics(audio, sr) }).filter((v) => v.kind === 'dynamics').map((v) => v.key);

tests['the level is that of the spoken parts, as the loudness target measures it'] = async () => {
  const dsp = await import('../dsp.js');
  const x = phrases([0, -3, 0, -2]);
  const d = an.dynamics(x, sr);
  assert.ok(Math.abs(d.levelDb - dsp.speechLevel(x, sr)) < 0.01, `${d.levelDb} vs ${dsp.speechLevel(x, sr)}`);
  assert.ok(Math.abs(d.peakDb - dsp.peakDbfs(x)) < 0.01);
  assert.ok(Math.abs(d.crestDb - (d.peakDb - d.levelDb)) < 1e-9);
  assert.ok(d.spokenShare > 0.6 && d.spokenShare < 0.8, `spoken ${d.spokenShare}`);
};

tests['phrases at one level are even; phrases 16 dB apart are not'] = () => {
  const even = an.dynamics(phrases([0, 0, 0, 0, 0, 0]), sr);
  assert.ok(even.rangeDb < 2, `range ${even.rangeDb.toFixed(1)} dB`);
  assert.deepEqual(dynKeys(phrases([0, 0, 0, 0, 0, 0])), ['even']);
  const moving = phrases([0, -16, 0, -16, 0, -16]);
  const d = an.dynamics(moving, sr);
  assert.ok(Math.abs(d.rangeDb - 16) < 2, `range ${d.rangeDb.toFixed(1)} dB`);
  assert.ok(dynKeys(moving).includes('uneven'));
  // in between is neither
  assert.deepEqual(dynKeys(phrases([0, -8, 0, -8, 0, -8])), ['natural']);
};

tests['a squashed take and a peaky one are told apart by their crest factor'] = () => {
  const clipped = phrases([0, 0, 0, 0]).map((v) => Math.max(-0.05, Math.min(0.05, v)));
  assert.ok(an.dynamics(clipped, sr).crestDb < an.CONSTANTS.CREST_LOW_DB, `crest ${an.dynamics(clipped, sr).crestDb.toFixed(1)} dB`);
  assert.ok(dynKeys(clipped).includes('squashed'));
  const clicks = phrases([-30, -30, -30, -30]);
  for (let i = sr; i < clicks.length; i += sr) clicks[i] = 0.9;
  assert.ok(an.dynamics(clicks, sr).crestDb > an.CONSTANTS.CREST_HIGH_DB);
  assert.ok(dynKeys(clicks).includes('peaky'));
  const sineCrest = an.dynamics(sine(300, 2), sr).crestDb;
  assert.ok(Math.abs(sineCrest - 3.01) < 0.1, `a sine has a crest factor of 3 dB, not ${sineCrest.toFixed(2)}`);
};

tests['nothing to measure: no dynamics verdict'] = () => {
  for (const none of [new Float32Array(sr), new Float32Array(0)]) {
    const d = an.dynamics(none, sr);
    assert.equal(d.spokenShare, 0);
    assert.equal(d.rangeDb, 0);
    assert.deepEqual(an.verdicts({ dynamics: d }), []);
  }
};

// ---- verdicts -------------------------------------------------------------------------------
tests['verdicts come from the named thresholds, either side of each'] = () => {
  const K = an.CONSTANTS;
  const key = (m, kind) => an.verdicts(m).filter((v) => v.kind === kind).map((v) => v.key).join(',');
  const vib = (rateHz, depthCents, more = {}) => ({ vibrato: { present: true, rateHz, depthCents, share: 0.9, seconds: 3, ...more } });
  assert.equal(key(vib(K.VIBRATO_SLOW_HZ - 0.05, 40), 'vibrato'), 'vibrato-slow');
  assert.equal(key(vib(K.VIBRATO_SLOW_HZ + 0.05, 40), 'vibrato'), 'vibrato-natural');
  assert.equal(key(vib(K.VIBRATO_FAST_HZ - 0.05, 40), 'vibrato'), 'vibrato-natural');
  assert.equal(key(vib(K.VIBRATO_FAST_HZ + 0.05, 40), 'vibrato'), 'vibrato-fast');
  assert.equal(key(vib(5.5, K.VIBRATO_WIDE_CENTS + 1), 'vibrato'), 'vibrato-wide');
  assert.equal(key({ vibrato: { present: false, rateHz: 0, depthCents: 0, share: 0, seconds: 3 } }, 'vibrato'), 'vibrato-none');
  // too little held note to say there is none
  assert.equal(key({ vibrato: { present: false, rateHz: 0, depthCents: 0, share: 0, seconds: K.VIBRATO_MIN_HELD_S - 0.1 } }, 'vibrato'), '');
  const dyn = (rangeDb, crestDb) => ({ dynamics: { levelDb: -20, peakDb: -20 + crestDb, crestDb, rangeDb, spokenShare: 0.7 } });
  assert.equal(key(dyn(K.RANGE_EVEN_DB - 0.1, 15), 'dynamics'), 'even');
  assert.equal(key(dyn(K.RANGE_EVEN_DB + 0.1, 15), 'dynamics'), 'natural');
  assert.equal(key(dyn(K.RANGE_WIDE_DB + 0.1, 15), 'dynamics'), 'uneven');
  assert.equal(key(dyn(8, K.CREST_LOW_DB - 0.1), 'dynamics'), 'natural,squashed');
  assert.equal(key(dyn(8, K.CREST_HIGH_DB + 0.1), 'dynamics'), 'natural,peaky');
  const tone = (bands) => ({ tone: { bands: { warmth: 9, mud: 10, presence: -13, sibilance: -20, air: -28, ...bands } } });
  assert.equal(key(tone({}), 'tone'), 'balanced');
  for (const [band, [low, high]] of Object.entries(K.TONE_LIMITS)) {
    const [lowKey, highKey] = K.TONE_WORDS[band];
    if (low !== null) { assert.equal(key(tone({ [band]: low - 0.1 }), 'tone'), lowKey); assert.equal(key(tone({ [band]: low + 0.1 }), 'tone'), 'balanced'); }
    if (high !== null) { assert.equal(key(tone({ [band]: high + 0.1 }), 'tone'), highKey); assert.equal(key(tone({ [band]: high - 0.1 }), 'tone'), 'balanced'); }
  }
  // every verdict is a sentence someone can read, with its number in it
  const all = an.verdicts({ ...vib(5.6, 48), ...dyn(14, 15), ...tone({ mud: 20 }), pitch: { voicedShare: 0.8, medianHz: 220, lowHz: 196, highHz: 262 } });
  assert.deepEqual(all.map((v) => v.kind), ['pitch', 'vibrato', 'tone', 'dynamics']);
  for (const v of all) assert.ok(typeof v.text === 'string' && v.text.length > 12 && /^[A-Z]/.test(v.text), `${v.key}: "${v.text}"`);
  assert.match(all[0].text, /A3/);
  assert.match(all[0].text, /G3.*C4/);
  assert.match(all[1].text, /5\.6/);
  assert.match(all[1].text, /48/);
  assert.match(all[3].text, /14/);
  assert.equal(key({ pitch: { voicedShare: 0, medianHz: 0, lowHz: 0, highHz: 0 } }, 'pitch'), 'pitch-none');
};

// ---- the portrait ---------------------------------------------------------------------------
tests['portrait: one call gives the note, the vibrato, the tone, the dynamics and what they mean'] = () => {
  const x = note(6, 220, { rate: 5.5, depth: 50 });
  for (let i = 0; i < x.length; i++) { const t = (i / sr) % 2; x[i] *= t < 1.5 ? Math.min(1, t / 0.02, (1.5 - t) / 0.02) : 0; }
  const before = x.slice();
  const p = an.portrait(x, sr);
  assert.deepEqual(x, before, 'the input is not written to');
  assert.ok(Math.abs(p.duration - 6) < 1e-6);
  assert.equal(p.pitch.note.name, 'A3');
  assert.ok(Math.abs(p.pitch.note.cents) < 10, `${p.pitch.note.cents} cents`);
  assert.ok(Math.abs(cents(p.pitch.medianHz, 220)) < 10);
  assert.ok(p.pitch.lowHz < 220 && p.pitch.lowHz > 208 && p.pitch.highHz > 220 && p.pitch.highHz < 233, `${p.pitch.lowHz} to ${p.pitch.highHz}`);
  assert.ok(p.pitch.voicedShare > 0.65 && p.pitch.voicedShare < 0.8, `voiced ${p.pitch.voicedShare}`);
  assert.ok(p.pitch.f0 instanceof Float32Array && p.pitch.f0.length > 500 && p.pitch.hopS > 0 && p.pitch.t0 > 0);
  assert.equal(p.vibrato.present, true);
  assert.ok(Math.abs(p.vibrato.rateHz - 5.5) < 0.2 && Math.abs(p.vibrato.depthCents - 50) < 8);
  assert.ok(Number.isFinite(p.tone.bands.mud));
  assert.ok(Math.abs(p.dynamics.levelDb - an.dynamics(x, sr).levelDb) < 1e-9);
  assert.deepEqual(p.verdicts.map((v) => v.kind).filter((k, i, a) => a.indexOf(k) === i), ['pitch', 'vibrato', 'tone', 'dynamics']);
  assert.deepEqual(p.verdicts, an.verdicts(p));
};

tests['portrait: a small picture of the take over time, the note brightest where it is sung'] = () => {
  const x = new Float32Array(sr * 4);
  x.set(sine(440, 2, 0.3), sr * 2); // two seconds of nothing, then two of A4
  const g = an.portrait(x, sr).spectrogram;
  assert.ok(g.cols > 50 && g.cols <= 240 && g.rows >= 32, `${g.cols} x ${g.rows}`);
  assert.ok(g.data instanceof Uint8Array && g.data.length === g.cols * g.rows);
  assert.ok(g.minHz <= 60 && g.maxHz >= 8000);
  const rowOf = (hz) => Math.floor((g.rows * Math.log(hz / g.minHz)) / Math.log(g.maxHz / g.minHz));
  const colAt = (seconds) => Math.floor((seconds / 4) * g.cols);
  const column = (c) => g.data.subarray(c * g.rows, (c + 1) * g.rows); // low to high
  const sung = column(colAt(3));
  assert.equal(sung.indexOf(Math.max(...sung)), rowOf(440), 'the brightest cell is not at 440 Hz');
  assert.equal(Math.max(...sung), 255);
  assert.ok(sung[rowOf(2000)] < 40, 'a pure tone lit the rest of the column');
  assert.equal(Math.max(...column(colAt(1))), 0, 'silence is dark');
  // a long take is no bigger
  assert.ok(an.portrait(new Float32Array(sr * 60), sr).spectrogram.cols <= 240);
};

tests['portrait: silence, hiss and no audio give an answer, not an error'] = () => {
  for (const x of [new Float32Array(0), new Float32Array(100), new Float32Array(sr * 2), noise(2, 0.05)]) {
    const p = an.portrait(x, sr);
    assert.equal(p.pitch.note, null);
    assert.equal(p.vibrato.present, false);
    assert.equal(p.verdicts.filter((v) => v.kind === 'pitch')[0].key, 'pitch-none');
    assert.equal(p.spectrogram.data.length, p.spectrogram.cols * p.spectrogram.rows);
    for (const v of p.verdicts) assert.ok(!/NaN|undefined|Infinity/.test(v.text), v.text);
  }
};

// ---- hum and the read-outs of the card ------------------------------------------------------
tests['the hum line says what was measured in the take, and what the setting does about it'] = () => {
  const found = { hz: 60, db: 18.4, harmonics: [1, 2, 3] };
  const off = an.humReport(found, 0);
  assert.equal(off.key, 'hum-found');
  assert.match(off.text, /60 Hz/);
  assert.match(off.text, /18 dB/);
  assert.match(off.text, /60, 120 and 180 Hz/);
  assert.match(off.text, /not being removed/);
  assert.equal(an.humReport(found, undefined).key, 'hum-found', 'no setting is off');
  assert.equal(an.humReport(found, 'auto').key, 'hum-removed');
  assert.equal(an.humReport(found, 60).key, 'hum-removed');
  const wrong = an.humReport(found, 50);
  assert.equal(wrong.key, 'hum-other');
  assert.match(wrong.text, /60 Hz/);
  assert.match(wrong.text, /50 Hz/);
  // nothing found is said as such, whatever the setting: it is not the setting that is shown
  const none = { hz: 0, db: 0, harmonics: [] };
  assert.equal(an.humReport(none, 0).key, 'hum-none');
  assert.equal(an.humReport(none, 'auto').key, 'hum-none');
  assert.equal(an.humReport(none, 50).key, 'hum-none-removing');
  assert.match(an.humReport(none, 50).text, /No mains hum.*50 Hz/);
  assert.equal(an.humReport(undefined, 50), null, 'not measured: nothing is claimed');
  assert.match(an.humReport({ hz: 50, db: 13, harmonics: [1, 3] }, 0).text, /50 and 150 Hz/);
};

tests['the read-outs of the card: note, range, vibrato, tone, level and hum'] = () => {
  const p = an.portrait(note(3, 220 * 2 ** (12 / 1200), { rate: 5.5, depth: 50 }), sr);
  const rows = an.facts(p, { hum: { hz: 50, db: 20, harmonics: [1, 2, 3] }, humHz: 0, speechDb: -23.44 });
  assert.deepEqual(rows.map((r) => r.label), ['Note', 'Range', 'Vibrato', 'Tone', 'Level', 'Hum']);
  const text = Object.fromEntries(rows.map((r) => [r.label, r.text]));
  assert.match(text.Note, /^A3 \+1\d cents · 22\d Hz$/);
  assert.match(text.Range, /^[A-G]#?3 to [A-G]#?3$/);
  assert.match(text.Vibrato, /^5\.[456] Hz, ±[45]\d cents$/);
  assert.match(text.Tone, /^warmth [+−]\d+, mud [+−]\d+, presence [+−]\d+, sibilance [+−]\d+, air [+−]\d+ dB$/);
  assert.match(text.Level, /^−23\.4 dBFS, peaks \d+ dB above, phrases \d+ dB apart$/);
  assert.match(text.Hum, /50 Hz/);
  // nothing to show is a dash, never a NaN; no hum row without a measurement
  const empty = an.facts(an.portrait(new Float32Array(sr), sr));
  assert.deepEqual(empty.map((r) => [r.label, r.text]), [['Note', '—'], ['Range', '—'], ['Vibrato', '—'], ['Tone', '—'], ['Level', '—']]);
  const straight = an.facts(an.portrait(note(3, 220), sr));
  assert.equal(straight[2].text, 'none');
  assert.match(straight[0].text, /^A3 [+−]0 cents · 220 Hz$/);
};

// ---- the worker -----------------------------------------------------------------------------
tests['the worker analyses the layer it holds: no second render, hum measured from the take itself'] = async () => {
  const dsp = await import('../dsp.js');
  const posted = [];
  globalThis.self = { postMessage: (m, transfer) => posted.push({ m, transfer }) };
  await import('../worker.js');
  const send = (data) => { posted.length = 0; globalThis.self.onmessage({ data }); return posted.map((p) => p.m); };
  const last = (list, type) => list.filter((m) => m.type === type).pop();

  const sung = note(6, 220, { rate: 5.5, depth: 50 });
  for (let i = 0; i < sung.length; i++) { const t = (i / sr) % 2; sung[i] *= t < 1.4 ? Math.min(1, t / 0.02, (1.4 - t) / 0.02) : 0; }
  const take = add(sung, noise(6, 0.002), sine(60, 6, 0.02), sine(120, 6, 0.012), sine(180, 6, 0.008));

  assert.equal(last(send({ type: 'analyze', gen: 1, id: 1 }), 'error').id, 1, 'nothing loaded: an error for this request');
  send({ type: 'load', original: take.slice(), sr });
  assert.ok(last(send({ type: 'render', gen: 5, settings: { ...dsp.DEFAULT_SETTINGS } }), 'rendered'));

  const replies = send({ type: 'analyze', gen: 5, id: 9 });
  assert.deepEqual(replies.map((m) => m.type), ['analyzed'], 'one reply: nothing was rendered again');
  const reply = replies[0];
  assert.equal(reply.id, 9);
  assert.equal(reply.gen, 5);
  assert.equal(reply.portrait.pitch.note.name, 'A3');
  assert.equal(reply.portrait.vibrato.present, true);
  assert.ok(posted[0].transfer.includes(reply.portrait.pitch.f0.buffer) && posted[0].transfer.includes(reply.portrait.spectrogram.data.buffer), 'the big arrays are moved, not copied');
  // hum: found in the take although hum removal is off (humHz 0)
  assert.equal(reply.hum.hz, 60);
  assert.deepEqual(reply.hum.harmonics.slice(0, 3), [1, 2, 3]);
  assert.ok(reply.hum.db >= 12);
  // the level is that of the Original − Room layer of this mix
  const layer = last(send({ type: 'layer', gen: 5, id: 10, key: 'cleaned' }), 'layer').audio;
  assert.ok(Math.abs(reply.speechDb - dsp.speechLevel(layer, sr)) < 1e-6);
  assert.deepEqual(an.portrait(layer, sr).verdicts, reply.portrait.verdicts, 'the portrait is of that layer');

  // set to the wrong mains frequency: what is reported is still what is there
  send({ type: 'render', gen: 6, settings: { ...dsp.DEFAULT_SETTINGS, humHz: 50 } });
  assert.match(last(send({ type: 'analyze', gen: 5, id: 11 }), 'error').message, /replaced/, 'an older mix is refused');
  assert.equal(last(send({ type: 'analyze', gen: 6, id: 12 }), 'analyzed').hum.hz, 60);

  // a take without hum says so, also with hum removal on
  send({ type: 'load', original: add(sung, noise(6, 0.002)), sr });
  assert.match(last(send({ type: 'analyze', gen: 6, id: 13 }), 'error').message, /replaced/, 'another take: the old layers are gone');
  send({ type: 'render', gen: 7, settings: { ...dsp.DEFAULT_SETTINGS, humHz: 60 } });
  assert.equal(last(send({ type: 'analyze', gen: 7, id: 14 }), 'analyzed').hum.hz, 0);
};

// ---- run ------------------------------------------------------------------------------------
let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
