// Pure Vox audio engine for the browser: a port of voice_comp/mixer.py, noise.py,
// effects.py and the reference EQ from compensate.py. No outside dependencies; runs in a
// Web Worker on the phone and under Node for the tests.
//
// output = original * level (in its band) + cleaned * level (in its band), then the
// gate, the reference tone, the output gain and reverb, then a soft limiter. Every
// filter is linear-phase and delay compensated, so the layers stay sample-aligned.

// tune.js -> analysis.js -> dsp.js is a cycle; it is safe because nothing is called from
// another module while the modules load, only later from Mixer.render.
import { tune } from './tune.js';

export const MIN_HZ = 20;
export const MAX_HZ = 20000;
const FILTER_TAPS = 4097;
const CEILING = 10 ** (-0.1 / 20);
const EPS = 1e-12;
const F64_EPS = 2.220446049250313e-16;

export const DENOISE_STRENGTH = 0.85;
const DENOISE_N_FFT = 1024;
const DENOISE_FREQ_SMOOTH_HZ = 150;
const DENOISE_TIME_SMOOTH_MS = 30;
const NR_N_STD = 1.5;
const NR_CHUNK = 600000;
const NR_PADDING = 30000;
const EQ_MAX_GAIN_DB = 12;
const EQ_NUM_TAPS = 4097;
const EQ_SMOOTHING_OCTAVES = 1 / 3;
const DOMINANT_MIN_HZ = 40;
export const ROOM_SECTION_SECONDS = 30; // roomFollow: how often the noise profile is taken afresh

export const DEFAULT_SETTINGS = Object.freeze({
  roomAmount: DENOISE_STRENGTH,
  roomBand: [MIN_HZ, MAX_HZ],
  originalLevel: 0,
  originalBand: [MIN_HZ, MAX_HZ],
  cleanedLevel: 1,
  cleanedBand: [MIN_HZ, MAX_HZ],
  referenceAmount: 0,
  referenceBand: [MIN_HZ, MAX_HZ],
  outputGainDb: 0,
  gateThresholdDb: -50,
  gateReductionDb: 0,
  reverbAmount: 0,
  reverbSeconds: 1.2,
  musicLevel: 0.8,   // the Music layer, when a track is loaded
  musicOffset: 0,    // seconds from the start of the music to the first sample of the take
  // the vocal tools: all off, so the result stays the original minus the room
  lowCutHz: 0,           // 0 = off
  humHz: 0,              // 0 = off, 50, 60, or 'auto' (found by detectHum)
  deEssAmount: 0,        // 0-1
  levelAmount: 0,        // 0-1
  loudnessTargetDb: 0,   // 0 = off; otherwise the level of the spoken parts, in dBFS (-30 to -12)
  roomFollow: false,     // without a measured room: a noise profile per section of a long take
  // Tune (tune.js): pitch correction toward the notes of a key; off at amount 0
  tuneAmount: 0,         // 0-1
  tuneSpeed: 0.5,        // 0-1: 1 = at once, 0 = a slow glide onto the note
  tuneKey: 'chromatic',  // 'chromatic', 'C major'…'B major' or 'C minor'…'B minor' (tune.js TUNE_KEY_NAMES)
});

const clip = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------------------
// FFT (iterative radix-2, in place, complex). Tables cached per size.
// ---------------------------------------------------------------------------
const fftTables = new Map();

function tables(n) {
  let t = fftTables.get(n);
  if (t) return t;
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0, x = i; b < bits; b++, x >>= 1) r = (r << 1) | (x & 1);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
  }
  t = { rev, cos, sin };
  fftTables.set(n, t);
  return t;
}

/** In-place FFT of (re, im), length a power of two. inverse=true also divides by n. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  const { rev, cos, sin } = tables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0, w = 0; k < half; k++, w += step) {
        const wr = cos[w];
        const wi = sign * sin[w];
        const a = start + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

const nextPow2 = (n) => 2 ** Math.ceil(Math.log2(Math.max(1, n)));

// ---------------------------------------------------------------------------
// Windows and FIR design (scipy.signal.firwin / firwin2 equivalents)
// ---------------------------------------------------------------------------
function hannPeriodic(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

function hammingSymmetric(n) {
  const w = new Float64Array(n);
  if (n === 1) { w[0] = 1; return w; }
  for (let i = 0; i < n; i++) w[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

const sinc = (x) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));

/** firwin with a Hamming window. bands: [[left, right], ...] normalised to Nyquist. */
function firwinBands(taps, bands) {
  const alpha = (taps - 1) / 2;
  const h = new Float64Array(taps);
  for (const [left, right] of bands) {
    for (let i = 0; i < taps; i++) {
      const m = i - alpha;
      h[i] += right * sinc(right * m) - left * sinc(left * m);
    }
  }
  const win = hammingSymmetric(taps);
  for (let i = 0; i < taps; i++) h[i] *= win[i];
  const [left, right] = bands[0];
  const sf = left === 0 ? 0 : right === 1 ? 1 : 0.5 * (left + right);
  let s = 0;
  for (let i = 0; i < taps; i++) s += h[i] * Math.cos(Math.PI * (i - alpha) * sf);
  for (let i = 0; i < taps; i++) h[i] /= s;
  return h;
}

/** firwin2: freqs 0..1 (Nyquist = 1), gains linear. Hamming window. */
export function firwin2(taps, freqs, gains) {
  const nfreqs = 1 + nextPow2(taps);
  const size = 2 * (nfreqs - 1);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const shift = (taps - 1) / 2;
  let j = 0;
  for (let k = 0; k < nfreqs; k++) {
    const x = k / (nfreqs - 1);
    while (j < freqs.length - 2 && freqs[j + 1] < x) j++;
    const f0 = freqs[j], f1 = freqs[j + 1];
    const g = f1 > f0 ? gains[j] + ((gains[j + 1] - gains[j]) * clip((x - f0) / (f1 - f0), 0, 1)) : gains[j + 1];
    const ph = -shift * Math.PI * x;
    re[k] = g * Math.cos(ph);
    im[k] = g * Math.sin(ph);
  }
  // Hermitian completion -> real inverse transform
  for (let k = 1; k < nfreqs - 1; k++) {
    re[size - k] = re[k];
    im[size - k] = -im[k];
  }
  im[0] = 0;
  im[nfreqs - 1] = 0;
  fft(re, im, true);
  const win = hammingSymmetric(taps);
  const h = new Float64Array(taps);
  for (let i = 0; i < taps; i++) h[i] = re[i] * win[i];
  return h;
}

/**
 * Convolution, delay compensated: out[n] = full[n + delay] for n < x.length (the default
 * delay is that of a linear-phase filter).
 * Overlap-add with FFT blocks.
 */
export function convolveSame(x, h, delay = (h.length - 1) >> 1) {
  const n = x.length;
  const taps = h.length;
  const fftSize = Math.max(nextPow2(taps * (taps < 20000 ? 4 : 2)), 1024);
  const block = fftSize - taps + 1;
  const hr = new Float64Array(fftSize);
  const hi = new Float64Array(fftSize);
  hr.set(h);
  fft(hr, hi);
  const out = new Float64Array(n);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  for (let start = 0; start < n; start += block) {
    re.fill(0); im.fill(0);
    const len = Math.min(block, n - start);
    for (let i = 0; i < len; i++) re[i] = x[start + i];
    fft(re, im);
    for (let k = 0; k < fftSize; k++) {
      const a = re[k], b = im[k];
      re[k] = a * hr[k] - b * hi[k];
      im[k] = a * hi[k] + b * hr[k];
    }
    fft(re, im, true);
    const outStart = start - delay; // full index start+i lands at out[start+i-delay]
    const count = len + taps - 1;
    for (let i = 0; i < count; i++) {
      const o = outStart + i;
      if (o >= 0 && o < n) out[o] += re[i];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------
export function rms(x) {
  if (!x.length) return 0;
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / x.length);
}

export const dbfs = (x) => 20 * Math.log10(rms(x) + EPS);

export function peakDbfs(x) {
  let p = 0;
  for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i]));
  return 20 * Math.log10(p + EPS);
}

/** Welch PSD (hann, 50% overlap, constant detrend, density). Returns {freqs, power}. */
export function welch(x, sr, nfft) {
  const nperseg = Math.min(nfft, Math.max(16, x.length));
  const win = hannPeriodic(nperseg);
  let wss = 0;
  for (let i = 0; i < nperseg; i++) wss += win[i] * win[i];
  const scale = 1 / (sr * wss);
  const step = nperseg - (nperseg >> 1);
  const bins = (nperseg >> 1) + 1;
  const power = new Float64Array(bins);
  const size = nextPow2(nperseg);
  const pow2 = size === nperseg;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  let segs = 0;
  const xs = x.length >= nperseg ? x : (() => { const p = new Float64Array(nperseg); p.set(x); return p; })();
  for (let start = 0; start + nperseg <= xs.length; start += step) {
    let mean = 0;
    for (let i = 0; i < nperseg; i++) mean += xs[start + i];
    mean /= nperseg;
    re.fill(0); im.fill(0);
    for (let i = 0; i < nperseg; i++) re[i] = (xs[start + i] - mean) * win[i];
    if (pow2) {
      fft(re, im);
      for (let k = 0; k < bins; k++) power[k] += re[k] * re[k] + im[k] * im[k];
    } else {
      // short input with an odd length: plain DFT (rare, small)
      for (let k = 0; k < bins; k++) {
        let a = 0, b = 0;
        for (let i = 0; i < nperseg; i++) {
          const ph = (-2 * Math.PI * k * i) / nperseg;
          a += re[i] * Math.cos(ph); b += re[i] * Math.sin(ph);
        }
        power[k] += a * a + b * b;
      }
    }
    segs++;
  }
  const freqs = new Float64Array(bins);
  const lastDoubled = nperseg % 2 === 0 ? bins - 1 : bins;
  for (let k = 0; k < bins; k++) {
    freqs[k] = (k * sr) / nperseg;
    power[k] *= scale / Math.max(1, segs);
    if (k > 0 && k < lastDoubled) power[k] *= 2;
  }
  return { freqs, power };
}

function searchsorted(arr, v, right) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (right ? arr[mid] <= v : arr[mid] < v) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Average values over a +-octaves/2 window around each frequency. */
export function octaveSmooth(freqs, values, octaves) {
  const n = freqs.length;
  const csum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) csum[i + 1] = csum[i] + values[i];
  const ratio = 2 ** (octaves / 2);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const lo = searchsorted(freqs, freqs[i] / ratio, false);
    const hi = Math.max(searchsorted(freqs, freqs[i] * ratio, true), lo + 1);
    out[i] = (csum[hi] - csum[lo]) / (hi - lo);
  }
  return out;
}

function interp(x, xp, fp) {
  if (x <= xp[0]) return fp[0];
  const last = xp.length - 1;
  if (x >= xp[last]) return fp[last];
  const j = searchsorted(xp, x, true) - 1;
  return fp[j] + ((fp[j + 1] - fp[j]) * (x - xp[j])) / (xp[j + 1] - xp[j]);
}

export function geomspace(a, b, n) {
  const out = new Float64Array(n);
  const la = Math.log(a), lb = Math.log(b);
  for (let i = 0; i < n; i++) out[i] = Math.exp(la + ((lb - la) * i) / (n - 1));
  return out;
}

/** Long-term spectrum in dB on a log-frequency grid (for the graph). */
export function smoothSpectrum(audio, sr, points = 160) {
  const grid = geomspace(MIN_HZ, Math.min(MAX_HZ, 0.49 * sr), points);
  const level = new Float64Array(points);
  if (audio.length < 256) { level.fill(-140); return { grid, level }; }
  const { freqs, power } = welch(audio, sr, 8192);
  const sm = octaveSmooth(freqs, power, 1 / 6);
  const db = sm.map((v) => 10 * Math.log10(v + 1e-20));
  for (let i = 0; i < points; i++) level[i] = interp(grid[i], freqs, db);
  return { grid, level };
}

// ---------------------------------------------------------------------------
// Band filter, reference tone, limiter
// ---------------------------------------------------------------------------
export function bandIsFull(band, sr) {
  return band[0] <= MIN_HZ * 1.05 && band[1] >= Math.min(MAX_HZ, 0.49 * sr) * 0.95;
}

/** Keep only `band` (Hz). Linear phase, zero delay; a full band is a no-op. */
export function bandFilter(audio, sr, band) {
  if (bandIsFull(band, sr) || audio.length < 65) return audio;
  const low = Math.max(band[0], 0);
  const high = Math.min(band[1], 0.49 * sr);
  if (high <= low) return new Float32Array(audio.length);
  const taps = Math.min(FILTER_TAPS, Math.floor((audio.length - 1) / 2) * 2 + 1);
  const nyq = sr / 2;
  let bands;
  if (low <= MIN_HZ * 1.05) bands = [[0, high / nyq]];
  else if (high >= Math.min(MAX_HZ, 0.49 * sr) * 0.95) bands = [[low / nyq, 1]];
  else bands = [[low / nyq, high / nyq]];
  return Float32Array.from(convolveSame(audio, firwinBands(taps, bands)));
}

/** Gain curve (dB) moving audio's long-term spectrum to the reference's; level removed. */
export function referenceEqCurve(audio, reference, sr) {
  const { freqs, power: pt } = welch(audio, sr, 4096);
  const { power: pr } = welch(reference, sr, 4096);
  const raw = new Float64Array(freqs.length);
  for (let i = 0; i < raw.length; i++) raw[i] = 10 * Math.log10((pr[i] + EPS) / (pt[i] + EPS));
  const gain = octaveSmooth(freqs, raw, EQ_SMOOTHING_OCTAVES);
  const speech = [];
  for (let i = 0; i < freqs.length; i++) if (freqs[i] >= 100 && freqs[i] <= 8000) speech.push(gain[i]);
  speech.sort((a, b) => a - b);
  const m = speech.length;
  const median = m === 0 ? 0 : m % 2 ? speech[(m - 1) / 2] : 0.5 * (speech[m / 2 - 1] + speech[m / 2]);
  for (let i = 0; i < gain.length; i++) {
    gain[i] = clip(gain[i] - median, -EQ_MAX_GAIN_DB, EQ_MAX_GAIN_DB);
    if (freqs[i] < DOMINANT_MIN_HZ) gain[i] = 0;
  }
  return { freqs, gain };
}

export function applyReference(audio, reference, sr, amount, band) {
  amount = clip(amount, 0, 1);
  if (!reference || amount <= 0 || audio.length < 4096) return audio;
  let any = false;
  for (let i = 0; i < audio.length; i++) if (audio[i] !== 0) { any = true; break; }
  if (!any) return audio;
  const { freqs, gain } = referenceEqCurve(audio, reference, sr);
  const full = bandIsFull(band, sr);
  const lin = new Float64Array(gain.length);
  for (let i = 0; i < gain.length; i++) {
    let g = gain[i] * amount;
    if (!full) {
      const f = Math.max(freqs[i], 1e-3);
      const out = Math.max(Math.log2(Math.max(band[0], 1e-3) / f), Math.log2(f / band[1]));
      g *= clip(1 - out * 3, 0, 1);
    }
    lin[i] = 10 ** (g / 20);
  }
  const norm = freqs.map((f) => f / (sr / 2));
  const taps = Math.min(EQ_NUM_TAPS, Math.floor((audio.length - 1) / 2) * 2 - 1);
  return Float32Array.from(convolveSame(audio, firwin2(taps, norm, lin)));
}

/** Round off anything above the ceiling instead of clipping it. */
export function softLimit(audio) {
  const knee = 0.8 * CEILING;
  let over = false;
  for (let i = 0; i < audio.length; i++) if (Math.abs(audio[i]) > CEILING) { over = true; break; }
  if (!over) return { audio, limited: false };
  const out = new Float32Array(audio.length);
  for (let i = 0; i < audio.length; i++) {
    const a = Math.abs(audio[i]);
    out[i] = a > knee ? Math.sign(audio[i]) * (knee + (CEILING - knee) * Math.tanh((a - knee) / (CEILING - knee))) : audio[i];
  }
  return { audio: out, limited: true };
}

/** softLimit for several channels with one shared gain per sample, so a stereo image
 *  does not wander when only one side is loud. */
export function softLimitChannels(channels) {
  const knee = 0.8 * CEILING;
  const n = channels[0].length;
  const over = channels.some((channel) => channel.some((sample) => Math.abs(sample) > CEILING));
  if (!over) return { channels, limited: false };
  // placeSong allocated these output buffers. Limit them in place on long recordings.
  for (let i = 0; i < n; i++) {
    let peak = 0;
    for (const channel of channels) peak = Math.max(peak, Math.abs(channel[i]));
    if (peak <= knee) continue;
    const gain = (knee + (CEILING - knee) * Math.tanh((peak - knee) / (CEILING - knee))) / peak;
    for (const channel of channels) channel[i] *= gain;
  }
  return { channels, limited: true };
}

// ---------------------------------------------------------------------------
// The Music layer: a (stereo) track the take was sung over
// ---------------------------------------------------------------------------
/** The song: `level` x the music on each channel, plus the mono vocal starting at
 *  `offsetSamples` (negative: the take began before the music, its first samples are
 *  dropped). `music` is [left, right|null]; the song is as long as the longer of the two. */
export function placeSong(vocal, music, level, offsetSamples) {
  const [left, right] = music;
  const start = Math.round(offsetSamples);
  const n = Math.max(left.length, start + vocal.length);
  const out = [left, right || left].map((ch) => {
    const o = new Float32Array(n);
    for (let i = 0; i < ch.length; i++) o[i] = level * ch[i];
    const from = Math.max(0, -start);
    for (let i = from; i < vocal.length; i++) o[start + i] += vocal[i];
    return o;
  });
  return out;
}

// ---------------------------------------------------------------------------
// Room removal: stationary spectral gating, as noisereduce.reduce_noise(stationary=True)
// ---------------------------------------------------------------------------
/** Noise profile from the quietest moments of a recording (its pauses). */
export function estimateNoiseProfile(audio, sr, seconds = 1.5) {
  const frame = Math.max(1, Math.floor(0.05 * sr));
  const count = Math.floor(audio.length / frame);
  if (count < 8) return new Float32Array(0);
  const levels = new Float64Array(count);
  for (let f = 0; f < count; f++) {
    let s = 0;
    for (let i = f * frame; i < (f + 1) * frame; i++) s += audio[i] * audio[i];
    levels[f] = Math.sqrt(s / frame);
  }
  const wanted = clip(Math.round((seconds * sr) / frame), 4, Math.max(4, Math.floor(count / 5)));
  const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => levels[a] - levels[b] || a - b);
  const pick = order.slice(0, wanted).sort((a, b) => a - b);
  const out = new Float32Array(pick.length * frame);
  pick.forEach((f, k) => out.set(audio.subarray(f * frame, (f + 1) * frame), k * frame));
  return out;
}

function smoothingFilter(nFreq, nTime) {
  const ramp = (n) => {
    const up = [];
    for (let i = 0; i < n + 1; i++) up.push(i / (n + 1));
    const down = [];
    for (let i = 0; i < n + 2; i++) down.push(1 - i / (n + 1));
    return up.concat(down).slice(1, -1);
  };
  const f = ramp(nFreq), t = ramp(nTime);
  let sum = 0;
  const k = f.map((a) => t.map((b) => { sum += a * b; return a * b; }));
  return k.map((row) => row.map((v) => v / sum));
}

/** STFT magnitude in dB (scipy stft scaling, boundary zeros) and the complex frames. */
function stftFrames(x, nfft, hop, win, winSum) {
  const half = nfft >> 1;
  const padded = new Float64Array(x.length + nfft);
  padded.set(x, half);
  const frames = Math.floor((padded.length - nfft) / hop) + 1;
  const bins = half + 1;
  const re = new Float64Array(bins * frames); // [frame][bin]
  const im = new Float64Array(bins * frames);
  const db = new Float64Array(bins * frames);
  const fr = new Float64Array(nfft);
  const fi = new Float64Array(nfft);
  for (let t = 0; t < frames; t++) {
    fi.fill(0);
    const off = t * hop;
    for (let i = 0; i < nfft; i++) fr[i] = padded[off + i] * win[i];
    fft(fr, fi);
    for (let k = 0; k < bins; k++) {
      re[t * bins + k] = fr[k];
      im[t * bins + k] = fi[k];
      db[t * bins + k] = 20 * Math.log10(Math.hypot(fr[k], fi[k]) / winSum + F64_EPS);
    }
  }
  // _amp_to_db(top_db=80): floor each frequency at its loudest frame - 80 dB
  for (let k = 0; k < bins; k++) {
    let mx = -Infinity;
    for (let t = 0; t < frames; t++) mx = Math.max(mx, db[t * bins + k]);
    for (let t = 0; t < frames; t++) db[t * bins + k] = Math.max(db[t * bins + k], mx - 80);
  }
  return { re, im, db, frames, bins };
}

function noiseThreshold(noise, nfft, hop, win, winSum) {
  const clipped = noise.length > NR_CHUNK ? noise.subarray(0, NR_CHUNK) : noise;
  const { db, frames, bins } = stftFrames(clipped, nfft, hop, win, winSum);
  const thresh = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    let mean = 0;
    for (let t = 0; t < frames; t++) mean += db[t * bins + k];
    mean /= frames;
    let v = 0;
    for (let t = 0; t < frames; t++) v += (db[t * bins + k] - mean) ** 2;
    thresh[k] = mean + Math.sqrt(v / frames) * NR_N_STD;
  }
  return thresh;
}

function gateChunk(chunk, thresh, prop, kernel, nfft, hop, win, winSum) {
  const { re, im, db, frames, bins } = stftFrames(chunk, nfft, hop, win, winSum);
  const mask = new Float64Array(bins * frames);
  // thresh: one threshold per frequency, or a function that fills them in for frame t
  const row = typeof thresh === 'function' ? new Float64Array(bins) : thresh;
  for (let t = 0; t < frames; t++) {
    if (row !== thresh) thresh(t, row);
    for (let k = 0; k < bins; k++) mask[t * bins + k] = (db[t * bins + k] > row[k] ? 1 : 0) * prop + (1 - prop);
  }
  let smooth = mask;
  if (kernel) {
    // fftconvolve(mask, kernel, mode="same"): kernel rows = frequency, columns = time
    const kf = kernel.length, kt = kernel[0].length;
    const sf = (kf - 1) >> 1, st = (kt - 1) >> 1;
    smooth = new Float64Array(mask.length);
    for (let t = 0; t < frames; t++) {
      for (let k = 0; k < bins; k++) {
        let s = 0;
        for (let a = 0; a < kf; a++) {
          const kk = k + sf - a;
          if (kk < 0 || kk >= bins) continue;
          const row = kernel[a];
          for (let b = 0; b < kt; b++) {
            const tt = t + st - b;
            if (tt >= 0 && tt < frames) s += row[b] * mask[tt * bins + kk];
          }
        }
        smooth[t * bins + k] = s;
      }
    }
  }
  // istft: overlap-add with the synthesis window, normalised by sum(win^2)
  const half = nfft >> 1;
  const len = (frames - 1) * hop + nfft;
  const out = new Float64Array(len);
  const norm = new Float64Array(len);
  const fr = new Float64Array(nfft);
  const fi = new Float64Array(nfft);
  for (let t = 0; t < frames; t++) {
    for (let k = 0; k < bins; k++) {
      const m = smooth[t * bins + k];
      fr[k] = re[t * bins + k] * m;
      fi[k] = im[t * bins + k] * m;
    }
    fi[0] = 0; fi[half] = 0;
    for (let k = 1; k < half; k++) { fr[nfft - k] = fr[k]; fi[nfft - k] = -fi[k]; }
    fft(fr, fi, true);
    const off = t * hop;
    for (let i = 0; i < nfft; i++) {
      out[off + i] += fr[i] * win[i];
      norm[off + i] += win[i] * win[i];
    }
  }
  const result = new Float64Array(chunk.length);
  for (let i = 0; i < chunk.length; i++) {
    const j = i + half;
    if (j < len) result[i] = norm[j] > 1e-10 ? out[j] / norm[j] : out[j];
  }
  return result;
}

/** Level (dB) of each 50 ms frame of audio. */
function frameLevels(audio, sr) {
  const frame = Math.max(1, Math.floor(0.05 * sr));
  const levels = new Float64Array(Math.floor(audio.length / frame));
  for (let f = 0; f < levels.length; f++) {
    let e = 0;
    for (let i = f * frame; i < (f + 1) * frame; i++) e += audio[i] * audio[i];
    levels[f] = 10 * Math.log10(e / frame + 1e-20);
  }
  return levels;
}

/**
 * A room that drifts (a fan coming on, traffic, the singer turning away): one noise threshold
 * per `seconds` of the take, each from the pauses of its own section. A section with no pauses
 * in it (its quietest moments are not clearly quieter than the rest: that is voice, not room)
 * borrows from its neighbours. null when the take is too short to have two sections, or no
 * section has pauses: then the one profile of the whole take is used, as before.
 */
function sectionThresholds(audio, sr, seconds, nfft, hop, win, winSum) {
  const count = Math.round(audio.length / (seconds * sr));
  if (!(seconds > 0) || count < 2) return null;
  const length = audio.length / count;
  const list = [];
  for (let j = 0; j < count; j++) {
    const section = audio.subarray(Math.floor(j * length), Math.floor((j + 1) * length));
    const profile = estimateNoiseProfile(section, sr);
    const levels = frameLevels(section, sr).sort();
    const hasPauses = profile.length >= nfft && dbfs(profile) < levels[levels.length >> 1] - 10;
    list.push(hasPauses ? noiseThreshold(profile, nfft, hop, win, winSum) : null);
  }
  if (list.every((t) => !t)) return null;
  const nearest = (j) => {
    for (let d = 0; d < count; d++) { if (list[j - d]) return list[j - d]; if (list[j + d]) return list[j + d]; }
    return null;
  };
  const filled = list.map((t, j) => t || nearest(j));
  /** The threshold at a sample position: between the two sections whose middles surround it. */
  return (position, row) => {
    const x = position / length - 0.5;
    const j = clip(Math.floor(x), 0, count - 2);
    const w = clip(x - j, 0, 1);
    const a = filled[j], b = filled[j + 1];
    for (let k = 0; k < row.length; k++) row[k] = a[k] + w * (b[k] - a[k]);
  };
}

/**
 * Stationary spectral gating with the room profile, by `prop` (0-1).
 * Without a usable profile, it is taken from the pauses of `audio`: of the whole take, or,
 * with `followSeconds`, afresh for every so many seconds of it (see sectionThresholds).
 */
export function denoise(audio, noise, sr, prop = DENOISE_STRENGTH, onProgress, followSeconds = 0) {
  if (!audio.length) return new Float32Array(0);
  const nfft = Math.min(DENOISE_N_FFT, Math.max(64, audio.length));
  if (nfft !== DENOISE_N_FFT) return Float32Array.from(audio); // too short to matter
  const hop = nfft >> 2;
  const win = hannPeriodic(nfft);
  let winSum = 0;
  for (let i = 0; i < nfft; i++) winSum += win[i];
  const measured = noise && noise.length >= nfft;
  const following = !measured && followSeconds > 0 ? sectionThresholds(audio, sr, followSeconds, nfft, hop, win, winSum) : null;
  if (!measured) noise = estimateNoiseProfile(audio, sr);
  if (noise.length < nfft) noise = audio; // noisereduce: statistics from the take itself
  const thresh = following ? null : noiseThreshold(noise, nfft, hop, win, winSum);
  const nGradFreq = Math.floor(DENOISE_FREQ_SMOOTH_HZ / (sr / (nfft / 2)));
  const nGradTime = Math.floor(DENOISE_TIME_SMOOTH_MS / ((hop / sr) * 1000));
  const kernel = nGradFreq <= 1 && nGradTime <= 1 ? null : smoothingFilter(Math.max(1, nGradFreq), Math.max(1, nGradTime));
  prop = clip(prop, 0, 1);
  const out = new Float32Array(audio.length);
  const chunks = Math.max(1, Math.ceil(audio.length / NR_CHUNK));
  for (let c = 0; c < chunks; c++) {
    const start = c * NR_CHUNK;
    const end = Math.min(audio.length, start + NR_CHUNK);
    const i1 = start - NR_PADDING;
    const i2 = (chunks === 1 ? end : start + NR_CHUNK) + NR_PADDING;
    const padded = new Float64Array(i2 - i1);
    for (let i = Math.max(0, i1); i < Math.min(audio.length, i2); i++) padded[i - i1] = audio[i];
    // frame t of the chunk is centred on sample i1 + t * hop of the take
    const filtered = gateChunk(padded, following ? (t, row) => following(i1 + t * hop, row) : thresh, prop, kernel, nfft, hop, win, winSum);
    for (let i = start; i < end; i++) out[i] = filtered[i - i1];
    if (onProgress) onProgress((c + 1) / chunks);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Gate and reverb
// ---------------------------------------------------------------------------
const FRAME_S = 0.005, ATTACK_S = 0.004, RELEASE_S = 0.12, HOLD_S = 0.1, LOOKAHEAD_S = 0.01;

/** Downward gate: lower everything below threshold_db by reduction_db (between words). */
export function gate(audio, sr, thresholdDb, reductionDb) {
  if (reductionDb <= 0 || !audio.length) return audio;
  const frame = Math.max(1, Math.floor(FRAME_S * sr));
  const count = Math.max(1, Math.ceil(audio.length / frame));
  const open = new Float64Array(count);
  for (let f = 0; f < count; f++) {
    let s = 0;
    for (let i = f * frame; i < (f + 1) * frame; i++) { const v = i < audio.length ? audio[i] : 0; s += v * v; }
    open[f] = 20 * Math.log10(Math.sqrt(s / frame) + 1e-12) >= thresholdDb ? 1 : 0;
  }
  const before = Math.round(LOOKAHEAD_S / FRAME_S);
  const after = Math.round(HOLD_S / FRAME_S);
  const held = new Float64Array(count);
  for (let f = 0; f < count; f++) {
    let m = 0;
    for (let j = Math.max(0, f - after); j <= Math.min(count - 1, f + before); j++) m = Math.max(m, open[j]);
    held[f] = m;
  }
  const attack = Math.exp(-FRAME_S / ATTACK_S);
  const release = Math.exp(-FRAME_S / RELEASE_S);
  const smooth = new Float64Array(count);
  let current = (held[0] - 1) * Math.abs(reductionDb);
  for (let f = 0; f < count; f++) {
    const wanted = (held[f] - 1) * Math.abs(reductionDb);
    const coeff = wanted > current ? attack : release;
    current = wanted + (current - wanted) * coeff;
    smooth[f] = current;
  }
  const out = new Float32Array(audio.length);
  for (let i = 0; i < audio.length; i++) {
    const pos = (i - 0.5 * frame) / frame; // centre of frame f is (f + 0.5) * frame
    let g;
    if (pos <= 0) g = smooth[0];
    else if (pos >= count - 1) g = smooth[count - 1];
    else { const f = Math.floor(pos); g = smooth[f] + (smooth[f + 1] - smooth[f]) * (pos - f); }
    out[i] = audio[i] * 10 ** (g / 20);
  }
  return out;
}

function biquad(x, b0, b1, b2, a1, a2) {
  const y = new Float64Array(x.length);
  let z1 = 0, z2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + z1;
    z1 = b1 * x[i] - a1 * v + z2;
    z2 = b2 * x[i] - a2 * v;
    y[i] = v;
  }
  return y;
}

/** 2nd-order Butterworth (bilinear, prewarped), as scipy.signal.butter(2, ...). */
function butter2(x, hz, sr, high) {
  const k = Math.tan((Math.PI * hz) / sr);
  const q = Math.SQRT2;
  const norm = 1 / (1 + q * k + k * k);
  const a1 = 2 * (k * k - 1) * norm;
  const a2 = (1 - q * k + k * k) * norm;
  if (high) return biquad(x, norm, -2 * norm, norm, a1, a2);
  const b0 = k * k * norm;
  return biquad(x, b0, 2 * b0, b0, a1, a2);
}

const irCache = new Map();

/** Synthetic room: decaying noise, highs dying twice as fast, short pre-delay. */
function impulseResponse(sr, decayMs) {
  const key = `${sr}:${decayMs}`;
  if (irCache.has(key)) return irCache.get(key);
  const seconds = decayMs / 1000;
  const n = Math.floor(sr * seconds * 1.1);
  let seed = 1234; // fixed: the same reverb every time
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed + 0.5) / 4294967296; };
  const noise = new Float64Array(n);
  for (let i = 0; i < n; i += 2) {
    const r = Math.sqrt(-2 * Math.log(rand())), th = 2 * Math.PI * rand();
    noise[i] = r * Math.cos(th);
    if (i + 1 < n) noise[i + 1] = r * Math.sin(th);
  }
  const lows = butter2(noise, 2500, sr, false);
  let tail = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const highs = noise[i] - lows[i];
    tail[i] = (lows[i] * Math.exp((-6.91 * t) / seconds) + highs * Math.exp((-6.91 * t) / (0.5 * seconds))) * Math.min(1, t / 0.004);
  }
  tail = butter2(tail, 180, sr, true);
  const pre = Math.floor(0.012 * sr);
  const ir = new Float64Array(pre + n);
  ir.set(tail, pre);
  let e = 0;
  for (let i = 0; i < ir.length; i++) e += ir[i] * ir[i];
  e = Math.sqrt(e);
  for (let i = 0; i < ir.length; i++) ir[i] /= e;
  if (irCache.size > 8) irCache.clear();
  irCache.set(key, ir);
  return ir;
}

/** Add reverb: amount 0-1 is the wet level (1 = wet 6 dB under dry). Output gets the tail. */
export function reverb(audio, sr, amount, seconds) {
  amount = clip(amount, 0, 1);
  if (amount <= 0 || !audio.length) return audio;
  const ir = impulseResponse(sr, Math.round(clip(seconds, 0.2, 4) * 1000));
  // full convolution: pad the input so the output holds the whole tail
  const total = audio.length + ir.length - 1;
  const x = new Float64Array(total);
  x.set(audio);
  const wet = convolveSame(x, ir, 0);
  const out = new Float32Array(total);
  for (let i = 0; i < total; i++) out[i] = wet[i] * amount * 0.5 + (i < audio.length ? audio[i] : 0);
  return out;
}

// ---------------------------------------------------------------------------
// Vocal tools for basic equipment: low cut, hum removal, de-esser. Each is off at 0 (the
// input array itself comes back) and none delays the audio: the recursive filters run
// forwards and then backwards, which cancels their phase shift.
// ---------------------------------------------------------------------------
/** One biquad over x in place (Float32Array), forwards or backwards. c: [b0, b1, b2, a1, a2]. */
function biquadInPlace(x, [b0, b1, b2, a1, a2], backwards) {
  let z1 = 0, z2 = 0;
  const n = x.length;
  for (let k = 0; k < n; k++) {
    const i = backwards ? n - 1 - k : k;
    const u = x[i];
    const v = b0 * u + z1;
    z1 = b1 * u - a1 * v + z2;
    z2 = b2 * u - a2 * v;
    x[i] = v;
  }
}

/** Zero-phase filtering in place: every section forwards, then every section backwards. */
function zeroPhase(x, sections) {
  for (const c of sections) biquadInPlace(x, c, false);
  for (const c of sections) biquadInPlace(x, c, true);
  return x;
}

/** Remove rumble below `hz` (handling noise, traffic, a desk being knocked). 24 dB per
 *  octave and 6 dB down at `hz`; 0 turns it off. */
export function lowCut(audio, sr, hz) {
  if (!(hz > 0) || !audio.length) return audio;
  const k = Math.tan((Math.PI * Math.min(hz, 0.45 * sr)) / sr);
  const norm = 1 / (1 + Math.SQRT2 * k + k * k);
  const highpass = [norm, -2 * norm, norm, 2 * (k * k - 1) * norm, (1 - Math.SQRT2 * k + k * k) * norm];
  return zeroPhase(Float32Array.from(audio), [highpass]);
}

const HUM_HARMONICS = 8;       // 50 Hz: up to 400 Hz; 60 Hz: up to 480 Hz
const HUM_WIDTH_HZ = 2;        // each notch is this wide (3 dB points of one pass)
const HUM_LINE_DB = 8;         // a mains line is there when it stands this far above its surroundings,
const HUM_MIN_DB = 12;         // and it is hum when two of the first three do, by this much on average
const HUM_SEGMENTS = 24;       // parts of the take that are looked at

/** Notch out mains hum at `hz` (50 or 60) and its harmonics; 0 turns it off. The notches are
 *  2 Hz wide, so the voice between them is left alone (a note held exactly on a notch is not).
 *  `harmonics` says which multiples to notch (detectHum finds the ones that are there);
 *  without it, the first eight. */
export function removeHum(audio, sr, hz, harmonics) {
  if (!(hz > 0) || !audio.length) return audio;
  if (!harmonics?.length) harmonics = Array.from({ length: HUM_HARMONICS }, (_, i) => i + 1);
  const sections = [];
  for (const h of harmonics) {
    if (h * hz >= 0.45 * sr) continue;
    const w = (2 * Math.PI * h * hz) / sr;
    const alpha = Math.sin(w) / (2 * ((h * hz) / HUM_WIDTH_HZ));
    const a0 = 1 + alpha;
    sections.push([1 / a0, (-2 * Math.cos(w)) / a0, 1 / a0, (-2 * Math.cos(w)) / a0, (1 - alpha) / a0]);
  }
  return zeroPhase(Float32Array.from(audio), sections);
}

/**
 * Is there mains hum in this recording, and is it 50 or 60 Hz? Hum is a line that sits at
 * exactly the same frequency for the whole take; a voice comes and goes, and when it does
 * sit on a mains pitch its overtones fall on every second or third mains harmonic only. So:
 * the level of each mains harmonic and of what surrounds it in a number of segments, each
 * taken where it is lowest (where the voice is out of the way), and hum only if two of the
 * first three harmonics stand out.
 * Returns {hz: 0 | 50 | 60, db: how far the hum stands out, harmonics: the multiples present}.
 */
export function detectHum(audio, sr) {
  const none = { hz: 0, db: 0, harmonics: [] };
  const nfft = nextPow2(sr); // a bin is under 1 Hz wide
  if (audio.length < nfft / 2 || sr < 1000) return none;
  const count = Math.max(1, Math.min(HUM_SEGMENTS, Math.floor(audio.length / nfft)));
  const win = hannPeriodic(nfft);
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  const binHz = sr / nfft;
  const lists = () => Array.from({ length: HUM_HARMONICS }, () => ({ line: [], around: [] }));
  const seen = { 50: lists(), 60: lists() }; // [harmonic - 1]: power per segment
  for (let seg = 0; seg < count; seg++) {
    const start = count === 1 ? 0 : Math.floor((seg * (audio.length - nfft)) / (count - 1));
    im.fill(0);
    let energy = 0;
    for (let i = 0; i < nfft; i++) {
      const v = start + i < audio.length ? audio[start + i] : 0;
      re[i] = v * win[i];
      energy += v * v;
    }
    if (energy <= 0) continue; // digital silence says nothing
    fft(re, im);
    const power = (bin) => re[bin] * re[bin] + im[bin] * im[bin];
    for (const hz of [50, 60]) {
      for (let h = 1; h <= HUM_HARMONICS; h++) {
        const centre = (h * hz) / binHz;
        if (centre + 9 / binHz >= nfft / 2) continue;
        let line = 0;
        for (let b = Math.floor(centre - 1 / binHz); b <= Math.ceil(centre + 1 / binHz); b++) line = Math.max(line, power(b));
        // what is around it: 3 to 9 Hz away on both sides (the other mains frequency is 10 Hz away)
        const around = [];
        for (let b = Math.round(centre - 9 / binHz); b <= Math.round(centre + 9 / binHz); b++) {
          if (b > 0 && Math.abs(b - centre) * binHz >= 3) around.push(power(b));
        }
        around.sort((x, y) => x - y);
        seen[hz][h - 1].line.push(line);
        seen[hz][h - 1].around.push(around[around.length >> 1]);
      }
    }
  }
  // a low level of each: hum is in every segment, the voice is not
  const low = (list) => (list.length ? list.slice().sort((x, y) => x - y)[Math.floor((list.length - 1) * 0.2)] : 0);
  const found = [50, 60].map((hz) => {
    const each = seen[hz].map(({ line, around }) => clip(10 * Math.log10((low(line) + 1e-30) / (low(around) + 1e-30)), 0, 40));
    const present = each.flatMap((d, i) => (d >= HUM_LINE_DB ? [i + 1] : []));
    const first = present.filter((h) => h <= 3);
    const db = first.length >= 2 ? first.reduce((sum, h) => sum + each[h - 1], 0) / first.length : 0;
    // the first three are notched whenever there is hum: one of them can hide under the voice
    // here and still be heard in every pause
    return { hz, db, harmonics: [...new Set([1, 2, 3, ...present])].sort((a, b) => a - b) };
  });
  const best = found[0].db >= found[1].db ? found[0] : found[1];
  return best.db >= HUM_MIN_DB ? best : none;
}

const ESS_BAND = [5000, 11000];  // where "s", "sh" and "ch" are loudest
const ESS_MAX_DB = 12;           // what amount 1 takes off an ess
const ESS_RATIO_DB = -10;        // an ess: this much of a moment's energy is in the band
const ESS_KNEE_DB = 6;           // full reduction this far above that
const ESS_FLOOR_DB = -60;        // quieter than this is not an ess
const ESS_FRAME_S = 0.004, ESS_RELEASE_S = 0.03;

/** Turn harsh esses down: by up to 12 dB x `amount` (0-1), only while the sibilance band
 *  carries most of the sound, and only inside that band. Vowels are not touched. */
export function deEss(audio, sr, amount) {
  amount = clip(amount, 0, 1);
  const top = Math.min(ESS_BAND[1], 0.45 * sr);
  if (amount <= 0 || top < ESS_BAND[0] * 1.3 || audio.length < 65) return audio;
  const band = bandFilter(audio, sr, [ESS_BAND[0], top]);
  const frame = Math.max(1, Math.floor(ESS_FRAME_S * sr));
  const count = Math.max(1, Math.ceil(audio.length / frame));
  const wanted = new Float64Array(count); // reduction in dB, 0 or negative
  let any = false;
  for (let f = 0; f < count; f++) {
    let eb = 0, ea = 0;
    const end = Math.min(audio.length, (f + 1) * frame);
    for (let i = f * frame; i < end; i++) { eb += band[i] * band[i]; ea += audio[i] * audio[i]; }
    if (10 * Math.log10(eb / frame + 1e-20) < ESS_FLOOR_DB) continue;
    const over = 10 * Math.log10((eb + 1e-20) / (ea + 1e-20)) - ESS_RATIO_DB;
    if (over > 0) { wanted[f] = -ESS_MAX_DB * amount * clip(over / ESS_KNEE_DB, 0, 1); any = true; }
  }
  if (!any) return audio;
  // down at once (and a frame early), back up gently
  const release = Math.exp(-ESS_FRAME_S / ESS_RELEASE_S);
  const smooth = new Float64Array(count);
  let current = 0;
  for (let f = 0; f < count; f++) {
    const target = Math.min(wanted[f], f + 1 < count ? wanted[f + 1] : 0);
    current = target < current ? target : target + (current - target) * release;
    smooth[f] = current;
  }
  const out = new Float32Array(audio.length);
  for (let i = 0; i < audio.length; i++) {
    const pos = (i - 0.5 * frame) / frame;
    let g;
    if (pos <= 0) g = smooth[0];
    else if (pos >= count - 1) g = smooth[count - 1];
    else { const f = Math.floor(pos); g = smooth[f] + (smooth[f + 1] - smooth[f]) * (pos - f); }
    out[i] = audio[i] - band[i] * (1 - 10 ** (g / 20));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Leveller and loudness target
// ---------------------------------------------------------------------------
const LEVEL_FRAME_S = 0.01;
const LEVEL_WINDOW_S = 0.4;     // the level of a phrase: what is spoken within this time either side
const LEVEL_SMOOTH_S = 0.15;    // how fast the gain may move
const LEVEL_MAX_DB = 12;        // the most a phrase is moved
const SPEECH_RANGE_DB = 30;     // spoken: within this of the loud moments of the take
const SPEECH_FLOOR = 10 ** (-70 / 10);
const PEAK_TARGET = 10 ** (-1 / 20); // matchLoudness never raises a peak above -1 dBFS

/** Power of each 10 ms frame, and which frames are spoken (not pause, not room). */
function spokenFrames(audio, sr) {
  const frame = Math.max(1, Math.floor(LEVEL_FRAME_S * sr));
  const count = Math.max(1, Math.ceil(audio.length / frame));
  const power = new Float64Array(count);
  for (let f = 0; f < count; f++) {
    let e = 0;
    const end = Math.min(audio.length, (f + 1) * frame);
    for (let i = f * frame; i < end; i++) e += audio[i] * audio[i];
    power[f] = e / frame;
  }
  const loud = Float64Array.from(power).sort()[Math.floor((count - 1) * 0.95)];
  const floor = Math.max(SPEECH_FLOOR, loud * 10 ** (-SPEECH_RANGE_DB / 10));
  const spoken = new Uint8Array(count);
  let sum = 0, n = 0;
  for (let f = 0; f < count; f++) if (power[f] >= floor) { spoken[f] = 1; sum += power[f]; n++; }
  return { frame, count, power, spoken, mean: n ? sum / n : 0 };
}

/** RMS level (dBFS) of the spoken parts of a take: pauses and silence do not count.
 *  The same measure as the desktop app's loudness target. */
export function speechLevel(audio, sr) {
  if (!audio.length) return -120;
  return 10 * Math.log10(spokenFrames(audio, sr).mean + 1e-12);
}

/**
 * Even out a voice that moves closer to and further from the microphone: each phrase is
 * moved towards the level of the take as a whole, all the way at amount 1, half way at 0.5,
 * never by more than 12 dB. One slow gain: it follows phrases, not syllables, and a pause
 * keeps the gain of the phrase before it, so the room is not pumped up in the gaps.
 */
export function leveller(audio, sr, amount) {
  amount = clip(amount, 0, 1);
  if (amount <= 0 || audio.length < 0.2 * sr) return audio;
  const { frame, count, power, spoken, mean } = spokenFrames(audio, sr);
  if (!(mean > 0)) return audio;
  // level around each frame: the spoken frames within the window (running sums)
  const sumP = new Float64Array(count + 1), sumN = new Float64Array(count + 1);
  for (let f = 0; f < count; f++) { sumP[f + 1] = sumP[f] + (spoken[f] ? power[f] : 0); sumN[f + 1] = sumN[f] + spoken[f]; }
  const half = Math.max(1, Math.round(LEVEL_WINDOW_S / LEVEL_FRAME_S));
  const gain = new Float64Array(count); // dB
  let last = NaN;
  for (let f = 0; f < count; f++) {
    const a = Math.max(0, f - half), b = Math.min(count, f + half + 1);
    const n = sumN[b] - sumN[a];
    if (spoken[f] && n >= half / 4) last = clip(amount * 10 * Math.log10(mean / ((sumP[b] - sumP[a]) / n)), -LEVEL_MAX_DB, LEVEL_MAX_DB);
    gain[f] = last; // a pause keeps the gain of the phrase before it
  }
  let first = 0;
  while (first < count && Number.isNaN(gain[first])) first++;
  if (first === count) return audio;
  gain.fill(gain[first], 0, first);
  // smooth, forwards and backwards (no lag)
  const coeff = Math.exp(-LEVEL_FRAME_S / LEVEL_SMOOTH_S);
  for (let f = 1; f < count; f++) gain[f] += (gain[f - 1] - gain[f]) * coeff;
  for (let f = count - 2; f >= 0; f--) gain[f] += (gain[f + 1] - gain[f]) * coeff;
  const out = new Float32Array(audio.length);
  for (let i = 0; i < audio.length; i++) {
    const pos = (i - 0.5 * frame) / frame;
    let g;
    if (pos <= 0) g = gain[0];
    else if (pos >= count - 1) g = gain[count - 1];
    else { const f = Math.floor(pos); g = gain[f] + (gain[f + 1] - gain[f]) * (pos - f); }
    out[i] = audio[i] * 10 ** (g / 20);
  }
  return out;
}

/**
 * Bring the spoken parts to `targetDb` dBFS (0 = off). One gain for the whole take, so
 * nothing about the performance changes. It stops where the loudest peak would pass
 * -1 dBFS: `shortDb` says how far below the target that left it (use the leveller, or a
 * lower target). Returns {audio, gainDb, shortDb}.
 */
export function matchLoudness(audio, sr, targetDb) {
  if (!(targetDb < 0) || !audio.length) return { audio, gainDb: 0, shortDb: 0 };
  const level = speechLevel(audio, sr);
  if (level < -100) return { audio, gainDb: 0, shortDb: 0 }; // silence
  let peak = 0;
  for (let i = 0; i < audio.length; i++) peak = Math.max(peak, Math.abs(audio[i]));
  const wanted = targetDb - level;
  const gainDb = Math.min(wanted, 20 * Math.log10(PEAK_TARGET / peak));
  const g = 10 ** (gainDb / 20);
  const out = new Float32Array(audio.length);
  for (let i = 0; i < audio.length; i++) out[i] = audio[i] * g;
  return { audio: out, gainDb, shortDb: wanted - gainDb };
}

// ---------------------------------------------------------------------------
// The mixer
// ---------------------------------------------------------------------------
export class Mixer {
  /** `adopt`: keep the caller's Float32Array instead of copying it. For a caller that owns the
   *  array and gives it up, as the worker does with its own clone of the take: a second copy of
   *  a long take is memory a phone does not have. The Mixer never writes to the take, but
   *  render() and layer() may hand back the very same array (nothing to remove, a full band). */
  constructor(original, sr, { adopt = false } = {}) {
    this.original = adopt && original instanceof Float32Array ? original : Float32Array.from(original);
    this.sr = sr;
    this.room = null;
    this.reference = null;
    this.music = null; // [left, right|null] at this.sr
    this.cache = null; // {key, audio}: one entry, takes can be minutes long
    this.profile = null;
    this.foundHum = null; // detectHum of this take, once asked for
    this.tuneCache = null; // {key, audio}: the tuned take, kept while nothing that feeds Tune changes
  }

  /** The mains hum of this take ({hz, db, harmonics}); looked for once. */
  get hum() {
    if (!this.foundHum) this.foundHum = detectHum(this.original, this.sr);
    return this.foundHum;
  }

  setMusic(music) {
    this.music = music && music[0]?.length ? [music[0], music[1] || null] : null;
    this.musicSpectrum = null;
  }

  setRoom(room) {
    this.room = room && room.length ? Float32Array.from(room) : null;
    this.cache = null;
    this.tuneCache = null;
    this.profile = null;
  }

  setReference(reference) {
    this.reference = reference && reference.length ? Float32Array.from(reference) : null;
  }

  get roomProfile() {
    if (this.room) return this.room;
    if (!this.profile) this.profile = estimateNoiseProfile(this.original, this.sr);
    return this.profile;
  }

  cleaned(amount, band, onProgress, follow = false) {
    amount = clip(amount, 0, 1);
    if (amount <= 0) return this.original;
    // a measured room is used as it is; only a room estimated from the pauses can follow the take
    const followSeconds = follow && !this.room ? ROOM_SECTION_SECONDS : 0;
    const key = `${Math.round(amount * 1000)}:${followSeconds}`;
    if (!this.cache || this.cache.key !== key) {
      this.cache = { key, audio: denoise(this.original, this.room, this.sr, amount, onProgress, followSeconds) };
    }
    const cleaned = this.cache.audio;
    if (bandIsFull(band, this.sr)) return cleaned;
    const removed = new Float32Array(cleaned.length);
    for (let i = 0; i < removed.length; i++) removed[i] = this.original[i] - cleaned[i];
    const inBand = bandFilter(removed, this.sr, band);
    const out = new Float32Array(cleaned.length);
    for (let i = 0; i < out.length; i++) out[i] = this.original[i] - inBand[i];
    return out;
  }

  /** One layer as the render mixes it ('original' or 'cleaned'), for listening to it alone.
   *  May be one of the mixer's own arrays: copy before handing it to anyone else. */
  layer(key, s) {
    if (key === 'original') return bandFilter(this.original, this.sr, s.originalBand);
    if (key === 'cleaned') return bandFilter(this.cleaned(s.roomAmount, s.roomBand, undefined, s.roomFollow), this.sr, s.cleanedBand);
    throw new Error(`no such layer: ${key}`);
  }

  /** Tune on the mix so far. Tracking and shifting a long take is slow, so the result is kept,
   *  keyed by every setting that feeds this point (the room itself: setRoom drops it). It may
   *  come back from render() as it is: copy before handing it to anyone else (worker.js mine). */
  tuned(mix, s) {
    if (!(s.tuneAmount > 0)) return mix;
    const key = JSON.stringify([s.roomAmount, s.roomBand, s.roomFollow, s.originalLevel, s.originalBand,
      s.cleanedLevel, s.cleanedBand, s.lowCutHz, s.humHz, s.tuneAmount, s.tuneSpeed, s.tuneKey]);
    if (!this.tuneCache || this.tuneCache.key !== key) {
      this.tuneCache = { key, audio: tune(mix, this.sr, { amount: s.tuneAmount, speed: s.tuneSpeed, key: s.tuneKey }) };
    }
    return this.tuneCache.audio;
  }

  render(s, { withSpectra = true, onProgress } = {}) {
    const sr = this.sr;
    const cleaned = this.cleaned(s.roomAmount, s.roomBand, onProgress, s.roomFollow);
    const originalPart = bandFilter(this.original, sr, s.originalBand);
    const cleanedPart = bandFilter(cleaned, sr, s.cleanedBand);
    let mix = new Float32Array(this.original.length);
    for (let i = 0; i < mix.length; i++) mix[i] = s.originalLevel * originalPart[i] + s.cleanedLevel * cleanedPart[i];
    // the vocal tools (each a no-op when off): what the microphone added comes out first, then
    // the gate, then the voice itself is shaped. The loudness target sets the level and the
    // volume trims from there.
    mix = lowCut(mix, sr, s.lowCutHz || 0);
    const hum = s.humHz === 'auto' ? this.hum : { hz: Number(s.humHz) || 0 };
    mix = removeHum(mix, sr, hum.hz, hum.harmonics);
    mix = this.tuned(mix, s);
    mix = gate(mix, sr, s.gateThresholdDb, s.gateReductionDb);
    mix = deEss(mix, sr, s.deEssAmount || 0);
    mix = leveller(mix, sr, s.levelAmount || 0);
    mix = applyReference(mix, this.reference, sr, s.referenceAmount, s.referenceBand);
    const matched = matchLoudness(mix, sr, s.loudnessTargetDb || 0);
    mix = matched.audio;
    const g = 10 ** (s.outputGainDb / 20);
    if (g !== 1) { mix = Float32Array.from(mix); for (let i = 0; i < mix.length; i++) mix[i] *= g; }
    mix = reverb(mix, sr, s.reverbAmount, s.reverbSeconds);
    const level = clip(s.musicLevel ?? 0, 0, 1);
    let output, channels, limited;
    if (this.music && level > 0) {
      // the song: stereo, the vocal placed where it was sung
      const song = placeSong(mix, this.music, level, (s.musicOffset || 0) * sr);
      ({ channels, limited } = softLimitChannels(song));
      output = new Float32Array(channels[0].length);
      for (let i = 0; i < output.length; i++) output[i] = 0.5 * (channels[0][i] + channels[1][i]);
    } else {
      ({ audio: output, limited } = softLimit(mix));
      channels = [output];
    }
    const result = { original: originalPart, cleaned: cleanedPart, output, channels, sr, limited, spectra: {},
      hum: hum.hz, // what was notched: 0, 50 or 60
      loudness: s.loudnessTargetDb < 0 ? { gainDb: matched.gainDb, shortDb: matched.shortDb } : null };
    if (withSpectra) {
      result.spectra.room = smoothSpectrum(this.roomProfile, sr);
      result.spectra.original = smoothSpectrum(originalPart, sr);
      result.spectra.cleaned = smoothSpectrum(cleanedPart, sr);
      result.spectra.output = smoothSpectrum(output, sr);
      if (this.reference) result.spectra.reference = smoothSpectrum(this.reference, sr);
      if (this.music && level > 0) {
        if (!this.musicSpectrum) this.musicSpectrum = smoothSpectrum(this.monoMusic(), sr);
        // the track's own level moves the curve up and down; the shape is cached
        result.spectra.music = { grid: this.musicSpectrum.grid, level: this.musicSpectrum.level.map((v) => v + 20 * Math.log10(level)) };
      }
    }
    return result;
  }

  monoMusic() {
    const [l, r] = this.music;
    if (!r) return l;
    const m = new Float32Array(l.length);
    for (let i = 0; i < m.length; i++) m[i] = 0.5 * (l[i] + r[i]);
    return m;
  }
}

// ---------------------------------------------------------------------------
// WAV encoding (24-bit PCM): one Float32Array for mono, or an array of channels
// ---------------------------------------------------------------------------
export function encodeWav24(audio, sr) {
  const channels = Array.isArray(audio) ? audio : [audio];
  const nch = channels.length;
  const n = channels[0].length;
  const bytes = n * nch * 3;
  const buf = new ArrayBuffer(44 + bytes);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nch, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 3 * nch, true); v.setUint16(32, 3 * nch, true); v.setUint16(34, 24, true);
  str(36, 'data'); v.setUint32(40, bytes, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nch; c++, o += 3) {
      const s = Math.round(clip(channels[c][i], -1, 1) * 8388607);
      v.setUint8(o, s & 0xff); v.setUint8(o + 1, (s >> 8) & 0xff); v.setUint8(o + 2, (s >> 16) & 0xff);
    }
  }
  return buf;
}
