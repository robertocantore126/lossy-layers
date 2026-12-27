import type { StrokeSample } from '../core/brush';
import { clamp } from '../core/canvas';
import { maxDocumentSide } from '../core/store';
import type { CropFrame, PointerMods } from '../core/types';
import { button, el, hint, row, sign } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext } from './types';

/**
 * How close, on screen, the pointer has to be to grab an edge or a corner.
 *
 * Measured in display pixels rather than document pixels, because what has to
 * be reachable is the handle you can see. Nine document pixels on a 3000 square
 * document is a sixth of a screen pixel at fit zoom, and no one can hit that.
 */
const GRAB = 9;

/**
 * How much of the frame has to stay over the document when it is dragged.
 *
 * The frame is free to overhang — that is how canvas is added — but it cannot
 * leave entirely, or the result is a blank document with the picture parked
 * somewhere off to one side of it.
 */
const MIN_OVERLAP = 16;

type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

/** What the pointer is holding. */
type Grab =
  | { kind: 'move'; start: StrokeSample; from: CropFrame }
  | { kind: 'edge'; handle: Handle; start: StrokeSample; from: CropFrame; aspect: number };

/**
 * Crop: the document's frame, dragged into place.
 *
 * One rectangle does both jobs people ask this tool for. Dragging a handle
 * inward takes canvas away; dragging one outward past the current edge adds
 * canvas, because a frame that overhangs has a negative origin and the store
 * treats that as the same operation. So "make it smaller" and "make it bigger"
 * are one gesture with two directions rather than two features, and the only
 * thing that distinguishes them afterwards is whether the new width is more or
 * less than the old one.
 *
 * Nothing is committed until it is applied, so dragging the frame around costs
 * nothing and leaves no history. No pixels are trimmed on apply — see
 * `Store.cropDocument` for what that buys — which means a crop can be walked
 * back with one undo and the artwork that fell outside comes back with it.
 */
class CropTool implements Tool {
  readonly id = 'crop';
  readonly label = 'Crop';
  readonly icon = '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M2 6h14a2 2 0 0 1 2 2v14"/>';
  readonly hint =
    'Drag the frame to set the canvas, then Enter to apply. Pull a handle past the edge to make the canvas bigger.';
  readonly shortcut = 'c';
  readonly group = 'crop';

  private frame: CropFrame | null = null;
  /** The document the frame was measured against, so a new one re-arms it. */
  private armedFor = { width: 0, height: 0 };
  private grab: Grab | null = null;
  /** Why the last apply did nothing, if it did. */
  private note: string | null = null;

  onCancel(ctx: ToolContext): void {
    if (this.grab) this.frame = { ...this.grab.from };
    this.grab = null;
    ctx.requestOverlay();
  }

  onActivate(ctx: ToolContext): void {
    this.arm(ctx);
  }

  /**
   * Put the frame around the whole document.
   *
   * Skipped while the document it was measured against is still the one on
   * screen, so switching tools away and back does not discard a frame that has
   * been dragged into shape. A crop changes the document, so applying one does
   * re-arm, which is also what keeps the panel's fields honest.
   */
  private arm(ctx: ToolContext): void {
    const d = ctx.store.doc;
    if (this.frame && this.armedFor.width === d.width && this.armedFor.height === d.height) return;
    this.frame = { x: 0, y: 0, width: d.width, height: d.height };
    this.armedFor = { width: d.width, height: d.height };
    this.note = null;
    ctx.requestOverlay();
  }

  /**
   * Hold the frame on whole pixels and inside the limits a document obeys.
   *
   * Rounded here rather than at apply time so the panel and the chrome always
   * agree with what the crop would produce.
   */
  private normalise(f: CropFrame): CropFrame {
    return {
      x: clamp(Math.round(f.x), -maxDocumentSide(), maxDocumentSide()),
      y: clamp(Math.round(f.y), -maxDocumentSide(), maxDocumentSide()),
      width: clamp(Math.round(f.width), 1, maxDocumentSide()),
      height: clamp(Math.round(f.height), 1, maxDocumentSide()),
    };
  }

  private setFrame(f: CropFrame, ctx: ToolContext): void {
    this.frame = this.normalise(f);
    ctx.requestOverlay();
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.arm(ctx);
    const frame = this.frame!;
    const doc = ctx.store.doc;

    host.appendChild(sign('Crop'));

    const sizeRow = el('div', 'size-row');
    sizeRow.append(
      sizeInput('Width in pixels', frame.width, (n) => this.setFrame({ ...this.frame!, width: n }, ctx)),
      el('span', 'size-by', '×'),
      sizeInput('Height in pixels', frame.height, (n) => this.setFrame({ ...this.frame!, height: n }, ctx)),
      el('span', 'size-unit', 'px'),
      button(
        'Swap',
        () => this.setFrame({ ...this.frame!, width: this.frame!.height, height: this.frame!.width }, ctx),
        'chip',
        'Turn the canvas on its side',
      ),
    );
    host.appendChild(sizeRow);

    host.appendChild(
      row(
        button(
          'Square',
          () => {
            const f = this.frame!;
            const side = Math.min(f.width, f.height);
            this.setFrame({ x: f.x, y: f.y, width: side, height: side }, ctx);
            // Rebuilt so the two fields above show the side that was chosen.
            ctx.refreshOptions();
          },
          'chip',
          'The largest square this frame holds, from its top-left corner',
        ),
        button(
          'Whole canvas',
          () => {
            this.setFrame({ x: 0, y: 0, width: doc.width, height: doc.height }, ctx);
            this.note = null;
            ctx.refreshOptions();
          },
          'chip',
        ),
        button('Apply crop', () => this.apply(ctx), 'chip accent', 'Enter'),
      ),
    );

    const grew = frame.width > doc.width || frame.height > doc.height;
    host.appendChild(
      hint(
        this.note ??
          `${frame.width} × ${frame.height} canvas, from ${doc.width} × ${doc.height}. ` +
            (grew
              ? 'This adds canvas; the frame reaches past the current edge.'
              : 'Drag a handle outward to add canvas instead.'),
      ),
    );
  }

  /**
   * The frame becomes the document.
   *
   * Not a no-op when the frame already matches, because a frame that matches is
   * the commonest state of all — the tool arms on the whole document — and
   * pushing a history step that changes nothing would put a do-nothing entry in
   * the undo stack every time somebody pressed Enter twice.
   */
  private apply(ctx: ToolContext): void {
    this.arm(ctx);
    const f = this.normalise(this.frame!);
    const doc = ctx.store.doc;
    if (f.x === 0 && f.y === 0 && f.width === doc.width && f.height === doc.height) {
      this.note = 'The frame is already the whole canvas.';
      ctx.refreshOptions();
      return;
    }

    // Push first, as every mutation does. The snapshot holds the old frame and
    // the old layer positions, so one undo puts both back.
    ctx.history.push('Crop');
    this.note = null;
    ctx.store.cropDocument(f);
    // Armed again against the document the crop produced.
    this.frame = null;
    ctx.refreshOptions();
    ctx.requestRender(false);
  }

  /** Which part of the frame the pointer is on, if it is on any of it. */
  private pick(p: { x: number; y: number }, ctx: ToolContext): Handle | 'move' | 'fresh' {
    const f = this.frame!;
    const tolerance = GRAB / Math.max(0.02, ctx.docScale());
    const nearLeft = Math.abs(p.x - f.x) <= tolerance;
    const nearRight = Math.abs(p.x - (f.x + f.width)) <= tolerance;
    const nearTop = Math.abs(p.y - f.y) <= tolerance;
    const nearBottom = Math.abs(p.y - (f.y + f.height)) <= tolerance;
    const withinX = p.x >= f.x - tolerance && p.x <= f.x + f.width + tolerance;
    const withinY = p.y >= f.y - tolerance && p.y <= f.y + f.height + tolerance;
    if (!withinX || !withinY) return 'fresh';

    // Corners win over edges: at a corner there is no way to tell which the
    // pointer meant, and resizing both axes is what anyone drawing there wants.
    if (nearTop && nearLeft) return 'nw';
    if (nearTop && nearRight) return 'ne';
    if (nearBottom && nearLeft) return 'sw';
    if (nearBottom && nearRight) return 'se';
    if (nearTop) return 'n';
    if (nearBottom) return 's';
    if (nearLeft) return 'w';
    if (nearRight) return 'e';
    return 'move';
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    this.arm(ctx);
    this.note = null;
    const frame = this.frame!;
    const hit = this.pick(p, ctx);

    if (hit === 'fresh') {
      // A drag that starts clear of the frame is a new frame, not a move: the
      // old one is discarded and this corner becomes its fixed one.
      const from: CropFrame = { x: p.x, y: p.y, width: 1, height: 1 };
      this.frame = from;
      this.grab = { kind: 'edge', handle: 'se', start: p, from, aspect: 0 };
    } else if (hit === 'move') {
      this.grab = { kind: 'move', start: p, from: { ...frame } };
    } else {
      this.grab = {
        kind: 'edge',
        handle: hit,
        start: p,
        from: { ...frame },
        aspect: frame.width / Math.max(1, frame.height),
      };
    }
    ctx.requestOverlay();
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const grab = this.grab;
    if (!grab) return;
    const dx = p.x - grab.start.x;
    const dy = p.y - grab.start.y;

    if (grab.kind === 'move') {
      const doc = ctx.store.doc;
      const keepX = Math.min(grab.from.width, MIN_OVERLAP);
      const keepY = Math.min(grab.from.height, MIN_OVERLAP);
      this.setFrame(
        {
          ...grab.from,
          x: clamp(grab.from.x + dx, -grab.from.width + keepX, doc.width - keepX),
          y: clamp(grab.from.y + dy, -grab.from.height + keepY, doc.height - keepY),
        },
        ctx,
      );
      return;
    }

    const f = grab.from;
    let left = f.x;
    let right = f.x + f.width;
    let top = f.y;
    let bottom = f.y + f.height;
    const h = grab.handle;
    if (h.includes('w')) left = f.x + dx;
    if (h.includes('e')) right = f.x + f.width + dx;
    if (h.includes('n')) top = f.y + dy;
    if (h.includes('s')) bottom = f.y + f.height + dy;

    // Shift holds the frame's own shape, which is what makes a straight crop to
    // a fixed ratio possible. Only the corners, because only they carry a pair
    // of axes for the ratio to be measured along.
    if (mods?.shift && h.length === 2 && grab.aspect > 0) {
      const width = right - left;
      const falling = bottom - top < 0;
      bottom = top + (falling ? -1 : 1) * (Math.abs(width) / grab.aspect);
    }

    this.setFrame(
      {
        x: Math.min(left, right),
        y: Math.min(top, bottom),
        width: Math.abs(right - left),
        height: Math.abs(bottom - top),
      },
      ctx,
    );
  }

  onPointerUp(_p: StrokeSample, ctx: ToolContext): void {
    if (!this.grab) return;
    this.grab = null;
    // The fields show what the frame is now, so the panel is rebuilt rather
    // than left reporting the size the drag started from.
    ctx.refreshOptions();
    ctx.requestOverlay();
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Enter') {
      this.apply(ctx);
      return true;
    }
    if (e.key === 'Escape') {
      const doc = ctx.store.doc;
      this.setFrame({ x: 0, y: 0, width: doc.width, height: doc.height }, ctx);
      this.note = null;
      ctx.refreshOptions();
      return true;
    }
    return false;
  }

  guide(): SelectionGuide | null {
    if (!this.frame) return null;
    return { shape: null, preview: null, crop: { ...this.frame } };
  }
}

/** A whole-pixel size field, the shape the New document dialog already uses. */
function sizeInput(label: string, value: number, onInput: (n: number) => void): HTMLInputElement {
  const input = el('input');
  input.type = 'number';
  input.min = '1';
  input.max = String(maxDocumentSide());
  input.step = '1';
  input.value = String(value);
  input.className = 'size-input';
  input.setAttribute('aria-label', label);
  input.addEventListener('change', () => {
    const n = parseInt(input.value, 10);
    onInput(Number.isFinite(n) && n > 0 ? n : value);
  });
  return input;
}

export const cropTool = new CropTool();
