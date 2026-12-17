// The music layer: placing the vocal on a stereo track, limiting both channels together,
// stereo WAV. Usage: node mobile/test/music.mjs
import assert from 'node:assert/strict';
import * as dsp from '../dsp.js';

const sr = 8000;
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

// -- placeSong: vocal placed at offset on the (level-scaled) music --------------------------
{
  const vocal = Float32Array.from([0.5, 0.5, 0.5]);
  const left = Float32Array.from([0.1, 0.1, 0.1, 0.1, 0.1]);
  const right = Float32Array.from([-0.1, -0.1, -0.1, -0.1, -0.1]);
  const [L, R] = dsp.placeSong(vocal, [left, right], 0.5, 1);
  assert.equal(L.length, 5, 'song is as long as the music when the vocal fits inside');
  assert.deepEqual(Array.from(L).map((v) => +v.toFixed(3)), [0.05, 0.55, 0.55, 0.55, 0.05]);
  assert.deepEqual(Array.from(R).map((v) => +v.toFixed(3)), [-0.05, 0.45, 0.45, 0.45, -0.05]);
}
{
  // vocal runs past the end of the music: the song grows
  const vocal = Float32Array.from([0.5, 0.5, 0.5]);
  const left = Float32Array.from([0.1, 0.1]);
  const [L, R] = dsp.placeSong(vocal, [left, null], 1, 1);
  assert.equal(L.length, 4);
  assert.deepEqual(Array.from(L).map((v) => +v.toFixed(3)), [0.1, 0.6, 0.5, 0.5]);
  assert.deepEqual(Array.from(R), Array.from(L), 'mono music goes to both channels');
}
{
  // negative offset: the take started before the music; its first samples are dropped
  const vocal = Float32Array.from([0.9, 0.5, 0.5]);
  const left = Float32Array.from([0, 0, 0, 0]);
  const [L] = dsp.placeSong(vocal, [left, left], 1, -1);
  assert.deepEqual(Array.from(L).map((v) => +v.toFixed(3)), [0.5, 0.5, 0, 0]);
}

// -- softLimit on several channels: one shared gain ---------------------------------------
{
  const L = Float32Array.from([0, 2.0, 0.5]);
  const R = Float32Array.from([0, 0.5, 0.5]);
  const { channels, limited } = dsp.softLimitChannels([L, R]);
  assert.equal(limited, true);
  assert.ok(Math.abs(channels[0][1]) < 1, 'the loud sample is brought under the ceiling');
  // sample 1: both channels get the same gain, so their ratio is kept
  assert.ok(near(channels[1][1] / channels[0][1], 0.25, 1e-4), 'stereo balance kept');
  assert.ok(near(channels[1][2], 0.5), 'quiet samples untouched');
  const quiet = dsp.softLimitChannels([Float32Array.from([0.1, -0.2])]);
  assert.equal(quiet.limited, false);
}

// -- stereo WAV ---------------------------------------------------------------------------
{
  const v = new DataView(dsp.encodeWav24([Float32Array.from([0, 0.5]), Float32Array.from([-1, 0])], sr));
  assert.equal(v.getUint16(22, true), 2, 'two channels');
  assert.equal(v.getUint16(32, true), 6, 'block align 3 bytes x 2');
  assert.equal(v.getUint32(28, true), sr * 6, 'byte rate');
  assert.equal(v.getUint32(40, true), 12, 'data bytes: 2 frames x 6');
  assert.equal(v.getUint8(52), 0x40, 'frame 1, left = 0.5 (0x400000, high byte at +2)');
  assert.equal(v.getUint8(49), 0x80, 'frame 0, right = -1 → 0x800001, high byte');
  // the old mono call still works
  const mono = new DataView(dsp.encodeWav24(new Float32Array([0, 0.5, -1]), sr));
  assert.equal(mono.getUint16(22, true), 1);
  assert.equal(mono.getUint32(40, true), 9);
}

// -- Mixer: no music → the mono result exactly as before; music → stereo channels ----------
{
  const take = new Float32Array(sr * 2);
  for (let i = 0; i < take.length; i++) take[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr);
  const settings = { ...dsp.DEFAULT_SETTINGS, roomAmount: 0 };
  const plain = new dsp.Mixer(take, sr).render(settings, { withSpectra: false });
  assert.equal(plain.channels.length, 1, 'mono without music');
  assert.equal(plain.channels[0], plain.output);

  const m = new dsp.Mixer(take, sr);
  const music = [new Float32Array(sr * 3).fill(0.2), new Float32Array(sr * 3).fill(-0.2)];
  m.setMusic(music);
  const song = m.render({ ...settings, musicLevel: 0.5, musicOffset: 0.5 }, { withSpectra: true });
  assert.equal(song.channels.length, 2, 'stereo with music');
  assert.equal(song.channels[0].length, sr * 3);
  assert.ok(near(song.channels[0][0], 0.1) && near(song.channels[1][0], -0.1), 'music alone before the vocal starts');
  assert.ok(near(song.channels[0][sr], 0.1 + plain.output[sr / 2]), 'vocal placed half a second in');
  assert.ok(near(song.output[0], 0), 'mono view is the L/R average');
  assert.ok(song.spectra.music && song.spectra.output, 'spectra for music and the song');

  const off = m.render({ ...settings, musicLevel: 0, musicOffset: 0.5 }, { withSpectra: false });
  assert.equal(off.channels.length, 1, 'music at 0 % → mono, as without music');
  assert.deepEqual(off.output, plain.output);
  m.setMusic(null);
  assert.equal(m.render(settings, { withSpectra: false }).channels.length, 1);
}

// -- memory: the Mixer adopts the take, and the worker never gives away an array it needs ----
{
  const take = new Float32Array(sr * 2);
  for (let i = 0; i < take.length; i++) take[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr) + 0.01 * Math.sin(i * 12.9898);
  const before = take.slice();
  assert.notEqual(new dsp.Mixer(take, sr).original, take, 'by default the Mixer keeps its own copy');
  assert.deepEqual(new dsp.Mixer(take, sr).original, take);
  const m = new dsp.Mixer(take, sr, { adopt: true });
  assert.equal(m.original, take, 'asked to adopt, a Float32Array is not copied again');
  assert.ok(new dsp.Mixer(Array.from(take.subarray(0, 100)), sr, { adopt: true }).original instanceof Float32Array, 'anything else is still converted');
  assert.ok(new dsp.Mixer(Array.from(take.subarray(0, 100)), sr).original instanceof Float32Array, 'anything else is converted');
  const settings = { ...dsp.DEFAULT_SETTINGS, roomAmount: 0.8, roomBand: [100, 8000], originalBand: [200, 4000], cleanedBand: [80, 12000],
    outputGainDb: 6, gateReductionDb: 12, gateThresholdDb: -30 };
  const r = m.render(settings, { withSpectra: false });
  assert.deepEqual(take, before, 'rendering leaves the adopted take untouched');
  // a layer on its own, for the Listen buttons: the same audio the render mixed
  assert.deepEqual(m.layer('original', settings), r.original);
  assert.deepEqual(m.layer('cleaned', settings), r.cleaned);
  assert.throws(() => m.layer('output', settings));
}
// -- adopt versus copy: the same take renders the same either way, and is never written to ----
{
  const take = new Float32Array(sr * 2);
  for (let i = 0; i < take.length; i++) take[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr) + 0.01 * Math.sin(i * 12.9898);
  const before = take.slice();
  const music = [new Float32Array(sr * 3).fill(0.2), new Float32Array(sr * 3).fill(-0.2)];
  const full = [dsp.MIN_HZ, dsp.MAX_HZ];
  const cases = {
    'defaults': { ...dsp.DEFAULT_SETTINGS },
    'room amount 0': { ...dsp.DEFAULT_SETTINGS, roomAmount: 0 },
    // every stage a pass-through: the render may hand back the take itself
    'room amount 0, nothing else on': { ...dsp.DEFAULT_SETTINGS, roomAmount: 0, originalLevel: 1, cleanedLevel: 0, originalBand: full, cleanedBand: full, roomBand: full },
    'bands, gain and gate': { ...dsp.DEFAULT_SETTINGS, roomAmount: 0.8, roomBand: [100, 8000], originalBand: [200, 4000], cleanedBand: [80, 12000],
      outputGainDb: 6, gateReductionDb: 12, gateThresholdDb: -30 },
  };
  for (const [name, base] of Object.entries(cases)) {
    for (const withMusic of [false, true]) {
      const settings = withMusic ? { ...base, musicLevel: 0.5, musicOffset: 0.25 } : base;
      const label = `${name}${withMusic ? ', with music' : ''}`;
      const copied = new dsp.Mixer(take, sr);
      const adopted = new dsp.Mixer(take, sr, { adopt: true });
      if (withMusic) { copied.setMusic(music); adopted.setMusic(music); }
      const want = copied.render(settings, { withSpectra: false });
      const first = adopted.render(settings, { withSpectra: false });
      // kept apart from the mixer before the second render, as the worker does before posting
      const firstChannels = first.channels.map((c) => c.slice());
      const second = adopted.render(settings, { withSpectra: false });
      assert.deepEqual(take, before, `${label}: the adopted take was written to`);
      for (const [which, got] of [['first', firstChannels], ['second', second.channels]]) {
        assert.equal(got.length, want.channels.length, `${label}: ${which} render has ${got.length} channels`);
        got.forEach((c, i) => assert.deepEqual(c, want.channels[i], `${label}: ${which} adopted render differs from the copied one (channel ${i})`));
      }
      assert.deepEqual(second.output, want.output, `${label}: output differs`);
      assert.deepEqual(second.original, want.original, `${label}: Original layer differs`);
      assert.deepEqual(second.cleaned, want.cleaned, `${label}: Original − Room layer differs`);
      assert.equal(second.limited, want.limited, label);
    }
  }
}
{
  // the worker, driven as the page drives it; posting really transfers, as a browser does
  const posted = [];
  globalThis.self = { postMessage: (msg, transfer = []) => posted.push(structuredClone(msg, { transfer })) };
  await import('../worker.js');
  const send = (msg) => self.onmessage({ data: structuredClone(msg) }); // a structured clone, as postMessage makes
  const last = (type) => posted.filter((p) => p.type === type).at(-1);
  const take = new Float32Array(sr * 2);
  for (let i = 0; i < take.length; i++) take[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr);
  const kept = take.slice();
  send({ type: 'load', original: take, sr });
  assert.deepEqual(take, kept, 'the page still holds the take after loading it (it is saved and transcribed later)');
  send({ type: 'room', room: null });

  // defaults: the layers are the mixer's own arrays, the case where a transfer would detach them
  for (const settings of [{ ...dsp.DEFAULT_SETTINGS, roomAmount: 0 }, { ...dsp.DEFAULT_SETTINGS }, { ...dsp.DEFAULT_SETTINGS, originalLevel: 1, cleanedLevel: 0 }]) {
    send({ type: 'render', gen: 1, settings });
    const first = last('rendered');
    assert.ok(first, last('error')?.message);
    assert.equal(first.original, undefined, 'the Original layer is not sent with every render');
    assert.equal(first.cleaned, undefined, 'the Original − Room layer is not sent with every render');
    assert.equal(first.channels[0].length, take.length);
    assert.ok(first.room.length > 0 && first.spectra.output && first.spectra.original && first.spectra.cleaned);
    send({ type: 'render', gen: 2, settings });
    const second = last('rendered');
    assert.equal(second.gen, 2, last('error')?.message);
    assert.deepEqual(second.channels[0], first.channels[0], 'the mixer can render again: nothing it needs was detached');

    // a layer is sent when it is listened to: a copy of what that render mixed, named by its gen
    const mixed = new dsp.Mixer(kept, sr).render(settings, { withSpectra: false });
    for (const key of ['original', 'cleaned']) {
      send({ type: 'layer', id: 7, key, gen: 2 });
      const layer = last('layer');
      assert.ok(layer, last('error')?.message);
      assert.deepEqual([layer.id, layer.key, layer.gen, layer.audio.length], [7, key, 2, take.length]);
      assert.deepEqual(layer.audio, mixed[key], `the ${key} layer is not the one the render mixed`);
      send({ type: 'layer', id: 8, key, gen: 2 });
      assert.deepEqual(last('layer').audio, mixed[key], 'asked for twice: the worker still has it');
      assert.equal(last('layer').id, 8);
    }
    send({ type: 'render', gen: 3, settings });
    assert.deepEqual(last('rendered').channels[0], first.channels[0], 'and again after the layers were listened to');

    // a layer of a render that has been replaced is refused, not answered with newer audio
    const layersSoFar = posted.filter((p) => p.type === 'layer').length;
    send({ type: 'layer', id: 9, key: 'cleaned', gen: 2 });
    assert.equal(posted.filter((p) => p.type === 'layer').length, layersSoFar, 'a replaced render was answered');
    assert.deepEqual([posted.at(-1).type, posted.at(-1).id], ['error', 9]);
    send({ type: 'layer', id: 10, key: 'output', gen: 3 });
    assert.deepEqual([posted.at(-1).type, posted.at(-1).id], ['error', 10], 'only the two layers can be asked for');
  }
  {
    // another take is loaded: the layers of the last one are gone, whatever gen is asked for
    const layersSoFar = posted.filter((p) => p.type === 'layer').length;
    send({ type: 'load', original: new Float32Array(sr).fill(0.1), sr });
    send({ type: 'layer', id: 11, key: 'original', gen: 3 });
    assert.equal(posted.filter((p) => p.type === 'layer').length, layersSoFar, 'a layer of the previous take was sent');
    assert.deepEqual([posted.at(-1).type, posted.at(-1).id], ['error', 11]);
    send({ type: 'render', gen: 4, settings: { ...dsp.DEFAULT_SETTINGS } });
    send({ type: 'layer', id: 12, key: 'original', gen: 4 });
    assert.deepEqual([last('layer').id, last('layer').gen, last('layer').audio.length], [12, 4, sr]);
  }
  assert.equal(posted.filter((p) => p.type === 'error').length, 3 * 2 + 1, 'only the refused requests are errors');
}
console.log('music: all passed');
