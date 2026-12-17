// Recording limits, kept apart from the page so they can be tested under Node
// (mobile/test/recording.mjs). No DOM and no audio in here.

export const MAX_RECORD_SECONDS = 3600;
export const MAX_MUSIC_SECONDS = 3600;
export const WARNING_SECONDS = 60; // the time left is shown this long before the cap

/** m:ss, minutes not wrapped at an hour (a take is at most 60:00). */
export function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Where a recording of `samples` samples stands against the cap. */
export function recordingProgress(samples, sr, max = MAX_RECORD_SECONDS) {
  const seconds = samples / sr;
  const remaining = Math.max(0, max - seconds);
  return { seconds, remaining, warning: remaining > 0 && remaining <= WARNING_SECONDS, full: remaining <= 0 };
}

export function limitMessage(max = MAX_RECORD_SECONDS) {
  return `Recording stopped at the ${Math.round(max / 60)} minute limit. The take is saved.`;
}

// ---------------------------------------------------------------------------
// The spool: a take in progress, written to disk in batches while it is recorded, so a
// reload, a crash or iOS suspending the page does not lose it. The page gives `write`
// (IndexedDB there, a fake in the tests).
// ---------------------------------------------------------------------------
export const SPOOL_BLOCKS = 24; // 2048-sample blocks per batch: about a second at 48 kHz

const join = (blocks, length) => {
  const out = new Float32Array(length);
  let o = 0;
  for (const b of blocks) { out.set(b, o); o += b.length; }
  return out;
};

/** The recorded blocks as one array. The list is emptied as it is copied, so a long take is
 *  not held twice once this returns. If the array cannot be allocated this throws and the
 *  list is left as it was. */
export function joinBlocks(blocks) {
  let length = 0;
  for (const b of blocks) length += b.length;
  const out = new Float32Array(length);
  let o = 0;
  for (let i = 0; i < blocks.length; i++) {
    out.set(blocks[i], o);
    o += blocks[i].length;
    blocks[i] = null; // let go of it now, not when the whole list is dropped
  }
  blocks.length = 0;
  return out;
}

export class Spool {
  /** write(seq, Float32Array) -> Promise. onError is called once, when writing first fails. */
  constructor(write, perBatch = SPOOL_BLOCKS, onError = () => {}) {
    this.write = write;
    this.perBatch = perBatch;
    this.onError = onError;
    this.pending = [];
    this.pendingSamples = 0;
    this.seq = 0;
    this.samples = 0;
    this.failed = false;
    this.chain = Promise.resolve(); // writes go out one after another, in order
  }

  push(block) {
    this.samples += block.length;
    if (this.failed) return;
    this.pending.push(block);
    this.pendingSamples += block.length;
    if (this.pending.length >= this.perBatch) this.send();
  }

  send() {
    if (!this.pending.length || this.failed) return;
    const data = join(this.pending, this.pendingSamples); // a copy: the live blocks stay the page's
    const seq = this.seq++;
    this.pending = [];
    this.pendingSamples = 0;
    this.chain = this.chain.then(() => (this.failed ? null : this.write(seq, data))).catch((err) => {
      if (!this.failed) { this.failed = true; this.pending = []; this.onError(err); }
    });
  }

  /** Write the unfinished batch too; resolves when everything sent so far is on disk. */
  flush() { this.send(); return this.chain; }

  /** Resolves when the batches sent so far are on disk (the unfinished one stays in memory). */
  settled() { return this.chain; }
}

/** The audio of a spooled take: its batches in order, up to the first missing one, at most
 *  `maxSamples` long. */
export function assembleSpool(records, maxSamples = Infinity) {
  const sorted = records.slice().sort((a, b) => a.seq - b.seq);
  const kept = [];
  let length = 0;
  for (let i = 0; i < sorted.length && sorted[i].seq === i; i++) { kept.push(sorted[i].data); length += sorted[i].data.length; }
  const audio = join(kept, length);
  return length > maxSamples ? audio.slice(0, maxSamples) : audio;
}
