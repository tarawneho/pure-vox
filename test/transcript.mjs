// Tests for the pure transcript helpers. Usage: node mobile/test/transcript.mjs
import assert from 'node:assert/strict';
import { toWhisperInput, transcriptFilename, tidyText, LANGUAGES, WHISPER_SR } from '../transcript.js';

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
  'offers Auto first': () => {
    assert.deepEqual(LANGUAGES[0], ['', 'Auto']);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
