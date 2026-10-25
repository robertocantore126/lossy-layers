# fx-tiles (vendored)

A copy of Fotox's `crates/fx-tiles`, taken from Fotox commit
**14a0cef** (c5c, `14a0cefc505c26c3463c450a92924045cfd48103` —
"Merge perf/layer-scaling: 6,000-layer fixes, parallel file reads, faster Save As").

It is **vendored, not a path dependency**: Fotox is not edited by this
repository and its workspace is not required to build here.

## What changed relative to that commit

Only what the browser needs. Everything else is byte-identical, and `cargo test`
still covers it natively.

| File | Change |
|---|---|
| `Cargo.toml` | standalone manifest: workspace-inherited dependency versions written out; `cdylib` for wasm; `wasm-store` feature |
| `src/scratch.rs` | file I/O behind `FileBackend`; native backend is the old `std::fs` + `ReadPool` code; the browser backend lives in `src/wasmio.rs` and calls the JS OPFS sync-access-handle imports |
| `src/wasmio.rs` | new, wasm only: the `fxio` imports, the OPFS `FileBackend`, the [`extern "C"`] store API, `pump()` |
| `src/clock.rs` | new: `now_ms()` from `Instant` natively, from JS (`performance.now`) on wasm, because `std::time::Instant` panics on `wasm32-unknown-unknown` |
| `src/readpool.rs` | not compiled for wasm (one synchronous OPFS handle per file, no `ReOpenFile`) |
| `src/store.rs` | the background trim thread is native only; on wasm the same trimming work runs from `TileStore::pump(budget_ms)`, which the worker calls between messages |
| `src/health.rs` | on wasm the disk numbers come from JS (`navigator.storage.estimate()`) |
| `src/budgets.rs` | on wasm the machine's RAM comes from JS |
| `src/lib.rs` | module list for the above |

## Build

Native (tests):

```
CARGO_TARGET_DIR=E:/cargo-targets/lossy-wasm cargo test
```

wasm32 (no wasm-bindgen: plain exports plus the hand-written glue in
`scripts/wasm-store/glue.ts`):

```
CARGO_TARGET_DIR=E:/cargo-targets/lossy-wasm cargo build --release \
  --target wasm32-unknown-unknown --features wasm-store --no-default-features
```

The result is `$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/fx_tiles.wasm`.
`scripts/wasm-store/build.mjs` runs that and copies the file next to the
worker.
