# PhotoCraft tool inventory and Lossy Layers counterparts

Updated behavior and remaining gaps are specified in the
[complete web porting plan](photocraft-porting-plan.md). Current branch validation
is recorded in [layer-task-validation.md](layer-task-validation.md); earlier
verification descriptions below are historical, not a new full-parity claim.

Source inspected 2026-10-12: `C:\Users\39389\Documents\XuanZhi9\photocraft\crates\ui-egui\src\state.rs`, enum `Tool` at lines 7–62, `Tool::ALL` at lines 68–115 (47 variants). The older `E:\photocraft-main` path is absent. This maps actual registered editing tools, not a claim of complete PhotoCraft behavior or format parity.

| PhotoCraft variant | Lossy Layers counterpart / limitation |
| --- | --- |
| Move | Move |
| RectMarquee | Rectangular Marquee |
| EllipseMarquee | Elliptical Marquee |
| Lasso | Lasso |
| PolygonLasso | Polygonal Lasso |
| MagneticLasso | Magnetic Lasso; local RGB edge attraction, edge map capped at 1600px; no global intelligent-scissors solver |
| MagicWand | Magic Wand |
| Crop | Crop |
| Eyedropper | Eyedropper; clean composite with alpha-weighted averaging |
| Ruler | Ruler; document distance, deltas, angle |
| Note | Note; persistent document markers, text editor/list, delete and Undo; shown while Note/Count active |
| Count | Count; persistent numbered markers, total/list, delete/reset and Undo; shown while Note/Count active |
| Brush | Brush |
| PixelBrush | Pixel Brush; hard square tip, exact pixel row coverage; no SAI pixel-perfect corner pruning |
| SaiBrush | Not implemented; current Brush presets do not reproduce the SAI watercolor engine |
| Linework | Not implemented; requires editable linework layers |
| Eraser | Eraser |
| BackgroundEraser | Background Eraser; fixed stroke-start colour sample with tolerance, soft brush edge |
| MagicEraser | Magic Eraser; contiguous/global colour erase |
| Gradient | Gradient |
| PaintBucket | Paint Bucket; contiguous/global colour fill |
| Type | Text; raster text layer with font family/size/weight, no persistent editable typography |
| Hand | Hand |
| Zoom | Zoom |
| SpotHealing | Spot Healing; nearby ring-colour blend for small defects; no content-aware reconstruction |
| Healing | Healing Brush; sampled detail with local destination-colour blending; not a Poisson solver |
| CloneStamp | Clone Stamp; Alt-click source on the same active layer/target |
| HistoryBrush | History Brush; pins latest pre-edit Undo layer state, restores in document alignment; button repins source |
| Blur | Blur; local alpha-weighted 3×3 smoothing |
| Sharpen | Sharpen; local unsharp contrast |
| Smudge | Smudge; displaced local pixel blending, no wet-media simulation |
| Dodge | Dodge; local lightening, no tonal range selector |
| Burn | Burn; local darkening, no tonal range selector |
| Sponge | Sponge; local desaturation of pixels, unavailable on alpha masks |
| QuickSelection | Quick Selection |
| ObjectSelection | Object Selection |
| Pen | Not implemented; requires editable path data |
| PathSelection | Not implemented; requires editable path data |
| Rectangle | Rectangle; raster shape |
| EllipseShape | Ellipse Shape; raster shape |
| Triangle | Triangle; raster shape |
| Polygon | Polygon; regular 3–12 sides, raster shape |
| Line | Line; raster stroke |
| CustomShape | Custom Shape; star, arrow and heart raster presets; no imported SVG paths |
| Slice | Not implemented; requires slice metadata and region export |
| SliceSelect | Not implemented; requires slice metadata |
| Plugin | Not implemented; requires the PhotoCraft brush plugin host contract |

Transform is additionally exposed as a dedicated tool in Lossy Layers, although PhotoCraft exposes transform through commands rather than a `Tool::ALL` variant.

## Transform and annotation behavior and verification

Transform moves, resizes independently along each axis, and rotates the whole active layer and its mask. It does not limit itself to selected pixels. Shift constrains aspect ratio or snaps rotation to 15 degrees. Enter applies as one Undo step; Escape cancels the draft, while switching tools or interacting with the sidebar commits it. Translation and uniform scaling retain the original bitmap and layer scale; rotation and nonuniform scaling rasterize once from the immutable source used throughout the preview. This does not implement PhotoCraft's perspective, skew or editable quadrilateral transforms. Rasterized output is bounded to 32 megapixels and 16384 pixels per side.

Note and Count use optional `DocState.annotations` metadata stored in project format 4. Versions 1–3 remain readable. The markers never enter the clean/compressed artwork or flat-image export; they appear as canvas chrome only while Note or Count is active. Cropping translates metadata with the document. Creation, note edits, deletion and count reset are undoable. Magnetic Lasso follows nearby RGB contrast edges within its Width radius; it closes on Enter, a spatial double-click, or the first point, and supports selection modes and feathering.

With the local dev server running, `node scripts/run-browser-cdp-checks.mjs transform-regression transform-app-regression magnetic-lasso-regression annotations-regression annotations-app-regression` reproducibly runs 24 synthetic browser check groups. It uses real wall-clock time so animation frames execute normally; the dump-DOM runner's virtual clock can advance timers before pending overlay animation frames. The checks cover actual transform pointer dispatch, drawn handle and preview pixels, mask rotation, commit/cancel and Undo/Redo, sidebar and external-command interactions; real composite edge snapping and selection modes; annotation text/count operations, canvas chrome isolation, project format 4 PNG/metadata round trips, older-format compatibility, validation and crop/reset behavior. They do not establish photographic segmentation/retouch quality, large-image performance or complete PhotoCraft feature parity.

## Raster tool behavior and verification

The new fill/erase and retouch tools respect the document selection transformed into the active layer's coordinates. Retouch previews own a separate canvas until release; Escape discards the preview, and release creates one Undo step. Clone/healing source coordinates must match the active layer and edit target. History Brush pins a source snapshot when activated, keeps it across strokes, and offers a button to choose the latest Undo source again. Shapes and pixel strokes preserve a lazy paint layer's original canvas during preview and cancel, then grow it only on commit; Undo restores the original lazy surface. Text creates a separate raster layer, bounded to 8 megapixels and 512 lines; the options explain clipping for longer text.

`node scripts/run-browser-checks.mjs raster-tools-regression` runs synthetic actual-canvas tests in headless Chromium: fill selection/scale/offset and undo/redo; eraser alpha; eyedropper color; clone source/preview/undo; retouch cancel and tonal change; other retouch modes completing; all six shape tools; lazy shape compositor preview/cancel/undo; text layer undo; ruler length; exact pixel-brush coverage and undo; pinned History Brush restoration; three Custom Shape presets; mask alpha retouch and original-mask Undo. These establish raster behavior on synthetic inputs, not photographic retouching quality, AI segmentation quality, UI gesture ergonomics, or performance on large images.
