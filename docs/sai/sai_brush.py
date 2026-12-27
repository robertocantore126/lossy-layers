"""Reference model of PaintTool SAI 1.2.5's Brush tool (tool kind 3), transcribed from sai.exe.

Addresses are in sai.exe (image base 0x400000). Units follow SAI:
- Layer pixels are 16-bit premultiplied BGRA. Opaque is 0xFF80, not 0xFFFF.
- On disk this is the 8-bit high plane plus the low-byte plane that libsai skips.
- Factors are 16.16 fixed point (0x10000 = 1.0).

This is a model to fit and compare against SAI-painted test cards. It is not bit-exact yet:
- integer rounding is approximated in float;
- the dab mask (shape, density, edge hardness) is a stand-in, since that code is not traced.
"""
import numpy as np

ONE = 0xFF80  # SAI's opaque / full-channel value


class Params:
    def __init__(self, blend=50, water=0, stretch=80, keep_opacity=False,
                 prs2bl=True, spacing_px=1.0):
        # stroke setup, 0x47db59..0x47dcbd
        b, w, p = blend / 100, water / 100, stretch / 100
        self.keep = (1 - b) ** 2          # ctx+0x1bc: share of brush colour kept, (1-Blending)^2
        self.dilute = 1 - (1 - w) ** 2    # ctx+0x1c0: Dilution curve
        pers = 1 - (1 - p) ** 2           # input to 0x471f60
        # 0x471f60: per-dab retention q with q^(32/spacing) == pers^32,
        # i.e. Persistence is defined per 32 units of travel, independent of dab spacing
        n = max(1, int(32 / max(spacing_px, 1e-6)))
        self.persist = pers ** (32 / n)   # ctx+0x1b0
        self.keep_opacity = keep_opacity  # ctx+0x134 bit 0x40, from ini f_keepopac
        self.prs2bl = prs2bl              # ctx+0x134 bit 0x20, from ini f_prs2bl


class BrushStroke:
    def __init__(self, params, color_bgr16):
        self.p = params
        self.color = np.array(list(color_bgr16) + [ONE], float)  # ctx+0x208..0x20e, B G R A
        self.prev = None                                         # ctx+0x228..0x22e, last dab colour
        self.n = 0                                               # ctx+0x1cc, dab count (capped at 1000)

    def dab_color(self, layer, mask, pressure):
        """0x479330: choose the premultiplied colour this dab lays down."""
        p = self.p
        hit = mask > 0
        px = layer[hit]                                   # 0x4756d0: unweighted samples under the dab
        n_all = hit.sum()
        n_painted = (px[:, 3] >= 256).sum()               # it tests the high byte != 0
        sums = px[px[:, 3] >= 256].sum(0) if n_painted else np.zeros(4)
        div = n_painted if p.keep_opacity else n_all      # Keep Opacity changes only the divisor
        avg = sums / max(div, 1)                          # premultiplied mean
        a = avg[3]
        if a < 0x100:                                     # nothing there: pick up the brush colour
            straight = self.color[:3].copy()
            avg = np.zeros(4)
        else:
            straight = np.minimum(avg[:3] * ONE / a, ONE)  # un-premultiply
        # Dilution: blend from "straight colour at full alpha" (t=0)
        # to "the canvas's own premultiplied colour and alpha" (t=1)
        t = p.dilute
        pick_a = ONE + (a - ONE) * t
        pick = straight + (avg[:3] - straight) * t
        # Blending: move toward the brush colour, premultiplied by the picked alpha
        f = p.keep * (pressure if p.prs2bl else 1.0)      # ctx+0x16c = pressure or 1
        brush = np.minimum(self.color[:3] * pick_a / ONE, ONE)
        out = np.append(pick + (brush - pick) * f, pick_a)  # alpha stays pick_a
        # Persistence: drag the previous dab's colour along
        if self.n and self.prev is not None:
            out = out + (self.prev - out) * p.persist
        self.prev = out
        self.n = min(self.n + 1, 1000)
        return out

    def stamp(self, layer, mask, pressure):
        """0x475820: pixel += (dab - pixel) * mask, then colour clamped to <= alpha (premultiplied)."""
        d = self.dab_color(layer, mask, pressure)
        m = mask[..., None]
        out = layer + (d - layer) * m                     # a lerp, not "over": alpha can go down
        out[..., :3] = np.minimum(out[..., :3], out[..., 3:4])
        layer[:] = out


def disc(h, w, cx, cy, r, hard=0.5):
    """Simple soft disc, kept for the smoke test."""
    y, x = np.mgrid[0:h, 0:w]
    d = np.hypot(x - cx, y - cy) / r
    return np.clip((1 - d) / (1 - hard), 0, 1) * (d < 1)


# ---- SAI's round-tip dab mask (traced 2026-11-28) -------------------------------------------
# The 4 tip buttons (ini brwav) set the soft-ramp width, in 1/256 of the radius (table 0x538c18).
RAMP = {0: 256, 1: 128, 2: 32, 3: 0}
MIN_AA_PX = {0: 2.0, 1: 2.0, 2: 2.0, 3: 1.75}  # c8: 0x200 / 0x1c0, in 1/256 px


def profile_round(t):
    """Runtime table app+0x2294 (built in sai.c, 0x4056e0): ((1 + cos(pi t)) / 2)^2, t = 0..1 across the ramp."""
    return ((1 + np.cos(np.pi * t)) / 2) ** 2


def profile_linear(t):
    """Runtime table app+0x1a74: a linear 1 -> 0, used by edge-map brush shapes."""
    return 1 - t


def dab_size_px(brsize_tenths, brwav, pressure=1.0, szmin=0, prs2sz=True, hardness=0):
    """Dab diameter: 0x4734d0 (pressure mapping) plus the trim in 0x47bba0."""
    B = brsize_tenths / 10
    ramp = RAMP[brwav]
    if B < 6:                                     # small brushes drift toward a 0xC0 ramp
        ramp += (1024 - max(B * 256 - 512, 0)) * (0xC0 - ramp) / 1024
    size = B * (1 + ramp / 512)                    # the soft ramp is added outside the nominal size
    size -= min(max(size - 2, 0) / 2, 0.5)
    p = pressure if prs2sz else 1.0
    size *= szmin / 100 + (1 - szmin / 100) * p   # ctx 0x184 / 0x180
    size = min(max(size, 1), 999)
    size -= hardness / 100                         # 0x47bec9: edge hardness trims up to 1 px
    return max(size, 1), ramp


def dab_density(depth_alpha, pressure=1.0, dpmin=0, dpmax=100, prs2dp=True, size_px=10):
    """0x4734d0. depth_alpha is the per-dab alpha 0x471ee0 solved for. Result is 0..1 (0x7fff)."""
    d = min(2 * depth_alpha, 1.0)
    p = pressure if prs2dp else 1.0
    d *= dpmin / 100 + (1 - dpmin / 100) * min(1.0, p / max(dpmax / 100, 1e-6))
    if size_px <= 1.375:                           # tiny dabs fade instead of shrinking
        d *= size_px / 1.375
    return min(d, 1.0)


def sai_dab_mask(h, w, cx, cy, size_px, ramp, density, brwav=0, hardness=0):
    """0x474210 (4-64 px): radial 256-entry LUT, flat core, cosine^2 ramp, mapped by distance.
    The dab is centred on a whole pixel (x >> 16); only dabs under 2.5 px get a sub-pixel correction."""
    R = (size_px + 1) / 2                          # step = 0xffffff / ((size + 1px) / 2)
    Wr = max(ramp, MIN_AA_PX[brwav] / R * 256)
    Wr = int(min(max(Wr, 1), 255))
    scale = (hardness * 2.56 + 16) / 16            # (ctx 0x17c + 16) >> 4
    lut = np.zeros(260)
    core = 255 - Wr
    lut[:core] = density
    t = (np.arange(core, 255) - core) / Wr
    lut[core:255] = np.minimum(1, profile_round(t) * scale) * density
    y, x = np.mgrid[0:h, 0:w]
    idx = (np.hypot(x - int(cx), y - int(cy)) / R * 256).astype(int)
    return lut[np.clip(idx, 0, 259)]


if __name__ == '__main__':
    # Smoke test: a red stroke dragged across a blue stripe, Blending 50 / Persistence 80.
    import sys
    from PIL import Image
    H, W = 80, 400
    layer = np.zeros((H, W, 4))
    layer[:, 150:250] = [ONE, 0, 0, ONE]                 # blue (B G R A)
    s = BrushStroke(Params(blend=50, water=0, stretch=80), (0, 0, ONE))  # red
    for x in range(20, 380, 4):
        s.stamp(layer, disc(H, W, x, 40, 14), pressure=1.0)
    rgba = layer[..., [2, 1, 0, 3]] / ONE * 255
    Image.fromarray(rgba.clip(0, 255).astype(np.uint8), 'RGBA').save(sys.argv[1] if len(sys.argv) > 1 else 'sai_brush_demo.png')
