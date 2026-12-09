// Transcript helpers shared by the page, the transcription worker and the tests.
// Whisper runs on the phone; these only prepare its input and its output.
import { firwin2, convolveSame } from './dsp.js';

export const WHISPER_SR = 16000;
export const MODEL = { id: 'onnx-community/whisper-base', dtype: 'q8', sizeMB: 77 };
export const TRANSFORMERS_URL =
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.web.min.js';

// [Whisper language name, label]; '' lets Whisper detect the language
export const LANGUAGES = [
  ['', 'Auto'], ['english', 'English'], ['arabic', 'Arabic'], ['french', 'French'],
  ['german', 'German'], ['spanish', 'Spanish'], ['italian', 'Italian'],
  ['portuguese', 'Portuguese'], ['turkish', 'Turkish'], ['russian', 'Russian'],
  ['chinese', 'Chinese'], ['japanese', 'Japanese'], ['korean', 'Korean'], ['hindi', 'Hindi'],
];

/** Mono audio at any rate -> 16 kHz for Whisper (low-pass below 8 kHz, then interpolate). */
export function toWhisperInput(audio, sr) {
  if (sr === WHISPER_SR) return audio.slice();
  let x = audio;
  if (sr > WHISPER_SR) {
    const nyq = sr / 2;
    const h = firwin2(511, [0, 7000 / nyq, 7800 / nyq, 1], [1, 1, 0, 0]);
    x = convolveSame(audio, h);
  }
  const n = Math.round((audio.length * WHISPER_SR) / sr);
  const out = new Float32Array(n);
  const step = sr / WHISPER_SR;
  for (let i = 0; i < n; i++) {
    const p = i * step;
    const j = Math.floor(p);
    const f = p - j;
    const a = x[j] ?? 0;
    const b = x[j + 1] ?? a;
    out[i] = a + (b - a) * f;
  }
  return out;
}

export const transcriptFilename = (takeName) =>
  `${takeName} transcript.txt`.replace(/[\\/:*?"<>|]/g, '-');

export const tidyText = (text) =>
  text.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n').trim();
