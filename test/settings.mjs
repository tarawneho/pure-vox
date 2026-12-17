// The Polish sliders -> the settings Mixer.render reads (settings.js fxSettings).
// Usage: node mobile/test/settings.mjs
import assert from 'node:assert/strict';
import * as dsp from '../dsp.js';
import { fxSettings, TUNE_KEYS } from '../settings.js';
import { scaleFor } from '../tune.js';

const { DEFAULT_SETTINGS } = dsp;
const tests = {};

// the sliders as the page starts them: gate and reverb at their start values, the vocal tools off
const START = { gateThreshold: -50, gateReduction: 0, reverbAmount: 0, reverbSize: 12, tuneAmount: 0, tuneSpeed: 50, tuneKey: 0 };
const VOCAL_OFF = { lowCut: 0, hum: 0, deEss: 0, leveller: 0, loudness: 0, roomFollow: 0 };
const VOCAL_KEYS = ['lowCutHz', 'humHz', 'deEssAmount', 'levelAmount', 'loudnessTargetDb', 'roomFollow'];
const at = (over) => fxSettings({ ...START, ...VOCAL_OFF, ...over });

// ---- the mapping ----------------------------------------------------------------------------
tests['gate and reverb keep their old units'] = () => {
  const s = at({ gateThreshold: -62, gateReduction: 18, reverbAmount: 40, reverbSize: 25 });
  assert.equal(s.gateThresholdDb, -62);
  assert.equal(s.gateReductionDb, 18);
  assert.equal(s.reverbAmount, 0.4);
  assert.equal(s.reverbSeconds, 2.5);
};

tests['all vocal sliders at zero give exactly the off values of DEFAULT_SETTINGS'] = () => {
  const s = at({});
  for (const key of VOCAL_KEYS) assert.strictEqual(s[key], DEFAULT_SETTINGS[key], key);
};

tests['every key it returns is one Mixer.render knows'] = () => {
  const s = at({});
  for (const key of Object.keys(s)) assert.ok(key in DEFAULT_SETTINGS, `${key} is not a render setting`);
  for (const key of VOCAL_KEYS) assert.ok(key in s, `${key} is not sent`);
};

tests['low cut: off below 40, 40-200 Hz passed through'] = () => {
  assert.equal(at({ lowCut: 0 }).lowCutHz, 0);
  assert.equal(at({ lowCut: 30 }).lowCutHz, 0); // the slider's 'off' position
  assert.equal(at({ lowCut: 40 }).lowCutHz, 40);
  assert.equal(at({ lowCut: 120 }).lowCutHz, 120);
  assert.equal(at({ lowCut: 200 }).lowCutHz, 200);
};

tests['hum: steps 0/1/2/3 become off, 50 Hz, 60 Hz and auto'] = () => {
  assert.strictEqual(at({ hum: 0 }).humHz, 0);
  assert.strictEqual(at({ hum: 1 }).humHz, 50);
  assert.strictEqual(at({ hum: 2 }).humHz, 60);
  assert.strictEqual(at({ hum: 3 }).humHz, 'auto');
};

tests['de-ess and leveller: 0-100 becomes 0-1'] = () => {
  assert.equal(at({ deEss: 0 }).deEssAmount, 0);
  assert.equal(at({ deEss: 100 }).deEssAmount, 1);
  assert.equal(at({ deEss: 35 }).deEssAmount, 0.35);
  assert.equal(at({ leveller: 0 }).levelAmount, 0);
  assert.equal(at({ leveller: 100 }).levelAmount, 1);
  assert.equal(at({ leveller: 60 }).levelAmount, 0.6);
};

tests['loudness: 0 is off, -30 to -12 dB passed through'] = () => {
  assert.equal(at({ loudness: 0 }).loudnessTargetDb, 0);
  assert.equal(at({ loudness: -31 }).loudnessTargetDb, 0); // the slider's 'off' position
  assert.equal(at({ loudness: -30 }).loudnessTargetDb, -30);
  assert.equal(at({ loudness: -18 }).loudnessTargetDb, -18);
  assert.equal(at({ loudness: -12 }).loudnessTargetDb, -12);
};

tests['room follow: 0/1 becomes false/true'] = () => {
  assert.strictEqual(at({ roomFollow: 0 }).roomFollow, false);
  assert.strictEqual(at({ roomFollow: 1 }).roomFollow, true);
};

tests['Tune: amount and speed 0-100 become 0-1'] = () => {
  assert.equal(at({ tuneAmount: 0 }).tuneAmount, 0);
  assert.equal(at({ tuneAmount: 100 }).tuneAmount, 1);
  assert.equal(at({ tuneAmount: 40 }).tuneAmount, 0.4);
  assert.equal(at({ tuneSpeed: 0 }).tuneSpeed, 0);
  assert.equal(at({ tuneSpeed: 100 }).tuneSpeed, 1);
};

tests['Tune key: 0 is chromatic, 1-12 the major keys, 13-24 the minor keys'] = () => {
  assert.equal(TUNE_KEYS.length, 25);
  assert.equal(at({ tuneKey: 0 }).tuneKey, 'chromatic');
  assert.equal(at({ tuneKey: 1 }).tuneKey, 'C major');
  assert.equal(at({ tuneKey: 12 }).tuneKey, 'B major');
  assert.equal(at({ tuneKey: 13 }).tuneKey, 'C minor');
  assert.equal(at({ tuneKey: 24 }).tuneKey, 'B minor');
  for (let v = 0; v <= 24; v++) {
    const key = at({ tuneKey: v }).tuneKey;
    assert.equal(key, TUNE_KEYS[v]);
    assert.ok(scaleFor(key), `tune.js does not know '${key}'`);
  }
};

tests['Tune: all-zero sliders are off, and the start positions are exactly the defaults'] = () => {
  const zero = fxSettings({ ...START, ...VOCAL_OFF, tuneAmount: 0, tuneSpeed: 0, tuneKey: 0 });
  assert.strictEqual(zero.tuneAmount, DEFAULT_SETTINGS.tuneAmount);
  assert.strictEqual(zero.tuneKey, DEFAULT_SETTINGS.tuneKey);
  const start = at({});
  for (const key of ['tuneAmount', 'tuneSpeed', 'tuneKey']) assert.strictEqual(start[key], DEFAULT_SETTINGS[key], key);
};

// ---- through to the render ------------------------------------------------------------------
let seed = 11;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };

/** A voice-like take with 60 Hz hum, 30 Hz rumble and bursts of sibilance. */
function shortTake(sr = 48000, seconds = 4) {
  const n = Math.round(seconds * sr);
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 140 * (1 + 0.08 * Math.sin(2 * Math.PI * 0.7 * t));
    phase += (2 * Math.PI * f) / sr;
    const loud = t < seconds / 2 ? 1 : 0.25; // an uneven level, for the leveller
    for (let h = 1; h <= 12; h++) x[i] += (loud * 0.2 / h) * Math.sin(h * phase);
    for (const [h, amp] of [[1, 0.02], [2, 0.012], [3, 0.008], [5, 0.004]]) x[i] += amp * Math.sin(2 * Math.PI * 60 * h * t); // mains hum
    x[i] += 0.05 * Math.sin(2 * Math.PI * 30 * t); // rumble
    if (t % 0.5 > 0.35) x[i] += 0.15 * rand() * (1 + Math.sin(2 * Math.PI * 7000 * t)); // sibilance
  }
  return { x, sr };
}

/** A take long enough to have more than one 30 s room section, whose noise gets louder halfway. */
function longTake(sr = 16000, seconds = 70) {
  const n = Math.round(seconds * sr);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const speaking = t % 2 < 1.2;
    x[i] = (t < seconds / 2 ? 0.0005 : 0.01) * rand() * 2 + (speaking ? 0.2 * Math.sin(2 * Math.PI * 220 * t) : 0);
  }
  return { x, sr };
}

const renderWith = (mixer, sliders) =>
  mixer.render({ ...DEFAULT_SETTINGS, ...fxSettings({ ...START, ...VOCAL_OFF, ...sliders }) }, { withSpectra: false }).output;

tests['all-off sliders render exactly what DEFAULT_SETTINGS alone renders'] = () => {
  const { x, sr } = shortTake();
  const m = new dsp.Mixer(x, sr);
  assert.deepEqual(renderWith(m, {}), m.render(DEFAULT_SETTINGS, { withSpectra: false }).output);
};

tests['each vocal slider, and Tune, on by itself changes the render'] = () => {
  const { x, sr } = shortTake();
  const m = new dsp.Mixer(x, sr);
  const off = renderWith(m, {});
  for (const [key, value] of [['lowCut', 120], ['hum', 2], ['hum', 3], ['deEss', 100], ['leveller', 100], ['loudness', -18], ['tuneAmount', 100]]) {
    assert.notDeepEqual(renderWith(m, { [key]: value }), off, `${key} = ${value} left the render unchanged`);
  }
};

tests['room follow on by itself changes the render of a long take'] = () => {
  const { x, sr } = longTake();
  const m = new dsp.Mixer(x, sr);
  assert.notDeepEqual(renderWith(m, { roomFollow: 1 }), renderWith(m, {}), 'room follow left the render unchanged');
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
