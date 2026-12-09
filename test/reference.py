"""Reference outputs from the desktop engine, for mobile/test/parity.mjs.

Usage: python mobile/test/reference.py OUT_DIR
Writes float32 .raw files and a manifest.json; the JS port must reproduce them.
"""
import json
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage  # noqa: F401  (imported by effects)

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from voice_comp import compensate, effects, mixer, noise  # noqa: E402

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
sr = 48_000
rng = np.random.default_rng(7)
t = np.arange(int(sr * 3.0)) / sr
# "voice": harmonics with syllable-like bursts; "room": steady hiss + hum
envelope = (np.sin(2 * np.pi * 2.5 * t) > 0.2).astype(float)
voice = sum(0.12 / k * np.sin(2 * np.pi * 180 * k * t) for k in range(1, 12)) * envelope
room = 0.01 * rng.standard_normal(t.size) + 0.004 * np.sin(2 * np.pi * 60 * t)
take = (voice + room).astype(np.float32)
room_only = (0.01 * rng.standard_normal(sr * 2)
             + 0.004 * np.sin(2 * np.pi * 60 * np.arange(sr * 2) / sr)).astype(np.float32)
reference = (sum(0.1 / k**0.5 * np.sin(2 * np.pi * 200 * k * t) for k in range(1, 30))
             * envelope).astype(np.float32)

cases = {}


def save(name, audio):
    audio = np.asarray(audio, dtype=np.float32)
    audio.tofile(out / f"{name}.raw")
    cases[name] = int(audio.size)


save("take", take)
save("room", room_only)
save("reference", reference)
save("denoise", noise.denoise(take, room_only, sr, 0.85))
save("denoise_estimated", noise.denoise(take, None, sr, 0.6))
save("band_lowpass", mixer.band_filter(take, sr, (20.0, 3000.0)))
save("band_highpass", mixer.band_filter(take, sr, (500.0, 20000.0)))
save("band_pass", mixer.band_filter(take, sr, (300.0, 4000.0)))
save("gate", effects.gate(take, sr, -30.0, 24.0))
save("reverb", effects.reverb(room_only, sr, 0.5, 1.2))
m = mixer.Mixer(take, sr)
m.set_room(room_only, sr)
m.set_reference(reference, sr)
save("tone", m._apply_reference(take, 0.7, (100.0, 8000.0)))
settings = mixer.MixSettings(room_amount=0.85, room_band=(80.0, 12000.0), original_level=0.2,
                             cleaned_level=0.9, cleaned_band=(60.0, 20000.0),
                             reference_amount=0.5, gate_threshold_db=-40.0,
                             gate_reduction_db=12.0, output_gain_db=3.0)
result = m.render(settings)
save("render_output", result.output)
f, lvl = mixer.smooth_spectrum(take, sr)
save("spectrum_take", lvl)
(out / "manifest.json").write_text(json.dumps({"sr": sr, "cases": cases}))
print("ok", out)
