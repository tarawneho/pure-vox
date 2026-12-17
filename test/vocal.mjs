// The vocal tools for basic equipment: low cut, hum removal, de-esser (and, further down,
// the leveller, the loudness target, the drifting-room profile and Auto clean).
// Usage: node mobile/test/vocal.mjs
import assert from 'node:assert/strict';
import * as dsp from '../dsp.js';

const sr = 48000;
const tests = {};

// ---- helpers --------------------------------------------------------------------------------
let seed = 7;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
const sine = (hz, seconds, amp = 0.3, rate = sr) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
const add = (...xs) => Float32Array.from(xs[0], (_, i) => xs.reduce((s, x) => s + (x[i] || 0), 0));
const noise = (seconds, amp = 0.1) => Float32Array.from({ length: Math.round(seconds * sr) }, () => 2 * amp * rand());
const db = (x) => 20 * Math.log10(dsp.rms(x) + 1e-12);
/** Level of one frequency in x (dB re full scale sine amplitude), by correlation. */
function tone(x, hz, rate = sr, from = 0, to = x.length) {
  let a = 0, b = 0;
  for (let i = from; i < to; i++) { a += x[i] * Math.cos((2 * Math.PI * hz * i) / rate); b += x[i] * Math.sin((2 * Math.PI * hz * i) / rate); }
  return 20 * Math.log10((2 * Math.hypot(a, b)) / (to - from) + 1e-12);
}
/** How far `got` is from `want`, in dB relative to `want` (lower is closer), over [from, to). */
function errDb(got, want, from = 0, to = want.length) {
  let e = 0, s = 0;
  for (let i = from; i < to; i++) { e += (got[i] - want[i]) ** 2; s += want[i] ** 2; }
  return 10 * Math.log10((e + 1e-30) / (s + 1e-30));
}
/** A voice-like sound: a gliding fundamental with harmonics, so no line sits still. */
function voice(seconds, f0 = 140, amp = 0.2) {
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const f = f0 * (1 + 0.08 * Math.sin((2 * Math.PI * 0.7 * i) / sr) + 0.03 * Math.sin((2 * Math.PI * 5.5 * i) / sr));
    phase += (2 * Math.PI * f) / sr;
    for (let h = 1; h <= 12; h++) out[i] += (amp / h) * Math.sin(h * phase);
  }
  return out;
}

// ---- low cut --------------------------------------------------------------------------------
tests['low cut is off at 0 and gives the same array back'] = () => {
  const x = sine(1000, 0.5);
  assert.equal(dsp.lowCut(x, sr, 0), x);
};

tests['low cut removes rumble and leaves the voice where it was'] = () => {
  const rumble = sine(35, 2, 0.3), body = sine(1000, 2, 0.2);
  const x = add(rumble, body);
  const before = x.slice();
  const y = dsp.lowCut(x, sr, 100);
  assert.deepEqual(x, before, 'the input is not written to');
  assert.equal(y.length, x.length);
  const mid = [sr * 0.5, sr * 1.5];
  assert.ok(tone(y, 35, sr, ...mid) < tone(x, 35, sr, ...mid) - 30, `35 Hz only down ${(tone(x, 35, sr, ...mid) - tone(y, 35, sr, ...mid)).toFixed(1)} dB`);
  assert.ok(Math.abs(tone(y, 1000, sr, ...mid) - tone(x, 1000, sr, ...mid)) < 0.1, '1 kHz changed level');
  // no delay and no phase shift: what is left lines up with the 1 kHz part, sample for sample
  assert.ok(errDb(y, body, ...mid) < -30, `not aligned: ${errDb(y, body, ...mid).toFixed(1)} dB`);
};

tests['low cut keeps a low voice: 6 dB down at the cutoff, flat an octave above'] = () => {
  for (const [hz, min, max] of [[80, -7.5, -4.5], [160, -0.6, 0.1], [320, -0.1, 0.1]]) {
    const x = sine(hz, 2, 0.3);
    const y = dsp.lowCut(x, sr, 80);
    const change = tone(y, hz, sr, sr * 0.5, sr * 1.5) - tone(x, hz, sr, sr * 0.5, sr * 1.5);
    assert.ok(change > min && change < max, `${hz} Hz changed by ${change.toFixed(2)} dB`);
  }
};

// ---- hum ------------------------------------------------------------------------------------
const hum = (hz, seconds, amp = 0.02) => add(sine(hz, seconds, amp), sine(2 * hz, seconds, amp * 0.6), sine(3 * hz, seconds, amp * 0.4), sine(5 * hz, seconds, amp * 0.2));
/** Phrases with pauses between them, as a take has, over a little hiss. */
function speech(seconds, f0 = 140) {
  const x = voice(seconds, f0);
  for (let i = 0; i < x.length; i++) {
    const t = (i / sr) % 1.7; // 1.1 s of voice, 0.6 s of pause
    x[i] *= t < 1.1 ? Math.min(1, t / 0.02, (1.1 - t) / 0.02) : 0;
  }
  return add(x, noise(seconds, 0.002));
}

tests['mains hum is found, and told apart: 50 Hz or 60 Hz'] = () => {
  for (const hz of [50, 60]) {
    // (a voice around 185 Hz, which does not linger on a harmonic of either mains frequency)
    const found = dsp.detectHum(add(speech(6, 185), hum(hz, 6)), sr);
    assert.equal(found.hz, hz, `${hz} Hz hum detected as ${found.hz}`);
    assert.ok(found.db > 12);
    assert.deepEqual(found.harmonics, [1, 2, 3, 5], 'the harmonics that are there, and no others');
  }
};

tests['no hum is reported for a clean voice, noise or silence'] = () => {
  assert.equal(dsp.detectHum(speech(6), sr).hz, 0, 'a gliding voice is not hum');
  assert.equal(dsp.detectHum(noise(4, 0.05), sr).hz, 0);
  assert.equal(dsp.detectHum(new Float32Array(sr * 2), sr).hz, 0);
  assert.equal(dsp.detectHum(new Float32Array(100), sr).hz, 0, 'too short to tell');
};

tests['a held note on a mains harmonic is not mistaken for hum'] = () => {
  // 3 s of a steady 100 Hz note inside 9 s of other singing: loud, but not there all the time
  const take = speech(9);
  const note = sine(100, 3, 0.2);
  for (let i = 0; i < note.length; i++) take[3 * sr + i] += note[i] + 0.5 * Math.sin((2 * Math.PI * 200 * i) / sr) * 0.2;
  assert.equal(dsp.detectHum(take, sr).hz, 0);
};

tests['hum removal is off at 0 and gives the same array back'] = () => {
  const x = speech(1);
  assert.equal(dsp.removeHum(x, sr, 0), x);
};

tests['hum removal notches the mains tone and its harmonics, and little else'] = () => {
  // a voice gliding around 120 Hz: it crosses the mains harmonics but does not sit on one
  // (a note held exactly on 100 or 150 Hz would lose its fundamental: that is what a notch does)
  const clean = speech(4, 120);
  const x = add(clean, hum(50, 4));
  const before = x.slice();
  const y = dsp.removeHum(x, sr, 50);
  assert.deepEqual(x, before, 'the input is not written to');
  assert.equal(y.length, x.length);
  const mid = [sr, 3 * sr];
  // the filter is linear, so the hum is measured on its own: the gliding voice passes through
  // the same frequencies and would hide how much of the hum is gone
  const only = hum(50, 4), left = dsp.removeHum(only, sr, 50);
  for (const hz of [50, 100, 150, 250]) {
    const down = tone(only, hz, sr, ...mid) - tone(left, hz, sr, ...mid);
    assert.ok(down > 40, `${hz} Hz only down ${down.toFixed(1)} dB`);
  }
  assert.ok(db(y.subarray(...mid)) < db(x.subarray(...mid)), 'the take with hum got no quieter');
  assert.ok(errDb(y, clean, ...mid) < -18, `the voice changed: ${errDb(y, clean, ...mid).toFixed(1)} dB`);
  // notching only the harmonics that are there (detectHum finds them) costs the voice no more
  const present = [1, 2, 3, 5];
  const z = dsp.removeHum(x, sr, 50, present);
  for (const hz of [50, 100, 150, 250]) assert.ok(tone(only, hz, sr, ...mid) - tone(dsp.removeHum(only, sr, 50, present), hz, sr, ...mid) > 40);
  assert.ok(errDb(z, clean, ...mid) <= errDb(y, clean, ...mid), `fewer notches cost more: ${errDb(z, clean, ...mid).toFixed(1)} dB`);
  assert.ok(errDb(z, clean, ...mid) < -20, `the voice changed: ${errDb(z, clean, ...mid).toFixed(1)} dB`);
  // tones between the harmonics pass
  const between = sine(75, 4, 0.1);
  assert.ok(Math.abs(tone(dsp.removeHum(between, sr, 50), 75, sr, ...mid) - tone(between, 75, sr, ...mid)) < 0.5);
};

tests['60 Hz hum is removed with 60, not with 50'] = () => {
  const x = add(speech(4), hum(60, 4));
  const mid = [sr, 3 * sr];
  assert.ok(tone(x, 60, sr, ...mid) - tone(dsp.removeHum(x, sr, 60), 60, sr, ...mid) > 20);
  assert.ok(tone(x, 60, sr, ...mid) - tone(dsp.removeHum(x, sr, 50), 60, sr, ...mid) < 1);
};

// ---- de-esser -------------------------------------------------------------------------------
/** "ah" 0.4 s, "sss" 0.25 s, "ah" 0.4 s. */
function ahSssAh() {
  const vowel = voice(0.4, 180, 0.25);
  const hiss = dsp.bandFilter(noise(0.25, 0.5), sr, [5500, 9500]);
  const x = new Float32Array(vowel.length * 2 + hiss.length);
  x.set(vowel, 0); x.set(hiss, vowel.length); x.set(vowel, vowel.length + hiss.length);
  return { x, s: [vowel.length + 0.05 * sr, vowel.length + hiss.length - 0.05 * sr], ah: [0.05 * sr, vowel.length - 0.05 * sr] };
}

tests['de-esser is off at 0 and gives the same array back'] = () => {
  const { x } = ahSssAh();
  assert.equal(dsp.deEss(x, sr, 0), x);
};

tests['de-esser turns the esses down and leaves the vowels alone'] = () => {
  const { x, s, ah } = ahSssAh();
  const before = x.slice();
  const y = dsp.deEss(x, sr, 1);
  assert.deepEqual(x, before, 'the input is not written to');
  assert.equal(y.length, x.length);
  const down = db(x.subarray(...s)) - db(y.subarray(...s));
  assert.ok(down > 6 && down < 14, `the ess came down ${down.toFixed(1)} dB`);
  assert.ok(errDb(y, x, ...ah) < -40, `the vowel changed: ${errDb(y, x, ...ah).toFixed(1)} dB`);
  const half = db(x.subarray(...s)) - db(dsp.deEss(x, sr, 0.5).subarray(...s));
  assert.ok(half > 2 && half < down - 2, `half the amount took ${half.toFixed(1)} dB`);
};

tests['de-esser leaves bright but balanced sound alone'] = () => {
  // a voice with its normal share of highs: nothing to do
  const x = add(voice(1, 180, 0.25), dsp.bandFilter(noise(1, 0.01), sr, [5500, 9500]));
  assert.ok(errDb(dsp.deEss(x, sr, 1), x) < -40);
  // and a recording too narrow to hold sibilance is returned as it is
  const narrow = sine(500, 0.5, 0.2, 8000);
  assert.equal(dsp.deEss(narrow, 8000, 1), narrow);
};

// ---- leveller -------------------------------------------------------------------------------
/** A phrase at each of the given levels (amplitudes), 2 s each with a 0.5 s pause after it. */
function phrases(amps, hiss = 0.0005) {
  const parts = amps.map((amp) => {
    const x = new Float32Array(2.5 * sr);
    x.set(voice(2, 150, amp));
    return x;
  });
  const x = new Float32Array(parts.length * 2.5 * sr);
  parts.forEach((part, i) => x.set(part, i * 2.5 * sr));
  return { x: add(x, noise(x.length / sr, hiss)), phrase: (i) => [(i * 2.5 + 0.4) * sr, (i * 2.5 + 1.6) * sr], pause: (i) => [(i * 2.5 + 2.15) * sr, (i * 2.5 + 2.4) * sr] };
}

tests['leveller is off at 0 and gives the same array back'] = () => {
  const { x } = phrases([0.2, 0.05]);
  assert.equal(dsp.leveller(x, sr, 0), x);
};

tests['leveller evens out a singer who moves away from the microphone'] = () => {
  const { x, phrase } = phrases([0.4, 0.1, 0.4, 0.1]); // 12 dB apart
  const before = x.slice();
  const gap = (y) => db(y.subarray(...phrase(0))) - db(y.subarray(...phrase(1)));
  assert.ok(Math.abs(gap(x) - 12) < 0.5);
  const y = dsp.leveller(x, sr, 1);
  assert.deepEqual(x, before, 'the input is not written to');
  assert.equal(y.length, x.length);
  assert.ok(Math.abs(gap(y)) < 2, `still ${gap(y).toFixed(1)} dB apart`);
  const half = gap(dsp.leveller(x, sr, 0.5));
  assert.ok(half > 4.5 && half < 7.5, `half the amount leaves ${half.toFixed(1)} dB`);
  // the take as a whole stays about as loud as it was
  assert.ok(Math.abs(dsp.speechLevel(y, sr) - dsp.speechLevel(x, sr)) < 3, `the level moved ${(dsp.speechLevel(y, sr) - dsp.speechLevel(x, sr)).toFixed(1)} dB`);
};

tests['leveller is gentle: it follows phrases, not syllables, and never by more than 12 dB'] = () => {
  // inside a phrase the waveform keeps its shape (one slowly moving gain, no pumping)
  const { x, phrase } = phrases([0.4, 0.1]);
  const y = dsp.leveller(x, sr, 1);
  const [a, b] = phrase(1);
  let g0 = Infinity, g1 = 0;
  for (let i = a; i < b; i += 480) { const g = dsp.rms(y.subarray(i, i + 480)) / dsp.rms(x.subarray(i, i + 480)); g0 = Math.min(g0, g); g1 = Math.max(g1, g); }
  assert.ok(20 * Math.log10(g1 / g0) < 1, `the gain moves ${(20 * Math.log10(g1 / g0)).toFixed(2)} dB inside a phrase`);
  // a whisper far below the rest is lifted by 12 dB at most
  const far = phrases([0.4, 0.4, 0.4, 0.004]);
  const lifted = db(dsp.leveller(far.x, sr, 1).subarray(...far.phrase(3))) - db(far.x.subarray(...far.phrase(3)));
  assert.ok(lifted < 12.5, `lifted ${lifted.toFixed(1)} dB`);
};

tests['leveller does not pump the room up in the pauses'] = () => {
  const { x, pause, phrase } = phrases([0.3, 0.3, 0.3], 0.001);
  const y = dsp.leveller(x, sr, 1);
  for (const i of [0, 1, 2]) {
    const lift = db(y.subarray(...pause(i))) - db(x.subarray(...pause(i)));
    const voiceLift = db(y.subarray(...phrase(i))) - db(x.subarray(...phrase(i)));
    assert.ok(Math.abs(lift - voiceLift) < 1.5, `pause ${i} moved ${lift.toFixed(1)} dB, the phrase before it ${voiceLift.toFixed(1)} dB`);
  }
};

// ---- loudness target ------------------------------------------------------------------------
tests['speech level is that of the spoken parts, whatever the pauses'] = () => {
  const one = phrases([0.2, 0.2]);
  const padded = new Float32Array(one.x.length + 10 * sr);
  padded.set(one.x);
  assert.ok(Math.abs(dsp.speechLevel(padded, sr) - dsp.speechLevel(one.x, sr)) < 0.5, 'ten seconds of silence changed the level');
  assert.ok(Math.abs(dsp.speechLevel(one.x, sr) - db(one.x.subarray(...one.phrase(0)))) < 1);
  assert.ok(dsp.speechLevel(new Float32Array(sr), sr) < -100);
};

tests['loudness target is off at 0 and gives the same array back'] = () => {
  const { x } = phrases([0.1]);
  const r = dsp.matchLoudness(x, sr, 0);
  assert.equal(r.audio, x);
  assert.equal(r.gainDb, 0);
};

tests['loudness target brings the spoken parts to the level asked for, up or down'] = () => {
  for (const amp of [0.02, 0.5]) {
    const { x } = phrases([amp, amp]);
    const before = x.slice();
    const r = dsp.matchLoudness(x, sr, -20);
    assert.deepEqual(x, before, 'the input is not written to');
    assert.ok(Math.abs(dsp.speechLevel(r.audio, sr) + 20) < 0.3, `reached ${dsp.speechLevel(r.audio, sr).toFixed(1)} dBFS`);
    assert.ok(Math.abs(r.gainDb - (-20 - dsp.speechLevel(x, sr))) < 0.01);
    assert.equal(r.shortDb, 0);
  }
};

tests['loudness target stops where the peaks would clip, and says by how much it fell short'] = () => {
  const { x } = phrases([0.1, 0.1]);
  const click = Math.floor(1.0 * sr);
  x[click] = 0.9; // one loud peak: 19 dB above the voice
  const r = dsp.matchLoudness(x, sr, -14);
  assert.ok(dsp.peakDbfs(r.audio) <= -0.99, `peak ${dsp.peakDbfs(r.audio).toFixed(2)} dBFS`);
  assert.ok(r.shortDb > 3, `short by ${r.shortDb.toFixed(1)} dB`);
  assert.ok(Math.abs(dsp.speechLevel(r.audio, sr) - (-14 - r.shortDb)) < 0.3);
};

// ---- a room that drifts over a long take ------------------------------------------------------
/** Speech with pauses over a room whose noise is `quiet` for the first half and `loud` after. */
function driftingTake(rate, seconds, quiet, loud) {
  const n = rate * seconds;
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = (i / rate) % 1.5; // 0.9 s of voice, 0.6 s of pause
    phase += (2 * Math.PI * 170 * (1 + 0.05 * Math.sin((2 * Math.PI * 0.9 * i) / rate))) / rate;
    const v = t < 0.9 ? 0.2 * Math.min(1, t / 0.02, (0.9 - t) / 0.02) : 0;
    x[i] = v * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase)) + 2 * (i < n / 2 ? quiet : loud) * rand();
  }
  // the level in the pauses of [from, to) seconds
  const pauses = (y, from, to) => {
    let e = 0, c = 0;
    for (let i = from * rate; i < to * rate; i++) { const t = (i / rate) % 1.5; if (t > 1.05 && t < 1.45) { e += y[i] * y[i]; c++; } }
    return 10 * Math.log10(e / c + 1e-20);
  };
  return { x, pauses };
}

tests['one fixed profile under-cleans the part of a long take where the room got louder'] = () => {
  const rate = 16000;
  const { x, pauses } = driftingTake(rate, 24, 0.0005, 0.01);
  const fixed = dsp.denoise(x, null, rate, 1);
  const following = dsp.denoise(x, null, rate, 1, null, 6); // a profile every 6 s
  assert.equal(following.length, x.length);
  const late = [13, 23], early = [1, 11];
  assert.ok(pauses(x, ...late) - pauses(fixed, ...late) < 6, 'the fixed profile was expected to leave the louder room in');
  const gained = pauses(fixed, ...late) - pauses(following, ...late);
  assert.ok(gained > 10, `following the room took only ${gained.toFixed(1)} dB more out of the late pauses`);
  // and the quiet part is cleaned as before
  assert.ok(Math.abs(pauses(fixed, ...early) - pauses(following, ...early)) < 3, 'the early pauses changed');
  // the voice is kept in both halves
  const voiced = (y, from, to) => { let e = 0; for (let i = from * rate; i < to * rate; i++) if ((i / rate) % 1.5 < 0.85) e += y[i] * y[i]; return 10 * Math.log10(e); };
  for (const part of [early, late]) assert.ok(Math.abs(voiced(following, ...part) - voiced(x, ...part)) < 1, 'the voice lost level');
};

tests['following the room changes nothing on a short take, or with a measured room'] = () => {
  const rate = 16000;
  const { x } = driftingTake(rate, 8, 0.001, 0.001);
  assert.deepEqual(dsp.denoise(x, null, rate, 0.85, null, 30), dsp.denoise(x, null, rate, 0.85));
  const room = Float32Array.from({ length: rate * 2 }, () => 0.002 * rand());
  const long = driftingTake(rate, 24, 0.001, 0.001).x;
  assert.deepEqual(dsp.denoise(long, room, rate, 0.85, null, 6), dsp.denoise(long, room, rate, 0.85));
};

tests['a stretch with no pauses borrows its profile from its neighbours instead of eating the voice'] = () => {
  const rate = 16000;
  const { x } = driftingTake(rate, 24, 0.001, 0.001);
  // 6 s of unbroken singing in the middle (seconds 9 to 15)
  for (let i = 9 * rate; i < 15 * rate; i++) x[i] += 0.2 * Math.sin((2 * Math.PI * 330 * i) / rate);
  const y = dsp.denoise(x, null, rate, 1, null, 6);
  const level = (z) => db(z.subarray(10 * rate, 14 * rate));
  assert.ok(Math.abs(level(y) - level(x)) < 1, `the held note lost ${(level(x) - level(y)).toFixed(1)} dB`);
};

// ---- the mixer: everything off by default, each tool where it belongs -------------------------
tests['with the defaults the new tools change nothing'] = () => {
  for (const key of ['lowCutHz', 'humHz', 'deEssAmount', 'levelAmount', 'loudnessTargetDb']) assert.equal(dsp.DEFAULT_SETTINGS[key], 0, `${key} is not off by default`);
  assert.equal(dsp.DEFAULT_SETTINGS.roomFollow, false);
  const { x } = phrases([0.2, 0.05]);
  const m = new dsp.Mixer(x, sr);
  const old = { ...dsp.DEFAULT_SETTINGS };
  for (const key of ['lowCutHz', 'humHz', 'deEssAmount', 'levelAmount', 'loudnessTargetDb', 'roomFollow']) delete old[key]; // settings saved by an older version
  assert.deepEqual(m.render(dsp.DEFAULT_SETTINGS, { withSpectra: false }).output, m.render(old, { withSpectra: false }).output);
};

tests['the mixer applies each tool, and reports what hum it found and how loud it made the take'] = () => {
  const take = add(phrases([0.3, 0.08, 0.3, 0.08]).x, hum(50, 10), sine(30, 10, 0.05));
  const m = new dsp.Mixer(take, sr);
  const base = { ...dsp.DEFAULT_SETTINGS, roomAmount: 0 };
  const plain = m.render(base, { withSpectra: false });
  assert.equal(plain.hum, 0);
  assert.equal(plain.loudness, null);
  const mid = [sr, 9 * sr];

  const cut = m.render({ ...base, lowCutHz: 90 }, { withSpectra: false }).output;
  assert.ok(tone(plain.output, 30, sr, ...mid) - tone(cut, 30, sr, ...mid) > 30, 'low cut');

  const auto = m.render({ ...base, humHz: 'auto' }, { withSpectra: false });
  assert.equal(auto.hum, 50, 'the hum is found');
  assert.ok(tone(plain.output, 50, sr, ...mid) - tone(auto.output, 50, sr, ...mid) > 30, 'and removed');
  const manual = m.render({ ...base, humHz: 60 }, { withSpectra: false });
  assert.equal(manual.hum, 60);
  assert.ok(tone(plain.output, 50, sr, ...mid) - tone(manual.output, 50, sr, ...mid) < 1, '60 Hz notches leave 50 Hz hum');
  assert.equal(new dsp.Mixer(phrases([0.2]).x, sr).render({ ...base, humHz: 'auto' }, { withSpectra: false }).hum, 0, 'no hum, nothing notched');

  const gap = (y) => db(y.subarray(0.4 * sr, 1.6 * sr)) - db(y.subarray(2.9 * sr, 4.1 * sr));
  const levelled = m.render({ ...base, humHz: 'auto', lowCutHz: 90, levelAmount: 1 }, { withSpectra: false }).output;
  assert.ok(gap(levelled) < gap(plain.output) - 6, `levelled: ${gap(levelled).toFixed(1)} dB apart, was ${gap(plain.output).toFixed(1)}`);

  const loud = m.render({ ...base, humHz: 'auto', lowCutHz: 90, loudnessTargetDb: -18 }, { withSpectra: false });
  assert.ok(Math.abs(dsp.speechLevel(loud.output, sr) + 18 + loud.loudness.shortDb) < 0.5, `at ${dsp.speechLevel(loud.output, sr).toFixed(1)} dBFS`);
  assert.equal(loud.limited, false, 'the loudness target does not push the result into the limiter');
  // the volume slider still trims after the target
  const trimmed = m.render({ ...base, humHz: 'auto', lowCutHz: 90, loudnessTargetDb: -18, outputGainDb: -6 }, { withSpectra: false });
  assert.ok(Math.abs(db(trimmed.output) - db(loud.output) + 6) < 0.1);

  const sss = ahSssAh();
  const ess = new dsp.Mixer(sss.x, sr);
  const dry = ess.render(base, { withSpectra: false }).output, soft = ess.render({ ...base, deEssAmount: 1 }, { withSpectra: false }).output;
  assert.ok(db(dry.subarray(...sss.s)) - db(soft.subarray(...sss.s)) > 6, 'de-esser');
};

tests['the mixer follows a drifting room only when asked, and only without a measured room'] = () => {
  const rate = 16000;
  const { x, pauses } = driftingTake(rate, 70, 0.0005, 0.01); // sections are 30 s in the app
  const m = new dsp.Mixer(x, rate);
  const s = { ...dsp.DEFAULT_SETTINGS, roomAmount: 1 };
  const fixed = m.render(s, { withSpectra: false }).output;
  const following = m.render({ ...s, roomFollow: true }, { withSpectra: false }).output;
  // (measured past the middle of the second section: before it the two profiles are blended)
  const gained = pauses(fixed, 55, 68) - pauses(following, 55, 68);
  assert.ok(gained > 10, `following the room took only ${gained.toFixed(1)} dB more out of the late pauses`);
  assert.deepEqual(m.render(s, { withSpectra: false }).output, fixed, 'and switching it off again brings the old result back');
  m.setRoom(Float32Array.from({ length: rate * 2 }, () => 0.001 * rand()));
  assert.deepEqual(m.render({ ...s, roomFollow: true }, { withSpectra: false }).output, m.render(s, { withSpectra: false }).output, 'a measured room is used as it is');
};

// ---- Auto clean: listen to the take, set the tools ---------------------------------------------
const TOOLS = ['roomAmount', 'roomFollow', 'lowCutHz', 'humHz', 'deEssAmount', 'levelAmount', 'loudnessTargetDb'];

tests['a good take in a quiet room gets a light touch: nothing is switched on that it does not need'] = () => {
  const { x } = phrases([0.2, 0.2, 0.2, 0.2], 0.0002);
  const { measured, settings } = dsp.analyseTake(x, sr);
  assert.deepEqual(Object.keys(settings).sort(), TOOLS.slice().sort(), 'Auto clean sets these controls and no others');
  assert.equal(settings.lowCutHz, 0);
  assert.equal(settings.humHz, 0);
  assert.equal(settings.deEssAmount, 0);
  assert.equal(settings.levelAmount, 0);
  assert.equal(settings.roomFollow, false);
  assert.ok(settings.roomAmount > 0 && settings.roomAmount < dsp.DENOISE_STRENGTH, `a quiet room needs less taken out, not ${settings.roomAmount}`);
  assert.ok(settings.loudnessTargetDb <= -14 && settings.loudnessTargetDb >= -24);
  for (const key of ['noiseDb', 'speechDb', 'snrDb', 'rumbleDb', 'essDb', 'spreadDb', 'seconds']) assert.ok(Number.isFinite(measured[key]), `${key} is ${measured[key]}`);
  assert.ok(Math.abs(measured.speechDb - dsp.speechLevel(x, sr)) < 0.01);
  assert.ok(measured.snrDb > 45, `signal to noise ${measured.snrDb.toFixed(0)} dB`);
  assert.equal(measured.humHz, 0);
};

tests['a noisy room gets more taken out'] = () => {
  const quiet = dsp.analyseTake(phrases([0.2, 0.2, 0.2], 0.0002).x, sr).settings.roomAmount;
  const noisy = dsp.analyseTake(phrases([0.2, 0.2, 0.2], 0.02).x, sr).settings.roomAmount;
  assert.ok(noisy > quiet && noisy <= 1, `quiet ${quiet}, noisy ${noisy}`);
};

tests['hum, rumble, harsh esses and an uneven level are each found and each switch on their tool'] = () => {
  const even = phrases([0.2, 0.2, 0.2, 0.2], 0.0005).x;
  assert.equal(dsp.analyseTake(add(even, hum(60, 10)), sr).settings.humHz, 'auto');
  assert.equal(dsp.analyseTake(add(even, hum(60, 10)), sr).measured.humHz, 60);

  const rumbling = dsp.analyseTake(add(even, sine(28, 10, 0.03), sine(41, 10, 0.03)), sr);
  assert.ok(rumbling.settings.lowCutHz >= 60 && rumbling.settings.lowCutHz <= 100, `low cut ${rumbling.settings.lowCutHz}`);

  // every phrase followed by a loud ess
  const harsh = even.slice();
  const hiss = dsp.bandFilter(noise(0.2, 0.6), sr, [5500, 9500]);
  for (let i = 0; i < 4; i++) harsh.set(hiss, Math.floor((i * 2.5 + 2.05) * sr));
  const essy = dsp.analyseTake(harsh, sr);
  assert.ok(essy.settings.deEssAmount >= 0.3 && essy.settings.deEssAmount <= 1, `de-ess ${essy.settings.deEssAmount}`);
  assert.ok(essy.measured.essDb > dsp.analyseTake(even, sr).measured.essDb + 10);

  const uneven = dsp.analyseTake(phrases([0.4, 0.05, 0.4, 0.05], 0.0005).x, sr);
  assert.ok(uneven.settings.levelAmount >= 0.3 && uneven.settings.levelAmount <= 1, `leveller ${uneven.settings.levelAmount}`);
  assert.ok(uneven.measured.spreadDb > 6);
  assert.equal(uneven.settings.deEssAmount, 0, 'one fault does not switch on another tool');
  assert.equal(uneven.settings.humHz, 0);
};

tests['a long take without a measured room follows the room; with one it does not'] = () => {
  const rate = 16000;
  const long = driftingTake(rate, 2 * dsp.ROOM_SECTION_SECONDS + 5, 0.001, 0.001).x;
  assert.equal(dsp.analyseTake(long, rate).settings.roomFollow, true);
  const room = Float32Array.from({ length: rate * 2 }, () => 0.002 * rand());
  const withRoom = dsp.analyseTake(long, rate, room);
  assert.equal(withRoom.settings.roomFollow, false);
  assert.ok(Math.abs(withRoom.measured.noiseDb - db(room)) < 0.01, 'the measured room is the noise floor');
};

tests['Auto clean through the mixer: the take comes out cleaner, even and at the target level'] = () => {
  const take = add(phrases([0.3, 0.06, 0.3, 0.06], 0.003).x, hum(50, 10), sine(30, 10, 0.04));
  const m = new dsp.Mixer(take, sr);
  const { settings } = m.analyse();
  assert.equal(settings.humHz, 'auto');
  assert.ok(settings.lowCutHz > 0 && settings.levelAmount > 0);
  const before = m.render(dsp.DEFAULT_SETTINGS, { withSpectra: false });
  const after = m.render({ ...dsp.DEFAULT_SETTINGS, ...settings }, { withSpectra: false });
  const mid = [sr, 9 * sr];
  assert.ok(tone(before.output, 50, sr, ...mid) - after.loudness.gainDb - tone(after.output, 50, sr, ...mid) > 20, 'hum');
  assert.ok(tone(before.output, 30, sr, ...mid) - after.loudness.gainDb - tone(after.output, 30, sr, ...mid) > 20, 'rumble');
  const gap = (y) => db(y.subarray(0.4 * sr, 1.6 * sr)) - db(y.subarray(2.9 * sr, 4.1 * sr));
  assert.ok(gap(after.output) < gap(before.output) - 4, 'level');
  assert.ok(Math.abs(dsp.speechLevel(after.output, sr) - settings.loudnessTargetDb + after.loudness.shortDb) < 0.5, 'loudness');
  assert.equal(after.limited, false);
  // an empty or tiny take does not break it
  assert.doesNotThrow(() => dsp.analyseTake(new Float32Array(100), sr));
  assert.doesNotThrow(() => dsp.analyseTake(new Float32Array(sr * 2), sr));
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
