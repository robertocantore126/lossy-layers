# Lossy Layers

A layered image editor with switchable Clean and Compressed views, so you can
see what the JPEG encode keeps while you are still working.

It grew out of [WeirdMakerBot](https://github.com/Antek1234l/WeirdMakerBot), a
Discord bot whose entire "compression" feature was one line:

```python
img.convert('RGB').save(out, quality=N)
```

That is still the heart of it. What is added here is a real editor around it,
and repeated passes, which the bot never had.

## Running it

```
npm install
npm run dev
```

`npm run build` type-checks, bundles everything into a single self-contained
`dist/index.html`, then writes `dist/artifact.html`, the same page with the
outer document skeleton stripped for hosts that supply their own.

`npm run typecheck` runs the compiler alone.

### The desktop app

```
npm run desktop
```

opens the same app in a Tauri window (`src-tauri/`; needs Rust). The only
difference is where the AI models run: the browser uses WebGPU, while the desktop
app runs the same ONNX files with ONNX Runtime on DirectML, in its own process.
On an RTX 3060 that took the object selection bench from 3.7–4.0 s to 2.7 s per
box, with the same masks (IoU 0.821 against 0.819). See
`src-tauri/src/ort_service.rs` and `src/segment/native.ts`.

It needs the DirectML build of `onnxruntime.dll` (1.24, with `DirectML.dll`
beside it). It looks for the file in this order:

- `LOSSY_ORT_DYLIB`;
- next to the executable;
- `%LOCALAPPDATA%\com.rob126.lossylayers\runtime`;
- Fotox's models folder.

Without it the window falls back to WebGPU, as in the browser. Models are
downloaded on first use into `%LOCALAPPDATA%\com.rob126.lossylayers\models`.
`LOSSY_ORT_TRACE=1` logs each run's time.

Saving a project now shows a progress bar with the current phase, percentage
completed and percentage remaining. Save As prepares and checks the complete
project first, then offers **Choose destination and save…**. This extra click
lets the browser open its file picker after validation, without creating a
destination while encoding is still in progress.

Local file saves use the browser's atomic writable stream. The app validates
the manifest, surfaces and tile checksums before writing, then rereads the
destination and compares SHA-256 hashes of every block before marking the
document saved. An error keeps the document open, displays its cause and allows
a retry. Browsers that only support downloads keep the unsaved marker because
the app cannot verify download completion. See
[save safety and validation](docs/safe-project-saving.md) for the checks and limits.

Ctrl+wheel zooms the canvas at the pointer without resizing the GUI (1–3200%).
Ctrl+plus/minus zoom, Ctrl+0 fits, Ctrl+1 shows actual pixels. Space+drag or
middle-button drag pans; Hand (H) and Zoom (Z) are also in the tool strip.
Only one view is displayed at a time: Clean or Compressed.

The view uses a free camera: ordinary wheel pans even at Fit, Shift+wheel pans
horizontally, and Space+arrows pans without nudging layers. Fit recenters the
document. Hand/Zoom options include a remembered wheel pan/zoom preference;
Ctrl+wheel always zooms at the pointer. Touch drags pan and two fingers pinch;
pen input remains available for painting. Clean and Compressed share the same
camera, including when a codec resizes its output. These paths have synthetic
browser coverage; physical pen, touch and trackpad hardware remain unverified.

Free Transform is available under the Move flyout and Edit → Free Transform
(Ctrl+T, with Ctrl+Alt+T as an alternative). Drag inside to move, square handles to resize, and the blue circle to
rotate. Shift locks proportions or snaps rotation to 15°. Enter/Apply commits
one undo step; Escape/Cancel discards the draft. Switching tools or editing the
sidebar applies a pending transform. It transforms
the whole active layer with its mask, independently of the pixel selection.

The additional raster tools are grouped in tool-strip flyouts (right-click a
group, click its triangle, or hold its button). Text creates a raster layer;
shapes paint pixels. See [the PhotoCraft comparison](docs/photocraft-tool-mapping.md)
for implemented counterparts and remaining differences.

The [complete PhotoCraft porting specification](docs/photocraft-porting-plan.md)
covers behavior, navigation, gradients, style libraries, erasers, selections,
document formats and implementation phases. Its source inventories distinguish
menu entries from verified features. See [branch validation](docs/layer-task-validation.md)
for actual browser results and the remaining Object Selection regression.

Layers support nested groups, clipping and four locks. Any effective lock
excludes a layer from canvas picking and the canvas context menu; select it in
the Layers panel. Partial locks then protect their respective operation.
Lock All also protects masks and propagates through groups. Group masks and
full PhotoCraft blending parity remain planned work in the specification.

Browser regression checks use actual Canvas2D and app events with synthetic
inputs/model replies. With the dev server running on port 5173:

```
node scripts/run-browser-checks.mjs viewport-regression transform-regression transform-app-regression magnetic-lasso-regression raster-tools-regression selection-ui-regression object-selection-regression
```

Set `CHROME_PATH` if Chrome or Edge is installed outside the standard Windows paths.

## How it is put together

```
src/
  core/        the document, and nothing that knows about the DOM shell
    types.ts       layers, blend modes, parameter specs
    canvas.ts      canvas helpers used everywhere
    store.ts       the document and every mutation of it
    history.ts     undo/redo
    compositor.ts  flattens the stack, including a stroke in progress
    brush.ts       the soft round brush and its stroke buffer
    selection.ts   the selection mask, and how selections combine
    outline.ts     contours of a mask, for the marching ants
  tools/       pointer behaviour, one file per tool
  filters/     pixel effects, one registry, one file of built-ins
  pipeline/    the compression stage
  segment/     Segment Anything, in a worker
  io/          import, project files, saving
  ui/          the shell: panels, viewport, wiring
```

The rule the layout enforces: `core`, `tools`, `filters`, `pipeline` and `io`
never reach into `ui`. Dependencies point one way, so a tool or filter can be
tested without a page around it.

### Adding a tool

Write a file in `src/tools/` exporting an object that satisfies `Tool`, then
register it in `src/ui/app.ts`. It gets a `ToolContext` with the store,
history, brush and a render request. Nothing in the shell needs changing; the
toolbar, the options panel and the keyboard shortcut all come from the
registration.

```ts
export const myTool: Tool = {
  id: 'smudge',
  label: 'Smudge',
  icon: '<circle cx="12" cy="12" r="7"/>',
  hint: 'What it does, in one line, shown under the toolbar.',
  shortcut: 's',
  buildOptions(host, ctx) { /* append controls from ui/controls */ },
  onPointerDown(p, ctx) {},
  onPointerMove(p, ctx) {},
  onPointerUp(p, ctx) {},
};
```

If the tool draws, return a `StrokeOverlay` from `overlay()` and the
compositor will show the stroke without committing it to the layer.

Tools that need more than pointer events implement the optional hooks:
`onPointerHover` and `onPointerLeave` for feedback without a press, `onKey` for
keys the tool claims before the global shortcuts (return `true` to say so), and
`guide()` to draw something of its own — a marquee, a hover tint — on the
selection overlay. `ToolContext` carries the `segmenter` and a `composite()` of
the flattened document, for tools that want to reason about the image.

### Adding a filter

Write an object satisfying `Filter` and add it to the list in
`src/filters/builtin.ts`. Declare parameters as `ParamSpec` values and the
panel builds its own controls, preview, Apply, Reset and Cancel.

```ts
const invert: Filter = {
  id: 'invert',
  label: 'Invert',
  group: 'Adjust',
  params: [{ kind: 'range', key: 'amount', label: 'Amount', min: 0, max: 100, default: 100 }],
  apply(src, values) { /* return a new canvas */ },
};
```

A filter takes a canvas and returns a canvas. It never sees the layer stack,
the store or the DOM.

### Adding a compression method

`src/pipeline/codecs.ts` holds the `Codec` interface and its registry;
`builtinCodecs.ts` holds the four that ship. A codec's `run` is one pass:
degrade the pixels the way the method does, and report what it costs. Feeding
its own output back in is what produces generation loss, so a codec has to be
able to consume what it produces.

Two rules keep the byte counts honest, and both exist because of a real trap:

- **Never trust a requested MIME type.** A canvas asked for a format it cannot
  encode returns a PNG without complaint, which would show up as a method that
  mysteriously never damages anything. `encodeAs` checks the returned type and
  gives back `null` instead, and `canEncode` probes once so unsupported
  formats are never offered. On this browser JPEG and WebP encode; AVIF, JPEG
  XL and HEIC all silently fall back.
- **Report the method, not the wrapper.** Set `reportedBytes` when the
  saveable file misrepresents the cost. Indexed colour needs it: the canvas
  PNG encoder always writes truecolour, so a 16-colour image comes back the
  size of the original. `indexedPayloadSize` packs the indices at their real
  bit depth with PNG's row padding and filter bytes, deflates them through
  `CompressionStream`, and adds the palette.

### The four that ship

| Method | What it does to the image |
| --- | --- |
| JPEG | Eight-pixel blocks, ringing at hard edges, colour smeared across them |
| WebP | Smears instead of blocking; flat waxy patches, fine texture gone |
| Indexed colour | Median-cut palette taken from the image, with optional dithering |
| Chroma crush | Keeps luma at full resolution and guts the colour difference channels |
| Repost chain | JPEG and WebP alternating, each hop worse than the last |

Repost chain is the reason `Codec.run` receives a `PassContext`. Most methods
ignore it and behave identically every time, because they model one encoder
applied repeatedly. That one models an image passed between platforms, so
each hop has to know where it sits: which format this round uses, how much
quality has been lost getting here, and whether to resize on the way through.
The two formats damage each other in a way neither does alone, since JPEG's
block edges become real detail for WebP to smear and WebP's flat patches give
JPEG new edges to ring against.

## Documents and what a layer costs

New Document takes pixel dimensions directly, with presets and a background
choice, and tells you what the size costs: a layer covering a 3000 square
canvas holds 34 MB. That number is invisible otherwise and it is the one that
decides whether a large collage stays comfortable.

`MAX_DOC` and `MAX_IMPORT` are separate on purpose. Choosing a big canvas is
deliberate; dropping a hundred-megapixel photo into a collage usually is not,
so imports are sampled down and documents are not.

Empty paint layers allocate nothing. `addPaintLayer` makes a one-pixel canvas
and `Store.materialize` grows it to document size the first time something
draws on it, which is why five new layers on a 3000 square document cost zero
rather than 170 MB. Anything that writes pixels must call `materialize`
first: the paint and gradient tools, the filter preview, and adding a mask.
Image layers are never materialised, because their canvas is deliberately
their own natural size, and that is what keeps a collage of small elements
affordable at high layer counts.

Painted paint layers are kept cropped to what is on them. After an edit,
`Store.settle` trims the canvas to its content and moves the layer by as
much, remembering the full extent in `Layer.frame`; `materialize` and
`Store.uncrop` put back exactly the canvas the layer had before anything that
depends on its size or corner (transform, masks, filters, flips, retouching).
The document never changes either way. A thousand layers holding one sticker
each went from 641 to 3.4 megapixels of layer memory on an 800 square
document (`scripts/sticker-bench.html`). Only plain layers are cropped: no
mask, no style, unscaled on the pixel grid, transparency not locked. Projects
save the cropped pixels with their `frame`, so they reopen the same.

## Layer masks

A mask is an alpha channel the same size as its layer, held on `Layer.mask`.
The compositor applies it with one `destination-in`, so the layer shows only
where the mask is opaque and its own pixels are never modified.

This is what makes collage blending work. Erase on a mask and the image is
hidden, not deleted, so you can brush it straight back. The brush reveals and
the eraser hides, which spares anyone having to remember whether black or
white is the hiding colour.

`Store` owns the lifecycle: `addMask`, `removeMask`, `toggleMask`,
`invertMask`, `fillMask` and `applyMask`, plus `maskedPixels` for anywhere
that needs a layer already flattened against its mask. `mergeDown` uses that
last one, or merging would resurrect pixels the mask was hiding.

Tools write to whichever surface is selected. `ToolContext.target` is already
resolved, so a tool never has to check whether a mask exists, and
`Store.detachTarget` applies the copy-on-write rule to the right canvas.

## Selecting an object

`Object select` has three modes, and all three produce the same thing: a
document-space alpha mask on `Store.selection`. Rectangle and lasso start from
a shape you draw; object mode skips the shape and asks about the point under the
pointer. Afterwards the selection is only pixels, so `Shift` adds, `Alt`
subtracts and `Shift+Alt` intersects without any of them knowing which gesture
made it — the same keys work on a mask that came from a single click.

The marquee you drag is a *prompt*, not the selection. It goes to Segment
Anything, and what comes back is the object's edge, which is why a box round an
arm selects the arm and not the rectangle. Three candidates come back every
time — the subpart, the part and the whole — and the panel's `Candidate` chips
(or `[` and `]`) pick between them. A lasso has no direct equivalent in SAM, and
neither does a rectangle from this export: its decoder takes four inputs and
`input_boxes` is not one of them, so a drag arrives as a positive point at the
middle of the shape plus a restriction to the shape itself. The point says what
to look at, the restriction says where the answer is allowed to be. That is the
honest reading of "detect the object inside this boundary", and it is why lasso
and box are one tool.

The model is SlimSAM-77 uniform, about 14 MB quantized, loaded from a CDN by a
dynamic import inside a worker. It is deliberately not a dependency, so nobody
pays for an inference runtime to erase a background, and nothing loads until a
gesture asks for it. Without it, a marquee is still a real selection — the shape
you drew, committed as-is — and the load starts in the background so the next
drag snaps.

The part worth understanding before touching this is that SAM is two models. The
vision encoder turns an image into embeddings once; the prompt encoder and mask
decoder turn embeddings plus a click into a mask in milliseconds. So the
expensive half runs when the *picture* changes rather than on every request, and
that is what makes the object finder possible: switching it on scans the image
while the canvas keeps drawing, so the first hover is already fast instead of
being a several-second wait.

Which image the worker holds is decided by `Store.revision()`: the identity of
each layer's canvas, plus its placement and blending, turned into a string. An
identity is enough on its own because copy-on-write gives every write to pixels
a canvas of its own, so an edited layer is never the canvas it was. That is
exact, needs no pixels read to compute, and cannot be fooled. It replaced a
fingerprint of a 16x16 thumbnail, which was blind by construction to anything
smaller than the thumbnail — one brush stroke moved no average at all, and the
worker went on holding embeddings of the picture before it. Selection work costs
nothing here for the reason a counter would have been wrong: a selection lives
beside the document, so drawing a marquee never touches `doc.layers`.

The rule it depends on is that a write to pixels must either get a new canvas or
say so with `Store.touchPixels()` — a stroke committing into the surface that
was detached at pointer-down is the one that keeps its canvas. (A filter
preview never enters the document at all: it is `Compositor.pixelPreview`, and
the finder's composite leaves it out.) Miss one and the revision says nothing
changed when it did. Three traps are recorded in `segment/worker.ts`. Device and precision have to be chosen together — fp16
weights throw on the wasm backend, and fp16 on WebGPU needs the adapter's
`shader-f16` feature, which merely having `navigator.gpu` does not imply. So the
worker probes the adapter and then *tries* a short ladder of backends, ending at
wasm/q8, which needs no GPU at all; a browser with WebGPU but no fp16 support
previously failed to load at all. The candidate masks come back as contiguous
planes, `[batch, candidate, height, width]`, and reading them with the candidate
count as the stride aliases the mask three pixels at a time — which looks like a
selection and is not one, reproducing the object at a third of its width three
times across. And a prompt still has to carry a point tensor even when it is
empty, for which SAM's own "this point does not count" label is -1 rather than
`null`.

The masks come back at model resolution and are pooled, reused canvas and all,
so a result is only valid until the next decode — `SegmentResult.revision`
exists for caches that would otherwise keep drawing the previous hover. Feather
is applied last, at commit, as a blur of the mask.

None of this is drawn into the composite. The tint and the marching ants live on
display-sized overlay canvases the viewport drives, so a selection can look like
Photoshop without a single ant reaching the exported JPEG. The border itself is
recovered from the pixels by marching squares in `core/outline.ts`: two cells
that share an edge agree on the segment endpoint to the half pixel, so tracing
every cell yields closed contours for free.

## The preview while dragging

`refresh(fast)` runs a cheaper render while the pointer is down. It used to
force a single pass, which was fine when the only method was JPEG and one
pass looked much like eight. Once the methods got stronger that became a bug
in disguise: you judged WebP at one hop while it was set to eight, so the
method looked weaker than it is, and the image visibly changed the moment you
let go.

The clean view is never gated behind the encode. `refresh` composites and
paints it before it checks whether a crunch is already running, because that
is the surface being drawn on and compositing is cheap next to eight WebP
encodes. Gating it made a slow method feel like a broken brush: measured at
one clean-canvas update across twenty-seven pointer moves, against every move
landing immediately now.

`CrunchSettings.livePreview` decides how faithful the compressed pane is, and
defaults to `full` — show what you will actually get. `adaptive` fits as many passes as a 120 ms budget
allows, using the measured cost of the last full render. `fast` is the old
single-pass behaviour, kept for slow machines. The control only appears above
one pass, where the distinction means something.

## Plugins

Filters, brushes, erasers, tools, compression methods and menu commands can be
added at runtime as plugins, without touching the source. A plugin is one
JavaScript file; the point is that you can have any AI write one.

1. **Plugins → Copy Instructions for AI.** This copies the plugin
   specification as a ready prompt.
2. Paste it into DeepSeek, ChatGPT, Claude or anything else, and replace the
   last line with what you want ("an eraser with a rough, chalky edge").
3. Install the reply: **Plugins → Manage Plugins** (Paste code… or Load
   file…), or just drop the `.js` file on the window. Installing a file with
   an id that is already installed replaces it, so iterating with the AI is
   paste, test, paste again.

Installed plugins come back on the next visit (their source is kept in the
browser's storage), and the manager switches each one off or on, reloads it,
or removes it. Everything a plugin registers is removed with it.

The contract lives in [`src/plugins/guide.md`](src/plugins/guide.md), which is
also exactly what the AI receives. In short, `export default { id, name,
activate(lossy) { … } }`, where `lossy` offers:

| Call | Adds |
| --- | --- |
| `registerFilter({ id, label, params, apply(src, values) })` | a filter, in the Filter menu and the Filters panel, with live preview and undo |
| `registerBrush({ id, label, erase, params, dab(ctx, dab) })` | a brush or eraser: the plugin draws one dab, the editor does spacing, pressure, preview, selection, masks, locks and undo |
| `registerCommand({ id, label, menu, run(app) })` | a menu item; `app.editPixels(fn)` changes the active layer as one undoable step |
| `registerCodec({ id, label, params, run(canvas, values, pass) })` | a compression method |
| `registerTool(tool)` | a tool with full pointer control, the same interface as the built-ins |

Plugin code is called through a guard: a plugin that throws, at install or
while running, shows its error in the manager and the status bar and the
editor carries on. Filters and methods get a copy of the pixels, never the
layer or the composite itself, and a brush's dabs are clipped to the area it
declared, so a faulty plugin cannot corrupt the document. Plugins do run with
the page's full rights, as extensions do in any editor: install code you trust
or have read. Three worked examples are in [`plugins/examples`](plugins/examples)
and can be installed from the manager.

## Rendering only what changed

The compositor keeps the last frame and redraws only the part of the document
that differs, so a brush stroke costs the area under the brush rather than the
whole stack, and a document of a thousand small layers paints like one of ten.

- **What changed.** Every canvas carries a content id and a bounding box of
  its pixels (`core/canvas.ts`). Each frame snapshots every pixel layer —
  content ids of its pixels and mask, placement, opacity, blend, style — and
  redraws where a changed layer could paint before and after, widened by its
  own effects and any styled group around it. A copy-on-write detach whose
  writes are all declared, or a crop, keeps the content id and costs nothing;
  a declared write costs only where it landed, in undo and redo too. A live
  stroke reports each dab through `StrokeOverlay.takeDirty`. One pixel layer
  moved within its group redraws where it reaches. Anything else structural
  (layers added or removed, a group or an adjustment layer changed, a write to
  an unnamed canvas) redraws the whole document, which is what every frame
  used to do.
- **Caches around the focus.** Every top-level item below the one holding the
  active layer (or the stroke), matte included, is kept flattened, tile by
  64 px tile, rebuilt lazily where a frame needs it; that is exactly what
  drawing them leaves on the output, so it changes no pixel. While dragging
  (strokes, opacity and reorder drags), the run of plain `source-over` layers
  at the top is drawn from a second cache: the same picture up to a level of
  rounding, so the settling frame redraws whatever it touched exactly. A
  styled group turns both off, since its effects depend on the region drawn.
- **Drawing only there.** The whole tree — groups, clipping groups, layer
  styles — is drawn under a clip to that region, with group buffers cleared
  only there. Adjustment layers read back only the region, which is exact
  because every adjustment is a per-pixel colour operation; reading the whole
  document back per adjustment layer per frame was their biggest cost. Layers
  that cannot reach the region are skipped.
- **Declaring in-place writes.** Most edits detach and get a new canvas, which
  the compositor sees. A write into a canvas a layer already has must call
  `Store.touchPixels(canvas, area)`; naming the canvas keeps every other
  layer's caches (thumbnails included), and the area keeps the redraw to it.
  `touchPixels()` with no canvas still works and forces a full redraw.
- **Encoding only what changed.** JPEG compresses independent 16 px
  macroblocks, so while dragging the live preview re-encodes just the blocks
  around the redrawn region (with a block of margin per pass) and pastes them
  into the last result: pixel-identical to a full encode, checked against the
  browser's own encoder once at startup. A codec opts in with `Codec.block`;
  WebP predicts across blocks and always runs whole. Settling always encodes
  in full, which is what reports the file size.

Frames are coalesced to one per animation frame, and a frame whose inputs are
all unchanged is skipped outright, composite and encode both.

Two pages check this. `scripts/composite-diff.html` scripts a session
(strokes, masks, groups, clipping, adjustments, styles, moves, flips,
reorders, undo, a project round trip, forty stickers) and hashes both panes
and a from-scratch composite after every step; `scripts/run-composite-diff.mjs`
runs it on two dev servers and compares, so a change to the compositor can be
held to the previous build pixel for pixel. `scripts/sticker-bench.html`
(through `scripts/run-page.mjs`) times strokes, opacity and reorder drags over
a thousand sticker layers.

## Tracing

A built-in tracer records what the app does frame by frame, in Chrome's Trace
Event Format. Press **Ctrl+Alt+Shift+P** to start and again to stop and save
the trace (Ctrl+Alt+T is Free Transform), add `?trace` to the URL to record
from the first frame, or use `lossy.trace.start()`, `stop()`, `download()` and
`summary()` from the console. Load the file in Chrome DevTools (Performance,
then "Load profile"), [Perfetto](https://ui.perfetto.dev) or `chrome://tracing`.

Tracks: the main thread (frames, composites with the region redrawn, panel
renders), the encoder (each encode, each pass, each region patch, and skipped
or queued encodes), and long tasks the browser itself reports. Spans are also
written as User Timing measures, so a live DevTools recording shows them too.
Off, each instrumented point costs one boolean check.

## Three things worth knowing before changing them

**Undo is copy-on-write.** `History.push` snapshots the layer array with the
pixel buffers shared by reference, so a snapshot costs an array rather than a
stack of canvases. It only works because `Store.detach` gives a layer fresh
pixels before anything writes to them. Call `push` *before* mutating, and call
`detach` before touching pixels, or undo will quietly return the edited state.

**The composite buffer is reused, and two panes share it.** `Compositor.output`
is one canvas that every composite writes into, and `App.refresh` hands the same
one to the encoder. That is safe for exactly two reasons: `crunch` reads it
before its first `await` (every codec's `run` must read its input before
yielding; `buildStage` copies it only when it resizes or frames it), and nothing
composites again between the clean pane being painted and the encode starting. The second one is what the app
looks like rather than a detail — an extra composite in between is what used to
hand the encoder a frame from *before* the live stroke, so the compressed pane
sat out every stroke and then changed on release, while the clean pane showed it
the whole time. Anything that keeps the composite past the frame takes a copy,
as the object finder does.

**The pipeline encodes with `toDataURL`, not `toBlob`.** Both produce the same
JPEG bytes, but `toBlob` and `OffscreenCanvas.convertToBlob` return through a
scheduled callback that some embedders throttle to about one per second.
Measured here: 2 ms synchronous against 1005 ms through the callback. At the
thirty passes the app allows, that is half a second versus half a minute.
`pipeline/crunch.ts` converts the data URL back to exact bytes itself.

## Project files

`.lossy.json` holds the document and each layer's pixels as a PNG data URL.
PNG because layers carry alpha and a lossy intermediate would degrade the
document every time it was reopened. Files are therefore large; that is the
right trade for a source document. The reader checks a format tag and a
version and refuses anything newer than it understands.

Format 2 added masks. Version 1 files still load: they simply have no mask,
which `deserialize` treats as `null`.

Format 3 added styles, format 4 annotations, and format 5 nested groups,
clipping and locks. Format 6 adds non-destructive adjustment layer parameters.
Versions 1–5 remain readable. Invalid/cyclic group trees
are rejected. Newer formats are refused instead of silently losing content.

Colour adjustments now create layers instead of replacing raster pixels, from
the Layers footer, Layer → New Adjustment Layer, Filter → Adjust, and the
Properties effect picker. Select the layer to edit its parameters in Properties;
its mask, opacity, blend mode, clipping and stack position control its scope.
The initial mask uses the selection, or reveals the whole effect. Blur remains
a raster filter. The current seven colour adjustments use the existing Lossy
Layers algorithms; this is not numerical parity with every PhotoCraft adjustment.

## Licence

Personal project. The overlay art and phrase list in the original bot belong
to its author.
