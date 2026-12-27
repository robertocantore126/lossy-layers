"""PaintTool SAI 1.2.5 layer blend modes, transcribed from sai.exe.

On load (0x461f34) the fourcc becomes the index stored at layer+0x50 (opacity is at +0x51):
    pass 0, norm 1, mul 2, scrn 3, over 4, add (Luminosity) 5, sub (Shade) 6,
    adsb (Lumi&Shade) 7, cbin (Binary Color) 8.

The kernel tables are at 0x539880 / 0x5398c0 (8-bit display) and 0x539900 / 0x539940 (16-bit).
Pass-through uses the Normal kernel; set handling happens elsewhere. Kernels for the first table:
    normal 0x499bf0, multiply 0x499cc0, screen 0x499db0, overlay 0x499eb0,
    luminosity 0x49a010, shade 0x49a130, lumi&shade 0x49a250, binary 0x49a390.

Everything is premultiplied and in [0, 1]. S = source pixel already multiplied by layer opacity;
D = backdrop. Da' is the backdrop alpha OR'd with a per-call flag; it is presumably 1 when
compositing over the opaque paper.
Every mode finishes as   out = R + S * (1 - R_a)   with   R = D * (1 - Sa) + B   unless noted.
"""
import numpy as np


def _split(p):
    return p[..., :3], p[..., 3:4]


def blend(mode, S, D, opacity=1.0, opaque_backdrop=False):
    """S, D: (..., 4) premultiplied RGBA floats. Returns premultiplied RGBA."""
    if mode == 'binary':
        S = binarize(S, opacity)
        opacity = 1.0                            # the Binary kernel ignores opacity
    S = S * opacity
    Sc, Sa = _split(S)
    Dc, Da = _split(D)
    Dap = np.ones_like(Da) if opaque_backdrop else Da
    if mode in ('normal', 'pass', 'binary'):
        return S + D * (1 - Sa)
    if mode == 'multiply':                       # W3C premultiplied multiply
        c = Sc * (Dc + 1 - Dap) + Dc * (1 - Sa)
        return np.concatenate([c, Sa + Da * (1 - Sa)], -1)
    if mode == 'screen':                         # W3C screen: Sc + Dc - Sc*Dc
        c = Sc + Dc - Sc * Dc
        return np.concatenate([c, Sa + Da * (1 - Sa)], -1)
    if mode == 'overlay':                        # W3C premultiplied overlay
        dark = 2 * Dc <= Dap
        B = np.where(dark, 2 * Sc * Dc, Sa * Dap - 2 * (Sa - Sc) * (Dap - Dc))
        c = Dc * (1 - Sa) + Sc * (1 - Dap) + B
        return np.concatenate([c, Sa + Da * (1 - Sa)], -1)
    if mode == 'luminosity':                     # SAI "add": the source is added at full strength, then clamped
        Rc = np.minimum(Dc + Sc * Dap, Dap)
        return np.concatenate([Rc + Sc * (1 - Dap), Da + Sa * (1 - Da)], -1)
    if mode == 'shade':                          # SAI "sub": Dc - Da*(Sa - Sc), floored at 0
        Rc = np.maximum(Dc - Dap * (Sa - Sc), 0)
        return np.concatenate([Rc + Sc * (1 - Dap), Da + Sa * (1 - Da)], -1)
    if mode == 'lumishade':                      # SAI "adsb": Dc + Da*(2Sc - Sa), clamped to [0, Da]
        Rc = np.clip(Dc + Dap * (2 * Sc - Sa), 0, Dap)
        return np.concatenate([Rc + Sc * (1 - Dap), Da + Sa * (1 - Da)], -1)
    raise ValueError(mode)


def binarize(S, opacity):
    """0x496ae0 (8-bit, premultiplied).
    alpha bit = A > 255 * (1 - op);  each colour = 1 if C_premult > A * op (i.e. straight C > op), and the alpha bit."""
    Sc, Sa = _split(S)
    a_on = Sa > (1 - opacity)
    c_on = (Sc > Sa * opacity) & a_on
    return np.concatenate([c_on.astype(float), a_on.astype(float)], -1)
