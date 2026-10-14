# Safe project saving

Implemented on `fix/safe-project-saving`, 14 October 2026.

## Behavior

- Ctrl+S saves to the current handle; Ctrl+Shift+S prepares a fresh file.
- A modal progress bar shows preparation, integrity checks, writing, commit and readback verification. It displays completion and remaining percentages, not an estimated time. Preparation advances per tile, including masks.
- Save As validates the full project before offering **Choose destination and save…**. A fresh click provides the browser activation needed by the native picker. Cancel leaves the document open.
- The dialog blocks normal editing and shortcuts while saving. Document replacement commands also wait for the save to finish. A pending transform is committed before taking the snapshot.
- A document with zero layers is a valid document, saved in a nonempty container. Deleting all layers still sets the unsaved marker.
- A file of zero bytes is rejected on open with an explicit explanation.

## Integrity and transaction boundaries

`writeProject(..., {deferCommit:true})` prepares a candidate without advancing the committed tile pack. `commitProject()` publishes that pack only after the destination succeeds. If a disk commit is uncertain, the next attempt builds a fresh pack from preserved pixels.

Before native writing, `validateProject()` checks the container header/footer, manifest checksum and layout, document/layer metadata, surface tables, duplicate tile positions, referenced chunk checksums, codecs and exact decompressed tile lengths. Thumbnail bytes and dimensions are checked too. Empty, truncated, corrupt and unsupported candidates never reach `createWritable()`.

`writeTo()` computes SHA-256 hashes in 1 MiB blocks before writing. It writes bounded chunks to the browser's temporary writable, truncates to the expected length and commits with `close()`. Write failures abort that temporary writable. It then checks the resulting file size and hashes every block reread from the destination. “Saved” is shown only after that comparison passes.

Lazy source tiles and history readers are preserved before the source file is replaced. This protects live pixels from invalidated File-backed Blobs. The captured history version is marked saved only for the document that began the operation; later changes remain dirty.

Picker cancellation and unexpected errors do not trigger a silent fallback. Missing file picker support or a sandbox SecurityError can fall back to downloads. Host cancellations and unknown status results never count as successful saves. An ordinary browser download is explicitly described as started and leaves the document unsaved: its completion cannot be verified by the page.

When a picker-created destination remains empty after a write failure, the app removes it if the handle supports `remove()`. It never deletes a nonempty destination as part of that cleanup.

## Validation

- `npm test`: typecheck and all browser regressions passed, including the new save safety suite and existing application interactions.
- `save-safety-regression`: actual Chromium/OPFS files, invalid candidate rejection before writable creation, abandoned preparation and retry, atomic abort preserving previous bytes, simulated wrong readback, App progress/destination flow, dirty-state preservation, retry after failed and uncertain commits, invalid preparation without picker invocation, valid zero-layer documents, cancellation and simulated host responses.
- `project-file-regression`: eight-layer byte-exact round trip, masks, styles/global light, old JSON compatibility and damaged-file refusal.
- `tiled-project-regression`: lazy decoding, incremental append, source rebind, compaction and history readers.
- `npm run build`: passed; `dist/index.html` and `dist/artifact.html` regenerated.
- `built-wasm-regression`: built app initialization and inline encoders passed, including opaque sandbox initialization.
- The actual progress dialog was captured in headless Chromium at 1280 × 900 and visually inspected.

## Limits

These are browser tests with real local OPFS I/O and injected failures, not a manual test of the Windows picker or a physical disk failure. The OS/browser's atomic commit guarantees still apply; an application cannot guarantee durability against hardware failure. A failed post-commit verification remains an error and keeps the in-memory document unsaved; it does not claim the disk copy is usable.

The full integrity/readback checks add I/O and decompression work. Preserving lazy source/history tiles can temporarily increase compressed memory usage. No large-document performance benchmark was run for this change.

This change does not add autosave, a persistent recovery archive or restoration of the already empty `esempio.lossy`. Keep separate backups of important work. Downloads cannot be verified, and a browser without handle removal support may leave an empty picker-created file after an I/O failure; such a save is never reported successful. Real Artifact host save statuses were not exercised against the live host.
