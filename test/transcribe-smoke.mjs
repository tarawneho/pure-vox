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
import { MODEL, PIPELINE_OPTIONS, CALL_OPTIONS, WHISPER_SR, tidyText, detectLanguage } from '../transcript.js';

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

const asr = await pipeline('automatic-speech-recognition', MODEL.id, { ...PIPELINE_OPTIONS, device: 'cpu' });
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
