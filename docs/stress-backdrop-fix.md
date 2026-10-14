# Backdrop reuse after the 20:53 trace

Trace: `lossy-trace-2026-10-14T20-53-06.json`, saved at 22:53 Italian time.
It contains 31 view worker jobs (32.617 seconds total, 1.962 seconds maximum),
38 main-thread long tasks (700 ms maximum), and no foreground fast-path frames.
Most completed edits repaint a large fraction of the view. The trace does not
identify the selected tool/layer sufficiently to replay the user's exact input.

Changes on `fix/stress-view-freeze`:

- Permit backdrop caching below the active top-level unit with styled groups.
  Group effects already assemble their complete silhouette independently of
  the destination clip. The old blanket prohibition unnecessarily set split=0.
- Preserve the prepared cache key on invalidation; otherwise the next frame
  threw away freshly rebuilt cache tiles again.
- Match backdrop and direct-render image smoothing at fractional zoom.
- Compose a single unmasked, unstyled top-level pixel layer with its blend
  mode against the retained backdrop on the main thread. Empty/inactive styles
  no longer exclude this path. Multiple foreground layers remain source-over.

Validation: `npm test`, `npm run test:perf`, `npm run build` passed.
Added pixel comparisons for Multiply, Screen, Difference, partial opacity,
live overlays, styled backdrop reuse, background invalidation, and fractional
scale. These are Chromium headless tests, not a manual session in the user's
browser.

Reproducible stress check:

```powershell
$env:LOSSY_STRESS_EDIT='blend'
node scripts/stress-responsiveness.mjs blend-final
```

The existing 4096-entry, 4096-square fixture gains a root Multiply paint layer.
Five strokes all changed the sampled final pixel and all were visible before
pointer-up. No worker job was started for these strokes (one initial job).
The full scripted stroke/settle/poll measurement was median 202.3 ms, maximum
376.4 ms; it includes deliberate waits and is not first-pixel latency.
Main view calls were p95 9.5 ms, maximum 39.9 ms. Raw reports are in
`.freebuff/stress-blend-final-{trace,summary}.json`.

The intermediate cache-only run `blend-backdrop` had median 330.6 ms and no
visible stroke within its brief pointer-down interval. This is an intermediate
comparison, not a measurement of the original code or a replay of the user trace.
Initial preparation/render still took about 10 seconds in the final run.
Nested styled groups, masks, zoom and other tools are not covered by the
foreground latency claim. Passing correctness suites does not establish their
interactive performance.
