"""PaintTool SAI 1.2.5 layer-tree compositing: sets, clipping groups, masks. Transcribed from sai.exe.

The plan builder 0x497d70 walks one level of the tree bottom->top and emits ops (0x49c390 maps op
types to functions). A layer is skipped unless it is visible (+0xac bit 0x80). Clipping is
+0xac bit 0x40; the mask sublayer is at +0x150 and is enabled when mask+0x59 != 0.

Clip state, from the current layer's clip flag and the next one's:
  0 none   1 base (next layer is clipped, this one is not)   2 clipped, more follow   3 last clipped

Ops:
  normal layer, state 0  -> op 1: blend(layer x mask, mode, opacity) onto the target
                            (op 2: a plain copy when it is the first Normal 100% layer)
  base, state 1          -> op 3: copy the base pixels into a private group buffer
  clipped, state 2 or 3  -> op 4: blend into the group buffer with the CLIPPED kernel table
                            (0x5398c0 = source-atop: the normal formula minus S*(1-Da); alpha keeps Da)
  after the last clipped -> op 14: blend the group buffer onto the target with the BASE's mode and opacity
                            (op 15: copy)
  A hidden base leaves no group buffer, so its clipped layers are skipped as well.

Set (folder), mode != Pass-through, i.e. isolated:
  op 5: clear the set buffer; recurse the children into it; op 13: multiply by the set mask
  (0x496a30, when there is one); then treat the set buffer exactly like a layer
  (ops 6/7, or 8/9 when it is a clip base or clipped).
Set in Pass-through:
  the children are composited straight onto the current target. With a mask: op 10 snapshots the
  target first and op 11 lerps target = snapshot + (result - snapshot) * mask (0x496750).
  The plan carries no opacity for a pass-through set.
Layer mask: the layer's pixels are multiplied by the mask (sampler 0x498d10 -> 0x496a30) before blending.
"""
import numpy as np
import sai_blend as B


def clipped_blend(mode, S, D, opacity):
    """Kernel table 0x5398c0: like blend(), but without the S*(1-Da) term, so alpha stays Da (source-atop)."""
    full = B.blend(mode, S, D, opacity)
    Sop = (B.binarize(S, opacity) if mode == 'binary' else S * opacity)
    Da = D[..., 3:4]
    out = full.copy()
    out[..., :3] = full[..., :3] - Sop[..., :3] * (1 - Da) if mode not in ('normal', 'pass', 'binary') else \
        D[..., :3] * (1 - Sop[..., 3:4]) + Sop[..., :3] * Da
    out[..., 3:4] = Da
    return out


def node_pixels(n, shape):
    """Premultiplied RGBA of a non-set node, with its mask applied."""
    px = n['pixels'] if n.get('pixels') is not None else np.zeros(shape)
    if n.get('mask') is not None and n.get('mask_on', True):
        px = px * n['mask'][..., None]
    return px


def composite(nodes, target):
    """nodes: bottom->top list of dicts with keys: type ('layer' | 'set'), visible, clip, mode, opacity (0..1),
    pixels, mask, children. target: premultiplied RGBA buffer; returns the new target."""
    shape = target.shape
    i = 0
    while i < len(nodes):
        n = nodes[i]
        nxt = nodes[i + 1] if i + 1 < len(nodes) else None
        # pass-through set: composite the children in place
        if n['type'] == 'set' and n['mode'] == 'pass':
            if n['visible']:
                snap = target.copy()
                target = composite(n['children'], target)
                if n.get('mask') is not None:
                    target = snap + (target - snap) * n['mask'][..., None]
            i += 1
            continue
        src = composite(n['children'], np.zeros(shape)) if n['type'] == 'set' else node_pixels(n, shape)
        if n['type'] == 'set' and n.get('mask') is not None:
            src = src * n['mask'][..., None]
        starts_group = (not n.get('clip')) and nxt is not None and nxt.get('clip')
        if not starts_group:
            if n['visible'] and not n.get('clip'):
                target = B.blend(n['mode'], src, target, n['opacity'])
            i += 1
            continue
        # clip group: the base plus every following clipped node
        group = src.copy() if n['visible'] else None
        j = i + 1
        while j < len(nodes) and nodes[j].get('clip'):
            c = nodes[j]
            if group is not None and c['visible'] and c['mode'] != 'pass':
                csrc = composite(c['children'], np.zeros(shape)) if c['type'] == 'set' else node_pixels(c, shape)
                group = clipped_blend(c['mode'], csrc, group, c['opacity'])
            j += 1
        if group is not None:
            target = B.blend(n['mode'], group, target, n['opacity'])
        i = j
    return target
