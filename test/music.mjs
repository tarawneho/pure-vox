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
console.log('music: all passed');
