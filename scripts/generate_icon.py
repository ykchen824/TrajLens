#!/usr/bin/env python3
"""Generate a 256x256 PNG-in-ICO application icon for TrajLens using Python stdlib only."""

from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path


def _png_chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def _encode_png(width: int, height: int, rgba: bytearray) -> bytes:
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type 0 (None)
        raw.extend(rgba[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=9)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


def _blend_px(buf: bytearray, width: int, x: int, y: int, r: int, g: int, b: int, a: float) -> None:
    if a <= 0.0 or x < 0 or y < 0 or x >= width or y >= width:
        return
    a = min(1.0, a)
    idx = (y * width + x) * 4
    inv = 1.0 - a
    buf[idx] = int(buf[idx] * inv + r * a)
    buf[idx + 1] = int(buf[idx + 1] * inv + g * a)
    buf[idx + 2] = int(buf[idx + 2] * inv + b * a)
    buf[idx + 3] = min(255, int(buf[idx + 3] + (255 - buf[idx + 3]) * a))


def render_trajlens_icon(size: int = 256) -> bytes:
    buf = bytearray(size * size * 4)
    cx = cy = (size - 1) / 2.0
    pad = 14.0
    corner = 48.0
    half = size / 2.0 - pad - corner

    for y in range(size):
        for x in range(size):
            # Rounded square SDF
            dx = max(abs(x - cx) - half, 0.0)
            dy = max(abs(y - cy) - half, 0.0)
            dist = math.hypot(dx, dy) - corner
            if dist <= 1.0:
                alpha = max(0.0, min(1.0, 1.0 - dist))
                t = y / size
                r = int(15 + t * 12)
                g = int(17 + t * 15)
                b = int(23 + t * 23)
                idx = (y * size + x) * 4
                buf[idx : idx + 4] = bytes((r, g, b, int(alpha * 255)))
                if -2.5 <= dist <= 0.5:
                    _blend_px(buf, size, x, y, 58, 68, 92, 0.75)

            # Outer glowing lens ring (#6c8cff)
            r_dist = abs(math.hypot(x - cx, y - cy) - 66.0)
            if r_dist < 8.5:
                _blend_px(buf, size, x, y, 108, 140, 255, max(0.0, 1.0 - r_dist / 8.5) * 0.95)

            # Inner subtle ring
            inner_dist = abs(math.hypot(x - cx, y - cy) - 36.0)
            if inner_dist < 3.0:
                _blend_px(buf, size, x, y, 131, 158, 255, (1.0 - inner_dist / 3.0) * 0.45)

    # Trajectory wave inside the lens (#3cd08a)
    pts = [
        (72.0, 152.0),
        (106.0, 114.0),
        (140.0, 138.0),
        (184.0, 96.0),
    ]
    for i in range(len(pts) - 1):
        x0, y0 = pts[i]
        x1, y1 = pts[i + 1]
        steps = 80
        for s in range(steps + 1):
            t = s / steps
            px = x0 + (x1 - x0) * t
            py = y0 + (y1 - y0) * t
            for oy in range(-6, 7):
                for ox in range(-6, 7):
                    d = math.hypot(ox, oy)
                    if d <= 5.5:
                        _blend_px(buf, size, int(px + ox), int(py + oy), 60, 208, 138, 1.0 - d / 5.5)

    # Trajectory node dots
    for px, py in pts:
        for oy in range(-10, 11):
            for ox in range(-10, 11):
                d = math.hypot(ox, oy)
                if d <= 9.0:
                    _blend_px(buf, size, int(px + ox), int(py + oy), 231, 235, 245, 1.0 - d / 9.0)

    return _encode_png(size, size, buf)


def write_ico(png_bytes: bytes, out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    # ICONDIR (6 bytes) + ICONDIRENTRY (16 bytes) + PNG payload
    icondir = struct.pack("<HHH", 0, 1, 1)
    entry = struct.pack("<BBBBHHII", 0, 0, 0, 0, 1, 32, len(png_bytes), 22)
    out_path.write_bytes(icondir + entry + png_bytes)


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    out_ico = root / "build" / "icon.ico"
    png_data = render_trajlens_icon(256)
    write_ico(png_data, out_ico)
    raw = out_ico.read_bytes()
    assert raw[:4] == b"\x00\x00\x01\x00", "Invalid ICO header"
    assert len(raw) > 1000, "ICO payload unexpectedly small"
    print(f"[OK] Generated {out_ico} ({len(raw)} bytes)")


if __name__ == "__main__":
    main()
