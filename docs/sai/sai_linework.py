"""PaintTool SAI 1.2.5 linework layers: parse, tessellate and render, transcribed from sai.exe.

Format (layer type 5, written at 0x461ae9):
- Strokes repeat until a u32 0. Each stroke is:
  - u32 id, u32 0x10, u32 nCP;
  - a 26-byte header (descriptor 0x51b060):
    u32 edge shape (tip button, brwav 0..3), u32 size (16.16 px), u32 density (/256),
    u32 min size (/256), u8 ?, u8 pressure->size, u16 B, G, R, A (0xFF80 = 1.0), then u32 0;
  - nCP x 16 bytes: i32 x, i32 y (16.16 doc px), u32 pressure (0x10000 = 100%, up to 0x1FFFF),
    u16 0x8000 if the CP is Rounded (0 = Pointed), u8 deformation anchor, u8 0.

Curve (0x481940 handles, 0x4813d0 tessellation, 0x481340 evaluation). Each segment is a cubic
Bezier P0, H0out, H1in, P1. For a CP P with previous A and next C:
    d0 = |A-P|, d1 = |C-P|; m = min(d0, d1)
    V  = m * (unit(C-P) - unit(A-P))
    Hin = P - 0.2 V,  Hout = P + 0.2 V      (both = P when the CP is Pointed or at an end)
Each segment gets N = max(1, round(|C-P|)) samples. Pressure is interpolated by arc length.
The samples feed the same dab spacer and dab mask as the painting tools (0x4815c0 -> 0x4787b0).
"""
import struct
import numpy as np


def parse_strokes(buf, o):
    strokes = []
    while True:
        sid, = struct.unpack_from('<I', buf, o)
        if sid == 0:
            return strokes, o + 4
        _, n = struct.unpack_from('<II', buf, o + 4)
        edge, size, dens, minsz, u0, prs2sz, b, g, r, a = struct.unpack_from('<IIIIBBHHHH', buf, o + 12)
        o += 12 + 26 + 4  # header descriptor, then a u32 0 terminator (0x461bb4)
        cps = []
        for _ in range(n):
            x, y, p, fl, anchor, _z = struct.unpack_from('<iiIHBB', buf, o)
            cps.append(dict(x=x / 65536, y=y / 65536, p=p / 65536, rounded=bool(fl & 0x8000), anchor=anchor))
            o += 16
        strokes.append(dict(id=sid, edge=edge, size=size / 65536, density=dens / 256, minsize=minsz / 256,
                            prs2sz=bool(prs2sz), rgb=(r >> 8, g >> 8, b >> 8), alpha=a / 0xFF80, cps=cps))


def handles(cps):
    out = []
    for i, c in enumerate(cps):
        P = np.array([c['x'], c['y']])
        hin = hout = P
        if 0 < i < len(cps) - 1 and c['rounded']:
            A = np.array([cps[i - 1]['x'], cps[i - 1]['y']])
            C = np.array([cps[i + 1]['x'], cps[i + 1]['y']])
            d0, d1 = np.linalg.norm(A - P), np.linalg.norm(C - P)
            if d0 > 0 and d1 > 0:
                V = min(d0, d1) * ((C - P) / d1 - (A - P) / d0)
                hin, hout = P - 0.2 * V, P + 0.2 * V
        out.append((hin, P, hout))
    return out


def tessellate(cps):
    """[(x, y, pressure)] about one sample per pixel, like stroke+0x7c."""
    if not cps:
        return []
    h = handles(cps)
    pts = [(cps[0]['x'], cps[0]['y'], cps[0]['p'])]
    for i in range(len(cps) - 1):
        P0, H0, H1, P1 = h[i][1], h[i][2], h[i + 1][0], h[i + 1][1]
        n = max(1, int(round(np.linalg.norm(P1 - P0))))
        t = np.arange(1, n + 1)[:, None] / n
        seg = ((1 - t) ** 3) * P0 + 3 * ((1 - t) ** 2) * t * H0 + 3 * (1 - t) * t * t * H1 + (t ** 3) * P1
        # pressure by arc length along the segment
        prev = np.vstack([P0, seg[:-1]])
        s = np.cumsum(np.linalg.norm(seg - prev, axis=1))
        s = s / s[-1] if s[-1] > 0 else t[:, 0]
        p = cps[i]['p'] + (cps[i + 1]['p'] - cps[i]['p']) * s
        pts += [(x, y, min(max(q, 0), 2.0)) for (x, y), q in zip(seg, p)]
    return pts


def render(strokes, w, h, dab_fn=None):
    """Simple raster of the tessellated strokes: round dabs, one per sample, straight-alpha RGBA float.
    dab_fn(size_px) -> 2-D mask can be swapped for sai_brush.sai_dab_mask."""
    img = np.zeros((h, w, 4))
    for st in strokes:
        col = np.array(st['rgb']) / 255
        for x, y, p in tessellate(st['cps']):
            ps = p if st['prs2sz'] else 1.0
            d = st['size'] * (st['minsize'] + (1 - st['minsize']) * min(ps, 2.0))
            r = max(d / 2, 0.5)
            x0, x1 = int(np.floor(x - r - 1)), int(np.ceil(x + r + 1))
            y0, y1 = int(np.floor(y - r - 1)), int(np.ceil(y + r + 1))
            x0c, y0c, x1c, y1c = max(x0, 0), max(y0, 0), min(x1, w), min(y1, h)
            if x0c >= x1c or y0c >= y1c:
                continue
            yy, xx = np.mgrid[y0c:y1c, x0c:x1c]
            if dab_fn:
                m = dab_fn(d)(xx - x, yy - y)
            else:
                m = np.clip(r + 0.5 - np.hypot(xx + 0.5 - x, yy + 0.5 - y), 0, 1)
            m = m * st['density'] * st['alpha']
            a = img[y0c:y1c, x0c:x1c, 3]
            na = a + m * (1 - a)
            img[y0c:y1c, x0c:x1c, :3] = np.where(na[..., None] > 0,
                (img[y0c:y1c, x0c:x1c, :3] * a[..., None] + col * (m * (1 - a))[..., None]) / np.maximum(na, 1e-9)[..., None],
                0)
            img[y0c:y1c, x0c:x1c, 3] = np.maximum(a, m) if False else na
    return img
