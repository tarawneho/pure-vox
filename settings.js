// The Polish sliders -> the settings Mixer.render reads. Pure, so it is tested in Node
// (test/settings.mjs); app.js spreads it into mixSettings() for every slider in `fx`.

/** Hum slider steps: off, 50 Hz, 60 Hz, or found in the take. */
export const HUM_STEPS = [0, 50, 60, 'auto'];
export const HUM_LABELS = ['off', '50 Hz', '60 Hz', 'auto'];
/** Slider positions that mean off for the two tools whose real range does not start at 0. */
export const LOW_CUT_OFF = 30;   // the slider runs 30-200 Hz in steps of 10; 30 = off, else 40-200
export const LOUDNESS_OFF = -31; // the slider runs -31 to -12 dB; -31 = off, else -30 to -12

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
/** Tune's Key slider, 0-24: chromatic, then C major…B major, then C minor…B minor. The slider's
 *  label reads the same table. Every name is one tune.js accepts (test/settings.mjs checks). */
export const TUNE_KEYS = Object.freeze(['chromatic', ...NOTES.map((n) => `${n} major`), ...NOTES.map((n) => `${n} minor`)]);

/** `v`: raw slider numbers keyed by the `fx` slider keys. */
export function fxSettings(v) {
  return {
    gateThresholdDb: v.gateThreshold,
    gateReductionDb: v.gateReduction,
    reverbAmount: v.reverbAmount / 100,
    reverbSeconds: v.reverbSize / 10,
    lowCutHz: v.lowCut >= 40 ? Math.min(v.lowCut, 200) : 0,
    humHz: HUM_STEPS[v.hum] ?? 0,
    deEssAmount: v.deEss / 100,
    levelAmount: v.leveller / 100,
    loudnessTargetDb: v.loudness >= -30 && v.loudness <= -12 ? v.loudness : 0,
    roomFollow: v.roomFollow === 1,
    tuneAmount: v.tuneAmount / 100,
    tuneSpeed: v.tuneSpeed / 100,
    tuneKey: TUNE_KEYS[v.tuneKey] ?? 'chromatic',
  };
}
