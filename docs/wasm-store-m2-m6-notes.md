# WASM tile store — M2 and M3's first slice landed, the rest not started

25 October 2026, branch `perf/wasm-tile-store`. Follows
[wasm-store-m1-results.md](wasm-store-m1-results.md). M2 is implemented and
committed behind a flag; M3 has its blend primitive landed and its stroke route
still to do; **M4–M6 were not started** — this file says exactly where each one
begins, so the next session does not have to rediscover it.

## M2 — warm and cold tiers in the store worker (done, flag off)

`wasmStore` (default **off**) moves the two tile tiers that used to live in the
JS heap and in `scratch.worker.ts` into the wasm store, in the worker:

| Was | Now, with `wasmStore` |
|---|---|
| `encodeTile` → deflate in the codec worker → `Tile.warm` | raw RGBA handed to the store, which keeps it hot, then LZ4, then on the OPFS file |
| `writeScratch` / `readScratch` → `Tile.cold` | the store's own `ScratchFile` over a sync access handle (one per worker) |
| `ensureHot` → Blob → codec `decode` | `ensureHot` → `fx_get` → `ImageData` → `createImageBitmap` |

New: `src/core/tiles/wasmTier.ts` (client), `src/core/tiles/fx/worker.ts` (the
store worker; `src/core/tiles/fx/glue.ts` and `fx_tiles.wasm` are shared with
the M1 bench), `scripts/wasm-store-regression.html` (the gate). Changed:
`residency.ts` (the two paths above), `surface.ts` (`Tile.wasmId`), `flags.ts`.

The gate, run with the dev server on 5175:

```
node scripts/run-browser-cdp-checks.mjs wasm-store-regression
→ PASS 64 tiles; evicted to the wasm store 36, cold on disk 1, scratch 0.3 MB,
  wasm memory 11.2 MB peak, mismatches 0 then 0
```

It evicts, reads every tile back and compares bytes, then evicts and compares
again — a handle or an extent freed twice shows up as wrong pixels or a store
error. The old path is untouched, and with the flag off these still pass:
`tiles-regression`, `residency-regression`, `scratch-regression`,
`tiled-project-regression`.

Two things M2 inherited from M1 and one it found:

- **The worker must pump after reads as well as writes.** `fx_get` promotes a
  tile to the store's hot tier; a scan over every tile without pumping ran
  wasm32 out of memory in M1.
- **A tile handle has to be dropped with the tile.** `residency.ts` frees a
  tile's scratch extent from a `FinalizationRegistry`; the store's handle goes
  with it, or the RAM and the extent outlive the tile.
- **A burst of puts can outrun a pump slice.** In the gate, 36 tiles pushed in
  one burst left the store ~8 MB over its 4 MB budget (30 tiles still hot) after
  the last `put`'s 3 ms slice; it catches up on the next messages and nothing is
  lost. A producer that pushes thousands of tiles without waiting would need a
  longer slice or a backlog-sized budget.

What M2 does **not** remove, and what M3 is for: every evicted tile still goes
through a canvas readback (`getImageData` in `residency.ts` `bytesOfTile`) and
every reload through `createImageBitmap`.

That readback is now measured instead of guessed — the open question this file
left at M2. Added to the bench as `measureReadback` and run on its own, which
needs no 4 GiB pass:

```
node scripts/run-page.mjs http://localhost:5175 "wasm-store-bench.html?store=none"
→ "readback": { "tiles": 32, "drawMsPerTile": 0.0094,
                "readMsPerTile": 0.1219, "totalMsPerTile": 0.1313 }
```

The bitmaps are made before the timer, so this is `clearRect` + `drawImage` +
`getImageData` — exactly `bytesOfTile`. **0.13 ms per tile**, 93 % of it in
`getImageData` (262 144 bytes copied out at ~2.1 GB/s).

So the readback is not what M3 has to win on: at 0.13 ms/tile it is 2 % of A's
6.85 ms/tile encode and 42× smaller than A's worst stall (167 ms). What M3 buys
on this path is the *absence* of the deflate round trip and of the main-thread
canvas work, plus a tile that can be edited cold — not the readback itself.

## M3 — painting in WASM (first slice landed, ~1–2 weeks in total)

Goal: a stroke writes pixels into the store's slots; `surface.commit` stops
going through canvases.

### Landed: the blend primitive

A stroke is a coverage mask times a colour, composited source-over. That is now
a store operation, inside the worker, on the tile's own bytes — no canvas, no
`ImageBitmap`, no deflate per dab:

| Piece | Where |
|---|---|
| `blend_mask(dst, tile_w, tile_h, mask, mask_w, mask_h, ox, oy, colour, alpha, mode, clip)` | `native/fx-tiles/src/blend.rs` |
| `fx_blend_mask(...) -> new id` | `native/fx-tiles/src/wasmio.rs` |
| `FxTiles.blendMask` | `src/core/tiles/fx/glue.ts` |
| worker op `blend`, mask scratch grown on demand | `src/core/tiles/fx/worker.ts` |
| `WasmTier.blend` / `wasmTierBlend` | `src/core/tiles/wasmTier.ts` |
| gate | `scripts/wasm-store-blend.html` |

The arithmetic is integer and spelled out in `blend.rs`:

```
sa    = round(mask * alpha / 255)
out_a = sa + round(dst_a * (255 - sa) / 255)
out_c = round((src_c * sa * 255 + dst_c * dst_a * (255 - sa)) / (out_a * 255))
```

That is a deliberate choice: the gate's JS reference re-implements the same
expressions, and the gate demands byte equality. Premultiplied intermediates
(the way a canvas actually rounds) would have made an exact comparison
impossible, and a tolerance would have hidden the aliasing differences that
matter at the edge of a dab.

Two properties the gate checks, both of which the app depends on:

- **byte equality** with the JS reference over 5 blits (327 680 pixels,
  239 778 touched): hard core, feathered rim, a mask that overhangs the tile on
  every side, coverage with `alpha` on top of it, and a full-tile rectangle;
- **immutability** — the tile that was blended *into* still reads back exactly
  as it was put, because the blend inserts a new tile and the caller decides
  when the old handle goes. That is what makes undo keep a pre-stroke tile.

```
LOSSY_TEST_BASE_URL=http://localhost:5175 node scripts/run-browser-cdp-checks.mjs wasm-store-blend
→ PASS 5 blits, 327680 pixels, 239778 touched, mismatches 0,
  blend 0.60 ms median (0.50–1.40), handles 0 after eviction, wasm memory 2.7 MB peak
```

0.6 ms is the *whole* round trip: postMessage, mask copy into linear memory,
`fx_get` (LZ4/OPFS if the tile is cold), blend, `fx_put`, a 3 ms pump slice,
and the reply. It is not comparable with the 0.13 ms readback or with 6.85
ms/tile of deflate on their own — the gates measure different ends of the path.
Both composite modes the brush uses are there. `brushTool.ts:226` picks
between source-over and `destination-out`, so the second mode is erase:
destination alpha is scaled by `1 - sa` and the colour is left alone (on
straight alpha, un-premultiplying cancels the factor), with fully erased pixels
zeroed on all four channels the way a canvas readback gives them. A blend can
also be restricted to a selection rectangle in tile space (`clip`), which is the
shape `commit` already takes from a selection.

The gate grew the two new shapes — an erase disc and a full-tile erase, both
against the same photo tile whose alpha varies, plus a clipped quarter-tile — so
it now covers **8 blits, 524 288 pixels, 387 092 touched**:

```
LOSSY_TEST_BASE_URL=http://localhost:5175 node scripts/run-browser-cdp-checks.mjs wasm-store-blend
→ PASS 8 blits, 524288 pixels, 387092 touched, mismatches 0,
  blend 0.50 ms median (0.30–1.50), handles 0 after eviction, wasm memory 2.7 MB peak
```

Not in this slice, and needed before a stroke can use it:

- **the rest of `GlobalCompositeOperation`.** `commit` accepts any mode;
  `multiply`, `screen`, `overlay` and the rest are not implemented. The brush
  only reaches for source-over and destination-out.
- **edge tiles.** The store holds padded 256² tiles; a blend into an edge tile
  paints the padding too (harmless — readback crops by `width`/`height` — but it
  must stay harmless when the blend result is re-encoded).
- **the stroke itself.** `BrushStroke` still rasterizes into a canvas and hands
  it to `commit` at pointer-up. The next step is to send stroke samples to the
  worker and blend one dab per sample into the affected tiles, then have
  `commit` accept store handles. The brush's own geometry (spacing, smoothing,
  pressure, feather, build-up) has to produce the masks, and its antialiasing
  will not be byte-identical to the canvas path — that is the one place where
  M3 deliberately changes pixels, so its gate has to compare against the JS
  reference rather than against `raster-tools-regression` output.

### Where the rest of M3 starts (counted in this tree):

- `TiledSurface.commit` (`src/core/tiles/surface.ts`) — the single place tiles
  are produced from a canvas; 15 call sites call it. Add a `commitFromStore`
  path that takes a store handle per tile instead of a canvas, and keep the
  canvas path for text and Canvas-2D-only features.
- The brush: `src/tools/paint.ts` and `src/plugins/brushTool.ts` build a canvas
  then call `commit`. The tool has to send stroke samples to the worker and let
  the worker blend into a slot (a `fx_dab` export in `wasmio.rs` that reads and
  writes one tile's pixels in place).
- `TiledSurface.materialize` (`surface.ts`) — 25 call sites across 15 files
  (`commands/builtin.ts`, `compositor.ts`, `store.ts`, `viewWorker.ts`,
  `tools/*`, `ui/layerPanel.ts`) still ask for a whole-layer canvas. Each one is
  either ported to a region API or refused by name above the canvas limit.

Gate: painting on a tiled layer allocates no layer-sized canvas (trace `alloc`
has nothing above a block), `raster-tools-regression` and
`mosaic-tools-regression` byte-identical with the flag on and off.

### Running the gates

The gate pages end in `ALL PASS` / `FAIL`, which is what
`scripts/run-browser-cdp-checks.mjs` looks for; `scripts/run-page.mjs` only
understands the bench's `DONE <json>`, so pointing it at a gate page polls for
six minutes and prints nothing. Both gates also write the step they are on, so
a hang fails the run with a diagnosis instead of timing the harness out.

## M4 — region ops in WASM (not started, ~2–3 weeks)

Filters read a block plus halo from tiles and write a new surface's tiles:
`src/filters/run.ts` `runFilterAsync` already splits into 512² blocks but takes
and returns whole canvases (callers in `ui/filterDialog.ts`). Selection masks as
surfaces is the other half (`src/core/selection.ts`, `selectionKit.ts`,
`segment/refine.ts` — every one allocates a document-sized canvas today).
Gate: Gaussian blur on a 20000² layer with no allocation larger than a block;
the selection gates byte-identical.

## M5 — GPU engine inside the store worker (not started, ~1–2 weeks)

`src/core/gpu/` uploads pages from bitmaps; with the store in the same worker it
can `writeTexture` straight from linear memory. Depends on M4 (region ops) for
anything that has to run before upload, and on the E1 work in
`big-files-timeline-2026-10-25.md` (the view worker currently copies whole
layers, `viewWorker.ts:228`).

## M6 — threads under isolation (not started, ~1 week)

Needs COOP/COEP in `vite.config.ts` (the dev server), a COI shim or Amplify
headers for the published builds, and a re-check that the segmenter's models
from Hugging Face still load under `credentialless` COEP. Only then are
`SharedArrayBuffer` and wasm threads available for parallel filters, flatten and
LZ4. The single-threaded `pump` stays the fallback for the Artifact build.

## Order and the one thing to measure first

M3 before M4: the readback is on the path of every dab, while M4 only moves
work that is already tile-shaped. The readback is now measured (0.13 ms/tile),
so M3 is justified by what it removes from the *stroke* path — the per-dab
deflate round trip and the main-thread canvas — not by the readback, which is
too small to matter on its own.
