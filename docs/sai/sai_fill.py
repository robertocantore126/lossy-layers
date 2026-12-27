"""PaintTool SAI 1.2.5 Magic Wand / Bucket region detection, transcribed from sai.exe.

Click handler 0x494f00 (tool kind 24 = Bucket, otherwise Magic Wand) builds a job:
- FillMode +0xf4: 0 = Transparency (Strict), 1 = Transparency (Fuzzy), 2 = Color Difference.
- SourceMode +0xfc: 0 = Working Layer, 1 = Selection Source layer (canvas tag wsrc), 2 = All Image.
- Threshold +0x100: the "Transp diff." / "Color diff." slider, in 0-255 units. It is forced to 0 in one selection mode.
- Antialias: bit 0 of +0x104.

The work runs per 32x32 tile (0x494570), with a 1 px border (3 px for Fuzzy):
1. A class map (0x4934d0 / 0x493590 / 0x4937f0).
2. Per-direction "may flow" bitmasks (0x4938c0 / 0x493a60 / 0x493bf0).
3. A 4-connected scanline span flood with a span queue (0x4946d0).

The class maps, with s = the seed pixel's value:
- Strict: v = alpha - 128; |v - s| < thr  ->  v = s.
- Fuzzy:  v = mean of alpha over 5x5 (sum * 0xA3E >> 16) - 128, snapped the same way.
- Color:  in = every byte (B, G, R, A) within |c - seed| <= thr.

Flow from pixel P to its 4-neighbour N:
- Strict: v[N] > v[P]  or  v[P] == s
- Fuzzy:  v[N] >= v[P]
- Color:  in[P] and in[N]

The transparency modes therefore spread through everything "like the seed", then keep climbing
the alpha gradient of a line's antialiased edge and stop at its ridge, the line's centre.
That is why SAI fills tuck under the lineart with no halo.
"""
from collections import deque
import numpy as np


def classes(rgba8, mode, seed_xy, thr):
    """rgba8: H x W x 4 uint8, as the tool's sampler sees it (BGRA order does not matter here)."""
    a = rgba8[..., 3].astype(np.int32)
    sx, sy = seed_xy
    if mode == 'fuzzy':
        p = np.pad(a, 2, mode='edge')
        box = sum(p[dy:dy + a.shape[0], dx:dx + a.shape[1]] for dy in range(5) for dx in range(5))
        a = (box * 0xA3E) >> 16
    if mode in ('strict', 'fuzzy'):
        v = a - 128
        s = v[sy, sx]
        v = np.where(np.abs(v - s) < thr, s, v)
        return v, s
    c = rgba8.astype(np.int32)
    inside = np.all(np.abs(c - c[sy, sx]) <= thr, axis=-1)
    return inside, True


def region(rgba8, seed_xy, mode='strict', thr=23):
    """Boolean mask of the detected region (no anti-aliasing)."""
    v, s = classes(rgba8, mode, seed_xy, thr)
    h, w = v.shape
    out = np.zeros((h, w), bool)
    sx, sy = seed_xy
    out[sy, sx] = True
    q = deque([(sx, sy)])
    while q:
        x, y = q.popleft()
        here = v[y, x]
        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if not (0 <= nx < w and 0 <= ny < h) or out[ny, nx]:
                continue
            there = v[ny, nx]
            if mode == 'strict':
                ok = there > here or here == s
            elif mode == 'fuzzy':
                ok = there >= here
            else:
                ok = bool(here) and bool(there)
            if ok:
                out[ny, nx] = True
                q.append((nx, ny))
    return out
