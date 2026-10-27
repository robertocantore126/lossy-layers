# Performance traces

Start a trace with **Record trace** or `lossy.trace.start()`, reproduce the
slow interaction, then stop and save it with **Stop & save trace** or
`lossy.trace.stop()` followed by `lossy.trace.download()`. The JSON can be
opened in Chrome DevTools' Performance panel or Perfetto.

The trace now includes:

- worker-pool wait, request preparation, message round-trip and measured worker
  execution as separate spans;
- view-worker spans, including requests to the WASM tile store, and measured
  store-worker execution for both normal requests and read-port tile reads;
- `getImageData` duration and requested pixel area, including canvas readbacks
  inside the codec and view workers;
- long tasks and, where the browser exposes them, garbage-collection events.

The trace metadata reports whether GC entries and JavaScript heap sampling are
available. Heap samples are one-second counters, not GC events and do not give
pause durations. Most browsers do not expose GC pauses to page JavaScript; for
those browsers the trace explicitly records that limitation instead of
estimating GC time.

Worker spans are aligned to the page trace using each worker's
`performance.timeOrigin`. Worker round-trip time includes message transfer and
scheduling; it is not equivalent to CPU time. Compare it with the nested worker
span to see whether a slow request is spending time executing or waiting for
the worker/message path.
