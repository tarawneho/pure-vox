// Speech to text on the phone: Whisper through transformers.js, in its own worker so the
// mixer and the page stay responsive. The audio never leaves the device; only the library
// and the model are downloaded (once; the browser keeps them).
//
// in:  { type: 'transcribe', id, audio /* mono Float32Array */, sr, language /* '' = auto */ }
// out: { type: 'download', loadedMB, totalMB } | { type: 'working', id }
//      { type: 'done', id, text } | { type: 'error', id, message }
import {
  MODEL, TRANSFORMERS_URL, PIPELINE_OPTIONS, CALL_OPTIONS, tidyText, detectLanguage, toWhisperInput,
} from './transcript.js';

let lib = null;
let asr = null;
let queue = Promise.resolve();

async function load() {
  if (asr) return asr;
  lib ??= await import(TRANSFORMERS_URL);
  lib.env.allowLocalModels = false; // models come from the Hugging Face hub, not this site
  const files = new Map(); // file -> { loaded, total }
  let last = 0;
  const progress_callback = (p) => {
    if (p.status !== 'progress' || !p.total) return;
    files.set(p.file, { loaded: p.loaded, total: p.total });
    const now = Date.now();
    if (now - last < 250 && p.loaded < p.total) return;
    last = now;
    let loaded = 0, total = 0;
    for (const f of files.values()) { loaded += f.loaded; total += f.total; }
    self.postMessage({
      type: 'download',
      loadedMB: Math.round(loaded / 1e6),
      totalMB: Math.max(Math.round(total / 1e6), MODEL.sizeMB),
    });
  };
  asr = await lib.pipeline('automatic-speech-recognition', MODEL.id,
    { ...PIPELINE_OPTIONS, device: 'wasm', progress_callback });
  return asr;
}

async function transcribe({ id, audio: original, sr, language }) {
  try {
    const audio = toWhisperInput(original, sr);
    const model = await load();
    self.postMessage({ type: 'working', id });
    const lang = language || await detectLanguage(model, audio, lib.Tensor);
    const out = await model(audio, CALL_OPTIONS(lang));
    self.postMessage({ type: 'done', id, text: tidyText(out.text ?? '') });
  } catch (err) {
    asr = null; // a failed download or load is tried again next time
    self.postMessage({ type: 'error', id, message: err?.message || String(err) });
  }
}

self.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'transcribe') queue = queue.then(() => transcribe(msg)); // one job at a time
};
