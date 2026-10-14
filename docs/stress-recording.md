# Stress project and trace recording

Generated workload: `stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy`, 20,670,979 bytes (about 20.7 MB), generator version 3. An embedded 256-pixel preview is rendered using the app compositor, like an ordinary project save.

4096 × 4096 pixels, deterministic seed `20261014`, 32 visually labelled sectors. Each sector contains 128 layer-tree entries. All 4096 entries are visible; collapsing a group only folds its panel rows.

| Workload item | Count |
| --- | ---: |
| Raster layers | 3552 |
| Groups | 288 |
| Adjustment layers | 256 |
| Layers/groups with active styles | 1784 |
| Active style effects | 5490 |
| Masks, including adjustment masks | 758 |
| Group masks | 8 |
| Clipped layers | 768 |
| Maximum parent nesting depth | 3 |
| Effect kinds | 10 |
| Adjustment algorithms | 7 |
| Blend modes | 9 |

Raster layers contain distinct seeded gradients, antialiased shapes, curves and noise marks. They are small editable surfaces distributed across the document, not just empty metadata entries or duplicated references. Groups mix Pass Through and isolated rendering. Some effects are repeated within the same style. Adjustment bodies/masks cover their own section (512 × 224 pixels). Group masks use the document coordinate space.

## Record

Use the same app build, browser, zoom and performance preferences for comparisons. The current local app is `http://127.0.0.1:5173/`; the standalone build is `dist/index.html`.

For an **opening trace**, start **Record trace** before opening the project through File → Open. Wait for the canvas to settle, then stop and save the trace. This separates load/first-render work from normal editing.

For an **editing trace**, open the file first, wait for pixels to settle, and then start a fresh recording. A useful sequence is:

1. Stay in Clean. Pan horizontally and vertically, zoom to 50% and 100%, then Fit.
2. Expand several `SECTOR` and `BLOCK` groups; scroll the Layers panel and select layers in different sectors.
3. Paint several continuous strokes on `S32 B4 L27 pixels`, which is initially active and has no layer style. Undo and redo.
4. Select `S32 B4 L26 FX`; move it, change opacity and one style size, then undo.
5. Toggle a block group and an adjustment layer; modify adjustment parameters and undo.
6. Switch to Compressed, repeat pan/zoom and a few strokes, then switch back to Clean.
7. Use Save As to a separate filename. Wait for readback verification to finish. Stop and download the trace.

The record button can also be toggled with Ctrl+Alt+Shift+P. Keep the opening trace separate from editing when possible. Alongside the trace, note the app URL/build, browser, approximate window size, selected performance preferences, whether Clean or Compressed was active, and which operation felt slow. This helps distinguish CPU rendering, compression, layer-panel work and I/O.

## Recreate and validate

Start Vite on port 5173, then run:

```powershell
node scripts/generate-stress-project.mjs
```

The generator refuses to overwrite an existing output file. To retain the previous fixture, choose a fresh directory:

```powershell
node scripts/generate-stress-project.mjs stress-output/repeat
```

The page also supports `?sectors=1..32` for smaller diagnostic workloads; the CLI generates the complete 32-sector fixture. Its manifest records counts, byte length and SHA-256. It validates all referenced tile payloads before export, then rereads the actual output file in Chromium and validates it again. Generation/validation duration is not an editor performance measurement.

No latency benchmark is asserted by producing this fixture. The user's tracer recording will provide the performance evidence. The generated binary and screenshots are local artifacts excluded from Git; the generator and this recording guide are versioned.

The final artifact passed full validation after reading back from disk and retained all listed counts. It also opened through the real app file-input path in headless Chromium: the app reported 4096 layers and “Project opened.”, displayed nonuniform artwork pixels, and emitted no uncaught exceptions during that smoke. The initial displayed preview was visually inspected. This does not establish settled rendering latency or performance of the operations above.
