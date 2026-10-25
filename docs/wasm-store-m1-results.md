# WASM tile store — M1 results

25 October 2026, branch `perf/wasm-tile-store` (worktree `..\lossy-layers-wasm`,
based on `19d18b8`). Step M1 of
[wasm-tile-store-architecture.md](wasm-tile-store-architecture.md) §6: build
Fotox's `fx-tiles` for the browser, give it an OPFS disk backend, and measure it
against the store Lossy Layers uses today. Nothing is wired into the app.

Every number below was measured in this session on this machine with the
commands in §6. Anything not measured is marked **unmeasured**.

---

## 1. Verdict

**Go to M2.** On the same 4 GiB workload, with a 512 MB budget and byte-identical
tiles, the wasm store (B) is:

| | A: today's store | B: wasm store | ratio |
|---|---|---|---|
| write throughput | 29.1 MB/s | **156.6 MB/s** | 5.4× |
| read throughput (random order) | 57.0 MB/s | **461.4 MB/s** | 8.1× |
| rewrite 10 % of tiles | 4.9 MB/s | **424.4 MB/s** | 87× |
| longest main-thread stall, write phase | 167.8 ms | **35.2 ms** | 4.8× |
| longest main-thread stall, read phase | 27.1 ms | **8.0 ms** | 3.4× |
| peak JS heap | 1573 MB | **76 MB** | 21× |
| peak wasm memory | — | 585 MB | |
| bytes on disk | 4.33 GB file, 1.48 GB live | **2.57 GB** | |
| tiles byte-identical on read-back | 16384 / 16384 | 16384 / 16384 | |
| mismatches | 0 | 0 | |

B wins on stalls *and* throughput with identical bytes, which is the M1 gate for
M2 in the design doc. The one thing A does not lose on is correctness: both
stores returned every tile byte-for-byte.

The 35 ms write-phase stall in B is not the store: it is the main thread
building and transferring 32 tile buffers per message (8 MiB) while the worker
compresses and spills. A's 167.8 ms is inside its own eviction path on the main
thread.

## 2. What was measured, exactly

Machine: Windows, 12 logical cores, `navigator.deviceMemory` 16, headless Chrome
156 (`HeadlessChrome/156.0.0.0`), Node 25.2.1, rustc 1.97.1. Chrome's profile
(and therefore the OPFS origin) was on `E:` so the 4 GiB fits:

```
$env:TEMP='E:\tmp\lossy-bench'; $env:TMP='E:\tmp\lossy-bench'

node scripts/run-page.mjs http://localhost:5175 "wasm-store-bench.html?tiles=16384&store=a"
node scripts/run-page.mjs http://localhost:5175 "wasm-store-bench.html?tiles=16384&store=b"
```

(`PAGE_TICKS=3000` was set for the A run: `scripts/run-page.mjs` gained an env
override so a long bench is not cut off at its 6-minute default.)

Workload, identical for both stores:

- 16384 tiles of 256² RGBA = **4 GiB**, each one a 256² crop of a real photo
  (`scripts/wasm-store/assets/photo.jpg`, 640×800; crops at
  `(k·37 mod w, k·101 mod h)`, so the content is photographic and varied, not a
  flat colour or noise);
- budget 512 MB: A gets `memMb=512` → 256 MB hot bitmaps + 256 MB deflate;
  B gets `fx_store_new(hot=256, warm=256, scratch=6144)`;
- write all of them (evicting as it goes), then read all of them back in a
  seeded-random order and compare every byte, then rewrite 10 % with different
  photo crops and compare those again.

Both stores ran the *same* harness code in the same page. The differences that
remain between the two numbers are the stores, not the harness:

- **Compression.** A compresses with the app's `encodeTile` (bitmap →
  `getImageData` → planar left-delta filter → deflate in the codec worker); B
  with LZ4 inside wasm. A's 6.85 ms/tile includes the canvas readback; B's
  1.51 ms/tile is `fx_put` + `pump` (copy into linear memory, CRC32, LZ4, and
  the scratch write when the tile spills). LZ4 alone, measured on the same 32
  tiles: **0.61 ms compress, 0.16 ms decompress, 0.644 of the input size**.
- **Decompression.** A: 3.48 ms/tile (`ensureHot`: OPFS read + Inflate +
  un-filter + `ImageBitmap`, measured on 32 cold tiles). B: 0.28 ms/tile
  (`fx_get`: CRC32 + LZ4 + copy out).
- **Read path.** A reads through `ensureHot` + `drawImage` + `getImageData`
  (today the only way to get pixels out of a tile); B reads with `fx_get` into
  wasm memory and copies the bytes out to the page for the comparison.
- **Stalls.** Longest gap between 4 ms timer ticks on the main thread during the
  phase. A does its compression, spilling and pixel readback there; B does all
  of it in the worker.
- The first 8 tiles (A) / first 32-tile batch (B) run before the monitor starts,
  so the codec worker's and wasm module's first-load cost is not in the stall
  number.

### The workload really reached the disk

The numbers above would be worthless if everything had stayed in RAM, so the
harness records what the store itself says:

| | A | B |
|---|---|---|
| tiles in the cold tier | 13317 of 16384 | 14233 of 16384 |
| cold bytes (compressed, from the store's own counters) | 1.48 GB | 2.41 GB |
| physical scratch file | 4.33 GB | **2.57 GB** (`getSize`) |
| `navigator.storage.estimate().usage` growth | 4223 MB | 2560 MB |
| wasm/JS hot + warm at the end | 241 MB + 250 MB | 250 MB + 241 MB |

A's physical file is 2.9× its live data because of a leak in today's
`residency.ts`/`scratch.ts` pair (see §5) — not a harness artefact: the file is
4.33 GB, the tiles it holds are 1.48 GB.

## 3. What changed in `fx-tiles`, and why

Vendored as `native/fx-tiles/` from Fotox **14a0cef**; its README records the
commit. No path dependency into the Fotox checkout, and Fotox was not edited.
`cargo test` for the crate still passes natively: **42 passed, 1 ignored**
(the ignored one is Fotox's `probe_parallel_reads`, which needs a real scratch
directory).

| Change | Why |
|---|---|
| `scratch.rs`: file I/O behind a `FileBackend` trait (read_at / write_at / flush / size) | the store must not know whether the bytes are in a Win32 file or an OPFS sync access handle |
| `wasmio.rs` (new, wasm only): `OpfsBackend` + the `fxio` imports | `createSyncAccessHandle` only exists in a worker, and the calls are synchronous, which is what the store's positioned reads assume |
| `readpool.rs` not compiled for wasm | `ReOpenFile` is Win32; one synchronous handle per file is enough when there is one thread |
| `store.rs`: the background trim thread is native only; `pump(budget_ms)` does the same work in slices | `std::thread` panics on `wasm32-unknown-unknown`. The worker calls `pump` between messages, per design doc §5 |
| `clock.rs` (new): `now_ms()` from `Instant` natively, from JS on wasm | `std::time::Instant::now()` panics on this target, and `pump` needs a deadline |
| `health.rs`: disk numbers from `navigator.storage.estimate()` on wasm | the Win32 `GetDiskFreeSpaceExW` path has no meaning in a browser |
| `budgets.rs`: machine RAM from JS on wasm | no `GlobalMemoryStatusEx` |
| `lib.rs` / `Cargo.toml`: `cdylib`, `wasm-store` feature, exports | no wasm-bindgen in this environment: plain `extern "C"` plus `src/core/tiles/fx/glue.ts` |

Three changes are behavioural, not just porting, and they are mine rather than
Fotox's. All three were found by the bench failing, and all three are in the
single-threaded path that only the browser takes (`pump`); the native `trim`
still uses the original eviction clock.

1. **`pump` needs candidates, not a clock walk.** Fotox's `trim` walks an LRU
   clock over every live tile and skips tiles used since their last visit. In a
   16 k-tile store, one pump slice (4 ms) spent its whole budget walking
   entries that were already cold: measured 1.7 M "moves" for 16 k tiles, 94 %
   of the write phase inside `pump`, and both tiers **over** budget at the end
   (480 MB hot against a 256 MB budget). `pump` now sweeps the live registry in
   `last_use` order, rebuilt once per pass and consumed a few tiles per slice,
   and only considers entries that still hold the copy it wants to demote.
2. **A freshly inserted tile is a candidate on the first pass.** The eviction
   clock seeded `seen` with 0, so a tile inserted and not touched since looked
   "used since last visit" and the first trim after a burst of inserts evicted
   nothing.
3. **`demote_hot` reports whether it demoted**, so `pump`'s count means what it
   says instead of counting aborted attempts.

## 4. What failed on the way

- **wasm32 ran out of memory in the read phase** (`unreachable` inside
  `decompress`). `fx_get` promotes a tile to the hot tier; the worker's read
  loop did not pump, so a scan over every tile grew the hot tier to 4 GiB. The
  worker now pumps between reads exactly like between writes. **This is the
  first thing M2's worker must get right.**
- **The first pump implementation thrashed** (see §3.1): 94 % of the write
  phase in `pump`, tiers over budget. Also fixed by §3.1–3.3.
- **The harness deadlocked itself** for a while: it waited for the warm tier to
  reach 90 % of its budget, but `evictNow` only spills when warm is over 100 %.
  The harness now waits for the levels the store actually holds.
- `scripts/run-page.mjs`'s 6-minute timeout is too short for a 4 GiB run; it
  gained a `PAGE_TICKS` env override (default unchanged).

## 5. Things to know before trusting the comparison

- **A's scratch file leaks extents.** `residency.ts` `spillWarm` writes a new
  extent for a warm tile even when the tile already has a `cold` extent, and
  overwrites the old one. Every tile that is read back and later evicted again
  doubles its disk usage: 4.33 GB physical for 1.48 GB of data. This is today's
  behaviour, measured, and it is one more thing M2 removes rather than fixes.
- **A's rewrite phase is slow for a structural reason**, not a codec one: each
  rewritten tile goes through `encodeTile` again *and* every eviction pass costs
  an O(live tiles) `tileStats()` scan (16 k entries, thousands of times). 4.9
  MB/s.
- **A's peak JS heap is 1573 MB against a 512 MB budget.** Bitmap memory is not
  in the JS heap but the deflate blocks, the in-flight encodes and the rewrites
  are; the budget does not bound it. B's 76 MB is the page's bookkeeping only —
  its pixels are in wasm memory (585 MB, inside its own budget).
- **A read pass promotes and re-evicts** tiles (via `tileTouched` → idle
  `evictNow`), and B's does too (`get` then `pump`). Symmetric, but it means
  "read MB/s" is a *cold read with eviction under pressure*, not a hot-cache
  hit, for both.
- **The 4 GiB workload is 2.6–4.3 GB on disk**, so the OPFS quota matters:
  `navigator.storage.estimate()` reported a 10240 MB quota in this profile. A
  fresh Chrome profile per run (one origin per run) is what made both fits.
- **Only one machine, one browser, one run each** (A was run twice, 29.0 and
  28.9 MB/s write, 55.3 and 57.0 MB/s read; B was run four times as the port
  was fixed, 151–157 MB/s write). No confidence intervals.
- **Not measured:** Safari/Firefox, multi-threaded wasm, a `.lossy` pack as the
  second cold source, mips, 16-bit formats, and anything about painting (M3).
  Nothing in the app was changed, so no app gate was re-run.

### memory64 (the stretch)

**Not attempted.** Recorded so it is not mistaken for a failure: this session had
no `wasm64-unknown-unknown` target installed (`rustup target list --toolchain
nightly` shows no wasm64 entry) and a memory64 build of a std crate needs
nightly plus `-Zbuild-std`, which is a toolchain install this box does not have.
It would also need a second API surface: every export here takes 32-bit pointers
and lengths, which is wrong once a pointer is 64-bit. wasm32 with a disk tier is
the planned fallback and it is what the numbers above are for.

## 6. What M1 leaves behind

- `native/fx-tiles/` — the vendored crate; `cargo test` natively, wasm32 build
  with `node scripts/wasm-store/build.mjs` (179 KiB module).
- `src/core/tiles/fx/glue.ts` — the hand-written JS glue (the `fxio` imports and
  typed wrappers over the exports), shared by the bench and the app.
- `src/core/tiles/fx/fx_tiles.wasm` — the built module.
- `scripts/wasm-store/store.worker.ts` — OPFS scratch file, `put/get/evict/pump/
  stats`, the bench's worker.
- `scripts/wasm-store-bench.html` + `scripts/wasm-store/bench.ts` — the
  workload, runnable against either store.
- `scripts/wasm-store/assets/photo.jpg` is **not committed** (it is a personal
  photo); the page fails with a clear message without it. Any 640×800-or-larger
  photo works.
