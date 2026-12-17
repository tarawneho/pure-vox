// Checks the browser engine (dsp.js) against the desktop engine (voice_comp).
// Usage: node mobile/test/parity.mjs   (needs the project's .venv)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dsp from '../dsp.js';
import * as analysis from '../analysis.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'purevox-parity-'));
execFileSync(join(root, '.venv', 'bin', 'python'), [join(here, 'reference.py'), dir], { stdio: 'inherit' });
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
const { sr } = manifest;
const load = (name) => {
  const b = readFileSync(join(dir, `${name}.raw`));
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice();
};

const take = load('take');
const room = load('room');
const reference = load('reference');

// error relative to the reference signal, in dB (lower is better)
function errDb(got, want) {
  const n = Math.min(got.length, want.length);
  let e = 0, s = 0;
  for (let i = 0; i < n; i++) { e += (got[i] - want[i]) ** 2; s += want[i] ** 2; }
  if (got.length !== want.length) return Infinity;
  return 10 * Math.log10((e + 1e-30) / (s + 1e-30));
}

let failed = 0;
function check(name, got, limitDb) {
  const want = load(name);
  const d = errDb(got, want);
  const ok = d <= limitDb;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(18)} error ${d.toFixed(1)} dB (limit ${limitDb} dB)` +
    (got.length !== want.length ? `  length ${got.length} vs ${want.length}` : ''));
}

const t0 = Date.now();
check('denoise', dsp.denoise(take, room, sr, 0.85), -60);
check('denoise_estimated', dsp.denoise(take, null, sr, 0.6), -60);
check('band_lowpass', dsp.bandFilter(take, sr, [20, 3000]), -80);
check('band_highpass', dsp.bandFilter(take, sr, [500, 20000]), -80);
check('band_pass', dsp.bandFilter(take, sr, [300, 4000]), -80);
check('gate', dsp.gate(take, sr, -30, 24), -80);
check('tone', dsp.applyReference(take, reference, sr, 0.7, [100, 8000]), -60);
const m = new dsp.Mixer(take, sr);
m.setRoom(room);
m.setReference(reference);
const s = { ...dsp.DEFAULT_SETTINGS, roomAmount: 0.85, roomBand: [80, 12000], originalLevel: 0.2,
  cleanedLevel: 0.9, cleanedBand: [60, 20000], referenceAmount: 0.5, gateThresholdDb: -40,
  gateReductionDb: 12, outputGainDb: 3 };
const result = m.render(s);
check('render_output', result.output, -60);
const spec = dsp.smoothSpectrum(take, sr).level;
const wantSpec = load('spectrum_take');
let worst = 0;
for (let i = 0; i < spec.length; i++) worst = Math.max(worst, Math.abs(spec[i] - wantSpec[i]));
const specOk = worst < 0.01;
if (!specOk) failed++;
console.log(`${specOk ? 'PASS' : 'FAIL'}  spectrum           max diff ${worst.toFixed(4)} dB`);

// reverb: different noise generator than numpy, so compare length and energy, not samples
const wet = dsp.reverb(room, sr, 0.5, 1.2);
const wantWet = load('reverb');
const energy = (x) => x.reduce((a, v) => a + v * v, 0);
const ratioDb = 10 * Math.log10(energy(wet) / energy(wantWet));
const tailOk = wet.length === wantWet.length && Math.abs(ratioDb) < 0.5;
if (!tailOk) failed++;
console.log(`${tailOk ? 'PASS' : 'FAIL'}  reverb             length ${wet.length} vs ${wantWet.length}, energy ${ratioDb.toFixed(2)} dB`);
const wav = new DataView(dsp.encodeWav24(new Float32Array([0, 0.5, -1]), sr));
const wavOk = wav.getUint16(34, true) === 24 && wav.getUint32(40, true) === 9 && wav.getUint8(49) === 0x40;
if (!wavOk) failed++;
console.log(`${wavOk ? 'PASS' : 'FAIL'}  wav header         24-bit, ${wav.getUint32(24, true)} Hz`);

// ---- the voice portrait: analysis.js against voice_comp/analysis.py -------------------------
// The thresholds have to be the same numbers on both sides; the measures may differ by what
// two float implementations differ, well inside what anyone can hear.
const NOTE_CENTS = 5, RATE_HZ = 0.2, DEPTH_CENTS = 2, BAND_DB = 0.5, LEVEL_DB = 0.1, SHARE = 0.01;
function verdict(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(18)} ${detail}`);
}
const want = manifest.portrait;
if (!want) verdict('portrait', false, 'reference.py wrote no portrait');
else {
  const mine = JSON.parse(JSON.stringify(analysis.CONSTANTS));
  const names = [...new Set([...Object.keys(mine), ...Object.keys(want.constants)])];
  const differing = names.filter((k) => JSON.stringify(mine[k]) !== JSON.stringify(want.constants[k]));
  verdict('portrait constants', differing.length === 0, differing.length
    ? differing.map((k) => `${k}: js ${JSON.stringify(mine[k])}, py ${JSON.stringify(want.constants[k])}`).join('; ')
    : `${names.length} the same in analysis.js and config.py`);
  const centsApart = (a, b) => (a > 0 && b > 0 ? Math.abs(1200 * Math.log2(a / b)) : a === b ? 0 : Infinity);
  for (const py of want.cases) {
    const js = analysis.portrait(load(py.name), py.sr);
    const label = `portrait ${py.name.replace('portrait_', '')}`;
    const pitch = Math.max(centsApart(js.pitch.medianHz, py.median_hz), centsApart(js.pitch.lowHz, py.low_hz), centsApart(js.pitch.highHz, py.high_hz));
    verdict(label, pitch <= NOTE_CENTS && (js.pitch.note?.name ?? null) === py.note && Math.abs(js.pitch.voicedShare - py.voiced_share) <= SHARE,
      `note ${js.pitch.note?.name ?? 'none'} (py ${py.note ?? 'none'}), ${pitch.toFixed(3)} cents apart (limit ${NOTE_CENTS}), voiced ${(100 * js.pitch.voicedShare).toFixed(1)}% vs ${(100 * py.voiced_share).toFixed(1)}%`);
    const rate = Math.abs(js.vibrato.rateHz - py.vibrato.rate_hz), depth = Math.abs(js.vibrato.depthCents - py.vibrato.depth_cents);
    verdict(`${label} vibrato`.slice(0, 27), js.vibrato.present === py.vibrato.present && rate <= RATE_HZ && depth <= DEPTH_CENTS,
      `${js.vibrato.present ? `${js.vibrato.rateHz.toFixed(2)} Hz, ${js.vibrato.depthCents.toFixed(1)} cents` : 'none'} (py ${py.vibrato.present ? 'found' : 'none'}), rate ${rate.toFixed(4)} Hz apart (limit ${RATE_HZ}), depth ${depth.toFixed(4)} cents`);
    let band = 0;
    for (const [k, v] of Object.entries(py.bands)) band = Math.max(band, v === null || js.tone.bands[k] === null ? (v === js.tone.bands[k] ? 0 : Infinity) : Math.abs(js.tone.bands[k] - v));
    verdict(`${label} tone`.slice(0, 27), band <= BAND_DB, `bands ${band.toFixed(4)} dB apart at most (limit ${BAND_DB})`);
    const level = Math.max(...['level_db:levelDb', 'peak_db:peakDb', 'crest_db:crestDb', 'range_db:rangeDb'].map((pair) => { const [p, j] = pair.split(':'); return Math.abs(js.dynamics[j] - py.dynamics[p]); }));
    verdict(`${label} level`.slice(0, 27), level <= LEVEL_DB && Math.abs(js.dynamics.spokenShare - py.dynamics.spoken_share) <= SHARE, `dynamics ${level.toFixed(4)} dB apart at most (limit ${LEVEL_DB})`);
    const said = js.verdicts.map((v) => v.key).join(' ');
    verdict(`${label} words`.slice(0, 27), said === py.verdicts.join(' '), `${said}${said === py.verdicts.join(' ') ? '' : `  (py: ${py.verdicts.join(' ')})`}`);
  }
}

console.log(`\n${failed ? `${failed} failed` : 'all passed'} in ${((Date.now() - t0) / 1000).toFixed(1)} s (JS time)`);
process.exit(failed ? 1 : 0);
