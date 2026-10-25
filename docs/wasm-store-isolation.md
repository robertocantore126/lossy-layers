# M6 isolation groundwork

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
can offer the same isolated mode; that shim is not implemented here. Use a
header-capable host for this first isolated experiment. Sandboxed Artifact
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
