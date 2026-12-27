# Lossy: bring the browser version to cphoto's speed

Step plan for Gemini, 2026-12-27. Code only.

## 0. Read this first

**Goal.** In the browser, Lossy should feel like cphoto (our C/D3D11 editor): a command returns at once, pan, zoom and brush never wait, and the cost follows what is on screen, not the size of the document. This must hold for ordinary files (about 6,000 px, a few hundred layers) and for big ones (up to 30,000 x 30,000 px, thousands of layers).

**The one idea behind cphoto:** *nobody waits for pixels they cannot see.* A command records what has to be done. Visible tiles are computed first, the rest when the program is idle. Zoomed-out views read small copies, never full tiles. The old picture stays up until the new one is ready.

**For orientation only,** cphoto's own figures from its `docs/PLAN.md`: Invert/Levels on 30,000 x 30,000 returns in 3-6 ms and is visible in 5-16 ms at 100% or 28-75 ms zoomed out; a blur returns in 9-14 ms. A browser has extra copies between threads, so these are a direction, not a requirement to prove.

### Rules

1. **No tests, no benchmarks, no measuring scripts.** Do not write, run or update any. Rob tests by hand. Existing test pages may go out of date; list the ones you think are affected, do not edit them.
2. The code must compile: `node node_modules/typescript/bin/tsc --noEmit`. If you change Rust, rebuild with `scripts/wasm-store/build.mjs`. If you cannot build, say so; do not commit a stale `.wasm`.
3. **Browser first.** No Tauri-only code. Everything must also run without `SharedArrayBuffer`. Desktop comes later.
4. Each part has a flag in `src/core/flags.ts`, **on by default**, so Rob can compare with `?perf=-name`. The old path stays behind the flag until Rob says to remove it.
5. If the WASM store or the GPU engine is unavailable (opaque origin, lost device, no WebGPU), fall back to today's path. Never show an error for that.
6. Work on the parts **in order**. After each part: commit locally, write a short report (files changed, flag, what is unfinished, what Rob should try by hand), and **stop** until Rob answers. Do not push: `main` deploys the public site.
7. **Base branch: `review/lossy`** (worktree `E:\ll-review`), after Rob has committed it. It holds undo and canvas-size fixes this plan relies on. Do not touch the uncommitted SAI work in `Desktop\lossy-layers`, or the stashes.
8. Keep file formats, `localStorage` keys (`lossy-layers.*`), the clipboard mark and undo behaviour unchanged.
9. Line numbers are from `review/lossy` on 2026-12-27. Trust the function name over the number.

### What Lossy already has: extend it, do not rewrite it

- Immutable copy-on-write tiles, 256 px (`src/core/tiles/surface.ts`). History shares them.
- Tile store in a worker: raw, then LZ4, then OPFS (`src/core/tiles/wasmTier.ts`, `src/core/tiles/fx/worker.ts`, `native/fx-tiles`), with a pool of compression workers.
- WebGPU engine **inside that same worker** (`src/gpu/engineRuntime.ts`, `src/gpu/compositor.ts`): damage rectangles, cached nodes for groups and styled layers per power-of-two step, batches of 64 plain layers, kept prefix below an edited layer.
- Brush commits as coverage in WASM; Move and Free Transform only change the layer's placement.

### What is missing

| cphoto | Lossy today | Part |
|---|---|---|
| Reads only the tiles a job needs | Most commands load the whole document; a frame asks for every tile of each visible layer | 1 |
| An undo step costs only what changed | Every step walks all tiles of all layers | 1 |
| Small copy of each tile | None; a zoomed-out view reads full tiles | 2 |
| Old picture stays until inputs are ready | A frame waits for every new tile, visible or not | 3 |
| Tile work on all cores | One tile after another, or canvases on the main thread | 4 |
| Deferred tiles | Results are complete before they appear | 5 |
| Recipes drawn by the card | Only for adjustment layers | 6 |
| One difficult layer goes to the CPU | The whole document goes to the CPU | 6 |
| Pool of finished view tiles, index of layers per tile | One frame with a margin, recomposed when left; all layers walked | 7 |
| Under / moved / over while dragging | Prefix below only | 8 |
| Thousands of layers moved or transformed as one picture | Every layer written, checked and sent again on every pointer move | 8 |
| Alt+drag selects only layers completely inside the box | Alt+drag duplicates; the box works with whole tiles | 8 |
| Dabs in SIMD, large brushes finished later | TypeScript on the main thread | 8 |
| Effects refreshed later | Partly (`nearest`, `leafPatch`) | 9 |
| Memory rules that know what is rebuildable | Separate limits per cache | 10 |
| Selection, clipboard, save, history off the hot path | Partly | 11 |

---

## Part 1. Stop loading what nobody needs

Flags: `narrowReads` for 1.1 to 1.3, `cheapHistory` for 1.4, `oneRepaint` for 1.5, `lazyCrispText` for 1.6. Large effect for the work. Do this first; report after 1.3 and again after 1.6.

### 1.1 Commands must not decode the document

**Now:** `runCommand` in `src/ui/app.ts` (about line 2993) calls `prepareLayers(read)` before every command that is not in `NO_PREPARE`. The default for `read` is **all layers**. Commands marked `tileNative` skip this only when a side is above 16,384 px, so ordinary documents take the slow road.

**Write:**

1. Change the command type (`src/commands/types.ts`) so `reads` is `'none' | 'active' | 'selection' | 'document'`.
2. `direct` becomes true for every `tileNative` command, whatever the size.
3. Go through every registered command and give it the smallest correct `reads`. Commands that only change properties, order, visibility or the view get `'none'`. Then delete `NO_PREPARE`.
4. A command without `reads` keeps today's behaviour (`'document'`), so a forgotten one is slow, not wrong.
5. **Trap:** `TiledSurface.materialize()` draws what is loaded and fetches the rest later, so a command that reads `layer.canvas` without waiting gets holes. Before marking a command `'none'`, follow it to the pixels it reads. If it reads some, it must `await surface.ready(area)` for exactly that area.

### 1.2 A frame must ask only for the tiles it draws

**Now:** `renderView` in `src/gpu/compositor.ts`, function `tilesOf`:

```ts
const whole = !!graph || layer.kind !== 'group' && styleIsActive(layer.styles);
```

With the graph on (the default), a **plain** layer partly in view asks for all of its tiles, at 100% too. That fills the atlas, evicts useful pages, and can fail with "One layer needs more GPU pages than the atlas holds".

**Write:**

1. `whole` is true only for a layer whose own effects are being built, or whose pixels go into a cached group node.
2. For a member of a cached group, use the area of that group node, not the whole surface.
3. For a plain layer at root level, or inside plain pass-through groups, use the view rectangle plus padding through `regionToLayer`, as the non-graph branch already does. When only a damaged area is redrawn (`cull`), use that area.
4. The same layer can be read with two areas in one frame (cached group and direct). Key `inputs` by layer **and** area.
5. Build the page tables in `draw()` and in `drawPlainBatch` (`src/gpu/batch.ts`) from the listed tiles only, not from `surface.tiles`. Today they walk every tile of the surface per layer.
6. If one layer needs more pages than the atlas holds, draw it in several scissored strips instead of throwing.

### 1.3 Staging must not wait for hidden tiles

**Now:** `snapshot()` in `src/gpu/engineClient.ts` loads every new tile of the document (`await t.pending`, `ensureWasmTile`, `ensureHot`) before one frame can go out.

**Write:** send tile **descriptions** for everything, and pixels only for what is already at hand. Add `state: 'ready' | 'missing'` to `EngineTile`. A missing tile has an id and size but no `storeId`, `bitmap` or `solid`. Await only tiles inside the wanted view. Load the others after the frame, in small batches, and hand them over through the existing `pendingSwaps` path. In the worker, a tile outside the view that is missing is ignored; inside the view, see Part 3.

### 1.4 An undo step must not walk the document

**Now:** in `src/core/history.ts`, `push()` copies every layer record (`capturePage`), then `retain()` puts **every tile of every layer** into a map and counts references one by one. It does the same when a step is dropped, undone or redone. `push()` also calls `store.revision()`, which joins all fields of all layers into one long string (`pageRevision` in `store.ts`). So a small stroke pays for the whole document before anything else happens, and no later part can hide it.

**Write:**

1. Count references per **surface version**, keyed by surface object and `tilesVersion`. Walk the tiles only when a key is seen for the first time or leaves for good, and do that walk in an idle slice. Count canvases the same way.
2. In `capturePage`, reuse the layer record of the previous step when nothing in it changed. Compare with `sameRecord`, which looks at **every** field. Do not use `layerRev` for this: it covers what is drawn, so a rename or a lock would be lost on undo.
3. Replace the string in `revision()` with the document token of `src/core/revisions.ts`. Keep `metaKey` for the fields the token does not cover, and call it only where `abandonIfUnchanged` already does.
4. A deferred tile (Part 5) counts for what it holds, not for a full tile.
5. Undo and redo replace only layers that differ, and pass their ids to the engine.

### 1.5 One change, one repaint

**Now:** `store.emit()` runs `LayerPanel.render()` synchronously over all layers, for every change. `refresh(false)` in `src/ui/app.ts` renders at once. A command that does both, or emits twice, pays several times before it returns.

**Write:**

1. `emit(reason, changedIds?)` only records. The Layers panel, pages panel, tool sync and history panel run once, in the next animation frame. The canvas goes first.
2. `refresh(false)` updates immediately the state callers read straight after it (document size, camera, `viewport` geometry) and leaves drawing to the same frame. Check its callers one by one: the comment above it says why it is synchronous today.
3. With `changedIds`, the panel updates those rows. Without it, it does what it does today.
4. Remove the setTimeout special case in `queueRender` once this works.

### 1.6 Text at screen resolution

**Now:** `crispTextScene` in `src/core/compositor.ts` runs before every engine frame and draws **every** visible text layer again with the 2D canvas on the main thread when the zoom changes, including text outside the view. `aligned` text is also redrawn when a pan changes the sub-pixel position.

**Write:** skip text outside the view plus a margin. During zoom and pan show the pictures already made, scaled. Draw exact text after 100 ms at rest, visible layers first, at most 4 ms per frame. Pan in whole screen pixels so that `fx` and `fy` do not change.

---

## Part 2. Small copies of tiles

Flag: `tileMinis`. This makes zoomed-out views, thumbnails and previews cheap.

### 2.1 The data

For each stored tile keep two reduced pictures, **averaged in premultiplied colour**:

- `m4`: 1/4 size, 64 x 64 px, 16 KB
- `m16`: 1/16 size, 16 x 16 px, 1 KB

Edge tiles are smaller: size is `ceil(w / 4)`, `ceil(h / 4)`. Average only pixels that exist.

A full 30,000 x 30,000 layer has 118 x 118 tiles, so about 218 MB of `m4`. They need their own budget: drop `m4` first, oldest first; keep `m16` as long as the tile lives.

### 2.2 Where

1. New `native/fx-tiles/src/mini.rs`: `mini4(rgba_straight, w, h, out)` and `mini16(mini4, ...)`. Export as `fx_mini` in `wasmio.rs`, wrap in `src/core/tiles/fx/glue.ts`. `mip.rs` already has the correct premultiplied average to copy from.
2. New `src/core/tiles/fx/minis.ts` in the store worker: `Map<storeId, { m4?: Uint8Array; m16: Uint8Array }>`, in ordinary JS buffers cut from 1 MB slabs, **not** in WASM memory (limited to 4 GB).
3. Make minis when pixels enter the store: `put`, `commit`, `blend`, and the kernels of Part 4. Remove them in `evict`.
4. If a mini is missing (older tile, dropped `m4`), make it from the stored tile in an idle slice.
5. In the same pass over the pixels, find out whether the tile is **one single colour** and what its `alphaBox` is. Return `{ wasmId, solid?, alphaBox }`. The main thread then sets `tile.solid` and releases the stored copy. Today only white and empty are recognised (`tileOfCanvas` in `ops.ts`), and brush commits never collapse to a solid tile.

### 2.3 Reading them on the GPU

1. In `src/gpu/pages.ts` a page may hold one full tile, **16 `m4`**, or **256 `m16`**. Add a sub-allocator with a free list per kind, a key of `(tileId, level)`, and LRU per slot; free the page when all its slots are free.
2. Encode a slot in one `u32`: bits 0-21 page, bits 22-29 sub-slot, bits 30-31 level (0 full, 1 `m4`, 2 `m16`). `pages.slot(id, level)` returns this value.
3. In the shaders of `compositor.ts` (`samplePixel`, `pixels`) and `batch.ts` (`sample`), pass the wanted level per surface. Convert the layer position with `qL = (q + 0.5) / f - 0.5`, `f` = 1, 4 or 16; then do today's four-point filter in level pixels with cells of `256 / f`. All four samples must come from the same level.
4. Choose the level from `view.scale * maxScaleOf(layer)`: above 0.25 full tiles; from 0.25 down to 0.0625 `m4`; below that `m16`. For full tiles between 0.25 and 0.5, average four samples spread over the screen pixel, otherwise thin lines flicker.
5. If only another level is in the atlas, use it for this frame and queue the right one. All tiles of one layer in one draw share a level; upload the missing ones at the level chosen.
6. Styled layers and groups: at steps of 1/4 and below, build their nodes from minis too. Scale effect sizes with the step as `leafFrame` already does.
7. The picture of zoomed-out views will change slightly, because it becomes properly averaged. That is intended.

### 2.4 Other readers

Layer thumbnails (`src/ui/layerPanel.ts`, `assignThumbnail`), page previews (`src/ui/pagePreviews.ts`), the selection preview and filter dialog previews (`proxyOf` in `src/filters/tiled.ts`) should build their picture from minis through a new store message `minis(ids, level)`. None of them should decode full tiles.

---

## Part 3. Never wait for a missing tile

Flag: `tileReadiness`.

1. In `renderView`, split the tiles to draw into ready and missing, **without** awaiting store decodes on the frame path.
2. If the inputs of an area are missing, do not draw that area: keep what the last frame shows there. The compositor already keeps its last frame (`this.shown`) and scissors to a damaged rectangle. Replace the single rectangle with a **set of 256 px screen cells**: each cell is current, dirty or waiting.
3. Only cells whose inputs are all ready are redrawn. A cell never mixes a new layer with an old one below it, so no half-finished picture appears.
4. If there is no earlier picture for a cell (first frame, new area after a pan), choose in this order: a view tile of another level (Part 7), minis of the layers, the document preview, the matte.
5. Requests for missing tiles go into one queue in the worker, ordered: visible at the pointer, rest of the view, margin. Coalesce by tile; drop requests that left the view.
6. When tiles arrive, schedule one frame. Do not schedule a frame per tile.
7. The same on the main thread's CPU route: `Tile.previous` (`surface.ts`) already draws the old tile. Set it for every in-place change of the same position. **Do not set it** when the result sits elsewhere (flip, move, crop).
8. Remove "the engine refuses the whole frame" for reasons that belong to one tile. A missing tile is normal, not a failure.

---

## Part 4. Pixel work on all cores, away from the main thread

Flag: `kernelPool`. Part 5 depends on it.

### 4.1 One door for tile work

New `src/core/tiles/fx/kernelPool.ts` and `kernel.worker.ts`, started by the store worker, modelled on `compressPool.ts` and `compress.worker.ts`. Size: hardware threads minus 3, between 2 and 8.

```ts
interface KernelJob {
  kernel: KernelId;
  params: number[] | ArrayBuffer;      // plain numbers or a table, never a function
  input: ArrayBuffer;                  // straight RGBA block, halo included
  blockW: number; blockH: number;
  cropX: number; cropY: number; w: number; h: number;
  coverage?: ArrayBuffer;              // selection for this tile, one byte per pixel
  original?: ArrayBuffer;              // needed with coverage or locked transparency
  lockAlpha?: boolean;
}
interface KernelResult { rgba?: ArrayBuffer; solid?: number; alphaBox: AlphaBox | null; m4: ArrayBuffer; m16: ArrayBuffer }
```

The store worker reads the inputs, builds the block and sends it **transferred, not copied**. The kernel worker returns pixels, minis, box and solid colour together. Each worker reuses its buffers; no allocation per tile once warm. Return used buffers with the reply, as brush commits already do with `returnCoverage`.

### 4.2 Kernels in Rust

New `native/fx-tiles/src/kernels.rs`, exported in `wasmio.rs`, straight RGBA8, written with `core::arch::wasm32` SIMD plus a scalar version. Enable `simd128` for the build in `scripts/wasm-store/build.mjs`. All current WebGPU browsers support it.

- `lut3`: three 256-entry tables. Covers `invert`, `levels-io`, `curves`, `posterize`
- `levels` (brightness, contrast, saturation, hue), `threshold`, `hue_sat`, `gradient_map`
- `flip_h`, `flip_v`, and `shift` (one tile made from up to four)
- `fill`, `erase`, `blend_over` with coverage and opacity
- `box_blur`, `gaussian` (already in `region.rs`), `motion_blur`, `unsharp`, `high_pass`
- `mask_combine`, `mask_invert`, `mask_threshold` for selections
- `resample` through an affine matrix, bilinear and box-reduced

Take the arithmetic from the TypeScript filters (`src/filters/builtin.ts`, `extra.ts`, `blurKit.ts`), rounding included. Pixels with zero alpha stay `0,0,0,0`.

Filters without a kernel run their existing TypeScript in the kernel worker through `OffscreenCanvas`, like `src/filters/filter.worker.ts`. Nothing becomes unavailable.

### 4.3 Use it

1. Rewrite `flipTiles`, `paintTiles`, `eraseTiles`, `fillTiles` (`src/core/tiles/ops.ts`) and `filterSurface` (`src/filters/tiled.ts`) as builders of kernel jobs. Remove the canvases, `getImageData` and `isTransparent` readbacks from their hot path.
2. A solid input with no selection is computed as **one pixel**, on the spot, without a job. Equal inputs with equal parameters give **the same `Tile` object** (map keyed by input tile id).
3. `bytesOfTile` in `residency.ts` reads a canvas on the main thread. Send a copy of the `ImageBitmap` to a kernel worker and read it there.
4. `applyFilter` and the dialog's OK (`src/ui/filterDialog.ts`) still have a whole-canvas route (`runFilterAsync` on `l.canvas`). Use it only when the layer has no surface. Everything else goes through tiles.
5. `renderQuad`, `renderPuppet`, `renderWarp` (`src/core/warp.ts`) already run in a worker for a whole picture. Let them render one output tile at a time from the input tiles that tile needs, on the pool.

---

## Part 5. Deferred tiles: commands return at once

Flag: `deferredTiles`. This is the centre of cphoto. Parts 1 to 4 exist to make it possible.

### 5.1 The recipe

In `surface.ts`:

```ts
interface TileRecipe {
  kernel: KernelId;
  params: RecipeParams;       // immutable, shared by all tiles of the command
  inputs: (Tile | null)[];    // tiles under the block, row by row; null = the surface's fill
  block: Rect;                // block position relative to the output tile
  coverage?: { selection: TiledSurface; x: number; y: number };
  cheap: boolean;             // pointwise, flip, shift, fill: cheaper to redo than to store
  depth: number;              // longest chain of unfinished inputs
}
```

`Tile` gains `recipe?: TileRecipe` and `outerBox?: AlphaBox | null`, a box that surely contains the pixels: the inputs' boxes grown by the reach. Use `outerBox` for culling; wait for the exact `alphaBox` only where a gradient or pattern overlay really needs it.

A tile has either pixels (`hot`, `warm`, `cold`, `wasmId`, `solid`) or a recipe, or both when it is cheap to rebuild. `inputs` holds real `Tile` objects, so their store handles stay alive. Drop `inputs` once the result is stored, unless `cheap`.

### 5.2 Building results

New `src/core/tiles/defer.ts`:

- `deferMap(surface, kernel, params, opts)`: pointwise
- `deferReach(surface, kernel, params, halo, opts)`: blurs, sharpen, edges
- `deferFlip`, `deferShift`, `deferCrop`: positions change, pixels do not. Whole-tile moves share the input tile and create **no recipe**
- `deferFill(surface, colour, opts)`: tiles fully inside the selection become solid at once; only edge tiles get a recipe
- `deferWhole(surface, job)`: see 5.5

Each returns a finished `TiledSurface` **synchronously**. The only work per tile is creating a small object. Tiles outside the selection are shared unchanged. Empty tiles stay absent when the kernel keeps empty empty; if it does not (for example a fill), use the surface's `fill` instead of thousands of tiles.

A full 30,000 x 30,000 layer means 13,924 tiles, so creating them must be cheap:

- `makeTile` calls `registerTile`, which creates a `WeakRef`, a finalizer entry and a timer for each tile. Register a deferred tile only when it receives pixels of its own.
- `params`, `coverage` and the kernel name live once per command. The tile holds a reference to that object and its own index, not a copy.
- The message to the worker is one command object plus typed arrays of ids, not one object per tile.
- Build the new `tiles` map in one loop. No sorting, no `await`, no bounds computation.

Limit chains: when `depth` would pass 16, ask for the inputs first and mark the new tile as depending on them.

### 5.3 The scheduler lives in the store worker

New `src/core/tiles/fx/scheduler.ts`, beside the engine, so a frame can ask for a tile without a trip to the main thread.

1. The main thread sends new recipes once (`op: 'defer'`), with input tiles named by store id, solid colour or another recipe's tile id. Send in chunks of 512, visible tiles first.
2. Order of work: 1. tiles the current frame waits for; 2. rest of the view; 3. margin; 4. tiles a reader explicitly awaits (`surface.ready(area)`: export, wand, colour picker): these go ahead of 2 and 3; 5. everything else in the current document.
3. Level 5 runs only when there has been no input for 300 ms, no stroke or drag is active, and memory is below its limit. Keep at most two jobs per worker in flight, so visible work can start immediately.
4. Tiles that belong only to undo states are never computed in the background.
5. When a tile is done: store it, hand it to the engine, tell the main thread `{ tileId, wasmId, solid?, alphaBox }`. Batch these messages, once per frame at most.
6. If a job fails, keep the recipe, retry once on the TypeScript version of the kernel, then report one status-bar message.
7. **A zoomed-out view must never cause full tiles to be computed.** A request says what it needs: `'mini'` or `'full'`. For `'mini'` the kernel runs on the inputs' **minis**: pointwise kernels unchanged, reach and radius divided by 4 or 16. If an input is itself a recipe, make its mini first, by the same rule. This is what lets cphoto show a filter on a 30,000 x 30,000 layer quickly.
8. A mini made this way is an approximation. Mark it `rough`. When the full tile is computed later, **always** replace the rough mini with the real average, even if one exists, and tell the engine. Kernels whose small version would look clearly wrong (dither, noise, halftone, pixel sort) do not make rough minis; keep the old picture for them.
9. The worker is one thread that also draws frames. Reading inputs, building blocks, `put` and `commit` run in slices of at most 3 ms, and a waiting engine message always goes first. `commit` in `fx/worker.ts` yields with nested `setTimeout(0)`, which browsers slow down to 4 ms each: use a `MessageChannel` there.

### 5.4 Every reader must understand a recipe

Make `ensureHot`, `ensureWasmTile`, `bytesOfTile` and `TiledSurface.ready` compute the recipe first. Then search for direct uses of `tile.hot`, `tile.wasmId`, `tile.solid === undefined` and `tile.pending` in `src/` and route them through these functions. Known readers: `surface.ts` (`draw`, `materialize`, `commit`, `extended`, `widened`), `selectionTiles.ts`, `effects/`, `io/lossyFile.ts`, `view.worker.ts` and `viewWorker.ts`, `compositor.ts` (`scanTile`), `retouch.ts`, `wand.ts`, `fill.ts`, `residency.ts`.

`commitMask` and `commit` on a deferred tile: request it at top priority when the pointer goes down, so a stroke on it is normally over finished pixels. If it is not ready, keep the stroke as coverage over the recipe tile until it is.

### 5.5 Work that needs the whole picture

Pixel sort, VHS, the `rasterBands` filters, Auto adjustments, liquify, content-dependent warps: one background job per command. The layer gets its new surface at once; its tiles carry a recipe pointing to the shared job; the old picture stays up until bands arrive. The status bar shows progress. Undo cancels the job. A second command on the same layer waits for the job inside the scheduler, not in the interface.

### 5.6 Commands to convert

| Command | Use |
|---|---|
| Invert, Levels, Curves, Posterize, Threshold, Hue/Saturation, Gradient Map | `deferMap` |
| Dither, scanlines, noise, vignette, ripple | `deferMap` / `deferReach` with absolute position in the parameters; noise needs a seed fixed at command time |
| Box, Gaussian, Lens, Surface, Motion blur, Unsharp, High Pass, Median, Emboss, Find Edges, Bloom, Chromatic | `deferReach` |
| Pixel sort, VHS, glitch, pixelate, halftone, zoom blur | `deferWhole`, unless the reach is small |
| Flip layer, flip canvas | `deferFlip` for every layer in one synchronous step. This removes the wait and the "did something change meanwhile" checks in `flipCanvas` |
| Fill, Clear, Cut, eraser through a selection | `deferFill` / erase |
| Canvas size, crop, `extended()`, `coverForPainting` | `deferShift` / `deferCrop`; aligned tiles are shared |
| Image size, rasterising a transform | `resample` recipe per output tile |
| Merge, flatten | Recipe per output tile that composes the members. Hide the members and show the result only when the view has no missing tile |

`src/core/store.ts` has its own whole-layer operations, which read `l.canvas` or `l.mask` even when the layer has tiles. Convert these too:

| In `store.ts` | Now | Use |
|---|---|---|
| `mergeDown`, `mergeLayers`, `mergePixels`, `applyAdjustmentTo` | Whole canvases up to 16,384 px; tiles only above | The merge recipe, for every size |
| `invertMask`, `fillMask` | `getImageData` of the whole mask; a canvas for a plain fill | `mask_invert`, applied to the surface's `fill` word too; a filled mask is just a new surface with that `fill` |
| `applyMask`, `maskedPixels` | Whole canvas | A recipe that multiplies the pixel tile by the mask tile |
| `preserveAlpha` | Two whole readbacks and a loop over all pixels | `lockAlpha` in the kernel job |
| `addMask` on a group, `selectionToMask` | Document-size canvas | A surface with a `fill`; the selection's own tiles, shared |
| `rasterizeStyle` | Whole canvases on the main thread | The effect planes of Part 9 written into tiles, as one background job |
| `cropDocument` with a canvas selection | Document-size canvas | `deferShift` on the selection |
| `addImageLayer`, paste of an outside image | Decode, draw, cut into tiles on the main thread | Decode with `createImageBitmap` and cut in a kernel worker; show the decoded picture meanwhile |

`TiledSurface.fromCanvas` runs wherever something assigns `layer.canvas = ...` (text, shapes, warp, plugins, brush plugins). Keep the assignment working, but cut the tiles in a kernel worker from one `ImageBitmap`, visible area first. While the user types text or drags a shape, replace only tiles that changed.

The paint bucket, magic eraser and wand have to look at every pixel they reach, in cphoto too. Run the flood in a kernel worker over tiles, take a solid tile in one step, and stop reading tiles the flood does not reach. Retouch tools read back their working canvas (`getImageData` in `src/tools/retouch.ts`): keep the working area as bytes in a worker and send only dirty rectangles to the screen.

For all of them: `history.push(label)`, set the new surface, `emit`, refresh. No `await` before the new surface is installed. The old checks for "changed while it ran" disappear with the wait.

A filter's **OK** installs deferred tiles immediately. The dialog **preview** uses the same builders on the visible area only, on minis when zoomed out, and shows the unfiltered picture until the first tiles arrive.

---

## Part 6. Let the graphics card show the result first

Flags: `gpuRecipes` for 6.1, `mixedRoute` for 6.2. When zoomed out, a command touches thousands of visible tiles. The card can show the result from the **old** tiles while the new ones are computed.

### 6.1 Recipes

1. In `src/gpu/engineClient.ts`, a layer message may carry `recipe: { source: surfaceId; nodes: RecipeNode[] }`. `source` is the surface before the command.
2. Nodes, at most 8: `lut3`, `levels`, `hueSat`, `threshold`, `gradientMap`, `fill`, `matrix` (flip, shift, resample), `gaussian`, `box`, `motion`, `unsharp`, each with an optional selection surface as mask.
3. The compositor draws the recipe instead of the layer's surface while any needed tile of that surface is missing at the current level:
   - `matrix`: multiply into the layer's placement
   - pointwise nodes: applied to the sampled colour, **unpremultiplied**, in the layer's fragment shader. The arithmetic already exists in `adjustment()` in `compositor.ts`; move it to a shared WGSL file
   - blur nodes: draw the layer into a scratch texture with a margin of the blur radius, then two passes. Reuse the blur in `src/gpu/styleEffects.ts`
4. When all visible tiles are ready, switch the layer to its real surface in one frame.
5. A new command on a layer that still has a recipe appends a node. If there would be more than 8, or a kind the card does not know, use the last ready picture (Part 3).
6. Export, save, colour picking and wand always read real tiles, never this preview.
7. Do the list above first. Then add `radialBlur`, `surfaceBlur` and `distort` (warp, twirl, ripple), as cphoto has them. A filter not on the list is still quick through rough minis (5.3, point 7).

### 6.2 One layer the card cannot draw must not slow the whole document

**Now:** `gpuRefusals` in `src/gpu/compositor.ts` lists what the shaders do not cover, and `engineFor` in `src/core/compositor.ts` then sends the **whole document** to the CPU. One pass-through group with a mask, one adjustment outside the eight known ones, or a filter preview on a masked layer (`previewScene` returns `null`) is enough. Everything in this plan is lost for that document.

**Write:**

1. **Masked pass-through group** (`pass-through-mask`): draw it on the card. For each child, multiply its coverage by the group's mask at that pixel, as `drawGroupItem` does on the CPU. Nested groups multiply their masks.
2. **Any other refusal:** the engine draws everything else, and the refused layer or group arrives as a picture from the CPU worker, in tiles, as if it were a plain layer. If it needs what lies below it (an adjustment), read the backdrop of that view piece back once, compute it in a kernel worker and continue above it. Keep the result with the piece until something below changes.
3. **Filter preview on a masked layer:** give the preview layer the mask through its own size and placement, so `previewScene` never returns `null`.
4. While such a picture is being made, the previous one stays. The view never changes to the CPU route because of one layer.
5. The full CPU route remains only for: no WebGPU, a lost device, an opaque origin.

---

## Part 7. Keep finished pieces of the view

Flag: `viewTiles`. Panning should draw only the new edge; zooming back should cost nothing.

**Now:** the engine keeps one frame. Inside its margin a pan is a CSS move; outside it, the whole view is composed again. A changed zoom is a new frame.

**Write** `src/gpu/viewTiles.ts`, used by `renderView`:

1. A texture array of finished, flattened 256 x 256 px pieces, aligned to the document at power-of-two levels (1, 1/2, 1/4 ... 1/64). Key: `(level, tx, ty)`. Up to 512 MB, and never more than a quarter of the GPU budget. LRU; pieces in view are pinned.
2. Level: `resolutionStep(view.scale)`, which the graph nodes already use, so pieces and nodes match.
3. A frame becomes: find the pieces for the view, compose missing or dirty ones into the pool, then **one drawing pass** places them on the screen at the real scale. Below 100% filter linearly; above 100% use nearest, as today.
4. Compose neighbouring dirty pieces together as one larger rectangle, not one by one, so the layer list is walked once.
5. Each piece stores the edit number it was made for. `graph.takeDamage()` marks pieces of **all** levels that touch the damage as dirty. Only visible ones are recomposed.
6. A dirty piece still shows its old picture until its inputs are ready (Part 3). A missing piece is filled from the next coarser level.
7. A camera move with no edit sends only the camera to the worker. No snapshot, no layer walk. If every piece is there, it is a single pass.
8. After 150 ms at rest, prepare one ring of pieces around the view and the next coarser level, cancellable by any input.
9. Text drawn at screen resolution (`crispText`): above 100%, lay the exact text over the pieces at rest, through today's direct route. Do not store it in pieces.
10. When this works, the engine no longer needs the 25% margin in `renderView` of `engineClient.ts`; keep a margin of one piece.
11. The CPU route has `src/core/tilePyramid.ts`. Leave it as the fallback; do not add features to it.
12. **Know which layers touch a piece.** Today each frame walks all layers several times in `renderView`, and in `batch.ts` every pixel loops over all layers of the batch, up to 64, also those that are nowhere near it. Keep one bit set per 256 px document cell: bit *n* is set when layer *n* reaches that cell, effects included. Composing a piece visits only the set bits, in order. Layers without limits (adjustments, filled masks, groups with such children) are set everywhere. Update the bits for changed, added, removed and reordered layers only.
13. **Undo should be instant.** Keep the visible pieces of the last two document states, up to 128 MB. When undo or redo returns to one of them, show its pieces at once and check them by fingerprint. The fingerprint covers everything that is drawn: layer ids and order, versions of pixels, masks and effects, placement, opacity, blend, visibility, clipping, groups, matte and global light.
14. `pad` in `renderView` uses the widest effect of the whole document for every frame. Use the widest effect of the layers in that piece.
15. **First picture of a document:** show the stored preview at once, then minis, then exact pieces from the centre outwards. Do not wait for the first complete frame.

Requests must be replaceable: if a newer camera or scene arrives while a frame is being encoded, finish the current rectangle, submit it, and go on with the newest request. Do not finish frames nobody will see.

---

## Part 8. Dragging and painting at constant cost

Flags: `sectionCache` for 8.1 and 8.2, `strokeShader` for 8.3, `dabKernel` for 8.4, `layerDrag` for 8.5, `layerMarquee` for 8.6. Report after 8.2, after 8.4, after 8.5 and after 8.6.

### 8.1 Three pictures

While one layer (or a set of neighbouring layers) is moved, transformed, painted on, or has its opacity changed, the rest does not change:

1. **Under**: everything below, for the visible area. `prefixStart` / `groupPrefix` in `compositor.ts` already builds this; make it permanent for the active layer instead of building it when a frame is large.
2. **Moved**: the active layer or set, drawn from its tiles or cached node.
3. **Over**: everything above, as **two** textures `A` and `B` with `result = A + B * below`, per channel, in `rgba16float`.

`A` and `B` start as 0 and 1. For each layer above, with premultiplied colour `s` and alpha `a` after opacity and mask, find `La` and `Lb`, then `A = La + Lb * A`, `B = Lb * B`:

| Mode | `La` | `Lb` |
|---|---|---|
| Normal | `s` | `1 - a` |
| Multiply | `0` | `1 - a + s` |
| Screen | `s` | `1 - s` |

Multiply and Screen are correct in this form only when what is below is opaque. Use them when the document's matte is opaque; otherwise treat them as other modes.

For any other mode, an adjustment, a clipping relation with the active layer, or a non-pass-through group that contains it: split there. Keep `A`/`B` for the runs that allow it and draw the difficult layers one by one between them. With up to 24 separate pieces this is still a small constant; above that use today's route.

4. Fingerprint each section by the ids and versions of its members, the view and the level. An edit of one member rebuilds only its section.
5. Build the sections for the selected layer when idle (after selection, after a camera move at rest), so the first drag frame does not pay for them.

### 8.2 Drag and transform

- The pointer handler sends only a new matrix for what is being moved. Build it so that a set of layers is the normal case and one layer a set of one; 8.5 adds the rest. No snapshot of the document, no `store.emit()`, at most one message per animation frame, the newest wins.
- `src/tools/move.ts` and `src/tools/transform.ts` commit the placement as they do today. Do not resample on release.
- Distort, perspective and warp previews: draw on the card, with a projective matrix or a mesh, from the layer's current pages. Keep the exact worker render for the commit.
- `liftLayers` in `src/core/compositor.ts` stays only for the CPU route.

### 8.3 Brush

**Now:** `stroked()` in `src/gpu/engineRuntime.ts` builds canvases and image bitmaps for every tile the live stroke touches.

1. Send only the new dirty part of the coverage (one byte per pixel) and keep a coverage texture for the stroke in the engine.
2. Draw *Under*, then the layer combined with the stroke in the shader (colour, opacity, source-over or destination-out, selection coverage), then *Over*.
3. On release, keep this picture until the committed tiles are in the atlas, then switch in one frame.
4. Collect all pen samples of a frame with `getCoalescedEvents()` where not already done, and make one update per frame.
5. Background work of Part 5 pauses from pointer-down until 300 ms after release.
6. Layers with effects: show the effect of the last finished state during the stroke, patched around the dab where `leafPatch` can do it.

### 8.4 Making the dabs

Drawing the stroke fast is only half of it. **Now** the coverage itself (`disc`, `sweep`, `mark`, `Breakup` in `src/core/brush-coverage.ts`) is computed pixel by pixel in TypeScript on the main thread, for all brushes. When a frame's samples take longer than 6 ms, `src/ui/viewport.ts` drops the rest of them and the stroke cuts corners.

1. Move `CoverageMap` into a Rust kernel (`native/fx-tiles/src/dab.rs`, SIMD), called from one dedicated **brush worker**. Port the arithmetic exactly, both accumulation modes, depth and breakup included.
2. The main thread keeps `BrushStroke`'s decisions (smoothing, spacing, pressure, scatter, random numbers) and sends a small typed array of dabs. It computes no pixels.
3. The brush worker sends changed 64 px coverage cells to the store worker over a `MessagePort`. The main thread is not involved.
4. With this in place, remove the 6 ms cut and use **every** pen sample.
5. **Large brushes, 256 px and up:** compute only cells on the screen while the pen moves. Other tiles keep the list of dabs that reach them and are completed after release, visible ones first. When zoomed out, compute the coverage at the size of the minis. A tile with more than 2,048 dabs is computed right away.
6. Ink never waits for the picture below. If that is still being drawn after a big change, draw the stroke over the kept picture.
7. Brush plugins, selection clipping, the pixel brush and the ink pen must keep working. Use the TypeScript code for brush types that are not ported yet, and list them in the report. Do not port or change the uncommitted SAI brushes.

### 8.5 Moving and transforming many layers

The goal: a frame of the drag costs the same for one layer and for several thousand. It needs 1.4, 1.5, Part 3, Part 7 and 8.1. It also needs the second and third point of 11.4 (changed layers only), so **do those two before this section**.

**Now**, with many layers selected:

| Where | What it does | How often |
|---|---|---|
| `MoveTool.onPointerMove` | Writes `x` and `y` of every carried layer, then calls `transformTool.sync` | Every pointer move |
| `transformTool.sync` | The members have moved, so it cancels and arms the box again: member list, lock check, `uncrop` and `snapshotLayer` for every layer | Every pointer move |
| `onCancel` inside that | Calls `history.abandonIfUnchanged()`, which compares the whole document. Dragging back to the exact start can drop the undo step while the drag goes on | Every pointer move |
| `isLocked`, `ancestorsOf`, `layerTargets` | Build an index of **all** layers again for each layer inside a group | Per layer |
| `carriedBy`, `clipChainAbove`, `descendantsOf` | Scan all layers again for each selected one | Per layer |
| `doc.layers.includes`, `indexOf`, `splice` in `commit`, `onCancel`, `duplicateSelected` | Scan the list for each layer | Per layer, on release |
| `MoveTool.cursor`, `layersAt` | Read a pixel of **every** layer under the pointer, then sort | Every hover |
| Engine | A new message, new bounds and a new key for every moved layer | Every frame |

**The layer index**

1. Add `src/core/layerIndex.ts`: for one state of the layer list it holds `byId`, position, parent, children, clip base and clip chain, and, inherited from the groups, visible, opacity above zero and each kind of lock. Build it in one pass, on first use. The key is the layer list plus a counter raised by any change of parent, order, visibility, opacity, clipping or lock. A changed placement or pixel does **not** rebuild it.
2. `layerById`, `activeLayer`, `ancestorsOf`, `descendantsOf`, `isLocked`, `isShown`, `layerTargets`, `clipChainAbove`, `transformMembers` and `pickRules` read it. Same results, no scans.
3. Replace `includes`, `indexOf` and repeated `splice` on `doc.layers` in the functions above by sets and one rebuild of the list at the end.

**The drag**

4. Add `src/core/layerDrag.ts`. A drag session is made once, when the drag really starts: `{ ids, start placements, matrix, box, serial }`. The set is what moves today: selected layers, contents of groups, clip chains, without position-locked ones.
5. While the pointer moves, **only `matrix` changes**. Layer records are not written, `store.emit()`, `history` and the Layers panel are not called, and `transformTool.sync` is not called. The box on screen is the starting box put through the matrix.
6. Send the engine one message `{ drag: serial, matrix }` per animation frame, the newest wins. The list of ids goes once, at the start.
7. Move uses a whole-pixel shift: round the **shift** once and add it to every start position, not each layer's sum. The set stays rigid and matches the picture exactly on release.
8. On release: one history step, one loop that writes the placements, one `emit` with the changed ids. Placement only: no resampling, no tile work. Escape throws the session away; nothing has to be restored.
9. Commands, undo, a tool or page change, and saving end the session first (apply or cancel, as today). Anything that reads placements during a drag, such as the Properties fields, asks the session.

**The pictures**

10. Use *Under*, *Moved* and *Over* of 8.1, for a set instead of one layer. *Moved* is the whole set flattened into one picture, drawn through the matrix. It covers the set's area up to a margin around the view, and at most 16 million pixels.
11. A set need not be neighbouring. Split the stack into runs, moving and not moving, and draw them in order. Up to 24 runs this is exact.
12. When is a flattened *Moved* picture exact? When every moving layer in that run is Normal, is not an adjustment, and is not clipped to something outside the run; and when no group around it fades, masks, isolates or styles its content. A moving run that is not exact is drawn layer by layer while it has at most 24 layers.
13. Beyond those limits, keep drawing exact frames as long as one takes under 150 ms. Only above that use three flattened pictures, which can show wrong colours until release. cphoto accepts the same. Do not switch back and forth within one drag.
14. From 64 moving layers on, make the pictures at once. Below that, start with the ordinary route and change over after 3 late frames. From 1,000 layers on, make a first set at a quarter of the resolution, show it, then replace it by the sharp one.
15. Also make a small set of the **whole document** (about half a million pixels). It fills the edge when the drag, a pan or a zoom goes past the sharp pictures.
16. Start building when the selection changes and the pointer rests, in worker slices, cancellable. Read missing tiles in one parallel batch; use minis when zoomed out.
17. Until the pictures are ready, the last complete frame stays. **Never** mix pieces of two positions.
18. On release the pictures stay up until all visible pieces of the new state are ready, then change in one frame. A second drag of the same set before that continues from the same pictures, with the matrices multiplied. Undo, or another edit, keeps the last picture and drops the session.
19. In the piece index of Part 7, clear the moved layers' old cells and set the new ones **once**, on release. Only pieces touched by either are made again. Layer nodes and effects are kept: a shift does not change them.

**Free Transform on the set**

20. `armMembers` computes the box from the layers' boxes, without `uncrop` or `snapshotLayer`. The start placements in the session are the originals.
21. Compute and check all new placements before writing any. If one member cannot take part, show the message **during** the drag, as now, and leave all of them alone.
22. `previewMembers` refuses a layer above 32 million pixels or 16,384 on a side. That limit is for bitmaps. Where the engine draws the layer from tiles, only `maxDocumentSide()` applies.
23. Include groups that have a mask: today `transformMembers` leaves groups out, so the contents turn and the group's mask stays where it was. Move already carries it.
24. Scaling up makes *Moved* blurry. Build it again at the new size when the pointer rests for 100 ms, and swap when ready.
25. One member with live effects makes the whole set refuse to rotate. With Part 9 in place, turn the existing effect picture with the matrix during the drag and rebuild it at the new angle after release. If the effect shaders cannot draw a turned layer yet, keep the message and write it in the report.
26. Text members: `applyTextScale` lays text out again on commit. Do it after release in slices, visible layers first, and show the scaled picture until then.
27. Arrow keys, Align, Distribute, Rotate and Flip on many layers use the same index and the same single write. A held arrow key is one session, applied when the key is released.

**Finding the layer under the pointer**

28. `layerAt` asks the piece index of Part 7 which layers touch that spot, goes from the top down, and stops at the first hit. It tests the tile's `alphaBox`, then the mini, then one pixel. If the pixel is not in memory, the mini decides for hover; a click waits for the exact pixel. `layersAt`, for the right-click menu, is the only one that goes through all of them.
29. Hover runs at most once per frame and not during a drag, pan or zoom.

### 8.6 Alt+drag: select only what is completely inside

This is the one deliberate change of controls in this plan. With the **Move tool**:

| Gesture | Today | New |
|---|---|---|
| Drag from empty canvas | Layers completely inside | Layers the box **touches** (a visible pixel inside it) |
| **Alt+drag, from anywhere**, also on top of a layer | Duplicates | A box that selects only layers **completely inside** |
| Shift with either | Adds | Adds |
| Ctrl+Alt+drag | Duplicates | The same box as Alt+drag. No drag duplicates any more; Rob uses Ctrl+C, Ctrl+V |
| Alt on a transform handle | Scales from the centre | Unchanged |
| Alt+arrow | Duplicates and nudges | Unchanged |

1. In `src/tools/move.ts`, `onPointerDown`: handles and a pending transform come first, as today. Then `alt` starts a band with `whole: true`, before any picking. Remove the duplicating move completely: `alt`, `duplicated`, `copies` and `selection` in `Grab`, and their branches in `onPointerMove`, `onPointerUp` and `onCancel`. Keep `duplicateSelected` in the store; the Duplicate Layer command and Alt+arrow use it. The mode is fixed at pointer-down. The band is drawn as now.
2. Alt+click without a drag changes nothing. Escape during the drag removes the box and keeps the old selection.
3. If nothing is completely inside, keep the selection and write "No layer is completely inside the box" in the status bar.
4. Which layers count, for both boxes: shown, opacity above zero, no lock on the layer or its groups, not an adjustment, not an unmasked solid fill. This is `pickRules`, plus the last point.
5. "Inside" is about **visible pixels**. Today `layersIn` uses `surface.bounds()`, which is made of whole 256 px tiles, so a small drawing counts as larger than it looks and is missed. Use the union of the tiles' `alphaBox`, cut by the layer's enabled mask when the mask hides its outside, then the placement. For a turned layer test the turned corners of each tile's box, not the box around everything.
6. With *Select: Group*, a group is taken by an Alt box only if **every** pickable layer in it is completely inside. One layer sticking out keeps the group out. The touching box takes the group when one layer is touched.
7. Update `hint` of the Move tool and every list of shortcuts that mentions Alt+drag.

**What makes it fast with thousands of layers**

8. Go from cheap to exact, and stop as soon as the answer is certain:
   - the layer's tile box is completely outside: not selected;
   - the tile box is completely inside: selected, if the layer has any visible pixel;
   - only for the rest look at the `alphaBox` of the tiles **on the edge**;
   - only if those are unknown look at the minis; a mini pixel stands for 4 x 4 pixels, so it decides only when all of them are on the same side of the edge;
   - only then read the edge tiles.
9. Keep the resulting box with the surface's identity, so the second marquee asks nothing. Kernels fill in `alphaBox` when they write a tile (Part 4).
10. Deferred tiles: use `outerBox` for the first two tests. For an edge that stays undecided, compute only those edge tiles, in the store worker. Never the whole layer.
11. During the drag only the rectangle is drawn. The selection is computed once, on release: main thread for the cheap tests, at most 4 ms, the undecided layers in the worker. Apply the selection in one go when all answers are there; a new press cancels it.
12. `selectLayers` gets one set of ids and emits `'selection'` once. The Layers panel updates visible rows only. The pictures of 8.5 start building right after, so the drag that usually follows is ready.

---

## Part 9. Effects later

Flag: `effectsLater`.

1. In `styledLeaf` and `cachedGroup` (`compositor.ts`), when a node is out of date, draw the **existing** node at the layer's current placement and queue a rebuild. Use `graph.nearest` for other steps, and the last finished version for changed pixels. Today this happens only in `draft` frames; make it the rule on screen.
2. If a change comes with a matrix (flip, move, scale), carry the old node along with the matrix.
3. Rebuild at most a few nodes per frame: visible first, nearest to the pointer first, and stop after about 16 million effect pixels per frame. Continue in the next frame.
4. Rebuild only the area that changed plus the reach of the effect, when the change has a known area.
5. The measurement of group boxes (`exactGroupBoxes`) must never block a frame. Use the previous or outer box and correct it later.
6. Export, merge, rasterise style and save wait for exact effects of the layers they read, and only those.
7. The CPU path (`src/effects/asyncStyle.ts`) waits until **all** pending results are ready and then another 150 ms. Adopt results per layer, once per frame.

---

## Part 10. Memory

Flag: `memoryLedger`.

1. **One ledger** in `src/core/budget.ts`: the store worker, atlas, view tiles, nodes, minis, bitmaps and history report their bytes; one place decides who gives way. Keep the shares as starting values. Caches that are small may lend their share.
2. **Order of giving up:** pieces of other zoom levels; `m4` of invisible tiles; full pages with a mini; bitmaps with a stored copy; pixels of `cheap` recipe tiles; pixels only history needs (compress, then disk); pixels of hidden layers; pixels of visible layers. Never drop the only copy.
3. Between tiles of the same kind, weigh age against the cost to rebuild: decode, read from disk, or recompute.
4. `cheap` tiles with their inputs still present are dropped and recomputed, not compressed.
5. **Compression:** reorder RGBA into four planes before LZ4 in `store.rs`, behind a new block tag, so old blocks stay readable. Store a tile raw when compression gains little.
6. **Sparse tiles:** if at most a quarter of a tile's 32 x 32 cells contain pixels, store those cells and a 64-bit map. Line art and handwriting profit most. Expand on read into a reused buffer.
7. Reading for a frame or an export must not make a tile "recent": pass `peek`.
8. Before a big operation (merge, resize, export) reserve space in the ledger; if it does not fit, work in smaller batches. Do not start and fail halfway.
9. When OPFS nears its quota (`navigator.storage.estimate()`), stop background filling and trim history first, with one status-bar message.
10. `tileStats()` in `residency.ts` walks every tile. Keep running counters instead.
11. Closing a document or page frees its tiles in idle slices, never in the click handler.
12. Reuse GPU upload buffers and tile-sized `ArrayBuffer`s through small pools with an upper limit.

---

## Part 11. The rest of the hot path

Flags: `tileSelections` for 11.1, `backgroundIo` for 11.2 and 11.3, `changedLayers` for 11.4.

### 11.1 Selections

- Keep every selection as tiles, whatever the document size: `tiledSelection()` in `src/core/selectionTiles.ts` returns true whenever surfaces are on. The readers in `src/core/selection.ts` that need a canvas get only the area they ask for.
- Invert, expand, contract, border, feather, smooth and combine run as mask kernels (Part 4), deferred (Part 5). Marching ants come from `m4` of the mask when zoomed out, and from visible tiles otherwise.
- Bounds come from tile boxes, never from reading a canvas.

### 11.2 Clipboard

- Copy shares tiles: `Clip` in `src/commands/clipboard.ts` holds a `TiledSurface`, position and selection. It returns at once, and `Layer via Copy` uses the same road.
- Paste into Lossy attaches that surface. No `copyCanvas`, no `prepareLayers`.
- Pass the system clipboard a `ClipboardItem` with a **promise** for the PNG, and encode it in a worker. Browsers have no "ask me when somebody pastes", so unlike cphoto the PNG has to be made, but not on the main thread. Skip it above 100 megapixels and say so in the status bar.

### 11.3 Open and save

- `lazyOpen` already opens files without decoding. Add minis as an **optional** extra chunk in `src/io/lossyFile.ts` that older versions ignore; without it, make them in the background.
- Show the stored thumbnail immediately, then `m16`, `m4`, full tiles.
- Save takes an immutable snapshot, then runs in the background: unchanged tiles are referenced as now, new ones go from the store to the encoder as bytes, not through bitmaps. Editing continues. Deferred tiles are computed for saving at low priority.
- **Autosave** (`writeRecoverySnapshot` in `src/io/recovery.ts`, 30 seconds after a change) writes the **whole document again** each time, because it passes `isolated: true`, and then validates all of it. With deferred tiles it would also force every one to be computed. Give the recovery file its own list of tiles already written, append only new ones, and validate only what was appended. Run it only when idle. Always keep the last complete copy until the new one is complete.

### 11.4 Thousands of layers

- History: done in 1.4. The next two points were already done before 8.5; check that nothing was left out.
- `snapshot()` in `engineClient.ts` starts from the list of changed layers the store keeps, instead of walking all layers.
- The graph's child lists, bounds and clip relations update for changed layers only.
- The Layers panel builds rows only for the visible part of the list, and thumbnails only for those rows.

### 11.5 Time slices

Remove fixed delays on the way to the screen. Loops on the main thread stop after 4 ms and continue through `scheduler.postTask` or a `MessageChannel`, not `setTimeout`. In the worker, a frame request always runs before the next background slice.

---

## Which way for a new command

Add this table to the top of `defer.ts` as a comment:

| The new pixel depends on | Write it as |
|---|---|
| Only itself | `deferMap` |
| Its neighbours within a known distance | `deferReach` |
| Another position (flip, move, crop, scale) | `deferFlip`, `deferShift`, `deferCrop`, `resample` |
| The whole picture | `deferWhole` |
| A layer effect | The effect node, rebuilt later (Part 9) |
| Nothing: only a property changes | No pixels; change the property |

No command may call `layer.canvas`, `materialize()` on a whole layer, or `getImageData` on the main thread.

## Mistakes cphoto already made

These were real bugs there. Read the list before Parts 2, 3, 5, 7, 8 and 9.

1. A rough mini was kept after the real pixels arrived, so the zoomed-out view stayed slightly wrong.
2. Background work stopped for good after undo or a change of document. Wake the scheduler on undo, redo, page change and open.
3. Something wanted "all visible pieces ready" for a view outside the canvas and waited forever. An empty area is ready.
4. The kept drag pictures were used again after a zoom, a resize or a new document. Their key must include view, document size and scene.
5. Computing exact bounds of a deferred result forced all of it to be computed. Use `outerBox`.
6. An edit to a group did not mark its children's area, or a merge did not mark clipped layers above it.
7. Results were dropped because "the document changed". Under steady editing nothing ever finished. Compare the **inputs of that tile**, nothing else.
8. A tile was evicted between being loaded and being drawn, then loaded again, without end. Pin from request to submit.
9. A lost graphics device left old pictures or flags behind. Clear view pieces, sections, recipes and drag state together.
10. The settled picture was right but single frames in between were wrong: a hole, a jump back on release, a flash of the old layer. Swap pictures only when the replacement is complete.

## Left out on purpose

- Layers that exist only in video memory: a lost WebGPU device would lose work.
- Threads through `SharedArrayBuffer` as a requirement: static hosting needs a service worker for it, and embedded pages do not get it. Transferred buffers work everywhere.
- A tree of cached pictures over all layers: cphoto leaves this out on purpose, because it can only merge short runs of plain Normal layers; Part 8 covers the useful case.
- A second engine or a rewrite of the compositor. Extract functions from `compositor.ts` as you touch them, nothing more.
- Tauri-specific paths, new filters, new brush types and interface changes, except the Move tool's gestures in 8.6.

- Object Selection, Subject and the generate panel: their time is the AI model, not the tiles.
- The compressed view while it is **on**: it needs a real JPEG encode. It must take its picture from the view pieces of Part 7, encode only changed visible cells, and cost nothing when off.
- The vector document editor (`src/vector`): it is a separate SVG editor.

## Where a browser will stay behind cphoto

Do not spend time fighting these:

- **Input to screen:** pointer events reach the page once per frame, and the picture goes worker, page, browser compositor. Expect about a frame more than a native window.
- **Memory:** the 32-bit WASM store ends at 4 GB, OPFS has a quota (about 3 GB on Rob's PC), and the browser does not say how much memory is free. Several full 30,000 x 30,000 layers may not fit; one full layer is already 3.6 GB before compression. Deferred, solid and sparse tiles help; noisy photo layers do not shrink much.
- **Copies:** without `SharedArrayBuffer`, pixels are handed between workers by message.
- **System clipboard:** the PNG has to be made at copy time.

cphoto has slow spots of its own (many selection commands, the first view of 10,000 layers, the paint bucket). Matching cphoto does not mean these must become instant.

## For Rob: how to judge the result

Not for Gemini. With the same picture in both programs, once at about 6,000 px with a few hundred layers and once very large:

1. Invert, Levels and Gaussian Blur, at 100% and zoomed out: does the program answer at once, and does the visible part follow quickly?
2. Pan and zoom continuously; zoom back to a level seen before.
3. A long, quick stroke with a small and with a very large brush, also on a layer with effects.
4. Drag a layer in the middle of the stack; change its opacity with the slider.
5. Many small strokes, then hold Undo.
6. Do two commands quickly one after the other, then undo while the first is still being finished.
7. Work for half an hour, and see whether it is still as quick.
8. Alt+drag a box over a few thousand layers, then move them, scale them, rotate them, and drag again right after letting go. Watch for holes, jumps on release and wrong colours.

If something is still slower after Part 11, record a trace of that one action (`Ctrl+Alt+Shift+P`). It shows which step holds it up, and the next plan starts from there.

## Report after each part

1. What was written, by file.
2. The flag and what turning it off restores.
3. What is incomplete or uncertain, and any step you did differently, with the reason.
4. What Rob should try by hand, in at most five lines.
5. Existing test pages that probably need updating later. Names only.
