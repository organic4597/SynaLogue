#!/usr/bin/env python3
"""Regenerate the desktop icons from web/public/favicon.svg (needs rsvg-convert)."""
import pathlib
import struct
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "desktop/apps/synalogue-desktop/assets"


def png(size):
    return subprocess.check_output(
        ["rsvg-convert", "-w", str(size), "-h", str(size), str(ROOT / "web/public/favicon.svg")]
    )


images = [(size, png(size)) for size in (16, 20, 24, 32, 40, 48, 64, 128, 256)]
offset = 6 + 16 * len(images)
entries = b""
for size, data in images:
    entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(data), offset)
    offset += len(data)
ico = struct.pack("<HHH", 0, 1, len(images)) + entries + b"".join(d for _, d in images)
(OUT / "synalogue.ico").write_bytes(ico)
(OUT / "synalogue-256.png").write_bytes(images[-1][1])
