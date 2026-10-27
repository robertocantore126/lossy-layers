#!/usr/bin/env python3
"""Riproduce la scala di compressione osservata su tre livelli (vedi
docs/compression-forensics-2026-10-25.md).

Pipeline misurata: riduci a una frazione del lato lungo -> JPEG 4:2:0 a qualita' q ->
riporta alla dimensione originale.

    python scripts/reproduce-compression-levels.py source.jpg out/
    python scripts/reproduce-compression-levels.py source.jpg out/ \
        --compare lv1.png lv2.png lv3.png

Con --compare stampa le metriche delle tue immagini accanto a quelle riprodotte:
rY/rC (RMSE luma/croma), sat (croma/sorgente), gY/gC (energia del gradiente).
Richiede Pillow e numpy.
"""
import argparse
import io
import os
import sys

import numpy as np
from PIL import Image

# (frazione del lato lungo, qualita' JPEG a quella dimensione). Le frazioni sono le
# soglie misurate su un frame da 1024 px: 232, 168 e 80 px.
LEVELS = [(0.2266, 70), (0.1641, 45), (0.0781, 30)]


def scaled(size, frac):
    """La dimensione ridotta: entrambi i lati moltiplicati per `frac`."""
    w, h = size
    return max(1, round(w * frac)), max(1, round(h * frac))


def rgb(im):
    return np.asarray(im.convert('RGB')).astype(np.float64)


def luma(a):
    return 0.299 * a[..., 0] + 0.587 * a[..., 1] + 0.114 * a[..., 2]


def chroma(a):
    y = luma(a)
    return np.stack([a[..., 0] - y, a[..., 2] - y], -1)


def encode(im, quality, path=None):
    buf = io.BytesIO()
    im.save(buf, 'JPEG', quality=quality, subsampling=2)
    if path:
        with open(path, 'wb') as fh:
            fh.write(buf.getvalue())
    buf.seek(0)
    return Image.open(buf).convert('RGB')


def metrics(a, ref):
    ry, rc = luma(ref), chroma(ref)
    y, c = luma(a), chroma(a)

    def grad(ch):
        return (np.abs(np.diff(ch, axis=1)).mean() + np.abs(np.diff(ch, axis=0)).mean()) / 2

    gy_ref, gc_ref = grad(ry), grad(rc[..., 0])
    return {
        'rY': float(np.sqrt(((y - ry) ** 2).mean())),
        'rC': float(np.sqrt(((c - rc) ** 2).mean())),
        'sat': float(np.std(c) / np.std(rc)),
        'gY': float(grad(y) / gy_ref),
        'gC': float(grad(c[..., 0]) / gc_ref),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('source')
    ap.add_argument('outdir')
    ap.add_argument('--compare', nargs=3, metavar=('LV1', 'LV2', 'LV3'),
                    help='immagini originali da confrontare con le riproduzioni')
    args = ap.parse_args()

    src = Image.open(args.source).convert('RGB')
    os.makedirs(args.outdir, exist_ok=True)
    size = src.size
    # Le soglie sono misurate su un frame quadrato da 1024: su un'immagine di forma
    # diversa si applicano al lato lungo, e il risultato torna alla dimensione originale.
    ref = rgb(src.resize(size, Image.Resampling.BILINEAR))

    made = []
    for i, (n, q) in enumerate(LEVELS, 1):
        level = scaled(size, n)
        small = os.path.join(args.outdir, f'level{i}.jpg')
        up = encode(src.resize(level, Image.Resampling.LANCZOS), q, small)
        up = up.resize(size, Image.Resampling.LANCZOS)
        out = os.path.join(args.outdir, f'level{i}_{max(size)}.png')
        up.save(out)
        made.append(((n, q), rgb(up), os.path.getsize(small)))
        print(f'level{i}: scale={level[0]}x{level[1]} ({n * 100:.0f}%) q={q} -> {small} '
              f'({os.path.getsize(small) // 1024} KB) e {out}')

    if not args.compare:
        return 0

    keys = ['rY', 'rC', 'sat', 'gY', 'gC']
    print('\n         ' + '  '.join(f'{k:>7}' for k in keys) + '   (target / repro / scarto)')
    for i, ((n, q), repro, _) in enumerate(made):
        n_level = i + 1
        target = rgb(Image.open(args.compare[i]).convert('RGB').resize(size,
                                                                     Image.Resampling.LANCZOS))
        mt, mr = metrics(target, ref), metrics(repro, ref)
        err = sum(abs(mr[k] - mt[k]) / max(abs(mt[k]), 1e-3) for k in keys)
        cells = '  '.join(f'{mt[k]:7.2f}' for k in keys)
        repro_cells = '  '.join(f'{mr[k]:7.2f}' for k in keys)
        print(f'level{n_level}  {cells}   target')
        print(f'         {repro_cells}   repro  (errore rel. {err:.2f})')
    return 0


if __name__ == '__main__':
    sys.exit(main())
