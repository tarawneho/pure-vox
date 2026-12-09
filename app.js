// Pure Vox on the phone: the layer mixer from the desktop window (voice_comp/gui.py).
// Nothing is processed automatically and nothing is added to the voice; with the
// defaults the result is the original minus the room noise at the original level.
import { DEFAULT_SETTINGS, MIN_HZ, MAX_HZ, dbfs } from './dsp.js';
import { LANGUAGES, QUALITIES, transcriptFilename, friendlyError } from './transcript.js';

const $ = (id) => document.getElementById(id);
const CALIBRATION_SECONDS = 12;
const MAX_RECORD_SECONDS = 600;
const COLORS = { room: '#8e8e99', original: '#64d2ff', cleaned: '#30d158', reference: '#ff9f0a', output: '#ffffff', polish: '#bf5af2' };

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
  await idb('takes', 'readwrite', (s) => s.put({ ...meta, length: audio.length }));
  await idb('audio', 'readwrite', (s) => s.put({ audio, room }, take.id));
}
async function getTake(id) {
  const meta = await idb('takes', 'readonly', (s) => s.get(id));
  const data = meta && await idb('audio', 'readonly', (s) => s.get(id));
  return meta && data ? { ...meta, audio: data.audio, room: data.room } : null;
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
  result: null,      // last render
  playing: null,     // {key, source}
  busy: false, dirty: false, gen: 0,
  mic: null,         // {stream, source, node, mode, chunks, started}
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

function slider({ min, max, value, color, format, onInput }) {
  const input = document.createElement('input');
  input.type = 'range'; input.min = min; input.max = max; input.step = 1; input.value = value;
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
];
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
  if (layer.key === 'reference') {
    const clear = document.createElement('button');
    clear.className = 'flat';
    clear.textContent = '✕';
    clear.setAttribute('aria-label', 'Remove the reference');
    clear.addEventListener('click', () => setReference(null));
    const choose = document.createElement('label');
    choose.className = 'button flat';
    choose.textContent = 'Choose…';
    const file = document.createElement('input');
    file.type = 'file'; file.accept = 'audio/*,.wav,.m4a,.mp3,.aac'; file.hidden = true;
    file.addEventListener('change', () => { if (file.files[0]) chooseReference(file.files[0]); file.value = ''; });
    choose.append(file);
    head.append(clear, choose);
    rows.referenceClear = clear;
  }
  head.append(listen);
  const amount = slider({ min: 0, max: 100, value: layer.def, color: COLORS[layer.key] === '#ffffff' ? undefined : COLORS[layer.key],
    format: (v) => `${v}%`, onInput: settingsChanged });
  const rangeLabel = document.createElement('span');
  rangeLabel.className = 'value';
  const range = rangeSlider(COLORS[layer.key], (b) => { rangeLabel.textContent = bandText(b); settingsChanged(); });
  rangeLabel.textContent = 'full';
  box.append(head, ctlRow(layer.caption, amount.input, amount.label), ctlRow('Range', range.el, rangeLabel));
  $('layers').append(box);
  rows[layer.key] = {
    amount, range, rangeLabel, def: layer.def, hint: head.querySelector('.layer-hint'),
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
    gateThresholdDb: fx.gateThreshold.value, gateReductionDb: fx.gateReduction.value,
    reverbAmount: fx.reverbAmount.value / 100, reverbSeconds: fx.reverbSize.value / 10,
  };
}

function saveControls() {
  const saved = { gain: Number(gain.value), rows: {}, fx: {} };
  for (const l of LAYERS) saved.rows[l.key] = { amount: rows[l.key].amount.value, band: rows[l.key].range.band };
  for (const k of Object.keys(fx)) saved.fx[k] = fx[k].value;
  localStorage.setItem('purevox.controls', JSON.stringify(saved));
}

function restoreControls() {
  try {
    const saved = JSON.parse(localStorage.getItem('purevox.controls') || 'null');
    if (!saved) return;
    for (const l of LAYERS) {
      const r = saved.rows?.[l.key];
      if (r) { rows[l.key].amount.set(r.amount); rows[l.key].setBand(r.band); }
    }
    for (const k of Object.keys(fx)) if (saved.fx?.[k] != null) fx[k].set(saved.fx[k]);
    gain.value = saved.gain ?? 0;
    gain.dispatchEvent(new Event('input'));
  } catch { /* ignore a damaged entry */ }
}

$('reset').addEventListener('click', () => {
  for (const l of LAYERS) { rows[l.key].amount.set(rows[l.key].def); rows[l.key].setBand([MIN_HZ, MAX_HZ]); }
  for (const k of Object.keys(fx)) fx[k].set(fx[k].def);
  gain.value = 0;
  gain.dispatchEvent(new Event('input'));
});

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------
let renderTimer = 0;
function settingsChanged() {
  saveControls();
  syncButtons();
  if (!state.take) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(startRender, 120);
}

function startRender() {
  if (!state.take) return;
  if (state.busy) { state.dirty = true; return; }
  state.busy = true;
  state.gen += 1;
  worker.postMessage({ type: 'render', gen: state.gen, settings: mixSettings() });
}

worker.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'progress') {
    if (msg.progress < 1) status(`Removing the room… ${Math.round(msg.progress * 100)}%`);
  } else if (msg.type === 'rendered') {
    state.busy = false;
    if (msg.gen === state.gen) renderDone(msg);
    if (state.dirty) { state.dirty = false; startRender(); }
  } else if (msg.type === 'error') {
    state.busy = false;
    status(`Could not render: ${msg.message}`, true);
    if (state.dirty) { state.dirty = false; startRender(); }
  } else if (msg.type === 'encoded') {
    pendingEncode?.(msg.wav);
  }
};

function renderDone(result) {
  state.result = result;
  followNewMix();
  drawGraph();
  const seconds = result.output.length / result.sr;
  const parts = [`${state.take.name} · ${seconds.toFixed(1)} s · peak ${result.peak.toFixed(1)} dBFS`];
  if (result.estimatedRoom && rows.room.amount.value > 0) parts.push('room estimated from pauses');
  if (result.limited) parts.push('too loud: peaks are being limited, lower the volume or a level');
  if (!result.output.some((v) => v !== 0)) parts.push('silent: raise Original or Original − Room');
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
  const order = ['room', 'reference', 'original', 'cleaned', 'output'];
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
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  });
  if (!openMic.loaded) { await ac.audioWorklet.addModule('recorder-worklet.js'); openMic.loaded = true; }
  const source = ac.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ac, 'purevox-recorder');
  const mute = ac.createGain();
  mute.gain.value = 0;
  node.port.onmessage = (e) => { showLevel(e.data); onBlock(e.data); };
  source.connect(node).connect(mute).connect(ac.destination); // keeps the worklet running
  state.mic = { stream, source, node, mute, mode, sr: ac.sampleRate };
  return state.mic;
}

function closeMic() {
  const mic = state.mic;
  if (!mic) return;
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
  if (state.mic) return;
  stopPlayback();
  const chunks = [];
  let mic;
  try {
    mic = await openMic('measure', (b) => chunks.push(b.slice()));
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
  if (state.mic) return;
  stopPlayback();
  const chunks = [];
  try {
    await openMic('record', (b) => {
      chunks.push(b.slice());
      if (chunks.length * 2048 >= MAX_RECORD_SECONDS * state.mic.sr) finishRecording();
    });
  } catch (err) { micError(err); return; }
  state.mic.chunks = chunks;
  state.mic.started = Date.now();
  recordBtn.textContent = '■ Stop';
  recordBtn.classList.add('on');
  timerId = setInterval(() => {
    const s = (Date.now() - state.mic.started) / 1000;
    $('timer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;
  }, 100);
  status('Recording… tap Stop when you are done.');
  syncButtons();
});

async function finishRecording() {
  const mic = state.mic;
  if (!mic || mic.mode !== 'record') return;
  clearInterval(timerId);
  closeMic();
  recordBtn.textContent = '● Record';
  recordBtn.classList.remove('on');
  const audio = concat(mic.chunks);
  if (audio.length < mic.sr * 0.5) { status('That take was too short.', true); syncButtons(); return; }
  const roomEntry = await kvGet('room');
  const now = new Date();
  const take = {
    id: `${now.getTime()}`,
    name: `Take ${now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`,
    created: now.getTime(), sr: mic.sr, audio,
    room: roomEntry && roomEntry.sr === mic.sr ? roomEntry.audio : null,
  };
  await putTake(take);
  loadTake(take);
  refreshTakes();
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
    const share = document.createElement('button');
    share.className = 'flat';
    share.textContent = 'Save';
    share.title = 'Save the untouched original';
    share.addEventListener('click', async () => {
      const full = await getTake(t.id);
      shareWav(full.audio, full.sr, `${full.name} original.wav`);
    });
    const del = document.createElement('button');
    del.className = 'flat';
    del.textContent = '✕';
    del.setAttribute('aria-label', `Delete ${t.name}`);
    del.addEventListener('click', async () => {
      if (!confirm(`Delete “${t.name}”? The original recording will be gone.`)) return;
      await deleteTake(t.id);
      if (state.take?.id === t.id) {
        state.take = null; state.result = null; drawGraph(); status('Record a take or open a file to start.');
        transcriptBox.dataset.dirty = ''; showTranscript(null);
      }
      refreshTakes();
      syncButtons();
    });
    li.append(name, share, del);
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
  if (key === 'room') {
    if (state.result?.room?.length) return [state.result.room, state.result.sr];
    return null;
  }
  if (!state.result) return null;
  return [state.result[key], state.result.sr];
}

/** Start `key` playing from `offset` seconds; false if there is nothing (left) to play. */
function startSource(key, offset = 0) {
  const layer = layerAudio(key);
  if (!layer || !layer[0].length) return false;
  const [audio, sr] = layer;
  if (offset >= audio.length / sr) return false;
  const ac = audioContext();
  setAudioSession('playback');
  const buffer = ac.createBuffer(1, audio.length, sr);
  buffer.copyToChannel(audio, 0);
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
  if (!p || p.key === 'reference') return; // the reference doesn't change with the mix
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
// export: 24-bit WAV through the share sheet (Save to Files, AirDrop, ...)
// ---------------------------------------------------------------------------
let pendingEncode = null;
function encode(audio, sr) {
  return new Promise((resolve) => {
    pendingEncode = (wav) => { pendingEncode = null; resolve(wav); };
    worker.postMessage({ type: 'encode', id: Date.now(), audio, sr });
  });
}

async function shareWav(audio, sr, filename) {
  status('Preparing the WAV…');
  const wav = await encode(audio, sr);
  const file = new File([wav], filename.replace(/[\\/:*?"<>|]/g, '-'), { type: 'audio/wav' });
  const how = await shareFile(file);
  status(how ? `${how} ${file.name} · 24-bit ${sr} Hz` : 'Export cancelled.');
}

/** Share sheet when the phone offers it, else a download. Returns 'Shared', 'Saved' or null (cancelled). */
async function shareFile(file) {
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: file.name });
      return 'Shared';
    }
  } catch (err) {
    if (err?.name === 'AbortError') return null;
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return 'Saved';
}

$('export').addEventListener('click', () => {
  if (!state.result || state.busy) return;
  shareWav(state.result.output.slice(), state.result.sr, `${state.take.name} clean.wav`);
});

// ---------------------------------------------------------------------------
// transcript: Whisper on the phone (transcribe-worker.js); kept on the take's record
// ---------------------------------------------------------------------------
function transcriptStatus(text, error = false) {
  const el = $('transcript-status');
  el.textContent = text;
  el.classList.toggle('error', error);
}

async function saveTranscript(id, text) {
  const meta = await idb('takes', 'readonly', (s) => s.get(id));
  if (!meta) return; // deleted meanwhile
  if (text) meta.transcript = text; else delete meta.transcript;
  await idb('takes', 'readwrite', (s) => s.put(meta));
  // the loaded take is written back whole by other code (room measurement), so keep it in step
  if (state.take?.id === id) {
    if (text) state.take.transcript = text; else delete state.take.transcript;
  }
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

$('save-transcript').addEventListener('click', async () => {
  const name = state.take?.name ?? 'Pure Vox';
  const file = new File([transcriptBox.value], transcriptFilename(name), { type: 'text/plain' });
  const how = await shareFile(file);
  transcriptStatus(how ? `${how} ${file.name}` : 'Save cancelled.');
});

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------
function status(text, error = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', error);
}

function syncButtons() {
  const micBusy = !!state.mic;
  $('measure').disabled = micBusy;
  recordBtn.disabled = micBusy && state.mic.mode !== 'record';
  $('export').disabled = !state.result || micBusy;
  $('play').disabled = !state.result || micBusy;
  $('transcribe').disabled = !state.take || !!transcriber.job;
  const noText = !transcriptBox.value.trim();
  $('copy-transcript').disabled = noText;
  $('save-transcript').disabled = noText;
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
await refreshTakes();
const currentId = localStorage.getItem('purevox.current');
const current = currentId && await getTake(currentId);
if (current) loadTake(current);
syncButtons();
drawGraph();
