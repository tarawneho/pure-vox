// Transcript helpers shared by the page, the transcription worker and the tests.
// Whisper runs on the phone; these only prepare its input and its output.
import { firwin2, convolveSame } from './dsp.js';

export const WHISPER_SR = 16000;
// Fast: Whisper base (multilingual). Accurate: Whisper small, clearly better on accents and
// other languages, but a bigger one-time download and about 2-3x slower.
export const MODELS = {
  fast: { id: 'onnx-community/whisper-base', dtype: 'q8', sizeMB: 77 },
  accurate: { id: 'onnx-community/whisper-small', dtype: 'q8', sizeMB: 249 },
};
export const QUALITIES = [['fast', 'Fast'], ['accurate', 'Accurate']];
export const modelFor = (quality) => MODELS[quality] ?? MODELS.fast;
// transformers.js 4.3.2 (dist/transformers.min.js, self-contained). The service worker keeps
// a copy (sw.js LIBRARY: keep the two in step) so transcription works offline; the library
// fetches its WASM runtime from jsDelivr once and caches it with the model.
export const TRANSFORMERS_URL =
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
export const NO_SPEECH = 0.6;        // Whisper's own "no speech" probability above which a part is skipped
const SILENCE = 10 ** (-50 / 20);    // peak below -50 dBFS: nothing to transcribe

// the same setup on the phone and in the smoke test (the caller adds `device`)
export const pipelineOptions = (model) => ({ dtype: model.dtype });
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

/**
 * Mono audio at any rate -> 16 kHz for Whisper (low-pass below 8 kHz, then interpolate).
 * Works block by block so a 10-minute take needs no full-length scratch copy.
 */
export function toWhisperInput(audio, sr) {
  if (sr === WHISPER_SR) return audio.slice();
  const len = audio.length;
  const n = Math.round((len * WHISPER_SR) / sr);
  const out = new Float32Array(n);
  const step = sr / WHISPER_SR;
  const nyq = sr / 2;
  const h = sr > WHISPER_SR ? firwin2(511, [0, 7000 / nyq, 7800 / nyq, 1], [1, 1, 0, 0]) : null;
  const margin = h ? h.length : 0;
  const BLOCK = 1 << 16;
  for (let a = 0; a < len; a += BLOCK) {
    const b = Math.min(len, a + BLOCK);
    // filter a little beyond the block on both sides so its samples match a whole-take filter
    const lo = Math.max(0, a - margin);
    const hi = Math.min(len, b + 1 + margin);
    const seg = h ? convolveSame(audio.subarray(lo, hi), h) : audio.subarray(lo, hi);
    const iEnd = b === len ? n : Math.min(n, Math.ceil(b / step));
    for (let i = Math.ceil(a / step); i < iEnd; i++) {
      const p = i * step;
      const j = Math.floor(p);
      const f = p - j;
      const x0 = seg[j - lo] ?? 0;
      const x1 = j + 1 < len ? seg[j + 1 - lo] : x0;
      out[i] = x0 + (x1 - x0) * f;
    }
  }
  return out;
}

/**
 * [start, end) pieces of 16 kHz audio, each at most `maxSeconds`, cut at the quietest moment
 * of the last `searchSeconds` of each piece so words are rarely split.
 */
export function chunkBounds(audio, sr = WHISPER_SR, maxSeconds = 30, searchSeconds = 3) {
  const max = Math.floor(maxSeconds * sr);
  const frame = Math.round(0.02 * sr);
  const bounds = [];
  let start = 0;
  while (audio.length - start > max) {
    const hi = start + max;
    let cut = hi, quietest = Infinity;
    for (let f = hi - Math.floor(searchSeconds * sr); f + frame <= hi; f += frame >> 1) {
      let e = 0;
      for (let i = f; i < f + frame; i++) e += audio[i] * audio[i];
      if (e < quietest) { quietest = e; cut = f + (frame >> 1); }
    }
    bounds.push([start, cut]);
    start = cut;
  }
  bounds.push([start, audio.length]);
  return bounds;
}

export function isSilent(audio) {
  for (let i = 0; i < audio.length; i++) if (Math.abs(audio[i]) >= SILENCE) return false;
  return true;
}

export function friendlyError(message) {
  if (/import|load failed|fetch|network/i.test(message)) {
    return "Couldn't download the speech model. Check the connection and try again.";
  }
  return `Couldn't transcribe: ${message}`;
}

/**
 * What Whisper hears at the start of 16 kHz speech: its language ('en', 'ar', ...) and the
 * probability that there is no speech at all. transformers.js has no language detection of
 * its own (it assumes English), so this does what Whisper does: one decoder step after
 * <|startoftranscript|> on the first 30 s, then reads the language and <|nocaptions|> tokens.
 * `asr` is the pipeline; `Tensor` is transformers.js's Tensor class.
 */
export async function inspectSpeech(asr, audio, Tensor) {
  const gc = asr.model.generation_config;
  const { input_features } = await asr.processor(audio.subarray(0, WHISPER_SR * 30));
  const start = new Tensor('int64', BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1]);
  const { logits } = await asr.model({ input_features, decoder_input_ids: start });
  const vocab = logits.dims.at(-1);
  const row = logits.data.subarray(logits.data.length - vocab);
  let language = 'en', score = -Infinity;
  for (const [token, id] of Object.entries(gc.lang_to_id)) {
    if (row[id] > score) { score = row[id]; language = token.slice(2, -2); }
  }
  const quiet = asr.tokenizer.convert_tokens_to_ids('<|nocaptions|>');
  let top = -Infinity, sum = 0;
  for (let i = 0; i < vocab; i++) if (row[i] > top) top = row[i];
  for (let i = 0; i < vocab; i++) sum += Math.exp(row[i] - top);
  const noSpeech = quiet == null ? 0 : Math.exp(row[quiet] - top) / sum;
  return { language, noSpeech };
}

export const detectLanguage = async (asr, audio, Tensor) => (await inspectSpeech(asr, audio, Tensor)).language;

/**
 * 16 kHz audio -> text, in pieces of up to 30 s so progress can be shown (onProgress(done, total)).
 * Silent pieces, and pieces Whisper itself hears as no speech, are skipped: on those it tends
 * to make up text ("Thank you."). With no language given, each piece is detected on its own
 * (carrying one piece's language over would translate a take that switches language).
 */
export async function transcribeAudio(asr, Tensor, audio, language, onProgress) {
  const bounds = chunkBounds(audio);
  const parts = [];
  for (let k = 0; k < bounds.length; k++) {
    const piece = audio.subarray(bounds[k][0], bounds[k][1]);
    if (!isSilent(piece)) {
      const heard = await inspectSpeech(asr, piece, Tensor);
      if (heard.noSpeech < NO_SPEECH) {
        const out = await asr(piece, CALL_OPTIONS(language || heard.language));
        parts.push(tidyText(out.text ?? ''));
      }
    }
    onProgress?.(k + 1, bounds.length);
  }
  return tidyText(parts.filter(Boolean).join(' '));
}

export const transcriptFilename = (takeName) =>
  `${takeName} transcript.txt`.replace(/[\\/:*?"<>|]/g, '-');

export const tidyText = (text) =>
  text.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n').trim();
