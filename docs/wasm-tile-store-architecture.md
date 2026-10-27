# WASM tile store with disk spill

25 October 2026. Design, not implemented. Companion to
[big-files-timeline-2026-10-25.md](big-files-timeline-2026-10-25.md).

**Goal:** documents whose pixels do not fit in the JS heap (~4.4 GB on Rob's PC) or in
one canvas (16384²) open, paint, filter and save, with RAM use bounded by a
budget and the rest on disk, the way Photoshop's scratch disk works.

## 1. What already exists

Half of this is built. `src/core/tiles/` has a three-tier store:

| Tier | Holds | Where | Code |
|---|---|---|---|
| hot | `ImageBitmap` per 256² tile | renderer / GPU process | `surface.ts` `Tile.hot` |
| warm | deflate-compressed tile bytes | JS heap | `Tile.warm`, `encodeTile` via the codec pool |
| cold | an extent in an OPFS scratch file, or a chunk in the `.lossy` file | disk | `scratch.ts`, `scratch.worker.ts`, `Tile.cold` / `packed` |

`residency.ts` evicts hot → warm → cold by budget, with pins, second chance and
(since today) 8 ms slices. Copy-on-write tiles make undo cheap. The scratch disk
is behind the `scratchDisk` flag and off in the Artifact build.

So "spill to disk" exists. What limits big files is how pixels are held while
they are *in* memory and what every operation has to do to touch them.

## 2. Why the current store does not scale

1. **Pixels are `ImageBitmap`s.** They are opaque. Any CPU work on a tile
   (brush blend, fill, filter, selection, encode) goes bitmap → canvas →
   `getImageData`, which is a GPU readback when the canvas is accelerated; and
   writing back is canvas → `createImageBitmap`. `TiledSurface.commit` does this
   for every tile it touches (`surface.ts:200`).
2. **Hot memory is not ours to count.** Bitmap memory lives in the
   renderer/GPU process. The budget counts `w × h × 4` per tile, but the browser
   decides when that memory is really freed, and it is not in the JS heap
   snapshot either.
3. **Whole-layer paths still exist** because of 1: tools that need pixels call
   `materialize()`, which builds one canvas (16384 cap). That is why so many
   timeline items (P02, E1, E4, Phases 3–4) are "stop materializing X".
4. **The warm tier is slow to fill and to empty.** Deflate through the codec
   pool is a round trip per tile; Fotox uses LZ4 for the same tier because the
   compress/decompress time sits in the path of the next dab.
5. **The scratch writer is careful to the point of slow.** Each write flushes,
   checks the file size, reads the bytes back and CRCs them twice
   (`scratch.worker.ts`). Safe, but it halves throughput, and there is one serial
   worker for all reads and writes.

## 3. Target architecture

One **engine worker** owns the pixels. The main thread owns the document model
(layer tree, names, styles, tile ids and versions) and the UI, and never holds
pixels.

```
 main thread                           engine worker
 ───────────                           ─────────────────────────────────────────
 Store (layer tree, history ids)       WASM module (memory64)
 tools: pointer → commands  ───────►     tile store: raw RGBA slots (hot)
 UI, panels                              LZ4 slots (warm)
 Viewport ◄── ImageBitmap / frame ──     OPFS sync access handle (cold)
                                         pixel ops: dab, fill, blend, filters,
                                           selection masks, mips, flatten bands
                                       WebGPU (existing engine): writeTexture
                                         straight from WASM memory
                                       .lossy pack: reads/writes tile chunks
```

- **Hot tier = raw bytes in WASM memory**, in fixed 256 KB slots from a slab
  allocator. CPU operations read and write them directly, with SIMD. No canvas,
  no readback.
- **Warm tier = LZ4 in WASM memory.** Cheap enough to sit in the stroke path.
- **Cold tier = OPFS** through `createSyncAccessHandle`, which only works in a
  worker, so the worker that owns the pixels is also the one that can do
  synchronous disk I/O. The project file (`.lossy`) stays a second cold source,
  read lazily as today.
- **Display:** the worker produces the view. For the Canvas path it sends an
  `ImageBitmap` of the composed view (screen-sized, never document-sized). For
  the GPU path, the existing engine worker uploads tiles with `writeTexture`
  from WASM memory and presents to its `OffscreenCanvas`. Merging the GPU engine
  worker and the store into one worker removes every pixel copy between them.
- **Budget:** one number, enforced by the store's allocator, which can refuse.
  This *is* the "memory registry" of timeline Phase 7, for pixels at least.

### Why WASM and not plain JS `ArrayBuffer`s

A plain 3 GB `ArrayBuffer` fails and the JS heap stops at ~4.4 GB on Rob's PC.
A memory64 WASM memory grew to 6 GiB there, outside that heap limit, and gives
SIMD for the pixel loops. wasm32 (4 GiB) is the fallback where memory64 is
missing; with a disk tier behind it, 4 GiB of hot+warm is enough for very large
documents.

## 4. Port Fotox's `fx-tiles`, don't write a new store

`Documents/XuanZhi9/fotox/crates/fx-tiles` (Rust, ~3600 lines) already is this
store: immutable copy-on-write tiles, RAM / LZ4 / disk residency, budgets,
mips (`downsample_2x2`), 8- and 16-bit pixel formats, scratch extents with an
allocator. It has been through the Fotox perf work. What has to change for the
browser:

| Fotox | Browser |
|---|---|
| `ScratchFile` on `std::fs::File` (`scratch.rs`) | a backend trait; the browser backend calls an OPFS sync handle through a small JS import |
| `ReadPool` with `ReOpenFile` handles (`readpool.rs`) | not needed: one sync handle per file, reads are synchronous in the worker |
| background thread + `Condvar` (`store.rs:656`) | without threads: a `pump(budget_ms)` call the worker runs between messages. With threads (§5): unchanged |
| `health.rs` disk-space checks (Windows API) | `navigator.storage.estimate()` from JS, passed in |
| `parking_lot`, `lz4_flex`, `crc32fast` | compile to wasm as they are |

Lessons from Fotox that carry over: keep pinned what the consumer reads next or
eviction livelocks; evict by rebuild cost, not by "regenerable"; validate stale
work by its own inputs, not by a global version.

## 5. Threads, and the build that cannot have them

Shared memory (`SharedArrayBuffer`, WASM threads) needs the page to be
cross-origin isolated (COOP/COEP headers). Today nothing sends them.

| Build | Isolation | Store mode |
|---|---|---|
| dev server | add the two headers in `vite.config.ts` | memory64, threads, OPFS |
| GitHub Pages / Amplify | Pages cannot set headers: a COI service worker shim, or host on Amplify with custom headers | same |
| Artifact (sandboxed iframe) | none, origin `null` | single-threaded wasm32 store, no disk: the "light" build, with a documented size limit |

Start single-threaded (one engine worker, `pump`) so all three builds share one
code path. Threads are an add-on for filters and flatten, not a requirement.

Isolation has a cost: COEP blocks cross-origin resources without CORP headers.
The segmenter downloads models from Hugging Face. Check that they load with
`credentialless` COEP before turning isolation on.

## 6. Migration, behind a `wasmStore` flag

`TiledSurface` stays the API the rest of the app uses. Each step swaps what is
behind it and is checked against the current store with a differential harness
(same operations, byte-identical tiles).

| Step | What | Replaces | Effort |
|---|---|---|---|
| M1 | Build `fx-tiles` to wasm (wasm-bindgen or raw exports), OPFS backend, `pump`. Standalone bench: write/read 10 GB of tiles, LZ4 vs current deflate, OPFS MB/s in Rob's Chrome | — | 1 week |
| M2 | `TiledSurface` stores tiles in the engine worker: warm and cold tiers move into WASM. Hot `ImageBitmap`s remain as a display cache only | `scratch.ts`, warm tier, `encodeTile` | 1 week |
| M3 | Painting in WASM: dab blend into slots, the tool sends stroke samples, not canvases. `commit` stops going through canvases | `surface.commit`, brush `toImageData` path | 1–2 weeks |
| M4 | Region ops in WASM: filters by block with halo, selection masks as surfaces, flatten/export bands, mips | E4, Phase 3, P02 call sites, `materialize` | 2–3 weeks |
| M5 | GPU engine moves into the store worker, uploads from WASM memory | E1, E6's upload half | 1–2 weeks |
| M6 | Threads under isolation: parallel filters, flatten, LZ4 | filter worker pool | 1 week |

M1 is a probe and can run now, beside timeline Phases 0–1. Do M2 only after M1's
numbers show that the store is faster than the current tiers. M3 is where big
files become fast to paint. M4 is where the 16384² wall goes away.

## 7. Risks

- **memory64 cost and support.** Bounds checks make memory64 slower than wasm32
  by an amount to measure in M1; Safari support has to be checked. wasm32 with a
  disk tier is the fallback, not a failure.
- **WASM memory never shrinks.** Grow it to the budget and keep it there. The
  slab allocator reuses slots; a closed document gives slots back to the
  allocator, not to the OS.
- **OPFS quota.** 10 GiB in Rob's Chrome, 2.6 GB in the Claude browser pane,
  `persist()` refused there. The store needs a scratch limit and a clear message
  when it is reached, like Fotox's `health.rs`.
- **Two stores during migration.** Every step keeps the old path behind the
  flag until the differential harness passes; no step deletes the old tier
  before the next one works.
- **Canvas-only features.** Text, some styles and Canvas 2D compositing modes
  stay in canvases. They read and write tiles through the store's region API,
  sized to the region they touch.

## 8. Relation to the timeline

| Timeline item | With the WASM store |
|---|---|
| Phases 0–2 | still needed: they fix today's app and give M1 a baseline |
| E1 worker uploads tiles | done by M5, or as an interim fix if M5 is far off |
| E4 filters on tiles, Phase 3 selection masks, Phase 4 materialization | done by M4 instead of a second time in JS |
| Phase 5 streaming export | becomes flatten bands in WASM (M4) feeding the encoders |
| Phase 7 memory registry | the store's allocator, for pixels |
| E2, E3, E5, Phase 6 | independent: still needed |
