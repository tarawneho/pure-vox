// Pure Vox on the phone: the layer mixer from the desktop window (voice_comp/gui.py).
// Nothing is processed automatically and nothing is added to the voice; with the
// defaults the result is the original minus the room noise at the original level.
import { DEFAULT_SETTINGS, MIN_HZ, MAX_HZ, dbfs } from './dsp.js';
import { LANGUAGES, QUALITIES, transcriptFilename, friendlyError } from './transcript.js';

const $ = (id) => document.getElementById(id);
const CALIBRATION_SECONDS = 12;
const MAX_RECORD_SECONDS = 600;
const MAX_MUSIC_SECONDS = 600;
const MUSIC_TAIL_SECONDS = 3; // recording over a track stops this long after the track ends
const COLORS = { room: '#8e8e99', original: '#64d2ff', cleaned: '#30d158', reference: '#ff9f0a', music: '#ff7eb6', output: '#ffffff', polish: '#bf5af2' };

// ---------------------------------------------------------------------------
// storage: takes (untouched originals) and the last room / reference, in IndexedDB
// ---------------------------------------------------------------------------
const db = await new Promise((resolve, reject) => {
  const req = indexedDB.open('purevox', 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('takes', { keyPath: 'id' }); // list: name, date, length
    req.result.createObjectStore('audio');                    // id -> {audio, room}
    req.result.createObjectStore('kv');
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

function idb(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}
async function putTake(take) {
  const { audio, room, ...meta } = take;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['takes', 'audio'], 'readwrite');
    tx.objectStore('takes').put({ ...meta, length: audio.length });
    tx.objectStore('audio').put({ audio, room }, take.id);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
}
async function getTake(id) {
  const meta = await idb('takes', 'readonly', (s) => s.get(id));
  const data = meta && await idb('audio', 'readonly', (s) => s.get(id));
  return meta && data ? { ...meta, audio: data.audio, room: data.room } : null;
}
/** Change a take's record only (not its audio); keeps the loaded take in step. */
async function patchTake(id, patch) {
  if (state.take?.id === id) Object.assign(state.take, patch);
  await idb('takes', 'readwrite', (store) => {
    const req = store.get(id);
    req.onsuccess = () => { if (req.result) store.put({ ...req.result, ...patch }); };
    return req;
  });
}
async function deleteTake(id) {
  await idb('takes', 'readwrite', (s) => s.delete(id));
  await idb('audio', 'readwrite', (s) => s.delete(id));
}
const allTakes = () => idb('takes', 'readonly', (s) => s.getAll());
const kvGet = (key) => idb('kv', 'readonly', (s) => s.get(key));
const kvSet = (key, value) => idb('kv', 'readwrite', (s) => (value == null ? s.delete(key) : s.put(value, key)));
navigator.storage?.persist?.(); // ask Safari not to evict the takes

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------
const state = {
  take: null,        // {id, name, sr, audio, room}
  reference: null,   // {name, audio, sr}
  music: null,       // {name, buffer, seconds, stereo} the track to sing over
  musicLoading: true, micOpening: false,
  result: null,      // last render
  playing: null,     // {key, source}
  busy: false, dirty: false, gen: 0,
  mic: null,         // {stream, source, node, mode, chunks, started, music: {source, startFrame}, firstFrame}
};

let ctx = null;
function audioContext() {
  if (!ctx) {
    try { ctx = new AudioContext({ sampleRate: 48000 }); } catch { ctx = new AudioContext(); }
  }
  if (ctx.state !== 'running') ctx.resume();
  return ctx;
}
function setAudioSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* older iOS */ }
}

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
// speech to text runs in its own worker, started on first use (see "transcript" below)
const transcriber = { worker: null, job: null }; // job: {id, takeId, takeName}
const transcriptBox = $('transcript');
let transcriptTimer = null;

// ---------------------------------------------------------------------------
// controls
// ---------------------------------------------------------------------------
const shortHz = (hz) => (hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)}k` : `${Math.round(hz)}`);
const bandText = (b) => (isFull(b) ? 'full' : `${shortHz(b[0])}–${shortHz(b[1])}`);
const hzToPos = (hz) => Math.log(hz / MIN_HZ) / Math.log(MAX_HZ / MIN_HZ);
const posToHz = (p) => MIN_HZ * (MAX_HZ / MIN_HZ) ** Math.min(1, Math.max(0, p));
const isFull = ([lo, hi]) => lo <= MIN_HZ * 1.05 && hi >= MAX_HZ * 0.95;

/** Two-thumb log-frequency slider. Drag either end; double-tap to reset. */
function rangeSlider(color, onChange) {
  const el = document.createElement('div');
  el.className = 'range';
  el.style.setProperty('--c', color);
  el.innerHTML = '<div class="track"><div class="fill"></div><div class="thumb"></div><div class="thumb"></div></div>';
  const track = el.querySelector('.track');
  const fill = el.querySelector('.fill');
  const [t0, t1] = el.querySelectorAll('.thumb');
  let band = [MIN_HZ, MAX_HZ];
  let active = -1, lastTap = 0, enabled = true;
  const draw = () => {
    const a = hzToPos(band[0]) * 100, b = hzToPos(band[1]) * 100;
    t0.style.left = `${a}%`; t1.style.left = `${b}%`;
    fill.style.left = `${a}%`; fill.style.width = `${b - a}%`;
  };
  const posOf = (e) => { const r = track.getBoundingClientRect(); return (e.clientX - r.left) / r.width; };
  el.addEventListener('pointerdown', (e) => {
    if (!enabled) return;
    const now = Date.now();
    if (now - lastTap < 300) { band = [MIN_HZ, MAX_HZ]; draw(); onChange(band); lastTap = 0; return; }
    lastTap = now;
    const p = posOf(e);
    const d0 = Math.abs(p - hzToPos(band[0])), d1 = Math.abs(p - hzToPos(band[1]));
    active = d0 < d1 || (d0 === d1 && p < hzToPos(band[0])) ? 0 : 1;
    el.setPointerCapture(e.pointerId);
    move(e);
  });
  const move = (e) => {
    if (active < 0) return;
    const hz = posToHz(posOf(e));
    const gap = 1.12; // keep the thumbs a sixth of an octave apart
    if (active === 0) band = [Math.min(hz, band[1] / gap), band[1]];
    else band = [band[0], Math.max(hz, band[0] * gap)];
    band = [Math.max(MIN_HZ, band[0]), Math.min(MAX_HZ, band[1])];
    draw();
    onChange(band);
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', () => { active = -1; });
  el.addEventListener('pointercancel', () => { active = -1; });
  draw();
  return {
    el,
    get band() { return band.slice(); },
    set(b) { band = b.slice(); draw(); },
    setEnabled(on) { enabled = on; el.classList.toggle('disabled', !on); },
  };
}

function slider({ min, max, value, step = 1, color, format, onInput }) {
  const input = document.createElement('input');
  input.type = 'range'; input.min = min; input.max = max; input.step = step; input.value = value;
  if (color) input.style.setProperty('--c', color);
  const label = document.createElement('span');
  label.className = 'value';
  const show = () => { label.textContent = format(Number(input.value)); };
  input.addEventListener('input', () => { show(); onInput(); });
  show();
  return { input, label, get value() { return Number(input.value); }, set(v) { input.value = v; show(); } };
}

function ctlRow(caption, control, label) {
  const row = document.createElement('div');
  row.className = 'ctl';
  const c = document.createElement('span');
  c.className = 'caption';
  c.textContent = caption;
  row.append(c, control, label || document.createElement('span'));
  return row;
}

// ---- layers ---------------------------------------------------------------
const LAYERS = [
  { key: 'room', name: 'Room', hint: 'noise to take out of the recording', caption: 'Remove', def: Math.round(DEFAULT_SETTINGS.roomAmount * 100) },
  { key: 'original', name: 'Original', hint: 'your take, untouched', caption: 'Level', def: 0 },
  { key: 'cleaned', name: 'Original − Room', hint: 'the take with the room removed', caption: 'Level', def: 100 },
  { key: 'reference', name: 'Reference', hint: 'no file chosen', caption: 'Tone match', def: 0 },
  { key: 'music', name: 'Music', hint: 'no track chosen: sing over a track, with headphones', caption: 'Level', def: 80 },
];
const signedMs = (v) => (v > 0 ? `+${v} ms` : v < 0 ? `−${-v} ms` : '0 ms');
const rows = {};
const playButtons = {};
for (const layer of LAYERS) {
  const box = document.createElement('div');
  box.className = 'layer';
  const head = document.createElement('div');
  head.className = 'layer-head';
  head.innerHTML = `<div class="titles"><div class="layer-name" style="color:${COLORS[layer.key]}">${layer.name}</div>
    <div class="layer-hint">${layer.hint}</div></div>`;
  const listen = document.createElement('button');
  listen.className = 'listen';
  listen.textContent = '▶';
  listen.setAttribute('aria-label', `Listen to ${layer.name}`);
  listen.addEventListener('click', () => togglePlay(layer.key));
  playButtons[layer.key] = listen;
  if (layer.key === 'reference' || layer.key === 'music') {
    const isMusic = layer.key === 'music';
    const clear = document.createElement('button');
    clear.className = 'flat';
    clear.textContent = '✕';
    clear.setAttribute('aria-label', isMusic ? 'Remove the music track' : 'Remove the reference');
    clear.addEventListener('click', () => (isMusic ? setMusic(null) : setReference(null)));
    const choose = document.createElement('label');
    choose.className = 'button flat';
    choose.textContent = 'Choose…';
    const file = document.createElement('input');
    file.type = 'file'; file.accept = 'audio/*,.wav,.m4a,.mp3,.aac,.aiff,.caf'; file.hidden = true;
    file.addEventListener('change', () => { if (file.files[0]) (isMusic ? chooseMusic : chooseReference)(file.files[0]); file.value = ''; });
    choose.append(file);
    head.append(clear, choose);
    rows[`${layer.key}Clear`] = clear;
    rows[`${layer.key}File`] = file;
  }
  head.append(listen);
  const amount = slider({ min: 0, max: 100, value: layer.def, color: COLORS[layer.key] === '#ffffff' ? undefined : COLORS[layer.key],
    format: (v) => `${v}%`, onInput: settingsChanged });
  const hint = head.querySelector('.layer-hint');
  if (layer.key === 'music') {
    // no Range for a song; instead the vocal can be nudged against the track
    // wide enough for Bluetooth headphones, which add 150–300 ms that iOS may not report
    const nudge = slider({ min: -600, max: 600, value: 0, step: 2, color: COLORS.music, format: signedMs, onInput: nudgeChanged });
    box.append(head, ctlRow(layer.caption, amount.input, amount.label), ctlRow('Nudge', nudge.input, nudge.label));
    $('layers').append(box);
    rows.music = { amount, nudge, def: layer.def, hint };
    continue;
  }
  const rangeLabel = document.createElement('span');
  rangeLabel.className = 'value';
  const range = rangeSlider(COLORS[layer.key], (b) => { rangeLabel.textContent = bandText(b); settingsChanged(); });
  rangeLabel.textContent = 'full';
  box.append(head, ctlRow(layer.caption, amount.input, amount.label), ctlRow('Range', range.el, rangeLabel));
  $('layers').append(box);
  rows[layer.key] = {
    amount, range, rangeLabel, def: layer.def, hint,
    setBand(b) { range.set(b); rangeLabel.textContent = bandText(b); },
  };
}

// ---- polish: gate and reverb (Clarity Vx needs the Mac) ---------------------
const fx = {};
function effect(name, hint, sliders) {
  const box = document.createElement('div');
  box.className = 'layer';
  box.innerHTML = `<div class="layer-head"><div class="titles"><div class="layer-name">${name}</div><div class="layer-hint">${hint}</div></div></div>`;
  for (const s of sliders) {
    const sl = slider({ ...s, color: COLORS.polish, onInput: settingsChanged });
    // keep the slider object itself: spreading it would freeze its live `value` getter at the start value
    fx[s.key] = Object.assign(sl, { def: s.value });
    box.append(ctlRow(s.caption, sl.input, sl.label));
  }
  $('polish').append(box);
}
effect('Gate', 'turns down everything quieter than the threshold: the gaps between words', [
  { key: 'gateThreshold', caption: 'Threshold', min: -80, max: -20, value: -50, format: (v) => `${v} dB` },
  { key: 'gateReduction', caption: 'Reduce by', min: 0, max: 60, value: 0, format: (v) => (v === 0 ? 'off' : `−${v} dB`) },
]);
effect('Reverb', 'adds room reverb after everything else', [
  { key: 'reverbAmount', caption: 'Amount', min: 0, max: 100, value: 0, format: (v) => `${v}%` },
  { key: 'reverbSize', caption: 'Length', min: 3, max: 40, value: 12, format: (v) => `${(v / 10).toFixed(1)} s` },
]);

const gain = $('gain');
gain.addEventListener('input', () => {
  const v = Number(gain.value);
  $('gain-label').textContent = v ? `${v > 0 ? '+' : ''}${v} dB` : '0 dB';
  settingsChanged();
});

function mixSettings() {
  return {
    roomAmount: rows.room.amount.value / 100, roomBand: rows.room.range.band,
    originalLevel: rows.original.amount.value / 100, originalBand: rows.original.range.band,
    cleanedLevel: rows.cleaned.amount.value / 100, cleanedBand: rows.cleaned.range.band,
    referenceAmount: state.reference ? rows.reference.amount.value / 100 : 0,
    referenceBand: rows.reference.range.band,
    outputGainDb: Number(gain.value),
    musicLevel: state.music ? rows.music.amount.value / 100 : 0,
    musicOffset: musicOffset(),
    gateThresholdDb: fx.gateThreshold.value, gateReductionDb: fx.gateReduction.value,
    reverbAmount: fx.reverbAmount.value / 100, reverbSeconds: fx.reverbSize.value / 10,
  };
}

function saveControls() {
  const saved = { gain: Number(gain.value), rows: {}, fx: {} };
  for (const l of LAYERS) saved.rows[l.key] = { amount: rows[l.key].amount.value, band: rows[l.key].range?.band };
  for (const k of Object.keys(fx)) saved.fx[k] = fx[k].value;
  localStorage.setItem('purevox.controls', JSON.stringify(saved));
}

function restoreControls() {
  try {
    const saved = JSON.parse(localStorage.getItem('purevox.controls') || 'null');
    if (!saved) return;
    for (const l of LAYERS) {
      const r = saved.rows?.[l.key];
      if (r) { rows[l.key].amount.set(r.amount); if (r.band && rows[l.key].setBand) rows[l.key].setBand(r.band); }
    }
    for (const k of Object.keys(fx)) if (saved.fx?.[k] != null) fx[k].set(saved.fx[k]);
    gain.value = saved.gain ?? 0;
    gain.dispatchEvent(new Event('input'));
  } catch { /* ignore a damaged entry */ }
}

$('reset').addEventListener('click', () => {
  for (const l of LAYERS) { rows[l.key].amount.set(rows[l.key].def); rows[l.key].setBand?.([MIN_HZ, MAX_HZ]); }
  for (const k of Object.keys(fx)) fx[k].set(fx[k].def);
  rows.music.nudge.set(0);
  nudgeChanged();
  gain.value = 0;
  gain.dispatchEvent(new Event('input'));
});

// ---- music: the track to sing over ------------------------------------------
/** Where the take's first sample sits in the music, in seconds: the alignment measured while
 *  recording plus the user's nudge. The nudge belongs to the take. */
function musicOffset() {
  const m = state.take?.music;
  return (m?.offset || 0) + rows.music.nudge.value / 1000;
}

function nudgeChanged() {
  if (state.take && state.music) {
    const music = { ...(state.take.music || { name: null, offset: 0 }), nudge: rows.music.nudge.value };
    patchTake(state.take.id, { music }).catch((err) => status(`Could not store the nudge: ${err.message}`, true));
  }
  settingsChanged();
}

const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

function showMusic() {
  const m = state.music;
  const hint = rows.music.hint;
  if (state.musicLoading) { hint.textContent = 'Opening the track…'; return; }
  if (!m) { hint.textContent = 'no track chosen: sing over a track, with headphones'; return; }
  const parts = [m.name, mmss(m.seconds), m.stereo ? 'stereo' : 'mono', 'wired headphones work best'];
  const against = state.take?.music?.name;
  if (against && against !== m.name) parts.push(`take recorded against ${against}`);
  hint.textContent = parts.join(' · ');
}

/** Decode a track to the context rate (the one every take uses); stereo is kept. */
async function decodeMusic(blob, name) {
  const ac = audioContext();
  const buffer = await ac.decodeAudioData(await blob.arrayBuffer());
  if (buffer.duration > MAX_MUSIC_SECONDS) throw new Error(`tracks are limited to ${MAX_MUSIC_SECONDS / 60} minutes`);
  let track = buffer;
  if (buffer.numberOfChannels > 2) {
    track = ac.createBuffer(2, buffer.length, buffer.sampleRate);
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const input = buffer.getChannelData(c);
      const output = track.getChannelData(c % 2);
      const count = Math.ceil((buffer.numberOfChannels - c % 2) / 2);
      for (let i = 0; i < input.length; i++) output[i] += input[i] / count;
    }
  }
  return { name, buffer: track, seconds: track.duration, stereo: track.numberOfChannels === 2 };
}

async function chooseMusic(file) {
  if (state.musicLoading || state.mic || state.micOpening) return;
  status(`Opening ${file.name}…`);
  state.musicLoading = true;
  showMusic(); syncButtons();
  try {
    const music = await decodeMusic(file, file.name);
    await kvSet('music', { name: file.name, blob: file }); // the compressed file, not 90 MB of samples
    setMusic(music);
    status(`${file.name}: ${mmss(music.seconds)}, ${music.stereo ? 'stereo' : 'mono'}. Put headphones on, then Record to sing over it.`);
  } catch (err) {
    status(`Could not open ${file.name}: ${err?.message || 'unsupported format'}`, true);
  } finally {
    state.musicLoading = false;
    showMusic(); syncButtons();
  }
}

function setMusic(music) {
  if (state.playing?.key === 'music') stopPlayback();
  state.music = music;
  if (!music) kvSet('music', null);
  showMusic();
  // the worker gets its own copy (the page keeps one for monitoring and listening)
  const copies = music ? Array.from({ length: music.buffer.numberOfChannels },
    (_, index) => music.buffer.getChannelData(index).slice()) : null;
  worker.postMessage({ type: 'music', music: copies }, copies ? copies.map((c) => c.buffer) : []);
  settingsChanged();
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------
let renderTimer = 0;
function settingsChanged() {
  saveControls();
  state.gen++;
  syncButtons();
  if (!state.take) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(startRender, 120);
}

function startRender() {
  if (!state.take) return;
  if (state.busy) { state.dirty = true; return; }
  state.busy = true;
  state.dirty = false;
  worker.postMessage({ type: 'render', gen: state.gen, settings: mixSettings() });
}

worker.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'progress') {
    if (msg.progress < 1) status(`Removing the room… ${Math.round(msg.progress * 100)}%`);
  } else if (msg.type === 'rendered') {
    state.busy = false;
    if (state.take && msg.gen === state.gen) renderDone(msg);
    if (state.dirty) { state.dirty = false; startRender(); }
  } else if (msg.type === 'error' && msg.id != null) {
    pendingEncodes.get(msg.id)?.reject(new Error(msg.message));
    pendingEncodes.delete(msg.id);
  } else if (msg.type === 'error') {
    state.busy = false;
    status(`Could not render: ${msg.message}`, true);
    if (state.dirty) { state.dirty = false; startRender(); }
  } else if (msg.type === 'encoded') {
    pendingEncodes.get(msg.id)?.resolve(msg.wav);
    pendingEncodes.delete(msg.id);
  }
};

function renderDone(result) {
  state.result = result;
  followNewMix();
  drawGraph();
  const seconds = result.channels[0].length / result.sr;
  const parts = [`${state.take.name} · ${seconds.toFixed(1)} s · peak ${result.peak.toFixed(1)} dBFS`];
  if (result.estimatedRoom && rows.room.amount.value > 0) parts.push('room estimated from pauses');
  if (result.limited) parts.push('too loud: peaks are being limited, lower the volume or a level');
  if (result.peak <= -240) parts.push('silent: raise Original or Original − Room');
  status(parts.join(' · '), result.limited);
  syncButtons();
}

// ---------------------------------------------------------------------------
// graph
// ---------------------------------------------------------------------------
const canvas = $('graph');
function drawGraph() {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, h);
  const left = 30, right = w - 12, top = 6, bottom = h - 18;
  const spectra = state.result?.spectra || {};
  let peak = -60;
  for (const s of Object.values(spectra)) for (const v of s.level) peak = Math.max(peak, v);
  const yTop = Math.ceil((peak + 6) / 10) * 10, yBottom = yTop - 90;
  const x = (hz) => left + hzToPos(hz) * (right - left);
  const y = (db) => top + ((yTop - db) / (yTop - yBottom)) * (bottom - top);
  g.font = '10px -apple-system, system-ui, sans-serif';
  g.fillStyle = '#6a6a74';
  g.strokeStyle = '#2c2c34';
  g.lineWidth = 1;
  for (const hz of [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
    g.beginPath(); g.moveTo(x(hz), top); g.lineTo(x(hz), bottom); g.stroke();
    g.textAlign = 'center';
    g.fillText(hz >= 1000 ? `${hz / 1000}k` : `${hz}`, x(hz), h - 5);
  }
  for (let db = yTop; db >= yBottom; db -= 20) {
    g.beginPath(); g.moveTo(left, y(db)); g.lineTo(right, y(db)); g.stroke();
    g.textAlign = 'right';
    g.fillText(`${db}`, left - 4, y(db) + 3);
  }
  if (!state.result) {
    g.textAlign = 'center';
    g.fillText('Record a take to see its spectrum', (left + right) / 2, (top + bottom) / 2);
    return;
  }
  const order = ['room', 'reference', 'music', 'original', 'cleaned', 'output'];
  for (const key of order) {
    const s = spectra[key];
    if (!s) continue;
    if (key === 'original' && rows.original.amount.value === 0) g.globalAlpha = 0.35;
    else if (key === 'cleaned' && rows.cleaned.amount.value === 0) g.globalAlpha = 0.35;
    else g.globalAlpha = 1;
    g.strokeStyle = COLORS[key];
    g.lineWidth = key === 'output' ? 2 : 1.4;
    g.beginPath();
    for (let i = 0; i < s.grid.length; i++) {
      const px = x(s.grid[i]), py = Math.min(bottom, Math.max(top, y(s.level[i])));
      if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.stroke();
  }
  g.globalAlpha = 1;
}
window.addEventListener('resize', drawGraph);

// ---------------------------------------------------------------------------
// microphone: measure the room, record a take
// ---------------------------------------------------------------------------
const meterFill = $('meter-fill');
function showLevel(block) {
  const level = dbfs(block);
  $('level').textContent = `${Math.max(level, -120).toFixed(0)} dBFS`;
  meterFill.style.width = `${Math.min(100, Math.max(0, ((level + 80) / 80) * 100))}%`;
  meterFill.classList.toggle('hot', level > -6);
}

async function openMic(mode, onBlock) {
  const ac = audioContext();
  setAudioSession('play-and-record');
  state.micOpening = true;
  syncButtons();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    if (!openMic.loaded) { await ac.audioWorklet.addModule('recorder-worklet.js'); openMic.loaded = true; }
    const source = ac.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ac, 'purevox-recorder');
    const mute = ac.createGain();
    mute.gain.value = 0;
    node.port.onmessage = (e) => { showLevel(e.data.block); onBlock(e.data.block, e.data.frame); };
    source.connect(node).connect(mute).connect(ac.destination); // keeps the worklet running
    state.mic = { stream, source, node, mute, mode, sr: ac.sampleRate };
    return state.mic;
  } catch (err) {
    stream?.getTracks().forEach((track) => track.stop());
    setAudioSession('playback');
    throw err;
  } finally {
    state.micOpening = false;
  }
}

function closeMic() {
  const mic = state.mic;
  if (!mic) return;
  if (mic.music) {
    mic.music.source.onended = null;
    mic.music.source.stop();
    mic.music.monitor.disconnect();
    mic.music = null;
  }
  mic.node.port.onmessage = null;
  mic.source.disconnect(); mic.node.disconnect(); mic.mute.disconnect();
  mic.stream.getTracks().forEach((t) => t.stop());
  state.mic = null;
  $('level').textContent = '— dBFS';
  meterFill.style.width = '0';
  setAudioSession('playback');
}

function micError(err) {
  closeMic();
  syncButtons();
  const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
  status(denied ? 'Microphone access was refused. Allow it in Settings › Safari › Microphone (or for this app), then try again.'
    : `Could not open the microphone: ${err?.message || err}`, true);
}

const concat = (chunks) => {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
};

$('measure').addEventListener('click', async () => {
  if (state.mic || state.micOpening || state.musicLoading) return;
  stopPlayback();
  const chunks = [];
  let mic;
  try {
    mic = await openMic('measure', (b) => chunks.push(b));
  } catch (err) { micError(err); return; }
  syncButtons();
  const started = Date.now();
  const tick = setInterval(() => {
    const left = CALIBRATION_SECONDS - (Date.now() - started) / 1000;
    $('room-status').textContent = `Measuring… stay quiet (${Math.max(0, left).toFixed(0)} s)`;
  }, 200);
  await new Promise((r) => setTimeout(r, CALIBRATION_SECONDS * 1000));
  clearInterval(tick);
  closeMic();
  const room = concat(chunks).slice(Math.floor(0.3 * mic.sr)); // skip the tap
  await kvSet('room', { audio: room, sr: mic.sr, when: Date.now() });
  showRoomStatus({ audio: room });
  if (state.take && state.take.sr === mic.sr) {
    state.take.room = room;
    await putTake(state.take);
    worker.postMessage({ type: 'room', room });
    settingsChanged();
  }
  $('measure').textContent = 'Measure again';
  syncButtons();
});

function showRoomStatus(room) {
  $('room-status').textContent = room && room.audio?.length
    ? `Room measured: ${dbfs(room.audio).toFixed(0)} dBFS`
    : 'Not measured: taken from the pauses in your take.';
}

const recordBtn = $('record');
let timerId = 0;
recordBtn.addEventListener('click', async () => {
  if (state.mic?.mode === 'record') { finishRecording(); return; }
  if (state.mic || state.micOpening || state.musicLoading) return;
  stopPlayback();
  const chunks = [];
  try {
    await openMic('record', (b, frame) => {
      if (!chunks.length) state.mic.firstFrame = frame;
      chunks.push(b);
      if (chunks.length * 2048 >= MAX_RECORD_SECONDS * state.mic.sr) finishRecording();
    });
  } catch (err) { micError(err); return; }
  const mic = state.mic;
  mic.chunks = chunks;
  mic.started = Date.now();
  if (state.music) {
    try { startMusicForRecording(mic); } catch (err) { micError(err); return; }
  }
  recordBtn.textContent = '■ Stop';
  recordBtn.classList.add('on');
  timerId = setInterval(() => {
    if (mic.music) { // position in the track
      const pos = Math.max(0, audioContext().currentTime - mic.music.startTime);
      const progress = `${mmss(Math.min(pos, state.music.seconds))} / ${mmss(state.music.seconds)}`;
      $('timer').textContent = progress;
      rows.music.hint.textContent = `Playing… ${progress}`;
      return;
    }
    const s = (Date.now() - mic.started) / 1000;
    $('timer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;
  }, 100);
  status(state.music ? `Recording over ${state.music.name}… tap Stop when you are done.` : 'Recording… tap Stop when you are done.');
  syncButtons();
});

/** Play the track into the headphones from a scheduled graph time, so the take can be
 *  lined up with it afterwards (see finishRecording). */
function startMusicForRecording(mic) {
  const ac = audioContext();
  const m = state.music;
  const source = ac.createBufferSource();
  source.buffer = m.buffer;
  const monitor = ac.createGain();
  monitor.gain.value = rows.music.amount.value / 100;
  source.connect(monitor).connect(ac.destination);
  const startTime = ac.currentTime + 0.15;
  source.start(startTime);
  source.onended = () => { // the track is over: give the singer a moment, then stop
    if (state.mic === mic && mic.mode === 'record') setTimeout(() => { if (state.mic === mic) finishRecording(); }, MUSIC_TAIL_SECONDS * 1000);
  };
  mic.music = { source, monitor, startTime, startFrame: Math.round(startTime * ac.sampleRate), name: m.name };
}

/** Seconds from the start of the music to the first sample of the take: both are known to the
 *  graph frame; the hardware latency (mic in, headphones out) is subtracted to compensate for delayed capture.
 *  What is left is for the Nudge slider. */
function recordedOffset(mic) {
  if (!mic.music || mic.firstFrame == null) return null;
  const ac = audioContext();
  const latency = (ac.outputLatency || 0) + (ac.baseLatency || 0) + (mic.stream.getAudioTracks()[0]?.getSettings?.().latency || 0);
  return (mic.firstFrame - mic.music.startFrame) / mic.sr - latency;
}

async function finishRecording() {
  const mic = state.mic;
  if (!mic || mic.mode !== 'record') return;
  clearInterval(timerId);
  const offset = recordedOffset(mic);
  const musicName = mic.music?.name;
  closeMic();
  showMusic();
  recordBtn.textContent = '● Record';
  recordBtn.classList.remove('on');
  const audio = concat(mic.chunks);
  if (audio.length < mic.sr * 0.5) { status('That take was too short.', true); syncButtons(); return; }
  const roomEntry = await kvGet('room').catch(() => null);
  const now = new Date();
  const take = {
    id: `${now.getTime()}`,
    name: `Take ${now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`,
    created: now.getTime(), sr: mic.sr, audio,
    room: roomEntry && roomEntry.sr === mic.sr ? roomEntry.audio : null,
  };
  if (offset != null) take.music = { name: musicName, offset, nudge: 0 };
  try {
    await putTake(take);
  } catch (err) {
    loadTake(take);
    status(`This take is only in memory. Use Save before leaving. ${err.message}`, true);
    return;
  }
  loadTake(take);
  await refreshTakes();
}

// ---------------------------------------------------------------------------
// files: open a recording, choose a reference
// ---------------------------------------------------------------------------
async function decodeFile(file) {
  const ac = audioContext();
  const buffer = await ac.decodeAudioData(await file.arrayBuffer());
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] += data[i] / buffer.numberOfChannels;
  }
  return { audio: mono, sr: buffer.sampleRate };
}

$('open-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  status(`Opening ${file.name}…`);
  try {
    const { audio, sr } = await decodeFile(file);
    const take = { id: `${Date.now()}`, name: file.name.replace(/\.[^.]+$/, ''), created: Date.now(), sr, audio, room: null };
    await putTake(take);
    loadTake(take);
    refreshTakes();
  } catch (err) {
    status(`Could not open ${file.name}: ${err?.message || 'unsupported format'}`, true);
  }
});

async function chooseReference(file) {
  status(`Opening ${file.name}…`);
  try {
    const { audio, sr } = await decodeFile(file);
    const ref = { name: file.name, audio, sr };
    await kvSet('reference', ref);
    setReference(ref);
  } catch (err) {
    status(`Could not open ${file.name}: ${err?.message || 'unsupported format'}`, true);
  }
}

function setReference(ref) {
  state.reference = ref;
  if (!ref) kvSet('reference', null);
  rows.reference.hint.textContent = ref ? ref.name : 'no file chosen';
  sendReference();
  settingsChanged();
}

function sendReference() {
  if (!state.take) return;
  // decodeAudioData already resamples to the context rate, which every take uses
  const ok = state.reference && state.reference.sr === state.take.sr;
  worker.postMessage({ type: 'reference', reference: ok ? state.reference.audio : null });
}

// ---------------------------------------------------------------------------
// takes
// ---------------------------------------------------------------------------
function loadTake(take) {
  stopPlayback();
  state.take = take;
  state.result = null;
  worker.postMessage({ type: 'load', original: take.audio, sr: take.sr });
  worker.postMessage({ type: 'room', room: take.room });
  sendReference();
  rows.music.nudge.set(take.music?.nudge || 0);
  showMusic();
  showRoomStatus(take.room ? { audio: take.room } : null);
  showTranscript(take);
  localStorage.setItem('purevox.current', take.id);
  status(`Processing ${take.name}…`);
  highlightCurrent();
  settingsChanged();
}

async function refreshTakes() {
  const takes = (await allTakes()).sort((a, b) => b.created - a.created);
  $('takes-count').textContent = takes.length ? `(${takes.length})` : '';
  const list = $('takes');
  list.innerHTML = '';
  for (const t of takes) {
    const li = document.createElement('li');
    li.dataset.id = t.id;
    const name = document.createElement('span');
    name.className = 'take-name';
    name.textContent = `${t.name} · ${(t.length / t.sr).toFixed(1)} s`;
    name.addEventListener('click', async () => loadTake(await getTake(t.id)));
    const save = document.createElement('button');
    save.className = 'flat';
    save.textContent = 'Save';
    save.title = 'Save the untouched original as a WAV file';
    const original = async () => (await getTake(t.id)).audio;
    save.addEventListener('click', () => exportWav(original, t.sr, `${t.name} original.wav`, 'save'));
    const share = document.createElement('button');
    share.className = 'flat';
    share.textContent = 'Share';
    share.title = 'Share the untouched original';
    share.addEventListener('click', () => exportWav(original, t.sr, `${t.name} original.wav`, 'share'));
    const del = document.createElement('button');
    del.className = 'flat';
    del.textContent = '✕';
    del.setAttribute('aria-label', `Delete ${t.name}`);
    del.addEventListener('click', async () => {
      if (!confirm(`Delete “${t.name}”? The original recording will be gone.`)) return;
      await deleteTake(t.id);
      if (state.take?.id === t.id) {
        stopPlayback();
        state.gen++;
        rows.music.nudge.set(0);
        state.take = null; showMusic(); state.result = null; drawGraph(); status('Record a take or open a file to start.');
        transcriptBox.dataset.dirty = ''; showTranscript(null);
      }
      refreshTakes();
      syncButtons();
    });
    li.append(name, save, share, del);
    list.append(li);
  }
  highlightCurrent();
}

function highlightCurrent() {
  for (const li of $('takes').children) li.classList.toggle('current', li.dataset.id === state.take?.id);
}

// ---------------------------------------------------------------------------
// playback
// ---------------------------------------------------------------------------
function layerAudio(key) {
  if (key === 'reference') return state.reference ? [state.reference.audio, state.reference.sr] : null;
  if (key === 'output') return state.result ? [state.result.channels, state.result.sr] : null;
  if (key === 'room') {
    if (state.result?.room?.length) return [state.result.room, state.result.sr];
    return null;
  }
  if (!state.result) return null;
  return [state.result[key], state.result.sr];
}

function playbackBuffer(channels, sr) {
  const buffer = audioContext().createBuffer(channels.length, channels[0].length, sr);
  channels.forEach((c, i) => buffer.copyToChannel(c, i));
  return buffer;
}

/** Start `key` playing from `offset` seconds; false if there is nothing (left) to play. */
function startSource(key, offset = 0) {
  let buffer;
  if (key === 'music') {
    buffer = state.music?.buffer;
  } else {
    const layer = layerAudio(key);
    if (!layer?.[0]?.length) return false;
    const [audio, sr] = layer;
    const channels = Array.isArray(audio) ? audio : [audio];
    if (offset >= channels[0].length / sr) return false;
    buffer = playbackBuffer(channels, sr);
  }
  if (!buffer || offset >= buffer.duration) return false;
  const ac = audioContext();
  setAudioSession('playback');
  const source = ac.createBufferSource();
  source.buffer = buffer;
  source.connect(ac.destination);
  source.onended = () => { if (state.playing?.source === source) stopPlayback(); };
  source.start(0, Math.max(0, offset));
  state.playing = { key, source, startedAt: ac.currentTime - offset };
  return true;
}

function togglePlay(key) {
  const was = state.playing?.key;
  stopPlayback();
  if (was === key || state.mic) return;
  if (!startSource(key)) return;
  const btn = key === 'output' ? $('play') : playButtons[key];
  btn.textContent = '■';
  if (key === 'output') btn.textContent = '■ Stop';
  btn.classList.add('on');
}

/** A new mix arrived while playing: carry on from the same moment in the new audio, so every
 *  slider (gate and reverb too) is heard as it moves, not only after Stop and Play. */
function followNewMix() {
  const p = state.playing;
  if (!p || p.key === 'reference' || p.key === 'music') return; // these don't change with the mix
  const offset = audioContext().currentTime - p.startedAt;
  p.source.onended = null;
  try { p.source.stop(); } catch { /* already ended */ }
  if (!startSource(p.key, offset)) { state.playing = p; stopPlayback(); }
}

function stopPlayback() {
  const p = state.playing;
  if (!p) return;
  state.playing = null;
  try { p.source.stop(); } catch { /* already ended */ }
  const btn = p.key === 'output' ? $('play') : playButtons[p.key];
  btn.textContent = p.key === 'output' ? '▶ Play' : '▶';
  btn.classList.remove('on');
}

$('play').addEventListener('click', () => togglePlay('output'));

// ---------------------------------------------------------------------------
// export: 24-bit WAV, saved as a file or sent through the share sheet (AirDrop, ...)
// ---------------------------------------------------------------------------
let encodeId = 0;
const pendingEncodes = new Map();
function encode(audio, sr) {
  const id = ++encodeId;
  return new Promise((resolve, reject) => {
    pendingEncodes.set(id, { resolve, reject });
    try {
      worker.postMessage({ type: 'encode', id, audio, sr });
    } catch (err) {
      pendingEncodes.delete(id);
      reject(err);
    }
  });
}

function exportWav(getAudio, sr, filename, action) {
  filename = filename.replace(/[\\/:*?"<>|]/g, '-');
  return exportFile(filename, 'audio/wav', action, async () => {
    status('Preparing the WAV…');
    const audio = await getAudio();
    return new File([await encode(audio, sr)], filename, { type: 'audio/wav' });
  }, status);
}

function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return 'Download requested for';
}

// Open the picker inside the click, before reading IndexedDB or encoding a long take.
async function exportFile(filename, type, action, makeFile, report) {
  try {
    let handle;
    if (action === 'save' && window.showSaveFilePicker) {
      try {
        const ext = `.${filename.split('.').pop()}`;
        handle = await window.showSaveFilePicker({ suggestedName: filename, types: [{ accept: { [type]: [ext] } }] });
      } catch (err) {
        if (err.name !== 'SecurityError' && err.name !== 'NotAllowedError') throw err;
      }
    }
    const file = await makeFile();
    if (handle) {
      const writable = await handle.createWritable();
      await writable.write(file);
      await writable.close();
      report(`Saved ${file.name}`);
    } else if ((action === 'share' || navigator.standalone) && navigator.canShare?.({ files: [file] })) {
      // a Home Screen app on iOS cannot download, so Save goes through the sheet, where Save to Files is
      const share = () => navigator.share({ files: [file], title: file.name });
      if (action === 'save') report(`Choose “Save to Files” in the sheet to keep ${file.name}.`);
      try {
        await share();
        report(`${action === 'save' ? 'Saved' : 'Shared'} ${file.name}`);
      } catch (err) {
        if (err.name !== 'NotAllowedError') throw err;
        // Encoding can outlive the click's permission to open a native sheet.
        const button = document.createElement('button');
        button.textContent = `Share ${file.name}`;
        button.onclick = async () => {
          try { await share(); report(`Shared ${file.name}`); }
          catch (error) { report(error.name === 'AbortError' ? 'Share cancelled.' : error.message); }
          button.remove();
        };
        report('Your file is ready.');
        $(report === status ? 'status' : 'transcript-status').after(button);
      }
    } else {
      report(`${downloadFile(file)} ${file.name}`);
    }
  } catch (err) {
    report(err.name === 'AbortError' ? 'Export cancelled.' : `Could not export ${filename}: ${err.message}`, true);
  }
}

for (const action of ['save', 'share']) {
  $(action).addEventListener('click', () => {
    const result = state.result;
    if (!result || result.gen !== state.gen) return;
    const filename = `${state.take.name} ${result.channels.length > 1 ? 'mix' : 'clean'}.wav`;
    exportWav(() => result.channels, result.sr, filename, action);
  });
}

// ---------------------------------------------------------------------------
// transcript: Whisper on the phone (transcribe-worker.js); kept on the take's record
// ---------------------------------------------------------------------------
function transcriptStatus(text, error = false) {
  const el = $('transcript-status');
  el.textContent = text;
  el.classList.toggle('error', error);
}

async function saveTranscript(id, text) {
  await patchTake(id, { transcript: text });
}

// edits are saved shortly after typing stops, and before the take changes or the app hides
function flushTranscript() {
  clearTimeout(transcriptTimer);
  transcriptTimer = null;
  const id = transcriptBox.dataset.takeId;
  if (!id || transcriptBox.dataset.dirty !== '1') return;
  transcriptBox.dataset.dirty = '';
  saveTranscript(id, transcriptBox.value.trim() ? transcriptBox.value : '');
}

function showTranscript(take) {
  // reopening the same take: keep what was just typed (it is being saved)
  const keep = take && take.id === transcriptBox.dataset.takeId && transcriptBox.dataset.dirty === '1';
  flushTranscript();
  if (!keep) transcriptBox.value = take?.transcript ?? '';
  transcriptBox.dataset.takeId = take?.id ?? '';
  if (!transcriber.job) transcriptStatus('');
  syncButtons();
}

transcriptBox.addEventListener('input', () => {
  transcriptBox.dataset.dirty = '1';
  clearTimeout(transcriptTimer);
  transcriptTimer = setTimeout(flushTranscript, 500);
  syncButtons();
});
transcriptBox.addEventListener('change', flushTranscript);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushTranscript(); });

// a picker filled from [value, label] pairs, remembered on this device
function rememberedSelect(id, options, key) {
  const select = $(id);
  select.innerHTML = options.map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
  try { select.value = localStorage.getItem(key) ?? options[0][0]; } catch { /* private mode */ }
  if (select.selectedIndex < 0) select.value = options[0][0];
  select.addEventListener('change', () => {
    try { localStorage.setItem(key, select.value); } catch { /* private mode */ }
  });
}
rememberedSelect('language', LANGUAGES, 'purevox.language');
rememberedSelect('quality', QUALITIES, 'purevox.quality');

function onTranscriber(event) {
  const msg = event.data;
  const job = transcriber.job;
  if (msg.type === 'download') {
    transcriptStatus(`Downloading the speech model… ${msg.loadedMB} / ${msg.totalMB} MB (once only)`);
    return;
  }
  if (!job || msg.id !== job.id) return;
  if (msg.type === 'working') {
    transcriptStatus(`Transcribing ${job.takeName}… this can take a minute.`);
    return;
  }
  if (msg.type === 'progress') {
    if (msg.done < msg.total) transcriptStatus(`Transcribing ${job.takeName}… ${Math.round((100 * msg.done) / msg.total)}%`);
    return;
  }
  transcriber.job = null;
  if (msg.type === 'error') {
    stopTranscriber(); // a fresh worker next time: never reuse a failed download or model
    transcriptStatus(friendlyError(msg.message), true);
  } else {
    saveTranscript(job.takeId, msg.text);
    const here = transcriptBox.dataset.takeId === job.takeId;
    if (here) { transcriptBox.value = msg.text; transcriptBox.dataset.dirty = ''; clearTimeout(transcriptTimer); }
    if (!msg.text) transcriptStatus('No speech found.');
    else transcriptStatus(here ? '' : `Transcribed ${job.takeName}.`);
  }
  syncButtons();
}

function stopTranscriber() {
  transcriber.worker?.terminate(); // frees its memory (the model) at once
  transcriber.worker = null;
}

$('transcribe').addEventListener('click', () => {
  const take = state.take;
  if (!take || transcriber.job) return;
  if (!transcriber.worker) {
    transcriber.worker = new Worker(new URL('./transcribe-worker.js', import.meta.url), { type: 'module' });
    transcriber.worker.onmessage = onTranscriber;
    transcriber.worker.onerror = (e) => {
      e.preventDefault?.();
      stopTranscriber();
      if (transcriber.job) onTranscriber({ data: { type: 'error', id: transcriber.job.id, message: e.message || 'the speech engine stopped' } });
    };
  }
  transcriber.job = { id: `${Date.now()}`, takeId: take.id, takeName: take.name };
  const audio = take.audio.slice(); // the worker resamples it to 16 kHz
  transcriber.worker.postMessage(
    { type: 'transcribe', id: transcriber.job.id, audio, sr: take.sr, language: $('language').value, quality: $('quality').value },
    [audio.buffer],
  );
  transcriptStatus('Getting ready…');
  syncButtons();
});

$('copy-transcript').addEventListener('click', async () => {
  const text = transcriptBox.value;
  try {
    await navigator.clipboard.writeText(text);
    transcriptStatus('Copied.');
  } catch {
    transcriptBox.focus();
    transcriptBox.select();
    transcriptStatus(document.execCommand?.('copy') ? 'Copied.' : 'Select the text and copy it.');
  }
});

for (const action of ['save', 'share']) {
  $(`${action}-transcript`).addEventListener('click', () => {
    const name = transcriptFilename(state.take?.name ?? 'Pure Vox');
    const file = new File([transcriptBox.value], name, { type: 'text/plain' });
    exportFile(name, file.type, action, () => file, transcriptStatus);
  });
}

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------
function status(text, error = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', error);
}

function syncButtons() {
  const micBusy = state.micOpening || !!state.mic;
  $('measure').disabled = micBusy;
  recordBtn.disabled = state.musicLoading || state.micOpening || (micBusy && state.mic?.mode !== 'record');
  $('save').disabled = $('share').disabled = !state.result || state.result.gen !== state.gen || micBusy;
  const musicLocked = micBusy || state.musicLoading;
  rows.musicFile.disabled = musicLocked;
  rows.musicClear.disabled = !state.music || musicLocked;
  rows.music.amount.input.disabled = !state.music || musicLocked;
  rows.music.nudge.input.disabled = !state.take || !state.music || musicLocked;
  playButtons.music.disabled = !state.music || musicLocked;
  $('play').disabled = !state.result || micBusy;
  $('transcribe').disabled = !state.take || !!transcriber.job;
  const noText = !transcriptBox.value.trim();
  $('copy-transcript').disabled = noText;
  $('share-transcript').disabled = $('save-transcript').disabled = noText;
  const hasRef = !!state.reference;
  rows.reference.amount.input.disabled = !hasRef;
  rows.reference.range.setEnabled(hasRef);
  rows.referenceClear.disabled = !hasRef;
  playButtons.reference.disabled = !hasRef || micBusy;
  for (const k of ['room', 'original', 'cleaned']) playButtons[k].disabled = !state.result || micBusy;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && state.mic?.mode === 'measure') return; // let the measurement end
  if (document.hidden) stopPlayback();
});

// ---- updates ----------------------------------------------------------------
// A Home Screen app usually resumes instead of reloading, so it checks for a new version
// when it comes back to the screen and offers it (never reloads by itself mid-take);
// the button checks and reloads now. Takes and the speech model are kept.
const sw = navigator.serviceWorker;
const updateBtn = $('update');
const hadController = !!sw?.controller;
let updateReady = false;

async function showVersion() {
  try {
    const v = (await caches.keys()).filter((k) => k.startsWith('purevox-')).sort().at(-1);
    $('version').textContent = v ? `Version ${v.replace('purevox-', '')}` : '';
  } catch { /* no cache storage */ }
}

function offerUpdate() {
  updateReady = true;
  updateBtn.textContent = 'Update ready: tap to reload';
  updateBtn.classList.add('primary');
  updateBtn.classList.remove('flat');
}

async function checkForUpdate() {
  try {
    const reg = await sw?.getRegistration();
    await reg?.update();
    if (reg?.installing || reg?.waiting) offerUpdate();
  } catch { /* offline: try again next time */ }
}

async function updateNow() {
  if (state.mic) { status('Stop recording before updating.', true); return; }
  updateBtn.disabled = true;
  updateBtn.textContent = 'Checking…';
  try {
    if (!(await fetch(`version-check?${Date.now()}`, { cache: 'no-store' }).then((r) => r.status < 500))) throw new Error();
  } catch {
    updateBtn.disabled = false;
    updateBtn.textContent = 'Check for updates';
    status("You're offline: connect to the internet to update.", true);
    return;
  }
  flushTranscript();
  if (!updateReady) {
    // wait (briefly) for a new version to take over before reloading
    const tookOver = new Promise((resolve) => {
      sw?.addEventListener('controllerchange', resolve, { once: true });
      setTimeout(resolve, 5000);
    });
    try {
      const reg = await sw?.getRegistration();
      await reg?.update();
      if (reg?.installing || reg?.waiting) await tookOver;
    } catch { /* reload anyway: the page itself is fetched fresh */ }
  }
  location.reload();
}

updateBtn.addEventListener('click', updateNow);
if (sw) {
  sw.register('sw.js').catch(() => {});
  // a new version activated (it takes over at once): offer it; the very first install doesn't count
  sw.addEventListener('controllerchange', () => { if (hadController) offerUpdate(); showVersion(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
}
showVersion();

// ---- start ------------------------------------------------------------------
restoreControls();
const savedRoom = await kvGet('room');
if (savedRoom) { showRoomStatus(savedRoom); $('measure').textContent = 'Measure again'; }
const savedRef = await kvGet('reference');
if (savedRef) { state.reference = savedRef; rows.reference.hint.textContent = savedRef.name; }
try {
  const stored = await kvGet('music');
  if (stored?.blob) setMusic(await decodeMusic(stored.blob, stored.name));
} catch (err) {
  status(`Could not reopen the backing track: ${err.message}`, true);
} finally {
  state.musicLoading = false;
  showMusic();
}
await refreshTakes();
const currentId = localStorage.getItem('purevox.current');
const current = currentId && await getTake(currentId);
if (current) loadTake(current);
syncButtons();
drawGraph();
