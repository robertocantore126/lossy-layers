# WASM tile store — M2 landed, M3–M6 not started

25 October 2026, branch `perf/wasm-tile-store`. Follows
[wasm-store-m1-results.md](wasm-store-m1-results.md). M2 is implemented and
committed behind a flag; **M3–M6 were not started** — this file says exactly
where each one begins, so the next session does not have to rediscover it.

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
every reload through `createImageBitmap`. In M1 terms that readback is part of A's
6.85 ms/tile encode; on its own it is **unmeasured**. Until M3 it is the floor on
both sides.

## M3 — painting in WASM (not started, ~1–2 weeks)

Goal: a stroke writes pixels into the store's slots; `surface.commit` stops
going through canvases.

Where it starts (counted in this tree):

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

M3 before M4: the readback M3 removes is on the path of every dab, while M4 only
moves work that is already tile-shaped. Before starting M3, measure the readback
alone (`bytesOfTile` on a 256² bitmap) so its removal can be shown to help; M1
showed the whole encode at 6.85 ms/tile, and that number is an upper bound, not
the readback's cost.
