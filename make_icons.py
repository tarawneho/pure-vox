"""Draw the home-screen icons (full-bleed; iOS rounds the corners). Usage: python mobile/make_icons.py"""
import os
from pathlib import Path

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
from PySide6.QtCore import QRectF, Qt
from PySide6.QtGui import QColor, QGuiApplication, QImage, QLinearGradient, QPainter

app = QGuiApplication([])
out = Path(__file__).resolve().parent / "icons"
for size in (180, 192, 512):
    image = QImage(size, size, QImage.Format_RGB32)
    p = QPainter(image)
    p.setRenderHint(QPainter.Antialiasing)
    bg = QLinearGradient(0, 0, 0, size)
    bg.setColorAt(0.0, QColor("#2a2a33"))
    bg.setColorAt(1.0, QColor("#121216"))
    p.fillRect(0, 0, size, size, bg)
    heights = [0.18, 0.34, 0.58, 0.86, 0.50, 0.70, 0.40, 0.24, 0.14]
    s = size / 824.0  # same drawing as scripts/make_icon.py, without the margin
    bar, gap = 44.0 * s, 30.0 * s
    left = (size - (len(heights) * bar + (len(heights) - 1) * gap)) / 2
    p.setPen(Qt.NoPen)
    for i, h in enumerate(heights):
        height = h * 520 * s
        p.setBrush(QColor("#ececf1") if i < 5 else QColor("#ff453a"))
        p.drawRoundedRect(QRectF(left + i * (bar + gap), (size - height) / 2, bar, height), bar / 2, bar / 2)
    p.end()
    image.save(str(out / f"icon-{size}.png"))
print("icons written to", out)
