// Transcript helpers shared by the page, the transcription worker and the tests.
// Whisper runs on the phone; these only prepare its input and its output.
import { firwin2, convolveSame } from './dsp.js';

export const WHISPER_SR = 16000;
export const MODEL = { id: 'onnx-community/whisper-base', dtype: 'q8', sizeMB: 77 };
export const TRANSFORMERS_URL =
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

// the same setup on the phone and in the smoke test (the caller adds `device`)
export const PIPELINE_OPTIONS = { dtype: MODEL.dtype };
export const CALL_OPTIONS = (language) => ({
  chunk_length_s: 30, stride_length_s: 5, task: 'transcribe', return_timestamps: false,
  ...(language ? { language } : {}),
});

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

/**
 * Language of 16 kHz speech, as a Whisper code ('en', 'ar', ...). transformers.js has no
 * detection of its own (it assumes English), so this does what Whisper does: one decoder
 * step after <|startoftranscript|> on the first 30 s, then the likeliest language token.
 * `asr` is the pipeline; `Tensor` is transformers.js's Tensor class.
 */
export async function detectLanguage(asr, audio, Tensor) {
  const gc = asr.model.generation_config;
  const { input_features } = await asr.processor(audio.subarray(0, WHISPER_SR * 30));
  const start = new Tensor('int64', BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1]);
  const { logits } = await asr.model({ input_features, decoder_input_ids: start });
  const vocab = logits.dims.at(-1);
  const row = logits.data.subarray(logits.data.length - vocab);
  let best = 'en', score = -Infinity;
  for (const [token, id] of Object.entries(gc.lang_to_id)) {
    if (row[id] > score) { score = row[id]; best = token.slice(2, -2); }
  }
  return best;
}

export const transcriptFilename = (takeName) =>
  `${takeName} transcript.txt`.replace(/[\\/:*?"<>|]/g, '-');

export const tidyText = (text) =>
  text.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n').trim();
