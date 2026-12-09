// Optional smoke test: runs the same Whisper setup as the phone, in Node, on a spoken
// sentence made with macOS `say`. Downloads the model (~77 MB) the first time.
// Usage: TRANSFORMERS_DIR=<dir with node_modules/@huggingface/transformers@4.3.2> \
//        node mobile/test/transcribe-smoke.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MODELS, pipelineOptions, CALL_OPTIONS, WHISPER_SR, tidyText, detectLanguage, transcribeAudio } from '../transcript.js';

const dir = process.env.TRANSFORMERS_DIR;
if (!dir) { console.log('SKIP  set TRANSFORMERS_DIR to run the smoke test'); process.exit(0); }
const entry = join(dir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');
const { pipeline, Tensor } = await import(pathToFileURL(entry).href);

// float32 WAV -> samples (find the data chunk)
function readWav(path) {
  const b = readFileSync(path);
  let p = 12;
  while (p < b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    if (id === 'data') return new Float32Array(b.buffer.slice(b.byteOffset + p + 8, b.byteOffset + p + 8 + size));
    p += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

const tmp = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'purevox-asr-'));
function speak(text, voice) {
  const wav = join(tmp, `${voice || 'default'}.wav`);
  execFileSync('say', [...(voice ? ['-v', voice] : []), '-o', wav, `--data-format=LEF32@${WHISPER_SR}`, text]);
  return readWav(wav);
}
const audio = speak('The quick brown fox jumps over the lazy dog.');
const german = speak('Guten Morgen, heute ist ein schöner Tag und wir gehen in den Park.', 'Anna');
const arabic = speak('صباح الخير، اليوم يوم جميل ونحن ذاهبون إلى الحديقة.', 'Majed');

const asr = await pipeline('automatic-speech-recognition', MODELS.fast.id, { ...pipelineOptions(MODELS.fast), device: 'cpu' });
const t0 = Date.now();
const out = await asr(audio, CALL_OPTIONS(''));
const text = tidyText(out.text).toLowerCase();
console.log(`text: "${text}" (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
assert.ok(text.includes('quick brown fox'), 'missing "quick brown fox"');
assert.ok(text.includes('lazy dog'), 'missing "lazy dog"');
const en = await asr(audio, CALL_OPTIONS('english'));
assert.ok(tidyText(en.text).toLowerCase().includes('lazy dog'), 'language option broke the result');
console.log('PASS  transcribes speech on device');

// Auto: transformers.js would assume English, so the app detects the language itself
assert.equal(await detectLanguage(asr, audio, Tensor), 'en');
assert.equal(await detectLanguage(asr, german, Tensor), 'de');
assert.equal(await detectLanguage(asr, arabic, Tensor), 'ar');
const de = await asr(german, CALL_OPTIONS(await detectLanguage(asr, german, Tensor)));
console.log(`german: "${tidyText(de.text)}"`);
assert.ok(tidyText(de.text).toLowerCase().includes('morgen'), 'German not transcribed as German');
console.log('PASS  detects the language (en, de, ar)');

// the worker's whole path: chunks with progress, silence and room noise give nothing
const gap = new Float32Array(WHISPER_SR * 25);
const long = new Float32Array(audio.length + gap.length + german.length);
long.set(audio); long.set(gap, audio.length); long.set(german, audio.length + gap.length);
const steps = [];
const both = await transcribeAudio(asr, Tensor, long, '', (done, total) => steps.push(`${done}/${total}`));
console.log(`long: "${both}" progress ${steps.join(' ')}`);
assert.ok(steps.length >= 2 && steps.at(-1).split('/')[0] === steps.at(-1).split('/')[1], 'no progress over chunks');
assert.ok(both.toLowerCase().includes('lazy dog'), 'first part missing');
assert.ok(both.toLowerCase().includes('guten morgen'), 'second part missing or translated');
assert.equal(await transcribeAudio(asr, Tensor, new Float32Array(WHISPER_SR * 3), '', () => {}), '');
let seed = 7;
const room = Float32Array.from({ length: WHISPER_SR * 4 }, () => 0.02 * (((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1));
const roomText = await transcribeAudio(asr, Tensor, room, '', () => {});
console.log(`room noise: "${roomText}"`);
assert.equal(roomText, '', 'made-up text on room noise');
console.log('PASS  chunks with progress; silence and room noise give no text');

// Accurate: the bigger model loads with the same setup and transcribes too
const accurate = await pipeline('automatic-speech-recognition', MODELS.accurate.id, { ...pipelineOptions(MODELS.accurate), device: 'cpu' });
const acc = await transcribeAudio(accurate, Tensor, german, '', () => {});
console.log(`accurate german: "${acc}"`);
assert.ok(acc.toLowerCase().includes('guten morgen'), 'Accurate model failed');
console.log('PASS  Accurate model (whisper-small) works');
