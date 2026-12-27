# How PaintTool SAI 1.2.5 works: what is known for certain

Sources: Rob's file `Downloads/New Canvasx.sai` (2000×2000, saved 2026-11-28), decoded by
`docs/sai/saidump.py` (run: `python -I docs/sai/saidump.py "<file.sai>" <outdir>`); SAI's own
manual (`help.chm`) and tool presets (`toolnrm/*.ini`, cp1251); libsai (Wunkolo) for the
encryption key and page layout.

## 1. The .sai file: fully decoded (verified)

Every layer's bytes are consumed exactly, and the decoded linework falls exactly on the fill edges.

**Container.** An encrypted virtual file system of 4096-byte pages.
- Pages at index 0, 512, 1024, … are table pages: 512 × `{u32 checksum, u32 nextPage}`.
  Each is decrypted with a seed of its own index.
- Every other page is data, decrypted with the checksum its table entry holds. A
  rotate-xor checksum (`s = rotl(s,1) ^ word`, then `| 1`) must match that entry.
- Both ciphers use a 256-entry u32 key. The key sum is `K[b3]+K[b2]+K[b1]+K[b0]` of the
  previous ciphertext word.
- Directory = page 2, made of 64-byte entries: flags, name[32], type (0x10 folder,
  0x80 file), page, size, FILETIME. Files chain through `nextPage`.

**Files inside:**

| file | contents |
|---|---|
| `canvas` | u32 16, width, height, then tags: `reso` (dpi, 16.16), `lyid` (next layer id), `layr` (active layer), `wsrc` (selection source layer) |
| `laytbl` | count, then `{u32 id, u16 type, u16 order}` bottom→top |
| `layers/%08x` | one per layer |
| `thumbnail` | w, h, `BM32`, BGRA |

**Layer header (37 bytes).** type (3 = raster, 5 = linework, 6 = mask, 8 = folder), id,
bounds x, y, w, h (whole 32-px tiles, may be negative or larger than the canvas), u32,
opacity 0–100, visible, preserve opacity, clipping, u8, blend fourcc.
- The blend fourcc is one of: `norm` `mul ` `scrn` `over` `add ` (Luminosity) `sub ` (Shade)
  `adsb` (Lumi&Shade) `cbin` (Binary colour) `pass`.
- Tags follow until a 0 tag: `name` (256 B), `pfid` (parent folder), `plid`, `lorg`
  (layer origin), `texp` (texture: 0x64 = 100 % scale, 0x14 = strength 20),
  `peff` (paper effect), `vmrk`.

**Raster pixels.**
- Stored as 32×32 tiles. The layer starts with a 1-byte present/absent map, one byte per tile.
- Each present tile holds 4 channels (B, G, R, A), each as `u16 size` + PackBits
  (n < 128: copy n+1; n > 128: repeat 257−n; 128: nop), interleaved at stride 4.
  Then come 4 more PackBits channels, which are skipped (all zero here).
- **8-bit, premultiplied BGRA.** No channel ever exceeds alpha (verified on 1.24 M px).

**Linework (vector) layer.**
- One record per stroke: `u32 id, u32 16, u32 nPoints, u32 3`, then a 26-byte style block
  (the same for all 28 strokes here), then nPoints × 16 bytes:
  `i32 x, i32 y` (16.16 fixed, document px), `u16 pressure` (65535 = mouse), 6 bytes of flags.
- The list ends with u32 0.
- Not yet identified: which style-block bytes are width, colour and line type, and what the
  point flags mean (they differ only as `00 00 00 80 00 00` vs zeros). Pinning them down
  needs a file with strokes of different widths, colours and pressures.

## 2. The brush engine: semantics known, exact maths not yet

The manual describes behaviour only. Parameters, by ini key and UI name:

| ini key | UI name | what the manual says |
|---|---|---|
| `brsize` | Size | size ×10 (`brsizesc` = scale) |
| `szmin` | Min Size | % of size at zero pressure |
| `depth` | Density | per-dab opacity |
| `dpmin` | Min Density | |
| `f_prs2sz` | pressure → size | |
| `f_prs2dp` | pressure → density | |
| `f_prs2bl` | pressure → blending | |
| `prsfeel` | pressure curve | |
| `brfnam` | brush shape | shapes come from `elemap/` (edge gradient) or bristle maps (≤63 fibres) |
| `bfval` | shape strength | |
| `texnam` | brush texture | |
| `txval` | texture strength | |
| `blend` | Blending | how much canvas colour the brush picks up |
| `water` | Dilution | thinning toward transparent. **Watercolor with Dilution 0 switches to a different algorithm** |
| `stretch` | Persistence | how long the picked-up colour trails |
| `f_keepopac` | Keep Opacity | stops thinning when the stroke leaves painted pixels |
| `smooth` | Smoothing Prs. (Watercolor) | pressure range that blurs without colouring |
| `edgehdns` | Edge hardness | |
| `quality` | Quality | dab spacing |
| `drawmode` | mode | 1 normal / 2 sharp |

Per tool:
- **Pencil and Airbrush share one algorithm.**
- **Marker** keeps the pixels' alpha fixed (ink soaks in) but blends colour.
- **Brush** and **Watercolor** are the colour-pickup brushes: Blending, Dilution, Persistence.

Lossy today has dab/coverage brushes with Wet Edges, but **no colour-pickup (smudge-mix)
brush at all**. That is the part of SAI that makes it feel like SAI, and the part to reproduce.

## 2b. The brush engine, traced in sai.exe (2026-11-28)

The model of the Brush tool is in `docs/sai/sai_brush.py`. All addresses below are in sai.exe.

**Pixel format.** Layers are **16-bit premultiplied BGRA** internally.
- Each 32×32 tile is a high-byte plane plus a low-byte plane 0x1000 bytes apart. On disk these
  are the "4 extra channels" that libsai skips.
- Opaque is **0xFF80**, not 0xFFFF.

**Ini key → tool struct offset** (loader 0x470a6b):

| key | offset | key | offset | key | offset |
|---|---|---|---|---|---|
| brsize | +128 | drawmode | +130 | edgehdns | +134 |
| depth | +138 | prsfeel | +13c | szmin | +140 |
| dpmin | +144 | dpmax | +148 | bfval | +150 |
| txval | +158 | blend | +15c | water | +160 |
| stretch | +164 | smooth | +168 | quality | +16c |

Flags are bits in +170:

| bit | meaning |
|---|---|
| 0x2 | prs2dp |
| 0x4 | prs2sz |
| 0x8 | prs2bl |
| 0x10 | keepopac |

**Stroke setup (0x47db59).** Sliders become curves:

| constant | formula |
|---|---|
| keep (ctx+1bc) | `(1−Blending)²` |
| dilute (ctx+1c0) | `1−(1−Dilution)²`. Marker uses `1−keep` instead. |
| persistence | `1−(1−Persistence)²`, then 0x471f60 finds the per-dab q with `q^(32/n) = pers^32` (n dabs per 32 units) |
| density | 0x471ee0 binary-searches the per-dab alpha so that N overlapping dabs `c += (1−c)·a` reach Density |

Persistence and Density are therefore both independent of dab spacing.

**Tool wiring (0x47de13, switch on tool kind):**

| kind | tool | dab mixer | pixel kernel |
|---|---|---|---|
| 3 | Brush | 0x479330 | 0x475820 |
| 4 | Watercolor | 0x47a450 | 0x475cc0 |
| 5 | Marker | 0x47ab70 | 0x475fe0 |
| 5 | Marker with the transparent colour | Brush path | Brush path |
| 16 | Eraser | none (0x475610) | 0x475820 |

Pencil and Airbrush (kinds 1 and 2) never reach this switch.

**Brush, per dab (0x479330):**
1. **Sample.** Take the plain mean of the 16-bit premultiplied pixels wherever the dab mask is
   > 0 (0x4756d0; unweighted).
   - The divisor is *all* masked pixels.
   - With **Keep Opacity** the divisor is only the masked pixels with alpha ≥ 256. That is the
     whole of Keep Opacity.
2. **Un-premultiply.** If the mean alpha is < 256, use the brush colour instead.
3. **Dilution.** Blend the picked colour between `straight colour @ alpha 0xFF80` and the
   canvas's own premultiplied colour+alpha, by `dilute`.
4. **Blending.** `out = pick + (brush·pickAlpha − pick) · keep · pressure`.
   - Pressure applies only when the pressure→blending toggle is on.
   - Alpha stays at pickAlpha.
5. **Persistence.** `out += (previousDab − out) · q`, skipped on the first dab of a stroke.
6. **Stamp (0x475820).** `pixel += (out − pixel) · mask`, then each colour channel is clamped to ≤ alpha.
   - This is a **lerp, not source-over**. A dab with lower alpha than the canvas makes it more
     transparent, which is how Dilution thins paint.

**Watercolor (0x47a450, 0x479f80, 0x475cc0).** Same mixing as Brush, plus:
- **Wet buffer.** A box-blurred copy of the canvas under the dab, from a separable sliding box
  (0x4752f0 / 0x4753e0). The box size is odd, in 3..255, from ctx+0x140.
- **Stamp.** Pixels lerp toward `wet + (dab − wet)·k`, where `k = max(0, pressure − Smoothing)/(1 − Smoothing)`.
  Below the Smoothing pressure it only blurs.
- **Dilution 0 is the "different algorithm" from the manual.**
  - Transparent pixels in the wet buffer are first filled with the last dab colour.
  - The blur is un-premultiplied with alpha forced to opaque, so nothing thins.
  - With Dilution > 0 the blur stays premultiplied, so transparency bleeds in.
- **Blend factor.** `(1−Blending)² · max(0, pressure − Blending·canvasAlpha)`, where
  `Blending·canvasAlpha` is capped at 0.5.
  - The first 16 dabs on transparent canvas get extra pressure: `+(1−a)/32 · (16−n)`.

**Marker (0x475fe0).**
- Each pixel takes the lerped result only if that raises its alpha (a max on alpha).
- Then the colour moves toward the brush colour premultiplied by the new alpha.
- So Marker ink never thins, as the manual says.

**The dab mask, round tip.** Traced 2026-11-28; the model functions are `dab_size_px`,
`dab_density` and `sai_dab_mask` in sai_brush.py.

- **Dab spacer (0x4787b0).** Interpolates x, y and pressure linearly along each input segment.
  - For every dab it calls **0x4734d0(pressure)**, which returns size, density, ramp width and
    the step to the next dab.
  - The dab is then drawn by 0x47bba0.
- **Tip table (0x4761f0).** The table is chosen by mode × the 4 tip buttons (ini `brwav`), and
  the brush size picks a row in it. Static data:
  - 0x538bc8 holds the rows `{max size (0.1 px), profile kind, spacing fraction /256, ?, generator kind}`.
  - 0x538c18 holds `{ramp, min AA}` per button.
- **Ramp width (the 4 tip buttons).** In 1/256 of the radius:

  | button | ramp |
  |---|---|
  | 0 | 256 (soft across the whole radius) |
  | 1 | 128 |
  | 2 | 32 |
  | 3 | 0 (hard) |

  - The minimum anti-aliasing width is 2 px (1.75 px on the hard button).
  - Brushes under 6 px drift toward a ramp of 0xC0.
- **Size.** Four steps:
  1. `B·(1 + ramp/512)`: the soft ramp is added *outside* the nominal size.
  2. Subtract up to 0.5 px.
  3. Multiply by `Min Size + (1 − Min Size)·pressure`.
  4. Clamp to 1–999 px, then subtract `Edge hardness/100` px (0x47bec9).
- **Density.** Three parts:
  - The per-dab alpha `a` is solved so that overlapping dabs reach Density (0x471ee0).
  - `D = min(1, 2a) · (dpmin + (1 − dpmin)·min(1, pressure/dpmax))`.
  - Dabs ≤ 1.375 px scale D by size/1.375, so they fade instead of shrinking further.
- **Falloff curve.** Built at startup in `sai.c` (0x4056e0) as a 1024-entry table:
  **`((1 + cos πt)/2)²`**, a squared raised cosine across the ramp.
  - Edge hardness multiplies it by `(2.56·h + 16)/16` (up to 17×) and saturates at 1.
  - Edge-map brush shapes use the linear table `1 − t` instead.
- **Mask (0x474210, 4–64 px).** A 256-entry radial table:
  - a flat core at D, then the ramp, then 0 beyond the radius `(size + 1)/2`;
  - looked up through a 512² hypot table;
  - **centred on a whole pixel**. Only dabs under 2.5 px get a sub-pixel size correction (0x47bde5).
  - Other sizes use 0x473f60 (under 4 px) and 0x4744e0 (64 px and up); those are not read.
- **Edge-map shapes (`brfnam`, brushform.conf type 1).**
  - The canvas-anchored, tiled shape bitmap is subtracted from the generated value: `− bitmap · Shape strength / 16`.
  - The result is clamped to a per-button window and rescaled:

    | button | window | scale |
    |---|---|---|
    | 0 | 0x300..0xAFF | D·16 |
    | 1 | 0x300..0x6FF | D·32 |
    | 2 | 0x100..0x1FF | D·128 |
    | 3 | 0x300..0x12FF | D·8 |

  - Shape strength is the ini key `bfval`; the clamp is at 0x47c046.

**Not traced yet:**
- the small (<4 px) and large (≥64 px) mask generators;
- bristle shapes (brushform type 2);
- the texture (`texnam`/`txval`);
- the exact spacing rule (the spacing fraction /256 × size is likely but not confirmed);
- the Marker mixer's colour setup (ctx+0x210/0x218);
- what ctx+0x134 bit 0x80 is (tool flag 0x100);
- what drawmode modes 2/4/5 do (multiply-like and hue-preserving variants in 0x479330).

## 2c. Linework layers, Line and Curve (traced 2026-11-28)

The model is `docs/sai/sai_linework.py`. It parses every linework layer in Rob's 9 .sai files
byte-exactly.

**What a linework layer is.** A vector layer: a list of strokes, each a list of control points (CPs).
- Nothing raster is saved. SAI re-renders the strokes with its normal pen dab engine.
- "Rasterize Linework Layer" turns it into a normal layer.

**Stroke record** (writer 0x461ae9):
- `u32 id`, `u32 0x10`, `u32 nCP`;
- then the header (descriptor 0x51b060):

  | type | field |
  |---|---|
  | u32 | edge shape, the tip button 0..3 |
  | u32 | size, 16.16 px |
  | u32 | density /256 |
  | u32 | min size /256 |
  | u8 | ? |
  | u8 | pressure→size |
  | 4×u16 | colour BGRA, 0xFF80 = 1.0 |
  | u32 | 0 |

- So each stroke keeps its own width, softness and colour. The **Weight** and **Color** tools
  just rewrite these fields.

**CP record** (16 bytes):

| type | field |
|---|---|
| i32 x, i32 y | 16.16 doc px |
| u32 pressure | 0x10000 = 100%; the Pressure tool can go up to 0x1FFFF |
| u16 | 0x8000 = Rounded, 0 = **Pointed** |
| u8 | deformation anchor |
| u8 | 0 |

Rob's outline strokes are all-Pointed, made with the Line tool. His other strokes are all Rounded.

**Curve rule** (0x481940; exact, replaces the K=0.36 fit in BezierBench):
- For a CP P with neighbours A (previous) and C (next):
  `V = min(|PA|, |PC|) · (unit(C−P) − unit(A−P))`.
- Handles are `P ± 0.2·V`. Pointed CPs and end CPs get zero handles.
- Segments are cubic Béziers (0x481340).
- Each segment is sampled `max(1, round(chord))` times, about 1 per px (0x481b90).
- Pressure is interpolated by arc length and clamped to 0..2.
- The samples go through the dab spacer 0x4787b0 with the stroke's own size, density and edge (renderer 0x4815c0).

**The tools.** From language.conf and the manual; behaviour, not traced code.

| tool | what it does |
|---|---|
| Pen | records a freehand stroke as CPs |
| Line | click points; makes Pointed CPs |
| Curve | click points; makes Rounded CPs. Enter, double-click or right-click finishes; Ctrl+Z undoes the last CP |
| Eraser | cuts strokes |
| Weight (Param) | changes a stroke's size |
| Color | sets a stroke's colour to the current colour |
| Pressure | drag on a CP: left lowers its pressure, right raises it |
| Edit (EditCP) | see below |

The Edit tool's operations, which every linework tool also gets with modifier keys:

| key | operation |
|---|---|
| Ctrl+drag CP | move it |
| Ctrl+drag curve | add a CP |
| Shift+drag | deform the stroke around its anchors |
| Shift+Alt+click | toggle anchor |
| Alt+click | delete CP / curve |
| Shift+Alt+drag | move the stroke |
| Shift+Ctrl+drag | duplicate the stroke |
| Shift+Ctrl+drag between end CPs | join two strokes |
| Shift+Ctrl+Alt+click | delete the stroke |
| Ctrl+Alt+click CP | toggle Pointed / Rounded |

**Layer model** (file fields verified, behaviour from the manual):
- **Types:** 3 normal, 5 linework, 6 mask, 8 set (folder). A layer's folder is in `pfid`; `fopn` = set expanded.
- **Visibility** is the eye. The red pin = "moving group" (move/transform together).
- **Header fields:** opacity 0–100, preserve opacity, clipping (to the layer below's alpha), blend fourcc.
- **Selection Source:** one layer, saved as canvas tag `wsrc`, is the reference for Bucket and Magic Wand when Target = "Selection Source".
  - The other targets are Working Layer and All Image.
  - Wand modes: Transparency (Strict), Transparency (Fuzzy), Color Difference, each with a tolerance ("Transp diff. ±23" in Rob's screenshot) and anti-aliasing.
- **Paper texture / Fringe effect:** per layer (`texn`/`texp`, `peff`).
  - These are baked into the pixels on merge and on PSD export.
- **Blend modes**, from the manual:
  - Luminosity ≈ Linear Dodge, but colours it more strongly;
  - Shade ≈ Linear Burn;
  - Lumi&Shade = Luminosity above 50% and Shade below;
  - Binary Color thresholds RGB with the layer opacity as the threshold.
- **Brush drawing modes** (ini `drawmode`): Normal, Vivid, Deep, Multiply. These are the
  ctx+0x178 branches in 0x479330.

## 2d. Magic Wand / Bucket (traced 2026-11-28)

The model is `docs/sai/sai_fill.py`.

**Click handler (0x494f00).** Bucket is tool kind 24; everything else here is the Magic Wand. It
builds one job and runs it in the background. Tool fields:

| offset | ini key | values |
|---|---|---|
| +0xf4 | FillMode | 0 Strict, 1 Fuzzy, 2 Color |
| +0xfc | SourceMode | 0 Working Layer, 1 Selection Source, 2 All Image |
| +0x100 | Threshold | 0–255 units; "Transp diff ±23" = 23 |
| +0x104 bit 0 | Antialias | |

- **Sampler**, chosen by the source layer's type: normal 0x493250; mask/other 0x493290 / 0x493310; All Image composite 0x493390.
- **Writer**:
  - Bucket: 0x494350, or 0x494440 when the layer has Preserve Opacity;
  - Wand: 0x493d80, or 0x494050 in one selection mode.

**Per 32×32 tile (0x494570).**
1. A class map, with s = the seed pixel's value:
   - Strict (0x4934d0): `v = alpha−128`; where `|v−s| < thr` set `v = s`.
   - Fuzzy (0x493590): the same, but on **alpha averaged over 5×5** (`sum·0xA3E>>16`).
   - Color (0x4937f0): `in` = every byte B, G, R, A within `|c−seed| ≤ thr`.
2. Direction masks:
   - Strict (0x4938c0): may flow P→N if `v[N] > v[P]` **or** `v[P] == s`.
   - Fuzzy (0x493a60): if `v[N] ≥ v[P]`.
   - Color (0x493bf0): if `in[P] && in[N]`.
3. A 4-connected scanline span flood with a span queue (0x4946d0).

**Why SAI fills tuck under lineart.** The transparency modes spread through the seed-like area,
then keep climbing the alpha gradient of a line's antialiased edge and stop at its ridge.
- Verified on a synthetic 12 px soft line: Strict and Fuzzy fill up to the centre pixel (alpha 255).
- Color Difference stops where alpha first differs.
- Fuzzy's 5×5 blur closes line gaps of about 2 px.

**Not traced yet (fill):**
- the anti-aliasing step and the exact writers (how the colour is laid down, the preserve-opacity variant);
- whether the Color mode compares premultiplied or straight 8-bit values.

## 2e. Layer blend modes (traced 2026-11-28)

The model is `docs/sai/sai_blend.py`.

**Index.** The fourcc becomes an index at layer+0x50 (0x461f34); opacity is at +0x51:

| index | fourcc | mode |
|---|---|---|
| 0 | pass | Pass-through |
| 1 | norm | Normal |
| 2 | mul | Multiply |
| 3 | scrn | Screen |
| 4 | over | Overlay |
| 5 | add | Luminosity |
| 6 | sub | Shade |
| 7 | adsb | Lumi & Shade |
| 8 | cbin | Binary Color |

**Kernel tables.** 0x539880 / 0x5398c0 hold the 8-bit display kernels; 0x539900 / 0x539940 the
16-bit kernels, for merging and export. Each table has the same 9 formulas in MMX and 15-bit fixed point.

**Formulas.** All premultiplied; S has already been multiplied by layer opacity (0..256).
- **Normal and Pass-through:** `S + D(1−Sa)`.
- **Multiply, Screen, Overlay:** exactly the W3C/Photoshop premultiplied formulas (verified numerically).
- **The SAI-specific three** all end with `+ Sc(1−Da)`:

  | mode | formula | ≈ Photoshop |
  |---|---|---|
  | Luminosity | `min(Dc + Sc·Da, Da) + Sc(1−Da)` | Linear Dodge |
  | Shade | `max(0, Dc − Da(Sa−Sc)) + Sc(1−Da)` | Linear Burn |
  | Lumi & Shade | `clamp(Dc + Da(2Sc−Sa), 0, Da) + Sc(1−Da)` | Linear Light |

  - Photoshop blends the *result* back by source alpha. SAI adds the premultiplied source and
    only then clamps.
  - So semi-transparent paint hits harder. Test: D = (0.8, 0.4, 0.2), grey 0.5 @ 50%.
    Luminosity gives R = 1.0 vs PS 0.9; Shade gives G, B = 0.15, 0.0 vs PS 0.2, 0.1.
- **Binary Color.** Before compositing, the layer is thresholded (0x496ae0) and then composited
  as Normal at 100% (the kernel ignores opacity):
  - alpha → 1 if `A > 255·(1−op)`;
  - each channel → 1 if straight `C > op` and the alpha passed, else 0.
- **Da'.** The backdrop alpha OR'd with a per-call flag, presumably "over opaque paper".

## 2g. Sets, clipping groups and masks (traced 2026-11-28)

The model is `docs/sai/sai_composite.py`.
- Checked against the thumbnail SAI saved in `New Canvasx.sai`: mean |Δ| 0.4%. This confirms set
  nesting, hidden layers and partial opacity.
- Clipping, masks and pass-through sets are not yet checked against SAI output, because none of
  Rob's files use them.

**How the plan is built.** The recursive builder 0x497d70 walks one tree level bottom→top and
emits up to 1024 ops of 32 bytes. Setup 0x49c390 maps each op type to a sampler and a combine
function. Flags:
- visible = `+0xac & 0x80`;
- clipping = `+0xac & 0x40`;
- the mask sublayer is at `+0x150`, enabled when `mask+0x59 != 0`.

**Clip state** (from this layer's clip flag and the next layer's):

| state | meaning |
|---|---|
| 0 | none |
| 1 | base |
| 2 | clipped, more follow |
| 3 | last clipped |

**Plain layer** (state 0):
- op 1 blends `layer × mask` with its mode and opacity;
- op 2 is a plain copy, when it is the first Normal 100% layer in an empty buffer.

**Clipping group:**
- op 3 copies the **base** into a private buffer.
- Each clipped layer is blended into that buffer by op 4, using the **clipped kernel table**
  0x5398c0. That table is the normal formula *minus* the `S·(1−Da)` term, i.e. **source-atop**:
  the group's alpha is the base's alpha.
  - Normal: `D(1−Sa) + S·Da`.
  - Multiply: `D(1−Sa) + S·D`.
- After the last clipped layer, op 14 blends the whole group onto the target with the
  **base's** mode and opacity.
- A hidden base hides its clipped layers too.

**Set (folder), any mode but Pass-through — isolated:**
- op 5 clears the set buffer (layer+0x30);
- the children are composited into it recursively;
- op 13 multiplies by the set mask (0x496a30);
- the buffer is then treated as a layer: ops 6/7 normally, 8/9 when it is a clip base or clipped.

**Pass-through set:**
- The children are composited straight onto the current target.
- With a mask: op 10 snapshots the target, and op 11 sets
  `target = snapshot + (result − snapshot)·mask` (0x496750).
- The plan carries **no opacity** for pass-through sets.

**Layer mask** (sublayer type 6, in `sublayers/`):
- a 16-bit weight per pixel;
- it multiplies the layer's (or set's) pixels before blending (sampler 0x498d10 → 0x496a30).

**Not traced yet:**
- Preserve Opacity inside the brush kernels;
- the paper texture and Fringe layer effects;
- how the linework Eraser cuts strokes;
- the anchor-based deform maths.

## 2f. Brush texture, edge-map shapes and the Sugi watercolour presets (traced 2026-11-28)

**Correction to 2b.** Dabs are *not* pixel-snapped.
- The radial mask is built at a whole-pixel centre, then splatted with 4 bilinear weights for the
  sub-pixel offset (0x473a60 writes them to ctx+0x254..0x260; 0x474790 applies them).
- Splatted dabs are **added** (saturating) into a stroke coverage buffer.
- The colour mixer and pixel kernel consume that buffer every N dabs (ctx+0x104 counter vs
  ctx+0x108), and the Quality slider sets N.

**Brush texture** (`texnam`/`txval`; brushtex.conf, square greyscale), applied in 0x474790:
- `m = max(0, m − T(x,y) · k)` with `k = (txval·2.56 · D) >> 9`, i.e. about `T · txval% · density`.
- T is tiled with `x & (w−1)`, `y & (h−1)` in **document coordinates**, so the grain stays put
  while the brush moves.
- Bright texels remove paint.

**Edge-map brush shape** ("Form"; brushform.conf type 1, `blotmap\`), path 0x47bf3c:
- The tip is a linear cone (profile table app+0x1a74) of amplitude A, ramped over the whole radius.
  The dab is 1.5× the nominal size, because the mode-1 tip tables use ramp 0x100.
- The canvas-anchored bitmap is subtracted: `bmp · strength · 0.16`.
- The result is clamped to a window chosen by the tip button and rescaled to 0..D:

  | button | A | window |
  |---|---|---|
  | 0 | 0x1600 | 0x300..0xAFF |
  | 1 | 0x1200 | 0x300..0x6FF |
  | 2 | 0xC00 | 0x100..0x1FF |
  | 3 | 0x1800 | 0x300..0x12FF |

- So the bitmap's dark areas survive the threshold and become ragged edges and holes. The harder
  buttons use narrower windows, which give crisper ragged edges.

**Marker mixer (0x47ab70).**
- With mode Normal, Blending 0 and Persistence 0 it takes a fast path: the colour is just the brush
  colour at the dab's alpha (ctx+0x210/0x218).
- Otherwise it is the same pickup / persistence mixer as Brush.
- Its kernel (0x475fe0) only accepts a pixel change that raises alpha, then pulls the colour
  toward `brush · newAlpha`.

**Drawing mode "Multiply"** (ini `drawmode=2`, path 0x4798a4):
- The brush colour becomes `brush × canvas straight colour`.
- It is lerped back to the plain brush colour by the canvas's transparency.
- So the colour darkens only over existing paint.

**The Sugi watercolour presets.** These are Rob's SAI 1 settings, from
noseclub.bluwiikoon.art/sugiwatercolours.shtml. The model is `docs/sai/sai_sugi.py`, demoed with
the real bitmaps from Downloads.

| | OldSugi (lines) | OldWater (colour) |
|---|---|---|
| tool | Marker | Watercolor |
| mode | Multiply | Multiply |
| tip button | 0 (soft) | 1 |
| size | 10 px, min 30% | 135 px (×5.0), min 0% |
| density | 100 | 74, min 0, max prs 100% |
| form | Crust 76 | Acrylic 50 |
| texture | Bark2 62 | Acuarelle 95 |
| blending / dilution / persistence | 0 / – / 16 | 53 / 23 / 61, Keep Opacity on |
| smoothing prs | – | 13% |
| quality / edge hardness | 3 / 8 | 2 / 50 |
| hard↔soft | 200 | 200 |
| pressure | size | density + size |

What makes the look:
- **OldSugi:** the Crust form tears the line edge, and Bark2 grain punches holes. Marker never
  thins existing ink. Multiply plus light persistence lets lines darken where they cross.
- **OldWater:** Acrylic gives the blotchy wash shape and Acuarelle at 95% the paper granulation.
  Dilution 23 thins the wash; Blending 53 / Persistence 61 drag colour. Below 13% pressure it only blurs.
- **The guide's workflow:** a grey canvas, a white base layer under the lines, pale muted colours
  layered light to dark, a paper texture on the colour layer, and a blurred 40% copy of the lines
  clipped to the colour.

**Port checklist for Lossy** (`sai_sugi.py` simplifies all three):
- the N-dab batching (Quality);
- Watercolor's wet box-blur buffer (2b);
- the exact integer rounding.

## 3. How to get the exact maths

SAI only runs as admin here, so it cannot be driven by computer use. Two routes:

1. **Black-box (recommended first).** Rob paints a small test card in SAI and saves it, and
   `saidump.py` gives the exact premultiplied pixels to fit a model against:
   - one stroke per parameter sweep: Blending 0/50/100, Dilution 0/50/100,
     Persistence 0/50/100, Keep Opacity on/off;
   - each stroke dragged across a two-colour stripe;
   - a mouse straight-line stroke (Shift+click) gives constant pressure.
2. **Disassembly.** sai.exe is an unpacked 32-bit PE (`.text` 1.07 MB) and capstone is
   installed. Find the brush loop by following the ini key strings (`water`, `stretch`,
   `blend`) to the tool struct offsets, then to the code that reads them. This route is
   slower, but exact, and it settles the cases a fit leaves ambiguous.
