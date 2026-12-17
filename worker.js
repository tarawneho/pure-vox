// Rendering runs here so the sliders stay smooth while a take is processed.
import { Mixer, encodeWav24, peakDbfs, speechLevel } from './dsp.js';
import { portrait } from './analysis.js';

let mixer = null;
let music = null; // [left, right|null]: kept across takes, every new Mixer gets it
// The Original and Original − Room layers of the latest render, for the listen buttons:
// {gen, original, cleaned}. Replaced by the next render and gone when another take is loaded,
// so a layer can only ever be the one that belongs to the mix it is asked for.
let held = null;

/** True for an array the mixer keeps (the take, the cleaned take, the tuned take, the room): never transfer one. */
const mine = (a) => a === mixer.original || a === mixer.cache?.audio || a === mixer.tuneCache?.audio || a === mixer.room || a === mixer.profile;

self.onmessage = (event) => {
  const msg = event.data;
  try {
    if (msg.type === 'load') {
      held = null;
      mixer = new Mixer(msg.original, msg.sr, { adopt: true }); // msg.original is this worker's own clone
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
      held = null; // the last render's layers go before the next ones are made, not after
      const r = mixer.render(msg.settings, {
        onProgress: (p) => self.postMessage({ type: 'progress', gen: msg.gen, progress: p }),
      });
      // Only the result goes back: the Original and Original − Room layers stay here and are
      // sent when they are listened to ('layer' below), so a long take is not copied twice on
      // every render. Nothing the mixer still needs is transferred: its own arrays are copied.
      held = { gen: msg.gen, original: r.original, cleaned: r.cleaned };
      const channels = r.channels.map((c) => (mine(c) ? c.slice() : c));
      const room = mixer.roomProfile.slice();
      const transfer = [...new Set([room, ...channels].map((a) => a.buffer))];
      self.postMessage(
        { type: 'rendered', gen: msg.gen, channels, room, sr: r.sr,
          limited: r.limited, spectra: r.spectra, peak: Math.max(...channels.map((ch) => peakDbfs(ch))),
          estimatedRoom: !mixer.room },
        transfer,
      );
    } else if (msg.type === 'layer') {
      // answered only for the render whose layers are held: never with another mix's audio
      if (!held || held.gen !== msg.gen) throw new Error('that mix has been replaced');
      if (msg.key !== 'original' && msg.key !== 'cleaned') throw new Error(`no such layer: ${msg.key}`);
      const audio = held[msg.key].slice(); // a copy: the held one may be the take itself, and may be asked for again
      self.postMessage({ type: 'layer', id: msg.id, key: msg.key, gen: held.gen, audio }, [audio.buffer]);
    } else if (msg.type === 'analyze') {
      // the voice portrait of the mix that is held: its Original − Room layer as the render
      // made it, so nothing is rendered again, and never another mix's audio
      if (!mixer) throw new Error('no take is loaded');
      if (!held || held.gen !== msg.gen) throw new Error('that mix has been replaced');
      const result = portrait(held.cleaned, mixer.sr);
      // hum is measured in the take as it was recorded (the mixer looks once and keeps it),
      // whatever humHz is set to: {hz: 0 | 50 | 60, db, harmonics}
      const { hz, db, harmonics } = mixer.hum;
      self.postMessage(
        { type: 'analyzed', id: msg.id, gen: held.gen, portrait: result,
          hum: { hz, db, harmonics: [...harmonics] }, speechDb: speechLevel(held.cleaned, mixer.sr) },
        [result.pitch.f0.buffer, result.spectrogram.data.buffer],
      );
    } else if (msg.type === 'encode') {
      const wav = encodeWav24(msg.audio, msg.sr);
      self.postMessage({ type: 'encoded', id: msg.id, wav }, [wav]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', gen: msg.gen, id: msg.id, message: String(err && err.message || err) });
  }
};
