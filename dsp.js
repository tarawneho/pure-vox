// Pure Vox audio engine for the browser: a port of voice_comp/mixer.py, noise.py,
// effects.py and the reference EQ from compensate.py. No dependencies; runs in a
// Web Worker on the phone and under Node for the tests.
//
// output = original * level (in its band) + cleaned * level (in its band), then the
// gate, the reference tone, the output gain and reverb, then a soft limiter. Every
// filter is linear-phase and delay compensated, so the layers stay sample-aligned.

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
  for (let i = 0; i < mask.length; i++) mask[i] = (db[i] > thresh[i % bins] ? 1 : 0) * prop + (1 - prop);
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

/**
 * Stationary spectral gating with the room profile, by `prop` (0-1).
 * Without a usable profile, it is taken from the pauses of `audio`.
 */
export function denoise(audio, noise, sr, prop = DENOISE_STRENGTH, onProgress) {
  if (!audio.length) return new Float32Array(0);
  const nfft = Math.min(DENOISE_N_FFT, Math.max(64, audio.length));
  if (nfft !== DENOISE_N_FFT) return Float32Array.from(audio); // too short to matter
  if (!noise || noise.length < nfft) noise = estimateNoiseProfile(audio, sr);
  if (noise.length < nfft) noise = audio; // noisereduce: statistics from the take itself
  const hop = nfft >> 2;
  const win = hannPeriodic(nfft);
  let winSum = 0;
  for (let i = 0; i < nfft; i++) winSum += win[i];
  const thresh = noiseThreshold(noise, nfft, hop, win, winSum);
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
    const filtered = gateChunk(padded, thresh, prop, kernel, nfft, hop, win, winSum);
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
// The mixer
// ---------------------------------------------------------------------------
export class Mixer {
  constructor(original, sr) {
    this.original = Float32Array.from(original);
    this.sr = sr;
    this.room = null;
    this.reference = null;
    this.music = null; // [left, right|null] at this.sr
    this.cache = null; // {key, audio}: one entry, takes can be minutes long
    this.profile = null;
  }

  setMusic(music) {
    this.music = music && music[0]?.length ? [music[0], music[1] || null] : null;
    this.musicSpectrum = null;
  }

  setRoom(room) {
    this.room = room && room.length ? Float32Array.from(room) : null;
    this.cache = null;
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

  cleaned(amount, band, onProgress) {
    amount = clip(amount, 0, 1);
    if (amount <= 0) return this.original;
    const key = Math.round(amount * 1000);
    if (!this.cache || this.cache.key !== key) {
      this.cache = { key, audio: denoise(this.original, this.roomProfile, this.sr, amount, onProgress) };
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

  render(s, { withSpectra = true, onProgress } = {}) {
    const sr = this.sr;
    const cleaned = this.cleaned(s.roomAmount, s.roomBand, onProgress);
    const originalPart = bandFilter(this.original, sr, s.originalBand);
    const cleanedPart = bandFilter(cleaned, sr, s.cleanedBand);
    let mix = new Float32Array(this.original.length);
    for (let i = 0; i < mix.length; i++) mix[i] = s.originalLevel * originalPart[i] + s.cleanedLevel * cleanedPart[i];
    mix = gate(mix, sr, s.gateThresholdDb, s.gateReductionDb);
    mix = applyReference(mix, this.reference, sr, s.referenceAmount, s.referenceBand);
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
    const result = { original: originalPart, cleaned: cleanedPart, output, channels, sr, limited, spectra: {} };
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
