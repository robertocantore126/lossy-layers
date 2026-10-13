import { contentBounds, contentId, ctx2d, newCanvas } from '../core/canvas';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import { BLEND_LABELS, BLEND_MODES, type BlendMode, type EditTarget, type Layer } from '../core/types';
import { button, el, iconButton, row, selectField, sign, slider } from './controls';
import { tracer } from '../core/trace';

const EYE_ON =
  '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.6"/>';
const EYE_OFF =
  '<path d="M4 4l16 16"/><path d="M9.5 5.8A10.7 10.7 0 0 1 12 5.5c6.4 0 10 6.5 10 6.5a17 17 0 0 1-3.3 4M6.4 7.9A16.7 16.7 0 0 0 2 12s3.6 6.5 10 6.5a10 10 0 0 0 3.6-.65"/>';

const ICONS = {
  add: '<path d="M12 5v14M5 12h14"/>',
  duplicate: '<rect x="9" y="9" width="11" height="11" rx="1.5"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>',
  up: '<path d="M12 19V6m0 0l-6 6m6-6l6 6"/>',
  down: '<path d="M12 5v13m0 0l6-6m-6 6l-6-6"/>',
  merge: '<path d="M6 8h12M9 12h6M11 16h2"/>',
  remove: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
};

const THUMB_W = 34;
const THUMB_H = 26;

interface Thumb {
  sig: string;
  image: HTMLCanvasElement;
}

/** Below this the gesture is a click, above it a reorder drag. */
const DRAG_THRESHOLD = 4;

interface DragState {
  id: number;
  startY: number;
  moved: boolean;
  /** History is recorded once, on the first actual move. */
  pushed: boolean;
}

/**
 * The layer stack: ordering, visibility, opacity and blend.
 *
 * The panel re-renders from a store subscription rather than from each
 * handler, so every mutation shows up whether it came from a button here, a
 * drag, a tool, undo, or a project load.
 */
export class LayerPanel {
  readonly root: HTMLElement;
  private list: HTMLElement;
  private props: HTMLElement;
  private buttons: Record<string, HTMLButtonElement> = {};
  private drag: DragState | null = null;
  /**
   * Rendered thumbnails by layer id, pixels and mask kept apart. The list is
   * rebuilt on every store change, and redrawing a scaled-down copy of every
   * layer each time was the panel's whole cost; now only a layer whose pixels
   * actually changed is drawn again.
   */
  private thumbs = new Map<string, Thumb>();
  /** One row per layer, kept between renders, with the signature it was built from. */
  private rows = new Map<number, { el: HTMLElement; sig: string }>();
  private emptyEl = el('div', 'empty', 'No layers yet. Add an image, or drop one anywhere on the page.');

  constructor(
    private store: Store,
    private history: History,
    /** `fast` is set while a control is still being dragged. */
    private onChange: (fast?: boolean) => void,
    private getTarget: () => EditTarget,
    private setTarget: (t: EditTarget) => void,
  ) {
    const head = el('div', 'panel-head');
    head.appendChild(el('span', 'sign', 'Layers'));

    const act = (fn: () => void) => () => {
      this.history.push();
      fn();
      this.onChange();
    };

    this.buttons['add'] = iconButton('ly-add', 'New empty layer', ICONS.add, act(() => this.store.addPaintLayer()));
    this.buttons['duplicate'] = iconButton('ly-dup', 'Duplicate layer', ICONS.duplicate, act(() => this.store.duplicateActive()));
    this.buttons['up'] = iconButton('ly-up', 'Move up', ICONS.up, act(() => this.store.moveActive(1)));
    this.buttons['down'] = iconButton('ly-down', 'Move down', ICONS.down, act(() => this.store.moveActive(-1)));
    this.buttons['merge'] = iconButton('ly-merge', 'Merge down', ICONS.merge, act(() => this.store.mergeDown()));
    this.buttons['remove'] = iconButton('ly-del', 'Delete layer', ICONS.remove, act(() => this.store.deleteActive()));

    head.append(
      this.buttons['add']!, this.buttons['duplicate']!, this.buttons['up']!,
      this.buttons['down']!, this.buttons['merge']!, this.buttons['remove']!,
    );

    this.list = el('div', 'layer-list');
    this.list.setAttribute('role', 'listbox');
    this.list.setAttribute('aria-label', 'Layers');
    this.props = el('div', 'block');

    this.root = el('div', 'layer-panel');
    this.root.append(head, this.list, this.props);

    // One subscription replaces a render call in every handler.
    this.store.subscribe(() => this.render());
  }

  /**
   * A thumbnail element for a surface. The scaled-down image is cached by
   * content, so it is only redrawn when the surface really changes.
   *
   * Paint layers are kept cropped to what is painted on them, so they are
   * shown where they sit in the document rather than blown up to fill the
   * box. Image layers show the whole image, as before.
   *
   * Masks are drawn the way people read them: white where the layer shows,
   * black where it is hidden. Internally a mask is an alpha channel, so it is
   * flattened onto black to make the alpha visible.
   */
  private thumbnail(key: string, l: Layer, source: HTMLCanvasElement, backdrop: string, className: string): HTMLCanvasElement {
    const inDoc = l.kind === 'paint';
    const doc = this.store.doc;
    const frame = inDoc
      ? { w: doc.width, h: doc.height, x: l.x, y: l.y, s: l.scale }
      : { w: source.width, h: source.height, x: 0, y: 0, s: 1 };
    const sig = `${contentId(source)}|${frame.w}|${frame.h}|${frame.x}|${frame.y}|${frame.s}`;
    let t = this.thumbs.get(key);
    if (!t || t.sig !== sig) {
      const image = t?.image ?? newCanvas(THUMB_W, THUMB_H);
      const x = ctx2d(image);
      x.fillStyle = backdrop;
      x.fillRect(0, 0, THUMB_W, THUMB_H);
      if (contentBounds(source)) {
        const r = Math.min(THUMB_W / frame.w, THUMB_H / frame.h);
        const ox = (THUMB_W - frame.w * r) / 2;
        const oy = (THUMB_H - frame.h * r) / 2;
        x.save();
        x.beginPath();
        x.rect(ox, oy, frame.w * r, frame.h * r);
        x.clip();
        x.drawImage(
          source,
          ox + frame.x * r, oy + frame.y * r,
          source.width * frame.s * r, source.height * frame.s * r,
        );
        x.restore();
      }
      t = { sig, image };
      this.thumbs.set(key, t);
    }
    const out = el('canvas', className);
    out.width = THUMB_W;
    out.height = THUMB_H;
    ctx2d(out).drawImage(t.image, 0, 0);
    return out;
  }

  /** Everything a row shows. A row whose signature is unchanged is kept as it is. */
  private rowSignature(l: Layer): string {
    const doc = this.store.doc;
    const active = l.id === doc.activeId;
    const frame = l.kind === 'paint' ? `${doc.width}x${doc.height}@${l.x},${l.y},${l.scale}` : '';
    return [
      l.name, l.visible, l.blend, l.opacity, l.scale, l.kind, frame,
      contentId(l.canvas), l.mask ? contentId(l.mask) : 'no-mask', l.maskEnabled,
      active, active ? this.getTarget() : '',
      this.drag?.id === l.id && this.drag.moved,
    ].join('|');
  }

  /**
   * Bring the list in line with the stack.
   *
   * Rebuilding every row on every change was fine for a handful of layers
   * and the panel's whole cost at a thousand. Rows are now kept per layer and
   * rebuilt only when what they show changes; the rest are at most moved.
   */
  render(): void {
    const end = tracer.begin('layerPanel.render', 'ui', { layers: this.store.layers.length });
    let rebuilt = 0;
    const layers = this.store.layers;

    // Forget rows and thumbnails of layers that are gone.
    const ids = new Set(layers.map((l) => l.id));
    for (const [id, r] of this.rows) {
      if (!ids.has(id)) {
        r.el.remove();
        this.rows.delete(id);
      }
    }
    for (const k of this.thumbs.keys()) {
      const id = Number(k.slice(1));
      if (!ids.has(id) || (k[0] === 'm' && !this.store.layerById(id)?.mask)) this.thumbs.delete(k);
    }

    if (!layers.length) {
      if (!this.emptyEl.isConnected) this.list.appendChild(this.emptyEl);
    } else {
      this.emptyEl.remove();
    }

    // Top of the stack reads first, the way every layer panel does it.
    let cursor: ChildNode | null = this.list.firstChild;
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i]!;
      const sig = this.rowSignature(l);
      let r = this.rows.get(l.id);
      if (!r || r.sig !== sig) {
        const fresh = this.buildRow(l);
        rebuilt++;
        if (r) {
          // Step past the old row before dropping it, or the cursor would
          // point at a node no longer in the list.
          if (r.el === cursor) cursor = cursor.nextSibling;
          r.el.remove();
        }
        r = { el: fresh, sig };
        this.rows.set(l.id, r);
      }
      if (r.el === cursor) {
        cursor = cursor.nextSibling;
      } else {
        this.list.insertBefore(r.el, cursor);
      }
    }

    this.renderProps();
    this.syncButtons();
    end({ rowsRebuilt: rebuilt, thumbnails: this.thumbs.size });
  }

  /**
   * Rows outlive the layer objects they were built from (undo hands back
   * copies), so every handler looks its layer up by id when it fires.
   */
  private buildRow(l: Layer): HTMLElement {
    const id = l.id;
    const rowEl = el('div', 'layer');
    rowEl.dataset['layerId'] = String(id);
    rowEl.setAttribute('role', 'option');
    rowEl.tabIndex = 0;
    const selected = id === this.store.doc.activeId;
    rowEl.setAttribute('aria-selected', selected ? 'true' : 'false');
    rowEl.dataset['hidden'] = l.visible ? 'false' : 'true';
    if (this.drag?.id === id && this.drag.moved) rowEl.classList.add('dragging');

    const eye = el('button', 'eye');
    eye.type = 'button';
    eye.title = l.visible ? 'Hide layer' : 'Show layer';
    eye.setAttribute('aria-label', eye.title);
    eye.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">${l.visible ? EYE_ON : EYE_OFF}</svg>`;
    eye.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const cur = this.store.layerById(id);
      if (!cur) return;
      this.history.push();
      cur.visible = !cur.visible;
      this.store.emit();
      this.onChange();
    });

    const isActive = selected;
    const target = this.getTarget();

    const thumb = this.thumbnail(`p${id}`, l, l.canvas, '#0c0e11', 'thumb');
    thumb.setAttribute('role', 'img');
    thumb.setAttribute('aria-label', 'Layer pixels');
    thumb.title = 'Edit the layer';
    if (isActive && l.mask && target === 'pixels') thumb.classList.add('targeted');
    thumb.addEventListener('pointerdown', (ev) => {
      if (!this.store.layerById(id)?.mask) return;
      ev.stopPropagation();
      this.store.select(id);
      this.setTarget('pixels');
      this.onChange();
    });

    const thumbs = el('div', 'thumb-pair');
    thumbs.appendChild(thumb);

    if (l.mask) {
      const mthumb = this.thumbnail(`m${id}`, l, l.mask, '#000000', 'thumb mask-thumb');
      mthumb.setAttribute('role', 'img');
      mthumb.setAttribute('aria-label', 'Layer mask');
      mthumb.title = l.maskEnabled ? 'Edit the mask' : 'Mask is switched off';
      if (!l.maskEnabled) mthumb.classList.add('off');
      if (isActive && target === 'mask') mthumb.classList.add('targeted');
      mthumb.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        this.store.select(id);
        this.setTarget('mask');
        this.onChange();
      });
      thumbs.appendChild(mthumb);
    }

    const meta = el('div', 'layer-meta');
    meta.appendChild(el('span', 'layer-name', l.name));
    const bits = [BLEND_LABELS[l.blend]];
    if (l.opacity < 1) bits.push(`${Math.round(l.opacity * 100)}%`);
    if (l.scale !== 1) bits.push(`${Math.round(l.scale * 100)}% scale`);
    if (l.mask && !l.maskEnabled) bits.push('mask off');
    meta.appendChild(el('span', 'layer-sub', bits.join(' · ')));

    rowEl.append(eye, thumbs, meta);

    rowEl.addEventListener('pointerdown', (ev) => {
      if ((ev.target as HTMLElement).closest('.eye')) return;
      if (ev.button !== 0) return;
      this.beginDrag(id, ev.clientY);
    });
    rowEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        this.store.select(id);
        this.onChange();
      }
    });

    return rowEl;
  }

  // ------------------------------------------------------------ reordering

  /**
   * Drag tracking lives on the window, not the row, because reordering
   * re-renders the list and destroys the element the gesture started on.
   */
  private beginDrag(id: number, startY: number): void {
    this.drag = { id, startY, moved: false, pushed: false };

    const move = (ev: PointerEvent): void => this.dragMove(ev);
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      this.endDrag();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  private dragMove(ev: PointerEvent): void {
    const d = this.drag;
    if (!d) return;
    if (!d.moved && Math.abs(ev.clientY - d.startY) < DRAG_THRESHOLD) return;

    if (!d.moved) {
      d.moved = true;
      this.list.classList.add('reordering');
    }
    const target = this.dropIndex(ev.clientY);
    if (target === null) return;

    const from = this.store.layers.findIndex((l) => l.id === d.id);
    if (from === target) return;

    if (!d.pushed) {
      this.history.push();
      d.pushed = true;
    }
    // Fast while the row is moving; endDrag settles it with a full render.
    if (this.store.moveLayerTo(d.id, target)) this.onChange(true);
  }

  /**
   * Model index the dragged layer would land on, given a pointer position.
   * Rows are stacked in order, so a binary search reads a handful of rects
   * instead of measuring every row on every pointer move.
   */
  private dropIndex(clientY: number): number | null {
    const rows = this.list.children;
    const n = this.store.layers.length;
    if (!n || rows.length !== n) return null;
    // First DOM row whose midpoint is below the pointer.
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const r = rows[mid]!.getBoundingClientRect();
      if (clientY < r.top + r.height / 2) hi = mid;
      else lo = mid + 1;
    }
    // Rows read top-first, so DOM position i is model index n-1-i.
    return lo < n ? n - 1 - lo : 0;
  }

  private endDrag(): void {
    const d = this.drag;
    this.drag = null;
    this.list.classList.remove('reordering');
    if (!d) return;
    if (d.moved) {
      this.render();
      this.onChange();
    } else {
      this.store.select(d.id);
      this.onChange();
    }
  }

  // ----------------------------------------------------------------- props

  private renderProps(): void {
    this.props.textContent = '';
    const l = this.store.activeLayer();
    if (!l) return;

    // Captured before any drag, so the commit can record the pre-drag value.
    const opacityBefore = l.opacity;

    this.props.appendChild(sign('Selected layer'));
    this.props.appendChild(
      slider({
        label: 'Opacity', min: 0, max: 100, value: Math.round(l.opacity * 100), unit: '%',
        onInput: (n) => {
          const cur = this.store.activeLayer();
          if (!cur) return;
          cur.opacity = n / 100;
          this.onChange(true);
        },
        onCommit: (n) => {
          const cur = this.store.activeLayer();
          if (!cur) return;
          const applied = n / 100;
          if (applied === opacityBefore) return;
          // Snapshot the value the drag started from, then re-apply.
          cur.opacity = opacityBefore;
          this.history.push();
          cur.opacity = applied;
          this.store.emit();
          this.onChange();
        },
      }),
    );
    this.props.appendChild(
      selectField<BlendMode>(
        'Blend',
        BLEND_MODES.map((b) => ({ value: b, label: BLEND_LABELS[b] })),
        l.blend,
        (v) => {
          const cur = this.store.activeLayer();
          if (!cur) return;
          this.history.push();
          this.store.setBlend(cur, v);
          this.onChange();
        },
      ),
    );

    this.props.appendChild(this.maskControls(l));
  }

  /**
   * Mask lifecycle. Adding one is the non-destructive way to blend a collage:
   * erase on the mask and the pixels underneath are still there to paint back.
   */
  private maskControls(l: Layer): HTMLElement {
    const wrap = el('div', 'field');
    wrap.appendChild(el('span', 'sign', 'Mask'));

    const act = (fn: () => void) => () => {
      this.history.push();
      fn();
      this.onChange();
    };

    if (!l.mask) {
      wrap.appendChild(
        row(
          button('Add mask', act(() => {
            this.store.addMask(l);
            this.setTarget('mask');
          }), 'chip accent', 'Erase without deleting anything'),
        ),
      );
      wrap.appendChild(
        el('p', 'hint', 'A mask hides parts of this layer instead of deleting them, so a blend can always be painted back.'),
      );
      return wrap;
    }

    wrap.appendChild(
      row(
        button(l.maskEnabled ? 'Switch off' : 'Switch on', act(() => this.store.toggleMask(l)), 'chip',
          'Compare the layer with and without its mask'),
        button('Invert', act(() => this.store.invertMask(l)), 'chip', 'Swap what is hidden for what is shown'),
        button('Show all', act(() => this.store.fillMask(l, true)), 'chip', 'Reset the mask to fully visible'),
        button('Hide all', act(() => this.store.fillMask(l, false)), 'chip', 'Hide the layer, then brush it back in'),
      ),
    );
    wrap.appendChild(
      row(
        button('Apply', act(() => {
          this.store.applyMask(l);
          this.setTarget('pixels');
        }), 'chip', 'Bake the mask into the pixels and drop it'),
        button('Delete', act(() => {
          this.store.removeMask(l);
          this.setTarget('pixels');
        }), 'chip', 'Discard the mask and show the whole layer'),
      ),
    );
    wrap.appendChild(
      el('p', 'hint',
        this.getTarget() === 'mask'
          ? 'Editing the mask. The brush reveals, the eraser hides.'
          : 'Editing the layer. Click its mask thumbnail to paint the blend instead.'),
    );
    return wrap;
  }

  private syncButtons(): void {
    const i = this.store.activeIndex();
    const n = this.store.layers.length;
    this.buttons['duplicate']!.disabled = i < 0;
    this.buttons['remove']!.disabled = i < 0;
    this.buttons['up']!.disabled = i < 0 || i >= n - 1;
    this.buttons['down']!.disabled = i <= 0;
    this.buttons['merge']!.disabled = i <= 0;
  }
}
