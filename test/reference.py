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
from voice_comp import analysis, compensate, config, effects, mixer, noise  # noqa: E402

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
# ---- the voice portrait: what analysis.py measures, for analysis.js to agree with -------------
def sung(rate_hz, seconds, notes, vibrato_hz, depth_cents, tilt):
    """Notes of 1.5 s with half a second between them, vibrato growing in over each."""
    t = np.arange(int(rate_hz * seconds)) / rate_hz
    u = t % 2.0
    f0 = np.asarray(notes, dtype=float)[np.minimum((t // 2.0).astype(int), len(notes) - 1)]
    f = f0 * 2.0 ** (depth_cents * np.sin(2 * np.pi * vibrato_hz * t) * np.minimum(1.0, u / 0.4) / 1200.0)
    phase = 2 * np.pi * np.cumsum(f) / rate_hz
    env = np.where(u < 1.5, np.minimum(1.0, np.minimum(u / 0.03, (1.5 - u) / 0.03)), 0.0)
    level = 10.0 ** (-6.0 * ((t // 2.0) % 2) / 20.0)  # every second note 6 dB down
    voice = sum(0.15 / h**tilt * np.sin(h * phase + 2.1 * h * h) for h in range(1, 40))
    return (voice * env * level + 0.002 * rng.standard_normal(t.size)).astype(np.float32)


portraits = []
for name, rate_hz, audio in (
    ("portrait_sung", sr, sung(sr, 8.0, (220.0, 261.63, 329.63, 293.66), 5.6, 45.0, 1.3)),
    ("portrait_straight", sr, sung(sr, 6.0, (146.83, 164.81, 196.0), 0.0, 0.0, 0.8)),
    ("portrait_44k", 44_100, sung(44_100, 6.0, (392.0, 440.0, 523.25), 6.4, 70.0, 1.8)),
    ("portrait_take", sr, take),  # the bursts of the take above, in its room noise
):
    save(name, audio)
    found = analysis.portrait(audio, rate_hz)
    portraits.append({
        "name": name, "sr": rate_hz,
        "median_hz": found["pitch"]["median_hz"], "low_hz": found["pitch"]["low_hz"],
        "high_hz": found["pitch"]["high_hz"], "voiced_share": found["pitch"]["voiced_share"],
        "note": found["pitch"]["note"]["name"] if found["pitch"]["note"] else None,
        "vibrato": found["vibrato"], "bands": found["tone"]["bands"], "dynamics": found["dynamics"],
        "verdicts": [v["key"] for v in found["verdicts"]],
    })

(out / "manifest.json").write_text(json.dumps({
    "sr": sr, "cases": cases,
    "portrait": {"constants": config.portrait_constants(), "cases": portraits},
}))
print("ok", out)
