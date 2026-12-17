// Tune: pitch correction toward the notes of a key (tune.js), and how Mixer.render applies it.
// Synthetic tones only: how it sounds on a real voice is not checked here.
// Usage: node mobile/test/tune.mjs
import assert from 'node:assert/strict';
import * as dsp from '../dsp.js';
import * as an from '../analysis.js';
import { scaleFor, targetNote, tune, TUNE_KEY_NAMES } from '../tune.js';

const sr = 48000;
const tests = {};

// ---- helpers --------------------------------------------------------------------------------
let seed = 5;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
/** A sung-like note: `hz` with harmonics, a soft start and end. */
function note(hz, seconds, amp = 0.3) {
  const n = Math.round(seconds * sr);
  const x = new Float32Array(n);
  const fade = Math.round(0.02 * sr);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin((2 * Math.PI * hz * h * i) / sr) / h;
    x[i] = amp * 0.5 * v * Math.min(1, i / fade, (n - 1 - i) / fade);
  }
  return x;
}
const join = (...xs) => { const out = new Float32Array(xs.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of xs) { out.set(x, o); o += x.length; } return out; };
const cents = (a, b) => 1200 * Math.log2(a / b);
/** The median sung pitch of x between two times, in Hz. */
function pitch(x, from = 0, to = x.length / sr) {
  const tr = an.pitchTrack(x, sr);
  const f = [];
  for (let i = 0; i < tr.f0.length; i++) {
    const t = tr.t0 + i * tr.hopS;
    if (t >= from && t < to && tr.f0[i] > 0) f.push(tr.f0[i]);
  }
  assert.ok(f.length, 'no pitch found');
  f.sort((a, b) => a - b);
  return f[f.length >> 1];
}
const midiHz = (m) => 440 * 2 ** ((m - 69) / 12);

// ---- the key rule ---------------------------------------------------------------------------
tests['chromatic snaps to the nearest of all twelve notes'] = () => {
  assert.equal(targetNote(60.4, 'chromatic'), 60);
  assert.equal(targetNote(60.6, 'chromatic'), 61);
  assert.equal(targetNote(68.9, 'chromatic'), 69);
};

tests['a major key snaps to the nearest note of its scale, skipping the others'] = () => {
  assert.deepEqual(scaleFor('C major'), [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(scaleFor('D major'), [1, 2, 4, 6, 7, 9, 11]);
  assert.equal(targetNote(61.1, 'C major'), 62); // C#4 + 10 cents: D is nearer than C
  assert.equal(targetNote(60.9, 'C major'), 60);
  assert.equal(targetNote(66.2, 'C major'), 67); // F#: up to G
  assert.equal(targetNote(61, 'D major'), 61);   // C# is in D major
};

tests['a minor key is the natural minor'] = () => {
  assert.deepEqual(scaleFor('A minor'), [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(scaleFor('C minor'), [0, 2, 3, 5, 7, 8, 10]);
  assert.equal(targetNote(63.8, 'C minor'), 63); // just under E: down to E flat, not up to F
  assert.equal(targetNote(71.3, 'C minor'), 72); // B: up to C
};

tests['every key name is known, and an unknown one is refused'] = () => {
  assert.equal(TUNE_KEY_NAMES.length, 25);
  assert.equal(TUNE_KEY_NAMES[0], 'chromatic');
  for (const name of TUNE_KEY_NAMES) assert.ok(scaleFor(name), name);
  assert.equal(scaleFor('H major'), null);
  assert.equal(scaleFor(''), null);
};

// ---- the corrector --------------------------------------------------------------------------
tests['amount 0 gives the same array back'] = () => {
  const x = note(430, 0.5);
  assert.equal(tune(x, sr, { amount: 0, speed: 1, key: 'chromatic' }), x);
};

tests['a flat note is pulled onto the nearest note, and its length kept'] = () => {
  const x = note(430, 1.2); // A4 - 40 cents
  const before = x.slice();
  const y = tune(x, sr, { amount: 1, speed: 1, key: 'chromatic' });
  assert.deepEqual(x, before, 'the input is not written to');
  assert.equal(y.length, x.length);
  const got = cents(pitch(y, 0.2, 1.0), 440);
  assert.ok(Math.abs(got) < 5, `still ${got.toFixed(1)} cents off A4`);
};

tests['amount 0.5 goes about half way'] = () => {
  const x = note(430, 1.2);
  const got = cents(pitch(tune(x, sr, { amount: 0.5, speed: 1, key: 'chromatic' }), 0.2, 1.0), 430);
  const want = cents(440, 430) / 2;
  assert.ok(Math.abs(got - want) < 5, `moved ${got.toFixed(1)} cents, want about ${want.toFixed(1)}`);
};

tests['in a key, the note goes to the nearest note of that key'] = () => {
  const x = note(midiHz(61.1), 1.2); // C#4 + 10 cents
  const chromatic = cents(pitch(tune(x, sr, { amount: 1, speed: 1, key: 'chromatic' }), 0.2, 1.0), midiHz(61));
  const major = cents(pitch(tune(x, sr, { amount: 1, speed: 1, key: 'C major' }), 0.2, 1.0), midiHz(62));
  assert.ok(Math.abs(chromatic) < 5, `chromatic: ${chromatic.toFixed(1)} cents off C#4`);
  assert.ok(Math.abs(major) < 5, `C major: ${major.toFixed(1)} cents off D4`);
};

tests['a note already in tune and the unsung parts are left as they were'] = () => {
  const quiet = Float32Array.from({ length: Math.round(0.5 * sr) }, () => 0.002 * rand());
  const x = join(quiet, note(440, 0.8));
  const y = tune(x, sr, { amount: 1, speed: 1, key: 'chromatic' });
  let e = 0, s = 0;
  for (let i = 0; i < x.length; i++) { e += (y[i] - x[i]) ** 2; s += x[i] ** 2; }
  assert.ok(10 * Math.log10(e / s) < -40, `changed by ${(10 * Math.log10(e / s)).toFixed(1)} dB`);
};

tests['a slow speed glides onto the note, a fast one is there at once'] = () => {
  const x = note(430, 1.2);
  const early = (speed) => Math.abs(cents(pitch(tune(x, sr, { amount: 1, speed, key: 'chromatic' }), 0.04, 0.12), 440));
  const fast = early(1), slow = early(0);
  assert.ok(fast < 8, `fast: ${fast.toFixed(1)} cents off early on`);
  assert.ok(slow > fast + 10, `slow (${slow.toFixed(1)}) is not behind fast (${fast.toFixed(1)})`);
  // and given time, the slow one gets there too
  assert.ok(Math.abs(cents(pitch(tune(x, sr, { amount: 1, speed: 0, key: 'chromatic' }), 0.9, 1.15), 440)) < 8);
};

tests['a short dropout in the pitch does not let go of the note'] = () => {
  const x = note(midiHz(57 - 0.4), 1.2); // A3 - 40 cents
  x.fill(0, Math.round(0.6 * sr), Math.round(0.62 * sr)); // 20 ms where the tracker loses the note
  const tr = an.pitchTrack(x, sr);
  const lost = [...tr.f0].filter((f, i) => !(f > 0) && tr.t0 + i * tr.hopS > 0.3 && tr.t0 + i * tr.hopS < 0.9).length;
  assert.ok(lost > 0 && lost <= 5, `the tracker lost ${lost} frames: the test is not making a short dropout`);
  const y = tune(x, sr, { amount: 1, speed: 0.3, key: 'chromatic' });
  const after = cents(pitch(y, 0.64, 0.72), midiHz(57));
  assert.ok(Math.abs(after) < 8, `${after.toFixed(1)} cents off A3 just after the dropout`);
};

tests['a gliding voice with vibrato comes out whole: finite, the same length and level'] = () => {
  const n = Math.round(3 * sr);
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 196 * 2 ** ((t * 400 + 30 * Math.sin(2 * Math.PI * 5.5 * t)) / 1200); // a slow rise, with vibrato
    phase += (2 * Math.PI * f) / sr;
    for (let h = 1; h <= 10; h++) x[i] += (0.2 / h) * Math.sin(h * phase);
    x[i] *= t % 1 < 0.8 ? 1 : 0.001; // a short breath each second
  }
  for (const key of ['chromatic', 'G major', 'E minor']) {
    const y = tune(x, sr, { amount: 1, speed: 0.7, key });
    assert.equal(y.length, x.length);
    assert.ok(y.every(Number.isFinite), `${key}: not finite`);
    const change = 20 * Math.log10(dsp.rms(y) / dsp.rms(x));
    assert.ok(Math.abs(change) < 1, `${key}: level moved ${change.toFixed(2)} dB`);
  }
};

// ---- in the mixer ---------------------------------------------------------------------------
tests['Tune is off by default, and a render with the defaults is what it was'] = () => {
  assert.equal(dsp.DEFAULT_SETTINGS.tuneAmount, 0);
  assert.equal(dsp.DEFAULT_SETTINGS.tuneSpeed, 0.5);
  assert.equal(dsp.DEFAULT_SETTINGS.tuneKey, 'chromatic');
  const x = note(430, 0.6);
  const m = new dsp.Mixer(x, sr);
  const old = { ...dsp.DEFAULT_SETTINGS };
  for (const key of ['tuneAmount', 'tuneSpeed', 'tuneKey']) delete old[key]; // settings saved by an older version
  const a = m.render(dsp.DEFAULT_SETTINGS, { withSpectra: false }).output;
  const b = m.render(old, { withSpectra: false }).output;
  assert.deepEqual(a, b);
};

tests['the mixer tunes the take when asked'] = () => {
  const m = new dsp.Mixer(note(430, 1.2), sr);
  const s = { ...dsp.DEFAULT_SETTINGS, roomAmount: 0, tuneAmount: 1, tuneSpeed: 1 };
  const got = cents(pitch(m.render(s, { withSpectra: false }).output, 0.2, 1.0), 440);
  assert.ok(Math.abs(got) < 5, `${got.toFixed(1)} cents off A4`);
};

tests['the tuned take is kept for later renders, and made again when what feeds it changes'] = () => {
  const m = new dsp.Mixer(note(430, 1.2), sr);
  const s = { ...dsp.DEFAULT_SETTINGS, roomAmount: 0, tuneAmount: 1, tuneSpeed: 1 };
  m.render(s, { withSpectra: false });
  const kept = m.tuneCache?.audio;
  assert.ok(kept, 'no tuned take kept');
  m.render({ ...s, reverbAmount: 0.5, gateReductionDb: 10 }, { withSpectra: false });
  assert.equal(m.tuneCache.audio, kept, 'a reverb or gate change tuned the take again');
  const half = m.render({ ...s, cleanedLevel: 0.5 }, { withSpectra: false }).output;
  assert.notEqual(m.tuneCache.audio, kept, 'a level change reused the old tuned take');
  const full = m.render(s, { withSpectra: false }).output;
  assert.ok(Math.abs(20 * Math.log10(dsp.rms(full) / dsp.rms(half)) - 6.02) < 0.5, 'the level change did not come through');
  m.setRoom(Float32Array.from({ length: sr }, () => 0.001 * rand()));
  assert.equal(m.tuneCache, null, 'a new room keeps a tuned take made with the old one');
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
