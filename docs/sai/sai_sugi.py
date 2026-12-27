"""Reference reproduction of the "OldSugi" (SAI 1 Marker) and "OldWater" (SAI 1 Watercolor) presets
from noseclub.bluwiikoon.art/sugiwatercolours.shtml, on top of the traced SAI engine.

Pipeline per dab (addresses in SAI-FINDINGS.md):
  1. Size, density and pressure as in 0x4734d0.
  2. Shape mask: an edge-map brush shape ("Form": Crust, Acrylic; brushform.conf type 1)
     goes through the threshold window in 0x47bf3c.
  3. Bilinear splat, minus the brush texture (Bark2, Acuarelle) (0x474790):
         m = max(0, m - T(x, y) * tx * D)
     T is tiled and anchored to the canvas.
  4. Colour mixer (Marker 0x47ab70 / Watercolor 0x47a450), here with Drawing Mode = Multiply (mode 2).
  5. Pixel kernel: Marker 0x475fe0 (alpha only rises), Watercolor 0x475cc0 (lerp).

Simplifications, which a port must replace with the real thing:
- the mixer runs every dab; SAI batches N dabs, with N set by Quality;
- Watercolor's wet box-blur buffer is omitted;
- spacing uses the tip table's fraction of size.
"""
import numpy as np
from PIL import Image

ONE = 1.0
# Edge-map window per tip button (0x47bf3c): (amplitude, lo, hi), in SAI's 15-bit units.
EDGE_WINDOW = {0: (0x1600, 0x300, 0xAFF), 1: (0x1200, 0x300, 0x6FF), 2: (0xC00, 0x100, 0x1FF), 3: (0x1800, 0x300, 0x12FF)}


def load_gray(path):
    return np.asarray(Image.open(path).convert('L'), dtype=np.float32) / 255.0


def tiled(tex, x0, y0, h, w):
    th, tw = tex.shape
    ys = (np.arange(y0, y0 + h) % th)[:, None]
    xs = (np.arange(x0, x0 + w) % tw)[None, :]
    return tex[ys, xs]


def edge_map_mask(size_px, density, form, form_strength, brwav, x0, y0, cx, cy, h, w):
    """Edge-map shape: a linear cone of amplitude A, minus the canvas-anchored bitmap * strength,
    clamped to the [lo, hi] window and rescaled to 0..density."""
    A, lo, hi = EDGE_WINDOW[brwav]
    R = (size_px + 1) / 2
    yy, xx = np.mgrid[y0:y0 + h, x0:x0 + w]
    r = np.hypot(xx + 0.5 - cx, yy + 0.5 - cy) / R
    cone = A * np.clip(1 - r, 0, 1)                     # profile table app+0x1a74 (linear), ramp over the whole radius
    bmp = tiled(form, x0, y0, h, w) * 255 * (form_strength * 2.56) / 16
    v = np.clip(cone - bmp, lo, hi) - lo
    return v / (hi - lo) * density


def paint(layer, pts, p, form, tex, color):
    """layer: H x W x 4 premultiplied float (straight colour = rgb / a). pts: [(x, y, pressure)].
    p: preset dict."""
    H, W = layer.shape[:2]
    col = np.array(color, float)
    prev = None
    n = 0
    keep = (1 - p['blend'] / 100) ** 2
    dilute = 1 - (1 - p['water'] / 100) ** 2
    pers = 1 - (1 - p['stretch'] / 100) ** 2
    # resample the polyline at the dab spacing
    path = []
    for (x0, y0, p0), (x1, y1, p1) in zip(pts, pts[1:]):
        L = max(np.hypot(x1 - x0, y1 - y0), 1e-6)
        size = p['size'] * (p['szmin'] / 100 + (1 - p['szmin'] / 100) * p0)
        step = max(1.0, size * p['spacing'])
        for t in np.arange(0, L, step) / L:
            path.append((x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, p0 + (p1 - p0) * t))
    for x, y, pr in path:
        size = p['size'] * (1 + 256 / 512)              # edge-map shapes use the full ramp: x1.5 (0x4734d0)
        size *= p['szmin'] / 100 + (1 - p['szmin'] / 100) * (pr if p['prs2sz'] else 1)
        D = p['density'] / 100
        if p['prs2dp']:
            D *= p['dpmin'] / 100 + (1 - p['dpmin'] / 100) * min(1, pr)
        r = int(size / 2 + 2)
        x0, y0 = int(x) - r, int(y) - r
        x0c, y0c, x1c, y1c = max(x0, 0), max(y0, 0), min(x0 + 2 * r, W), min(y0 + 2 * r, H)
        if x0c >= x1c or y0c >= y1c:
            continue
        m = edge_map_mask(size, D, form, p['form_strength'], p['brwav'], x0c, y0c, x, y, y1c - y0c, x1c - x0c)
        m = np.maximum(0, m - tiled(tex, x0c, y0c, y1c - y0c, x1c - x0c) * (p['tex_strength'] / 100) * D)
        reg = layer[y0c:y1c, x0c:x1c]
        hit = m > 0
        if not hit.any():
            continue
        # --- mixer: sample the canvas under the dab (0x4756d0) ---
        px = reg[hit]
        painted = px[:, 3] >= 1 / 255
        div = painted.sum() if p['keep_opacity'] else hit.sum()
        avg = px[painted].sum(0) / max(div, 1) if painted.any() else np.zeros(4)
        a = avg[3]
        straight = np.minimum(avg[:3] / a, 1) if a > 1 / 255 else col.copy()
        brush = col.copy()
        if p['drawmode'] == 'multiply':                  # 0x4798a4: brush x canvas, back to brush where the canvas is empty
            prod = brush * straight
            brush = prod + (brush - prod) * (1 - a)
        pick_a = 1 + (a - 1) * dilute
        pick = straight + (avg[:3] - straight) * dilute
        f = keep * (pr if p['prs2bl'] else 1)
        out = np.append(pick + (np.minimum(brush * pick_a, 1) - pick) * f, pick_a)
        if n and prev is not None:
            out = out + (prev - out) * pers
        prev = out
        n += 1
        # --- pixel kernel ---
        mm = m[..., None]
        if p['tool'] == 'marker':                        # 0x475fe0: take the lerp only where alpha rises, then pull colour to brush*alpha
            q = reg + (out - reg) * mm
            rise = q[..., 3:4] > reg[..., 3:4]
            q = np.where(rise, q, reg)
            q[..., :3] = q[..., :3] + (col * q[..., 3:4] - q[..., :3]) * mm
            reg[:] = q
        else:                                            # 0x475820 / 0x475cc0: plain lerp (alpha can fall), colour <= alpha
            q = reg + (out - reg) * mm
            q[..., :3] = np.minimum(q[..., :3], q[..., 3:4])
            reg[:] = q


OLDSUGI = dict(tool='marker', drawmode='multiply', brwav=0, size=10.0, szmin=30, density=100, dpmin=100,
               form_strength=76, tex_strength=62, blend=0, water=0, stretch=16, keep_opacity=False,
               prs2dp=False, prs2sz=True, prs2bl=False, spacing=0x30 / 256)
OLDWATER = dict(tool='water', drawmode='multiply', brwav=1, size=135.0, szmin=0, density=74, dpmin=0,
                form_strength=50, tex_strength=95, blend=53, water=23, stretch=61, keep_opacity=True,
                prs2dp=True, prs2sz=True, prs2bl=False, spacing=0x18 / 256)
