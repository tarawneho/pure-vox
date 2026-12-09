// Speech to text on the phone: Whisper through transformers.js, in its own worker so the
// mixer and the page stay responsive. The audio never leaves the device; only the library
// and the model are downloaded (once; the browser keeps them).
//
// in:  { type: 'transcribe', id, audio /* mono Float32Array */, sr, language /* '' = auto */ }
// out: { type: 'download', loadedMB, totalMB } | { type: 'working', id } | { type: 'progress', id, done, total }
//      { type: 'done', id, text } | { type: 'error', id, message }
// After an error the page ends this worker and starts a new one, so a failed download or a
// half-built model is never reused.
import { MODEL, TRANSFORMERS_URL, PIPELINE_OPTIONS, toWhisperInput, transcribeAudio } from './transcript.js';

let lib = null;
let asr = null;
let queue = Promise.resolve();

async function load() {
  if (asr) return asr;
  lib ??= await import(new URL(TRANSFORMERS_URL, import.meta.url).href);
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

async function transcribe(msg) {
  const { id, sr, language } = msg;
  try {
    const audio = toWhisperInput(msg.audio, sr);
    msg.audio = null; // let the full-rate copy go before the model takes its memory
    const model = await load();
    self.postMessage({ type: 'working', id });
    const text = await transcribeAudio(model, lib.Tensor, audio, language,
      (done, total) => self.postMessage({ type: 'progress', id, done, total }));
    self.postMessage({ type: 'done', id, text });
  } catch (err) {
    self.postMessage({ type: 'error', id, message: err?.message || String(err) });
  }
}

self.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'transcribe') queue = queue.then(() => transcribe(msg)); // one job at a time
};
