// Tests for the pure transcript helpers. Usage: node mobile/test/transcript.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  toWhisperInput, transcriptFilename, tidyText, LANGUAGES, WHISPER_SR, TRANSFORMERS_URL,
  chunkBounds, isSilent, friendlyError, MODELS, QUALITIES, modelFor,
} from '../transcript.js';

const mobile = join(dirname(fileURLToPath(import.meta.url)), '..');
// deterministic noise
let seed = 1;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
const noise = (n, amp) => Float32Array.from({ length: n }, () => amp * rand());

const sine = (hz, sr, seconds) => {
  const x = new Float32Array(Math.round(sr * seconds));
  for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / sr);
  return x;
};
// RMS of the middle half, away from filter edges
const rmsMid = (x) => {
  let s = 0; const a = x.length >> 2, b = x.length - a;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / (b - a));
};
const db = (a, b) => 20 * Math.log10(a / b);

const tests = {
  'resamples 48 kHz to 16 kHz': () => {
    assert.equal(WHISPER_SR, 16000);
    assert.equal(toWhisperInput(new Float32Array(48000), 48000).length, 16000);
  },
  'resamples 44.1 kHz to 16 kHz': () => {
    assert.equal(toWhisperInput(new Float32Array(44100), 44100).length, 16000);
  },
  'keeps speech-band tones': () => {
    const x = sine(440, 48000, 1);
    const y = toWhisperInput(x, 48000);
    assert.ok(Math.abs(db(rmsMid(y), rmsMid(x))) < 0.5, `440 Hz changed by ${db(rmsMid(y), rmsMid(x)).toFixed(2)} dB`);
  },
  'removes tones above 8 kHz': () => {
    const x = sine(12000, 48000, 1);
    const y = toWhisperInput(x, 48000);
    assert.ok(db(rmsMid(y), rmsMid(x)) < -40, `12 kHz only down ${db(rmsMid(y), rmsMid(x)).toFixed(1)} dB`);
  },
  'passes 16 kHz audio through as a copy': () => {
    const x = sine(440, 16000, 0.5);
    const y = toWhisperInput(x, 16000);
    assert.notEqual(y, x);
    assert.deepEqual(y, x);
  },
  'names the text file after the take': () => {
    assert.equal(transcriptFilename('Take Dec 9 14:05'), 'Take Dec 9 14-05 transcript.txt');
  },
  'tidies whitespace but keeps line breaks': () => {
    assert.equal(tidyText('  hello   world \n next '), 'hello world\nnext');
  },
  'resamples a long take without full-length scratch copies': () => {
    const sr = 48000, n = sr * 120, out = (n * WHISPER_SR) / sr;
    const x = noise(n, 0.1);
    const big = [];
    const Real64 = globalThis.Float64Array, Real32 = globalThis.Float32Array;
    const spy = (Real) => new Proxy(Real, {
      construct(T, args) { const a = new T(...args); if (a.length > 1e6 && a.length !== out) big.push(`${Real.name}(${a.length})`); return a; },
    });
    globalThis.Float64Array = spy(Real64); globalThis.Float32Array = spy(Real32);
    try { assert.equal(toWhisperInput(x, sr).length, out); } finally {
      globalThis.Float64Array = Real64; globalThis.Float32Array = Real32;
    }
    assert.deepEqual(big, [], `full-length copies: ${big.join(', ')}`);
  },
  'cuts long audio at quiet moments, 30 s at most': () => {
    const sr = WHISPER_SR, x = noise(sr * 75, 0.3);
    x.fill(0, sr * 27.5, sr * 28); // pauses near the 30 s marks
    x.fill(0, sr * 55, sr * 55.5);
    const b = chunkBounds(x);
    assert.equal(b[0][0], 0);
    assert.equal(b.at(-1)[1], x.length);
    for (let i = 0; i < b.length; i++) {
      assert.ok(b[i][1] - b[i][0] <= sr * 30, `chunk ${i} too long`);
      if (i) assert.equal(b[i][0], b[i - 1][1]);
    }
    assert.equal(b.length, 3);
    assert.ok(b[0][1] >= sr * 27.5 && b[0][1] <= sr * 28, `first cut at ${b[0][1] / sr} s`);
    assert.ok(b[1][1] >= sr * 55 && b[1][1] <= sr * 55.5, `second cut at ${b[1][1] / sr} s`);
  },
  'keeps short audio in one piece': () => {
    assert.deepEqual(chunkBounds(new Float32Array(WHISPER_SR * 10)), [[0, WHISPER_SR * 10]]);
  },
  'treats near-silence as no speech': () => {
    assert.equal(isSilent(new Float32Array(16000)), true);
    assert.equal(isSilent(noise(16000, 0.001)), true); // -60 dBFS
    assert.equal(isSilent(sine(440, 16000, 1)), false);
  },
  'explains download failures plainly': () => {
    const offline = "Couldn't download the speech model. Check the connection and try again.";
    assert.equal(friendlyError('Importing a module script failed.'), offline);
    assert.equal(friendlyError('Load failed'), offline);
    assert.equal(friendlyError('Failed to fetch'), offline);
    assert.equal(friendlyError('boom'), "Couldn't transcribe: boom");
  },
  'keeps the speech library for offline use': async () => {
    assert.match(TRANSFORMERS_URL, /^https:\/\/cdn\.jsdelivr\.net\/npm\/@huggingface\/transformers@4\.3\.2\//);
    const handlers = {};
    const stored = new Map();
    const cache = {
      addAll: async (urls) => { for (const u of urls) stored.set(u, `body of ${u}`); },
      put: async (req, res) => { stored.set(req.url ?? req, res); },
    };
    const self = { addEventListener: (t, f) => { handlers[t] = f; }, skipWaiting: async () => {},
      clients: { claim: async () => {} }, location: { origin: 'https://tarawneho.github.io' } };
    const caches = { open: async () => cache, keys: async () => [], delete: async () => true,
      match: async (req) => stored.get(req.url ?? req) };
    const offline = async () => { throw new TypeError('Load failed'); };
    class Request { constructor(url, init = {}) { this.url = url; this.cache = init.cache; } }
    vm.runInNewContext(readFileSync(join(mobile, 'sw.js'), 'utf8'), { self, caches, fetch: offline, URL, Promise, Request });
    let installed;
    handlers.install({ waitUntil: (p) => { installed = p; } });
    await installed;
    assert.ok(stored.has(TRANSFORMERS_URL), 'library not cached on install');
    let response;
    handlers.fetch({ request: { method: 'GET', url: TRANSFORMERS_URL }, respondWith: (p) => { response = p; } });
    assert.ok(response, 'library request not answered by the service worker');
    assert.equal(await response, `body of ${TRANSFORMERS_URL}`);
  },
  'app updates keep the downloaded model': async () => {
    const handlers = {};
    const deleted = [];
    const self = {
      addEventListener: (t, f) => { handlers[t] = f; },
      clients: { claim: async () => {} }, skipWaiting: async () => {}, location: { origin: 'https://x.io' },
    };
    const caches = {
      keys: async () => ['purevox-1', 'purevox-2', 'transformers-cache', 'other-app'],
      delete: async (k) => { deleted.push(k); return true; },
    };
    vm.runInNewContext(readFileSync(join(mobile, 'sw.js'), 'utf8'), { self, caches, fetch, URL });
    let done;
    handlers.activate({ waitUntil: (p) => { done = p; } });
    await done;
    const version = readFileSync(join(mobile, 'sw.js'), 'utf8').match(/VERSION = '([^']+)'/)[1];
    assert.deepEqual(deleted.sort(), ['purevox-1', 'purevox-2'].filter((k) => k !== version));
  },
  'offers Fast and Accurate models, Fast by default': () => {
    assert.deepEqual(QUALITIES, [['fast', 'Fast'], ['accurate', 'Accurate']]);
    assert.equal(MODELS.fast.id, 'onnx-community/whisper-base');
    assert.equal(MODELS.accurate.id, 'onnx-community/whisper-small');
    assert.equal(MODELS.accurate.sizeMB, 249);
    assert.equal(modelFor('accurate'), MODELS.accurate);
    assert.equal(modelFor('nonsense'), MODELS.fast);
    assert.equal(modelFor(undefined), MODELS.fast);
  },
  'offers Auto first': () => {
    assert.deepEqual(LANGUAGES[0], ['', 'Auto']);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
