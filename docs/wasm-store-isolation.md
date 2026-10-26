# M6 isolation groundwork

## Update: 26 October 2026, resumed after the interrupted pass

Rerun on this tree (supersedes the NOT RUN rows and the C4 section below):

| Check | Result |
|---|---|
| 5177 `isolated-model-regression` (all seven) | ALL PASS, every row loaded and inferred under COOP/COEP |
| 5178 built host `built-isolation-regression` | ALL PASS: built page isolated, bundled store worker exact |
| 5175 `built-wasm-regression` (served build on 5176) | ALL PASS, including the opaque Artifact sandbox |
| 5175 `coi-shim-regression`, `?mode=on` | ALL PASS, isolated after one reload |
| 5177 `isolation-regression?perf=coiExpected` | ALL PASS |

`npm run build` works again (typecheck with no exceptions, `dist/artifact.html`
14045 KB). The CDP runner now re-attaches when COOP swaps the page's
renderer, so isolated pages run in the normal multi-page invocation.

| Model | Load ms | Inference ms (one fresh profile, not a benchmark) |
|---|---|---|
| Xenova/slimsam-77-uniform | 3566 | 2296 |
| Xenova/sam-vit-base | 5345 | 1485 |
| onnx-community/sam2.1-hiera-base-plus-ONNX | 4621 | 1178 |
| imquentinn/birefnet-lite-1024-webgpu | 7775 | 2537 |
| briaai/RMBG-1.4 | 3283 | 459 |
| onnx-community/depth-anything-v2-small | 2900 | 504 |
| hkchengrex/CascadePSP-onnx | 4125 | 1705 |

**Parallel LZ4 pump (C4), `wasmPumpWorkers` (default 0).** Not the shared-memory
pool the section below rejects: each codec worker loads its own ordinary
`fx_tiles.wasm` instance, with no shared stack, allocator or store pointer. The
store owner claims a ticket (`fx_compression_begin`: the entry and its pixel
buffer stay pinned), copies the immutable pixels out, and publishes the LZ4
block itself (`fx_compression_finish`) only if the tile was neither read nor
replaced meanwhile; otherwise the ticket is dropped and nothing changes. A pool
error disposes the pool and the serial pump resumes. It needs no isolation.

- `cargo test` 75 passed, 1 ignored (two new ticket tests); the rebuilt
  `fx_tiles.wasm` is byte-identical to the committed one.
- `wasm-pump-parallel-regression`: 1000 tiles, every one read back exact,
  zero live handles after evict. Drain time, 3 alternating pairs: serial
  1416.5 ms (1416.5–2056), 4 workers 544.3 ms (544.3–1811.4).
- `wasm-store-regression`, `residency-regression`, `scratch-regression`,
  `wasm-store-paint`: 16/16 on 5175 and 5177, pool off and on.

## Update: 26 October 2026

`coiShim` (default **false**) now registers `public/coi-serviceworker.js`
through `src/core/isolation.ts` before app boot. It attempts one reload per
tab/session; a failed policy never loops. Opaque origins and insecure
contexts decline without registration. The optional service worker is copied
by Vite; `scripts/serve-build.mjs` serves it as JavaScript. The ordinary
single-file and Artifact fallback remains single-threaded.

Focused checks on the existing servers:

| Check | Result |
|---|---|
| 5177 `isolation-regression?perf=coiExpected` | ALL PASS: actual shared memory atomic 41→42 and 262144 exact OPFS/store bytes |
| 5177 `wasm-threads-build-regression` | ALL PASS: shared-memory module import and real tile roundtrip, **one instance only** |
| 5175 `coi-shim-regression` | ALL PASS: disabled shim registers nothing |
| 5175 `coi-shim-regression?mode=on` | ALL PASS after the recorded single reload, `crossOriginIsolated=true` |

The first multi-page CDP invocation returned `Not attached to an active page`
for `isolation-regression`; the page was rerun individually with
`scripts/run-page.mjs` and passed. GPU upload was explicitly UNRUN in this
isolation check (no `gpuExpected`). These checks use dev responses; no
isolated production deployment or built Artifact smoke is claimed here.

### Model matrix

`isolated-model-regression.html` now covers all seven real choices. Every
choice gets a fresh segment worker, photo.jpg input, separate model-load and
inference timing, and exact error recording. Auxiliary models have an explicit
`loadAux` probe; BiRefNet cannot silently fall back to RMBG in its row. Use
`?model=fast&timeout=60000&report=done` for a bounded individual row, or omit
`model` for the complete matrix. A successful load proves download/cache,
weights and processor readiness together; it does not prove a fresh network
download if the browser cache already has a file.

| Model | Load | Inference | Timing (one smoke, not a benchmark) |
|---|---|---|---|
| Xenova/slimsam-77-uniform | yes | yes | load 4073.585 ms; photo encoder+decoder 4790.070 ms |
| Xenova/sam-vit-base | NOT RUN | NOT RUN | deferred to limit final tests |
| onnx-community/sam2.1-hiera-base-plus-ONNX | NOT RUN | NOT RUN | deferred |
| imquentinn/birefnet-lite-1024-webgpu | NOT RUN | NOT RUN | deferred |
| briaai/RMBG-1.4 | NOT RUN | NOT RUN | deferred |
| onnx-community/depth-anything-v2-small | NOT RUN | NOT RUN | deferred |
| hkchengrex/CascadePSP-onnx | NOT RUN | NOT RUN | deferred |

### Threaded build: prototype, C4 NON CHIUSO

C0 installed `wasm32-unknown-unknown` and `rust-src` for the existing nightly;
stable remains the default. `node scripts/wasm-store/build.mjs --threads`
builds std with atomics/bulk-memory and produces a separate
`fx_tiles.threads.wasm` (273 KiB, first build 45.98 s). Its target cache is
`E:\cargo-targets\lossy-wasm\threads`; the ordinary artifact is untouched.
`FxTiles.load` accepts an optional imported shared memory for this bootstrap.
The app **does not select this artifact**, and its single-threaded pump is
unchanged.

Two hypotheses were checked before declining an unsafe pool:

1. Shared instances with **serialized** calls can use the current LZ4 export:
   `node scripts/wasm-store/probe-shared-pool.mjs --serial` ran four instances,
   32 compressions each, with four exact decompressions (52.3 ms, one probe).
2. The same instances called **concurrently** are not a safe bootstrap:
   one run completed one exact result and three `RuntimeError: unreachable`;
   a repeat stopped after 10007.6 ms without publishing any tile. Independent
   source/destination buffers were allocated for each worker. The module has
   no stack/TLS initialization exports. This is evidence against the naive
   bootstrap, not proof of which internal stack/allocator race caused it.

The Rust pump also owns `trim_lock` and `pump_cursor` across a slice, while
the browser handle table is a mutable `WasmStore`. A real implementation
needs per-worker stack/TLS bootstrap and compression job tickets that retain
immutable inputs, then validate and publish under the owner before releasing
pins. Sharing `fx_pump` itself would serialize that lock and expose the raw
handle-table aliasing contract. No partial result from the probe enters the
app. Parallel pump correctness, the 1000-tile speed comparison, and isolated
paint/residency gates with actual parallel jobs remain open.

### Hosting choices left to review

| Route | Requirements and tradeoff | Verified here |
|---|---|---|
| Amplify custom headers | existing example, COOP same-origin + COEP credentialless; cross-origin model resources must cooperate | dev header equivalent only; built/deployed host NOT RUN |
| GitHub Pages COI shim | separate service-worker asset and opt-in reload; browser/ancestor policy can refuse; worker persists for the origin | real dev shim registration, one reload, isolated result |
| Dev isolation only | current 5177 process opt-in; production behavior unchanged | real shared store and one real model smoke |

No hosting/default choice or production isolation was activated.

## Historical baseline (25 October 2026)

The following section describes the baseline, superseded by the measured update above.

25 October 2026. Isolation support is opt-in and is not a threaded WASM
implementation. The ordinary dev server and build server send no COOP/COEP
headers unless their process has `LOSSY_COI=1`.

## Local isolated test server

Keep the ordinary server on 5175. In a separate PowerShell process:

```powershell
$env:LOSSY_COI='1'
npx vite --host localhost --port 5177 --strictPort
```

Use `http://localhost:5177`. Vite dev and Vite preview send:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

Capability gate, in another terminal (not a thread-performance gate):

```powershell
$env:LOSSY_TEST_BASE_URL='http://localhost:5177'
$env:LOSSY_TEST_PERF='coiExpected,gpuExpected'
$env:LOSSY_TEST_GPU='1'
node scripts/run-browser-cdp-checks.mjs isolation-regression
```

The same page on the ordinary server, with `LOSSY_TEST_PERF` unset, checks the
non-isolated fallback. The isolated case actually constructs and shares a
`WebAssembly.Memory` with a module worker and observes an atomic update.
It also verifies an actual OPFS/WASM tile roundtrip and, with `gpuExpected`,
a native upload and populated GPU frame through the store worker.

The separate optional model smoke downloads the smallest supported SAM and
runs encoder and decoder on synthetic pixels. It has a `DONE` report mode
for the longer bench harness (the ordinary gate harness only waits briefly):

```powershell
node scripts/run-page.mjs http://localhost:5177 'isolated-model-regression.html?report=done'
```

This is one real model/inference compatibility check, not the complete model
matrix or segmentation-quality validation. A failure remains a failure; record
the exact download/backend error instead of substituting a mocked model.

The separate built-HTML server supports the same switch:

```powershell
$env:LOSSY_COI='1'
node scripts/serve-build.mjs 5178
```

The header switch is server configuration, not an app feature flag. No
isolation-dependent application capability is enabled automatically. Default
feature flags remain unchanged.

## Published build

For a deployment that can set HTTP response headers, use the opt-in
[Amplify header example](deployment/amplify-customHttp.example.yml) as the
deployment configuration after validating the checks below. The example is
documentation only; the build does not publish or activate it.

The single-file HTML cannot set response headers itself. GitHub Pages needs
an external COI service worker and a controlled reload lifecycle before it
can offer the same isolated mode; the opt-in shim is now implemented above.
Sandboxed Artifact
origins and filesystem builds keep the existing non-isolated path. Do not
register a COI worker or assume SharedArrayBuffer in an opaque origin.

## Required checks before enabling an isolated release

1. Check `crossOriginIsolated`, `SharedArrayBuffer`, and construction of an
   actual shared `WebAssembly.Memory`, including inside the store worker.
2. Load and run the real segmentation worker under the isolated page. Module
   import success or HTTP headers alone do not prove that the models load.
3. Exercise configuration, processor and weight downloads plus inference for
   the supported SAM/SAM2 choices, BiRefNet/RMBG fallback, depth and CascadePSP.
   Their current source dependencies include jsDelivr Transformers 4.2.0,
   ONNX Runtime 1.22.0, and Hugging Face repositories named in
   `src/segment/worker.ts`, `types.ts` and `cascadePsp.ts`.
4. Repeat relevant app, worker, save and GPU gates with and without isolation.
   A broken existing path is a reason to stop and report.

No model download, inference, isolated browser gate or deployment verification
is claimed by this document. Record any later measurements with their exact
commands and distinguish a successful fetch from model readiness/inference.

## Threads remain separate work

The current `wasm32-unknown-unknown` build is single-threaded and the crate
excludes its native trim thread for wasm32. Headers and shared-memory
capability are prerequisites only. A threaded module needs a shared-memory
build/bootstrap, worker pool, synchronization and cancellation, and actual
parallel filter/flatten/LZ4 correctness and performance gates. Keep the existing
single-threaded `pump` path as fallback. Do not mark M6 complete from the
header groundwork.
