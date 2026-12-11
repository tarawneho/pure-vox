// Rendering runs here so the sliders stay smooth while a take is processed.
import { Mixer, encodeWav24, peakDbfs } from './dsp.js';

let mixer = null;
let music = null; // [left, right|null]: kept across takes, every new Mixer gets it

self.onmessage = (event) => {
  const msg = event.data;
  try {
    if (msg.type === 'load') {
      mixer = new Mixer(msg.original, msg.sr);
      mixer.setMusic(music);
    } else if (msg.type === 'room') {
      mixer?.setRoom(msg.room);
    } else if (msg.type === 'reference') {
      mixer?.setReference(msg.reference);
    } else if (msg.type === 'music') {
      music = msg.music;
      mixer?.setMusic(music);
    } else if (msg.type === 'render') {
      if (!mixer) return;
      const r = mixer.render(msg.settings, {
        onProgress: (p) => self.postMessage({ type: 'progress', gen: msg.gen, progress: p }),
      });
      // copies: the mixer keeps its own arrays for the next render
      const original = r.original.slice();
      const cleaned = r.cleaned.slice();
      const channels = r.channels.map((c) => (c === mixer.original ? c.slice() : c));
      const room = mixer.roomProfile.slice();
      const transfer = [...new Set([original, cleaned, room, ...channels].map((a) => a.buffer))];
      self.postMessage(
        { type: 'rendered', gen: msg.gen, original, cleaned, channels, room, sr: r.sr,
          limited: r.limited, spectra: r.spectra, peak: Math.max(...channels.map((ch) => peakDbfs(ch))),
          estimatedRoom: !mixer.room },
        transfer,
      );
    } else if (msg.type === 'encode') {
      const wav = encodeWav24(msg.audio, msg.sr);
      self.postMessage({ type: 'encoded', id: msg.id, wav }, [wav]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', gen: msg.gen, id: msg.id, message: String(err && err.message || err) });
  }
};
