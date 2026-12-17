// Recording limits and the on-disk spool of a take in progress (recording.js).
// Usage: node mobile/test/recording.mjs
import assert from 'node:assert/strict';
import * as rec from '../recording.js';

const sr = 48000;
const BLOCK = 2048;
const tests = {};

// -- the 60-minute limit (it used to stop at 10 minutes) --------------------------------------
tests['a take may run for at least an hour'] = () => {
  assert.ok(rec.MAX_RECORD_SECONDS >= 3600, `the cap is ${rec.MAX_RECORD_SECONDS} s`);
  assert.ok(rec.MAX_MUSIC_SECONDS >= rec.MAX_RECORD_SECONDS, 'a track as long as a take can be sung over');
};

tests['recording does not stop at 10 minutes'] = () => {
  // what the old code did: stop once blocks x 2048 reached 600 s
  const blocks = Math.ceil((600 * sr) / BLOCK);
  const p = rec.recordingProgress(blocks * BLOCK, sr);
  assert.equal(p.full, false, 'stopped at 10 minutes');
  assert.equal(p.warning, false);
  assert.ok(p.remaining >= 3000 - 1, `only ${p.remaining} s left after 10 minutes`);
};

tests['length is counted in samples, not blocks'] = () => {
  // blocks are not all 2048 samples long (a 44.1 kHz phone, a short last block)
  const p = rec.recordingProgress(44100 * 90, 44100);
  assert.equal(p.seconds, 90);
  assert.equal(p.remaining, rec.MAX_RECORD_SECONDS - 90);
  const odd = rec.recordingProgress(1000, sr);
  assert.ok(Math.abs(odd.seconds - 1000 / sr) < 1e-12);
};

tests['a warning comes before the cap, and the cap is reached exactly'] = () => {
  const max = rec.MAX_RECORD_SECONDS;
  assert.ok(rec.WARNING_SECONDS >= 30, 'too little notice');
  const early = rec.recordingProgress((max - rec.WARNING_SECONDS - 1) * sr, sr);
  assert.deepEqual([early.warning, early.full], [false, false]);
  const late = rec.recordingProgress((max - rec.WARNING_SECONDS + 1) * sr, sr);
  assert.deepEqual([late.warning, late.full], [true, false]);
  assert.ok(late.remaining > 0 && late.remaining < rec.WARNING_SECONDS);
  assert.equal(rec.recordingProgress(max * sr - 1, sr).full, false);
  const end = rec.recordingProgress(max * sr, sr);
  assert.equal(end.full, true);
  assert.equal(end.remaining, 0);
};

tests['the stop is explained'] = () => {
  assert.match(rec.limitMessage(), /60 minute/);
  assert.match(rec.limitMessage(), /saved|kept/i);
  assert.equal(rec.clock(0), '0:00');
  assert.equal(rec.clock(59.9), '0:59');
  assert.equal(rec.clock(600), '10:00');
  assert.equal(rec.clock(3600), '60:00');
};

// -- the spool: a take in progress, written to disk as it is recorded ------------------------
const block = (value, n = BLOCK) => new Float32Array(n).fill(value);
function fakeStore({ failAt = Infinity } = {}) {
  const records = [];
  const write = async (seq, data) => {
    if (seq >= failAt) throw new Error('QuotaExceededError');
    records.push({ seq, data });
  };
  return { records, write };
}

tests['blocks are written in batches as they arrive, long before Stop'] = async () => {
  const store = fakeStore();
  const spool = new rec.Spool(store.write, 4);
  for (let i = 0; i < 9; i++) spool.push(block(i));
  await spool.settled();
  assert.equal(store.records.length, 2, 'two full batches of four are on disk; the ninth block waits');
  assert.deepEqual(store.records.map((r) => r.seq), [0, 1]);
  assert.equal(store.records[0].data.length, 4 * BLOCK);
  assert.equal(store.records[1].data[0], 4);
  assert.equal(spool.samples, 9 * BLOCK);
};

tests['a batch is about a second, so little is lost if the page dies'] = () => {
  const seconds = (rec.SPOOL_BLOCKS * BLOCK) / sr;
  assert.ok(seconds > 0.25 && seconds <= 2, `a batch is ${seconds} s`);
};

tests['flush writes the unfinished batch (an interruption, the app going to the background)'] = async () => {
  const store = fakeStore();
  const spool = new rec.Spool(store.write, 4);
  for (let i = 0; i < 5; i++) spool.push(block(i));
  await spool.flush();
  assert.equal(store.records.length, 2);
  assert.equal(store.records[1].data.length, BLOCK);
  await spool.flush();
  assert.equal(store.records.length, 2, 'nothing to write twice');
  // the spooled copy does not alias the live blocks
  const b = block(7);
  spool.push(b);
  await spool.flush();
  b.fill(0);
  assert.equal(store.records[2].data[0], 7);
};

tests['a full disk stops the spool, not the recording'] = async () => {
  const store = fakeStore({ failAt: 1 });
  const errors = [];
  const spool = new rec.Spool(store.write, 2, (e) => errors.push(e.message));
  for (let i = 0; i < 10; i++) spool.push(block(i)); // must not throw
  await spool.flush();
  assert.equal(spool.failed, true);
  assert.equal(errors.length, 1, 'reported once, not once a second');
  assert.equal(store.records.length, 1);
};

tests['a spooled take is put back together in order'] = () => {
  const records = [
    { seq: 2, data: Float32Array.from([5]) },
    { seq: 0, data: Float32Array.from([1, 2]) },
    { seq: 1, data: Float32Array.from([3, 4]) },
  ];
  assert.deepEqual(Array.from(rec.assembleSpool(records)), [1, 2, 3, 4, 5]);
  assert.equal(rec.assembleSpool([]).length, 0);
};

tests['recovery stops at a missing batch rather than splicing across it'] = () => {
  const records = [
    { seq: 0, data: Float32Array.from([1, 2]) },
    { seq: 1, data: Float32Array.from([3, 4]) },
    { seq: 3, data: Float32Array.from([9, 9]) },
  ];
  assert.deepEqual(Array.from(rec.assembleSpool(records)), [1, 2, 3, 4]);
  assert.equal(rec.assembleSpool([{ seq: 1, data: Float32Array.from([1]) }]).length, 0, 'the start is missing');
};

tests['a recovered take is capped like a recorded one'] = async () => {
  const store = fakeStore();
  const spool = new rec.Spool(store.write, 1);
  spool.push(block(1, 30));
  spool.push(block(2, 30));
  await spool.settled();
  assert.equal(rec.assembleSpool(store.records, 45).length, 45);
};

// -- joinBlocks: the recorded blocks become one array at Stop -----------------------------------
tests['blocks are joined in order, whatever their lengths'] = () => {
  const blocks = [Float32Array.from([1, 2, 3]), Float32Array.from([4]), new Float32Array(0), Float32Array.from([5, 6])];
  const audio = rec.joinBlocks(blocks);
  assert.ok(audio instanceof Float32Array);
  assert.deepEqual(Array.from(audio), [1, 2, 3, 4, 5, 6]);
  assert.equal(rec.joinBlocks([]).length, 0);
};

tests['joining lets go of the blocks, so a long take is not held twice'] = () => {
  const blocks = Array.from({ length: 50 }, (_, i) => block(i));
  const first = blocks[0];
  const audio = rec.joinBlocks(blocks);
  assert.equal(blocks.length, 0, 'the list still holds the blocks');
  assert.equal(audio.length, 50 * BLOCK);
  assert.equal(audio[49 * BLOCK], 49);
  first.fill(-1);
  assert.equal(audio[0], 0, 'the joined take is a copy, not a view of a block');
};

tests['a take too long to join leaves the blocks as they were'] = () => {
  // the allocation fails before anything is let go: the caller still has the take (and its spool)
  const blocks = [block(1), block(2)];
  const real = globalThis.Float32Array;
  globalThis.Float32Array = class extends real { constructor(n) { if (typeof n === 'number') throw new RangeError('Array buffer allocation failed'); super(n); } };
  try { assert.throws(() => rec.joinBlocks(blocks), RangeError); } finally { globalThis.Float32Array = real; }
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1][0], 2);
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
