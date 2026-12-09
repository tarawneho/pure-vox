// Rendering runs here so the sliders stay smooth while a take is processed.
import { Mixer, encodeWav24, peakDbfs } from './dsp.js';

let mixer = null;

self.onmessage = (event) => {
  const msg = event.data;
  try {
    if (msg.type === 'load') {
      mixer = new Mixer(msg.original, msg.sr);
    } else if (msg.type === 'room') {
      mixer?.setRoom(msg.room);
    } else if (msg.type === 'reference') {
      mixer?.setReference(msg.reference);
    } else if (msg.type === 'render') {
      if (!mixer) return;
      const r = mixer.render(msg.settings, {
        onProgress: (p) => self.postMessage({ type: 'progress', gen: msg.gen, progress: p }),
      });
      // copies: the mixer keeps its own arrays for the next render
      const original = r.original.slice();
      const cleaned = r.cleaned.slice();
      const output = r.output === mixer.original ? r.output.slice() : r.output;
      const room = mixer.roomProfile.slice();
      self.postMessage(
        { type: 'rendered', gen: msg.gen, original, cleaned, output, room, sr: r.sr,
          limited: r.limited, spectra: r.spectra, peak: peakDbfs(output),
          estimatedRoom: !mixer.room },
        [original.buffer, cleaned.buffer, output.buffer, room.buffer],
      );
    } else if (msg.type === 'encode') {
      const wav = encodeWav24(msg.audio, msg.sr);
      self.postMessage({ type: 'encoded', id: msg.id, wav }, [wav]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', gen: msg.gen, message: String(err && err.message || err) });
  }
};
