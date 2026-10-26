# WASM tile store — M2 done; M3–M6 in progress

26 October 2026 follow-up: M4 positional Scanlines/Dither/Wave, bounded model
sources and selected Copy Merged are implemented; M5 store promotion and direct
CPU view-worker tile reads are connected. C1 parallel tile filters pass exact
parity and the two alternating benchmarks. M4/M5/M6 remain partial; see
[handoff-log.md](handoff-log.md) for per-step states, final sweep 10 refusals,
7/7 flagged regression group, limited tests and unresolved shared-pool failures.
No feature-flag default or production hosting configuration changed.


26 October follow-up: isolation now has an opt-in `coiShim` service worker
(default false), a seven-choice real-model compatibility gate, and a separate
nightly atomics/shared-memory WASM build. Focused shared-store/shim checks and
the SlimSAM photo inference passed. Six other model choices and built/deployed
hosting checks were not run, following the request to limit final tests.
The shared artifact is **not selected by the app**: a real multi-instance LZ4
prototype passed serialized calls but trapped or timed out with concurrent
calls. There is no safe parallel pump/LZ4 runtime yet; C4 and M6 remain open.
See [wasm-store-isolation.md](wasm-store-isolation.md) for exact measurements,
commands, hosting comparison and the missing ownership/bootstrap work.

Follow-up status: see
[wasm-store-m3-followup-2026-10-25.md](wasm-store-m3-followup-2026-10-25.md).
Small commits now eagerly acquire handles, preview RGBA is demand-driven, and
pending mask commits publish identities synchronously. Direct sparse coverage
blending is now wired into the store worker. M3's latency gate is now met
(second stroke after an idle period, 5/5 runs: wide brush 6.3–9.1 ms,
0.6–0.8 ms blocked), with `wasmPaint` still default-off; the stroke engine
itself still runs on the main thread. M4 has a bounded Gaussian slice, M5 has a
store-worker GPU path, and M6 has opt-in isolation groundwork. None of M4–M6
is declared complete.
The timing and compression claims below are historical and are
qualified/corrected in the follow-up report.

25 October 2026, branch `perf/wasm-tile-store`. Follows
[wasm-store-m1-results.md](wasm-store-m1-results.md) and
[wasm-store-m3-results.md](wasm-store-m3-results.md). M2 and M3's commit path
are implemented behind flags. Later M4–M6 work is partial and separately
reported below; this file keeps the original design sequence and open gates.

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

### Landed: the stroke's commit

`fx_blend_mask_new` (pixels in linear memory instead of a stored tile → one new
blended tile), `TiledSurface.commitMask` (a stroke's mask into every tile it
touched, in one batched message), and `PaintTool.commitAsMask` behind
`wasmPaint` (default **off**, needs `wasmStore`). Tiles the store has not seen
pay one `bytesOfTile`; tiles it has pay nothing. Selection masks, the other
seventeen blend modes and plugin brushes decline and keep the canvas commit.

Numbers, all from `scripts/wasm-store-paint.html` on this machine — the full
table and the method are in [wasm-store-m3-results.md](wasm-store-m3-results.md):

| | canvas commit | mask commit |
|---|---|---|
| commit, 12 tiles | 3.7 ms | 10.0 ms |
| longest main-thread block | 2.5 ms | 4.7 ms |
| getting those tiles out of RAM and compressed | 111.2 ms | 0 (already done) |
| second stroke over store-backed tiles | — | 9.8 ms, 4.3 ms blocked |
| opaque stroke, full erase | exact | exact |
| soft stroke | — | max delta 1, mean 0.074 |

So M3 wins on total work by an order of magnitude and does **not** win on the
stall yet. The remaining readback is the reason: the stroke's own canvas
(944×634 of `getImageData` for a 140 px soft stroke) and every tile that is
still a bitmap.

### Where the rest of M3 starts (counted in this tree):

- **`TiledSurface.commit`** (`src/core/tiles/surface.ts`) — the single place
  tiles are produced from a canvas; 15 call sites call it. Add
  `commitFromStore` that takes a store handle per tile instead of a canvas, so a
  surface that has been edited once is store-backed and the next stroke pays no
  readback. This is the step that makes the stall number move.
- **The stroke engine.** `BrushStroke` (`src/core/brush.ts`, `CoverageMap` in
  `brush-coverage.ts`) rasterizes into a canvas and `commitAsMask` reads its
  alpha out. Dabs built as masks directly (`fx_dab` from stroke samples, or a
  mask-shaped coverage map in JS) remove that too; feather, scatter, jitter,
  build-up and breakup have to come along, or the two paths disagree visibly
  rather than by a rounding step.
- **Selections** as a second mask operand in `blend_mask` rather than a
  rectangle; the other seventeen `BLEND_MODES`; plugin brushes, which draw more
  than one colour per dab.
- `TiledSurface.materialize` (`surface.ts`) — 25 call sites across 15 files
  (`commands/builtin.ts`, `compositor.ts`, `store.ts`, `viewWorker.ts`,
  `tools/*`, `ui/layerPanel.ts`) still ask for a whole-layer canvas. Each one is
  either ported to a region API or refused by name above the canvas limit.

Gate today: `scripts/wasm-store-paint.html`. Gate to add when `commit` goes
store-native: painting on a tiled layer allocates no layer-sized canvas (trace
`alloc` has nothing above a block), and `raster-tools-regression` /
`large-tiled-app-regression` stay byte-identical with the flag on and off.
(There is no `mosaic-tools-regression` in this tree — an earlier version of this
note named one that does not exist.)

### Running the gates

The paint gate needs a dev server with OPFS and a module worker, i.e. the same
5175 one the others use:

```
LOSSY_TEST_BASE_URL=http://localhost:5175 node scripts/run-browser-cdp-checks.mjs wasm-store-paint
```


The gate pages end in `ALL PASS` / `FAIL`, which is what
`scripts/run-browser-cdp-checks.mjs` and `scripts/run-page.mjs` look for. The
page runner also reports the last visible status on timeout; the large region
gate writes its current tile phase while running.

## M4 — region ops in WASM (partial; 20k² region gate passed)

**Update:** filters per tile (all 17 halo filters, byte-identical to the
canvas path, any layer size) and the selection as tiles (core operations,
byte-identical, 30000×20000 documents) are done; see
[wasm-store-m4.md](wasm-store-m4.md) for gates and what is left.

An opt-in bounded Gaussian path now reads immutable source tiles plus a halo
and writes output tiles transactionally through `gaussianSurface`. The small
partition, alpha, cancellation, flag-off and reference gates pass. The
20000² spill/latency gate passes in about 60 seconds on the latest run:
6241 output tiles, 55,225 source reads, 2.75 GB scratch and no canvas backing
above 256 px. An earlier run took about 80 seconds.
Canvas Gaussian uses a different kernel/rounding, so its measured pixel
difference is reported rather than hidden behind a permissive assertion.

The filter-dialog preview and selection-mask operations remain on compatibility
paths. Do not enable this as the general filter implementation until selection,
undo and user-visible preview requirements pass.

## Update 26 October 2026 (resumed pass)

M5: all 17 `gpu-*`/store GPU pages pass on the real GPU both by default and
with `wasmStore,gpuEngine,wasmGpuEngine`; the second frame of a 1024-tile
scene sends no bitmap tile and 1024 direct uploads (CPU delta 1); with 1000,
5000 and 10000 independent images the store engine frames are 20–28 % shorter
(min of 3 alternating runs). M6: parallel LZ4 pump through independent codec
instances (`wasmPumpWorkers`, default 0), the full model matrix and the built
isolated host pass. Details: `docs/handoff-log.md`, `docs/wasm-store-isolation.md`.
No default changed.

## M5 — GPU engine inside the store worker (partial; connected path tested)

The opt-in engine now runs in the store worker and uploads premultiplied tile
bytes from WASM memory. The connected compositor/edit, session ownership and
device-loss regression passes with WebGPU enabled. The legacy engine remains
the fallback; this does not port all GPU operations or remove the separate
whole-layer view-worker copies.

## M6 — threads under isolation (capability groundwork only)

Opt-in COOP/COEP headers and an isolated-page/module-worker shared-memory and
store/GPU smoke test now pass. Published headers are documented, but the COI
shim is not implemented; model downloads/inference remain unverified. There is
still no threaded WASM build, worker pool or parallel filter/flatten/LZ4 path.
The single-threaded `pump` remains the only store implementation.

## Order, and the number that decides it

M3's latency gate is met (see the follow-up report's "M3 latency gate: met"),
so M4 can start. The experimental M4–M6 slices are not complete milestones.

The readback alone is 0.13 ms a tile (M1's `measureReadback`), which at twelve
tiles is 1.6 ms of the 4.7 ms block a mask commit shows. So removing it is worth
doing but is not the whole block: the stroke's own `getImageData` is the other
half, and only a mask-shaped stroke engine removes that. The test of both is the
`end to end` and `second stroke` lines of `scripts/wasm-store-paint.html`; the
numbers to beat are 2.5 ms blocked and 9.8 ms per stroke over store-backed
tiles.
