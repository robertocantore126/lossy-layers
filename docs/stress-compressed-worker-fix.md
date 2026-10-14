# Compressed preview main-thread stalls

The user's `lossy-trace-2026-10-14T21-05-29.json` contains 30 long tasks
(10.372 seconds total, 1.506 seconds maximum). Backdrop reuse is active:
settled edit worker jobs are often 60-170 ms with split=32/33. View changes
still cost up to 3.332 seconds. The user reports general interaction problems,
with zoom comparatively acceptable. The trace does not name input tools.

Inspection found another expensive path: compression cells called synchronous
`compositeBand` on the main thread after loading tiled data. This was outside
the existing view spans. A headless app run with Compressed enabled reproduced
long main-thread stalls on the same 4096-layer fixture.

Large-document compression regions now use a separate composition worker at
full resolution. It reuses uploaded immutable surfaces between cells. Cells
still use the full-resolution compositor, not scaled view previews. Small
documents and environments without workers keep the existing fallback.
Worker preparation yields while loading assets; the redundant eager loading
of every surface on the main thread has been removed for this path.
Purge cancels pending region reads. Region jobs have their own trace span and
do not overwrite the status of interactive view jobs. Input dispatch now
records tool, phase and active layer to diagnose remaining stalls.

## Measured comparison

Same script/fixture, headless Chrome 1440x1000, Compressed mode, observation
after opening followed by zoom/pan. Runs were sequential with no test suites
or other benchmarks running concurrently. Baseline checkout: `153da61`.

| Metric | Baseline | Final worker path |
|---|---:|---:|
| 50 ms heartbeat p95 interval | 1299.1 ms | 64.1 ms |
| Worst heartbeat interval | 1512.1 ms | 368.4 ms |
| Long tasks count | 86 | 11 |
| Long tasks total | 28562 ms | 1047 ms |
| Longest task | 1443 ms | 330 ms |

Reports: `.freebuff/stress-compressed-baseline-summary.json` and
`.freebuff/stress-compressed-final-summary.json`, with matching trace files.
Commands:

```powershell
$env:LOSSY_STRESS_COMPRESSED='1'
node scripts/stress-responsiveness.mjs compressed-final
```

These are event-loop responsiveness measurements, not input-to-display
latency. The test does not replay the user's exact gestures or prove every
tool is responsive. Compression and initial view rendering still take seconds
in workers. `previewPending` remains true for the original document wrapper
in Compressed mode; the worker receives a snapshot wrapper instead.

Validation: full `npm test` passed; after moving fallback tile preparation,
`npm run build` and `npm run test:perf` passed. Added direct pixel comparisons
of worker compression regions against synchronous bands, including nonzero
origins, masks, styles, clipping and adjustments. Existing cell, save-safety,
standalone bundled-worker and opaque sandbox regressions passed.
