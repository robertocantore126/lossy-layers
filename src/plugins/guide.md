# Writing a Lossy Layers plugin

Lossy Layers is a layered image editor that runs in the browser. A plugin adds
filters, brushes, erasers, tools, compression methods or menu commands to it.
This document is everything needed to write one.

## The file

A plugin is **one JavaScript file**, a standard ES module with no imports,
whose default export is an object:

```js
export default {
  id: 'yourname.halftone',      // unique: letters, digits, . _ -
  name: 'Halftone',             // shown in the Plugins manager
  version: '1.0.0',
  description: 'Turns a layer into a dot screen.',
  activate(lossy) {
    // register everything here, through the `lossy` API below
  },
  deactivate() {},              // optional; everything registered is removed for you
};
```

Rules:

- **No `import` statements, no network, no build step.** Plain modern
  JavaScript using the browser's Canvas 2D API. Everything the plugin needs from
  the editor comes through `lossy`.
- Work only with the canvases and values you are given. Do not reach into
  `document` or `window` to find the editor's own elements.
- Keep it fast: a filter preview runs on every slider move and a brush dab runs
  dozens of times a second. Prefer whole-canvas drawing operations
  (`drawImage`, `globalCompositeOperation`, `filter`) over per-pixel loops
  where you can; when you do loop over pixels, read them once with
  `lossy.canvas.read` and write them once.
- Never throw on purpose. If something goes wrong anyway, the editor catches
  it, shows the message, and carries on.
- Installing a file whose `id` is already installed replaces the old version.

## Parameters

Filters, brushes and compression methods declare their controls as a list of
parameter specs. The editor builds the sliders and pickers and passes the
current values back as a plain object keyed by `key`.

```js
{ kind: 'range',  key: 'size',   label: 'Dot size', min: 2, max: 40, step: 1, unit: ' px', default: 8 }
{ kind: 'toggle', key: 'invert', label: 'Invert', default: false }
{ kind: 'color',  key: 'ink',    label: 'Ink', default: '#000000' }          // #rrggbb only
{ kind: 'choice', key: 'shape',  label: 'Shape', default: 'round',
  options: [{ value: 'round', label: 'Round' }, { value: 'square', label: 'Square' }] }
```

## `lossy.registerFilter(spec)`

A raster filter. It appears in the **Filter** menu and the **Filters** panel,
with a live preview while its sliders move, and Apply makes it one undoable
step. It runs on the active layer (inside the selection, if there is one).

```js
lossy.registerFilter({
  id: 'halftone',
  label: 'Halftone',
  group: 'Stylize',          // submenu under Filter; default "Plugins"
  params: [ /* parameter specs */ ],
  apply(src, values) {
    // `src` is a canvas holding a COPY of the layer's pixels: change it or
    // draw a new one. Return a canvas, an ImageData, or nothing (meaning
    // "I modified src"). The result must be the same size as src.
  },
});
```

The layer can be transparent: keep the alpha channel meaningful (do not paint
an opaque background unless that is the point of the filter).

## `lossy.registerBrush(spec)`

A brush or an eraser. You write what **one dab** looks like; the editor does
the rest exactly as for its own brushes: spacing along the stroke, pen
pressure, the live preview, the selection, layer masks, locks and undo. The
shared Size, Opacity and Colour controls apply, and your own parameters are
added under them.

```js
lossy.registerBrush({
  id: 'star-eraser',
  label: 'Star Eraser',
  icon: '<path d="M12 3l2.6 5.6 6 .6-4.5 4 1.3 6-5.4-3.2-5.4 3.2 1.3-6-4.5-4 6-.6z"/>', // optional
  hint: 'Erases with star-shaped dabs.',
  shortcut: '',               // optional single key
  erase: true,                // true: what a dab draws is REMOVED from the layer
  spacing: 0.25,              // distance between dabs, as a fraction of the size
  reach: 1,                   // a dab draws within reach × size of its centre (it is clipped there)
  params: [ /* parameter specs */ ],
  dab(ctx, d) {
    // ctx: the 2D context of the stroke's own transparent buffer, in layer pixels.
    // d.x, d.y   centre        d.size     diameter after pressure
    // d.pressure 0..1          d.angle    direction of travel, radians
    // d.color    '#rrggbb'     d.values   your parameters
    // d.index    0, 1, 2, …    d.random() seeded random in [0, 1)
    // Draw with any colour and alpha. For an eraser only the alpha matters:
    // opaque removes fully, half-transparent removes half.
  },
});
```

Opacity is applied once to the whole stroke, so overlapping dabs inside one
stroke do not pile up past it. On a layer mask, a brush reveals and an eraser
hides, as with the built-in tools.

## `lossy.registerCommand(spec)`

A menu item, in a **Plugins** menu unless `menu` names another.

```js
lossy.registerCommand({
  id: 'mirror',
  label: 'Mirror Layer',
  menu: ['Plugins'],          // or e.g. ['Image', 'My tools']
  shortcut: '',               // optional, e.g. 'Ctrl+Alt+M'
  run(app) {
    // app.status(text)          one line in the status bar
    // app.document()            { width, height, layers }
    // app.activeLayer()         { id, name, kind, width, height } or null
    // app.editPixels(fn)        fn(canvas) gets a COPY of the active layer's pixels;
    //                           change it or return a new canvas/ImageData of any size.
    //                           Applied as one undoable step. Returns false if the
    //                           layer is locked or missing.
  },
});
```

## `lossy.registerCodec(spec)`

A compression method in the **Method** picker, run on the flattened document
once per pass (generation loss is the point of the app: each pass receives the
previous pass's output).

```js
lossy.registerCodec({
  id: 'crush',
  label: 'Crush',
  character: 'One line on what the damage looks like.',
  params: [ /* parameter specs */ ],
  async run(canvas, values, pass) {
    // canvas: a copy of the image to degrade.   pass: { index, total }
    // Return a canvas or ImageData, or { canvas, blob, bytes } to report a real
    // file and its size. Without a blob the export is a PNG of the result.
  },
});
```

## `lossy.registerTool(tool)` (advanced)

Full control of the pointer, for tools that are not brushes. `tool` has the
same shape as the editor's own tools:

```js
lossy.registerTool({
  id: 'my-tool', label: 'My Tool', icon: '<circle cx="12" cy="12" r="7"/>',
  hint: 'One line, shown under the toolbar.', shortcut: '',
  buildOptions(host, ctx) { host.append(lossy.ui.sign('My Tool')); },
  onPointerDown(p, ctx) {}, onPointerMove(p, ctx) {}, onPointerUp(p, ctx) {},
});
```

`p` is `{ x, y, pressure }` in document pixels. `ctx.store` is the document
(`ctx.store.activeLayer()`, `ctx.store.layers`), `ctx.history.push()` records
an undo step (call it **before** changing anything), and
`ctx.requestRender(fast)` redraws. To change a layer's pixels, give it a new
canvas rather than drawing into the one it has: `layer.canvas = newCanvas`.
Prefer `registerBrush` or `registerCommand` whenever they can do the job.

## Helpers

- `lossy.canvas.create(w, h)` — a new transparent canvas.
- `lossy.canvas.copy(canvas)` — a copy.
- `lossy.canvas.context(canvas)` — its 2D context.
- `lossy.canvas.read(canvas)` — all its pixels as `ImageData` (RGBA, 0–255).
- `lossy.canvas.write(canvas, imageData)` — put pixels back.
- `lossy.canvas.fromImageData(imageData)` — a canvas holding them.
- `lossy.color.hexToRgb('#ff8800')` — `[255, 136, 0]`.
- `lossy.ui.slider({ label, min, max, value, unit, onInput })`, `checkbox(label, checked, onChange)`,
  `colorField(label, value, onInput)`, `selectField(label, options, value, onChange)`,
  `button(label, onClick)`, `hint(text)`, `sign(text)`, `row(...elements)` — the editor's own
  controls, for `buildOptions`.
- `lossy.status(text)`, `lossy.log(...)`.
- `lossy.apiVersion` is `1`.

## Complete example: a filter

```js
export default {
  id: 'example.halftone',
  name: 'Halftone',
  version: '1.0.0',
  description: 'A dot screen, sized by brightness.',
  activate(lossy) {
    lossy.registerFilter({
      id: 'halftone',
      label: 'Halftone',
      group: 'Stylize',
      params: [
        { kind: 'range', key: 'cell', label: 'Cell', min: 3, max: 40, unit: ' px', default: 8 },
        { kind: 'color', key: 'ink', label: 'Ink', default: '#111111' },
      ],
      apply(src, v) {
        const w = src.width, h = src.height, cell = v.cell;
        const px = lossy.canvas.read(src).data;
        const out = lossy.canvas.create(w, h);
        const c = lossy.canvas.context(out);
        c.fillStyle = v.ink;
        for (let y = 0; y < h; y += cell) {
          for (let x = 0; x < w; x += cell) {
            const i = (Math.min(h - 1, y + (cell >> 1)) * w + Math.min(w - 1, x + (cell >> 1))) * 4;
            const alpha = px[i + 3] / 255;
            const dark = 1 - (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) / 255;
            const r = (cell / 2) * Math.sqrt(dark) * alpha;
            if (r < 0.3) continue;
            c.beginPath();
            c.arc(x + cell / 2, y + cell / 2, r, 0, Math.PI * 2);
            c.fill();
          }
        }
        return out;
      },
    });
  },
};
```

## Complete example: an eraser

```js
export default {
  id: 'example.star-eraser',
  name: 'Star Eraser',
  version: '1.0.0',
  activate(lossy) {
    lossy.registerBrush({
      id: 'star-eraser',
      label: 'Star Eraser',
      erase: true,
      spacing: 0.35,
      params: [
        { kind: 'range', key: 'points', label: 'Points', min: 3, max: 12, default: 5 },
        { kind: 'toggle', key: 'spin', label: 'Random spin', default: true },
      ],
      dab(ctx, d) {
        const n = d.values.points, outer = d.size / 2, inner = outer * 0.45;
        const turn = d.values.spin ? d.random() * Math.PI * 2 : d.angle;
        ctx.beginPath();
        for (let k = 0; k < n * 2; k++) {
          const r = k % 2 ? inner : outer, a = turn + (k * Math.PI) / n;
          ctx.lineTo(d.x + Math.cos(a) * r, d.y + Math.sin(a) * r);
        }
        ctx.closePath();
        ctx.fillStyle = `rgba(0, 0, 0, ${d.pressure < 0.5 ? 0.5 + d.pressure : 1})`;
        ctx.fill();
      },
    });
  },
};
```

## Complete example: a command

```js
export default {
  id: 'example.mirror',
  name: 'Mirror',
  version: '1.0.0',
  activate(lossy) {
    lossy.registerCommand({
      id: 'mirror',
      label: 'Mirror Layer Left to Right',
      run(app) {
        app.editPixels((canvas) => {
          const out = lossy.canvas.create(canvas.width, canvas.height);
          const c = lossy.canvas.context(out);
          c.translate(canvas.width, 0);
          c.scale(-1, 1);
          c.drawImage(canvas, 0, 0);
          return out;
        });
      },
    });
  },
};
```
