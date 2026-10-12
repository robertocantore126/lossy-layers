import { ctx2d, newCanvas } from '../core/canvas';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import { BLEND_LABELS, BLEND_MODES, type BlendMode, type EditTarget, type Layer } from '../core/types';
import { allFilters } from '../filters/registry';
import { EFFECT_KEYS, EFFECT_LABELS, styleIsActive, type EffectKey } from '../effects/style';
import { button, el, hint, iconButton, row, sign } from './controls';
import { closePopups, popMenu, popupAnchor, type PopItem } from './popMenu';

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
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  fx: '<text x="12" y="16.5" text-anchor="middle" fill="currentColor" stroke="none" font-size="10" font-family="Segoe UI, sans-serif">fx</text>',
  mask: '<rect x="4" y="4" width="16" height="16" rx="2"/><circle cx="12" cy="12" r="4.5"/>',
  adjust: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>',
  folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z"/>',
};

/** The lock row. Locking is not in this editor yet, so the buttons are drawn but inert. */
const LOCK_ICONS = [
  '<rect x="4" y="4" width="16" height="16" stroke-dasharray="2.2 2"/>',
  '<path d="M4 19l5-8 4 5 3-3 4 6z"/>',
  '<path d="M12 3v18M3 12h18"/>',
  '<rect x="5" y="11" width="14" height="9" rx="1.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
];

/** Below this the gesture is a click, above it a reorder drag. */
const DRAG_THRESHOLD = 4;

interface DragState {
  id: number;
  startY: number;
  moved: boolean;
  /** History is recorded once, on the first actual move. */
  pushed: boolean;
}

/** What the layer panel can ask the rest of the shell to show. */
export interface LayerActions {
  /** Bring up the layer style page, optionally with one effect open. */
  openStyle(effect?: EffectKey): void;
  /** Bring up the properties page: the layer's mask and the filters. */
  showProps(): void;
  /** Run a registered command by id. */
  runCommand(id: string): void;
}

function svgBox(inner: string): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

/**
 * The layer stack: blend and opacity for the active layer, the stack itself,
 * and the bar of layer actions along its foot, as Photopea lays it out.
 *
 * The panel re-renders from a store subscription rather than from each
 * handler, so every mutation shows up whether it came from a button here, a
 * drag, a tool, undo, or a project load.
 *
 * `propsRoot` is the other page of this panel's tab group: the mask controls
 * of the selected layer. It lives here because it is the same state.
 */
export class LayerPanel {
  /** The Layers page. */
  readonly root: HTMLElement;
  /** The Properties page's layer section: the mask of the selected layer. */
  readonly propsRoot: HTMLElement;
  private top: HTMLElement;
  private list: HTMLElement;
  private foot: HTMLElement;
  private buttons: Record<string, HTMLButtonElement> = {};
  private drag: DragState | null = null;

  constructor(
    private store: Store,
    private history: History,
    private onChange: () => void,
    private getTarget: () => EditTarget,
    private setTarget: (t: EditTarget) => void,
    private actions: LayerActions,
  ) {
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

    this.top = el('div', 'layer-top');
    this.list = el('div', 'layer-list');
    this.list.setAttribute('role', 'listbox');
    this.list.setAttribute('aria-label', 'Layers');
    this.foot = this.buildFoot();

    this.root = el('div', 'layer-panel');
    this.root.append(this.top, this.list, this.foot);
    this.propsRoot = el('div', 'block');

    // One subscription replaces a render call in every handler.
    this.store.subscribe(() => this.render());
  }

  /**
   * The bar along the foot of the panel, in Photopea's order: link, effects,
   * mask, adjustment, group | duplicate, merge, move | new, delete.
   */
  private buildFoot(): HTMLElement {
    const foot = el('div', 'layer-foot');

    this.buttons['link'] = iconButton('ly-link', 'Link layers (not available yet)', ICONS.link, () => {});
    this.buttons['link'].disabled = true;

    const fx = iconButton('ly-fx', 'Add a layer effect', ICONS.fx, () => this.menuFrom(fx, () => this.fxItems()));
    this.buttons['fx'] = fx;

    this.buttons['mask'] = iconButton('ly-mask', 'Add a mask, or show the mask controls', ICONS.mask, () => this.maskAction());

    const adjust = iconButton('ly-adjust', 'New adjustment', ICONS.adjust, () => this.menuFrom(adjust, () => this.adjustItems()));
    this.buttons['adjust'] = adjust;

    this.buttons['folder'] = iconButton('ly-group', 'Groups are not available yet', ICONS.folder, () => {});
    this.buttons['folder'].disabled = true;

    foot.append(
      this.buttons['link'], fx, this.buttons['mask'], adjust, this.buttons['folder'],
      this.spacer(),
      this.buttons['duplicate']!, this.buttons['merge']!, this.buttons['up']!, this.buttons['down']!,
      this.spacer(),
      this.buttons['add']!, this.buttons['remove']!,
    );
    return foot;
  }

  private spacer(): HTMLElement {
    return el('span', 'foot-gap');
  }

  /** Open a menu from a foot button, or close it when the same button is pressed again. */
  private menuFrom(anchor: HTMLButtonElement, items: () => PopItem[]): void {
    if (popupAnchor() === anchor) {
      closePopups();
      return;
    }
    popMenu(anchor, items(), 'above');
  }

  private fxItems(): PopItem[] {
    const disabled = !this.store.activeLayer();
    const items: PopItem[] = [
      { label: 'Blending Options', disabled, run: () => this.actions.openStyle() },
    ];
    EFFECT_KEYS.forEach((k, i) => {
      items.push({ label: EFFECT_LABELS[k], disabled, separatorBefore: i === 0, run: () => this.actions.openStyle(k) });
    });
    return items;
  }

  private adjustItems(): PopItem[] {
    const disabled = !this.store.activeLayer();
    return allFilters()
      .filter((f) => f.group === 'Adjust')
      .map((f) => ({
        label: `${f.label}…`,
        disabled,
        run: () => this.actions.runCommand(`filter.${f.id}`),
      }));
  }

  /** Add a mask if there is none, then show the mask controls. */
  private maskAction(): void {
    const l = this.store.activeLayer();
    if (!l) return;
    if (!l.mask) {
      this.history.push();
      // A mask is sized to its layer, so the layer has to exist first.
      this.store.materialize(l);
      this.store.addMask(l);
      this.setTarget('mask');
      this.onChange();
    }
    this.actions.showProps();
  }

  /**
   * Thumbnails by canvas identity and pixel epoch. The panel re-renders on
   * every store event, and re-encoding a PNG per layer each time made a deep
   * stack cost more per edit than the edit itself.
   */
  private thumbs = new WeakMap<HTMLCanvasElement, { v: number; url: string }>();

  private cachedThumb(c: HTMLCanvasElement, make: () => string): string {
    const v = this.store.pixelsVersion;
    const hit = this.thumbs.get(c);
    if (hit && hit.v === v) return hit.url;
    const url = make();
    this.thumbs.set(c, { v, url });
    return url;
  }

  private thumbnail(l: Layer): string {
    return this.cachedThumb(l.canvas, () => this.drawThumbnail(l));
  }

  private drawThumbnail(l: Layer): string {
    const c = newCanvas(34, 26);
    const x = ctx2d(c);
    x.fillStyle = '#0c0e11';
    x.fillRect(0, 0, 34, 26);
    const r = Math.min(34 / l.canvas.width, 26 / l.canvas.height);
    const w = l.canvas.width * r;
    const h = l.canvas.height * r;
    x.drawImage(l.canvas, (34 - w) / 2, (26 - h) / 2, w, h);
    return c.toDataURL();
  }

  /**
   * The mask drawn the way people read masks: white where the layer shows,
   * black where it is hidden. Internally it is an alpha channel, so this
   * flattens it onto black to make the alpha visible.
   */
  private maskThumbnail(mask: HTMLCanvasElement): string {
    return this.cachedThumb(mask, () => this.drawMaskThumbnail(mask));
  }

  private drawMaskThumbnail(mask: HTMLCanvasElement): string {
    const c = newCanvas(34, 26);
    const x = ctx2d(c);
    x.fillStyle = '#000000';
    x.fillRect(0, 0, 34, 26);
    const r = Math.min(34 / mask.width, 26 / mask.height);
    const w = mask.width * r;
    const h = mask.height * r;
    x.drawImage(mask, (34 - w) / 2, (26 - h) / 2, w, h);
    return c.toDataURL();
  }

  render(): void {
    this.list.textContent = '';
    const layers = this.store.layers;

    if (!layers.length) {
      this.list.appendChild(
        el('div', 'empty', 'No layers yet. Add an image, or drop one anywhere on the page.'),
      );
    }

    // Top of the stack reads first, the way every layer panel does it.
    for (let i = layers.length - 1; i >= 0; i--) {
      this.list.appendChild(this.buildRow(layers[i]!));
    }

    this.renderTop();
    this.renderProps();
    this.syncButtons();
  }

  /** Blend mode, opacity, lock and fill of the active layer. */
  private renderTop(): void {
    this.top.textContent = '';
    const l = this.store.activeLayer();
    if (!l) return;

    const blend = el('select');
    blend.setAttribute('aria-label', 'Blend mode');
    blend.title = 'Blend mode';
    for (const b of BLEND_MODES) {
      const o = el('option');
      o.value = b;
      o.textContent = BLEND_LABELS[b];
      blend.appendChild(o);
    }
    blend.value = l.blend;
    blend.addEventListener('change', () => {
      const cur = this.store.activeLayer();
      if (!cur) return;
      this.history.push();
      this.store.setBlend(cur, blend.value as BlendMode);
      this.onChange();
    });
    this.top.appendChild(blend);

    // Captured before any drag, so the commit can record the pre-drag value.
    const opacityBefore = l.opacity;
    const opacityRow = el('div', 'lp-row');
    opacityRow.appendChild(el('span', 'lp-label', 'Opacity'));
    const range = el('input');
    range.type = 'range';
    range.min = '0';
    range.max = '100';
    range.step = '1';
    range.value = String(Math.round(l.opacity * 100));
    range.setAttribute('aria-label', 'Opacity');
    const readout = el('span', 'lp-value mono', `${Math.round(l.opacity * 100)}%`);
    range.addEventListener('input', () => {
      const cur = this.store.activeLayer();
      if (!cur) return;
      const n = Number(range.value);
      cur.opacity = n / 100;
      readout.textContent = `${n}%`;
      this.onChange();
    });
    range.addEventListener('change', () => {
      const cur = this.store.activeLayer();
      if (!cur) return;
      const applied = Number(range.value) / 100;
      if (applied === opacityBefore) return;
      // Snapshot the value the drag started from, then re-apply.
      cur.opacity = opacityBefore;
      this.history.push();
      cur.opacity = applied;
      this.store.emit();
      this.onChange();
    });
    opacityRow.append(range, readout);
    this.top.appendChild(opacityRow);

    const lockRow = el('div', 'lp-row');
    lockRow.appendChild(el('span', 'lp-label', 'Lock'));
    const locks = el('div', 'lp-locks');
    for (const svg of LOCK_ICONS) {
      const b = el('button', 'lock-btn');
      b.type = 'button';
      b.disabled = true;
      b.title = 'Locking is not available yet';
      b.innerHTML = svgBox(svg);
      locks.appendChild(b);
    }
    lockRow.appendChild(locks);
    const fill = el('button', 'lp-link mono', `Fill ${Math.round((l.styles?.fillOpacity ?? 1) * 100)}%`);
    fill.type = 'button';
    fill.title = 'Fill opacity is set in Layer Style';
    fill.addEventListener('click', () => this.actions.openStyle());
    lockRow.appendChild(fill);
    this.top.appendChild(lockRow);
  }

  private buildRow(l: Layer): HTMLElement {
    const rowEl = el('div', 'layer');
    rowEl.dataset['layerId'] = String(l.id);
    rowEl.setAttribute('role', 'option');
    rowEl.tabIndex = 0;
    const selected = l.id === this.store.doc.activeId;
    rowEl.setAttribute('aria-selected', selected ? 'true' : 'false');
    rowEl.dataset['hidden'] = l.visible ? 'false' : 'true';
    if (this.drag?.id === l.id && this.drag.moved) rowEl.classList.add('dragging');

    const eye = el('button', 'eye');
    eye.type = 'button';
    eye.title = l.visible ? 'Hide layer' : 'Show layer';
    eye.setAttribute('aria-label', eye.title);
    eye.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">${l.visible ? EYE_ON : EYE_OFF}</svg>`;
    eye.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.history.push();
      l.visible = !l.visible;
      this.store.emit();
      this.onChange();
    });

    const isActive = l.id === this.store.doc.activeId;
    const target = this.getTarget();

    const thumb = el('img', 'thumb');
    thumb.src = this.thumbnail(l);
    thumb.alt = 'Layer pixels';
    thumb.draggable = false;
    thumb.title = 'Edit the layer';
    if (isActive && l.mask && target === 'pixels') thumb.classList.add('targeted');
    thumb.addEventListener('pointerdown', (ev) => {
      if (!l.mask) return;
      ev.stopPropagation();
      this.store.select(l.id);
      this.setTarget('pixels');
      this.onChange();
    });

    const thumbs = el('div', 'thumb-pair');
    thumbs.appendChild(thumb);

    if (l.mask) {
      const mthumb = el('img', 'thumb mask-thumb');
      mthumb.src = this.maskThumbnail(l.mask);
      mthumb.alt = 'Layer mask';
      mthumb.draggable = false;
      mthumb.title = l.maskEnabled ? 'Edit the mask' : 'Mask is switched off';
      if (!l.maskEnabled) mthumb.classList.add('off');
      if (isActive && target === 'mask') mthumb.classList.add('targeted');
      mthumb.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        this.store.select(l.id);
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
    if (styleIsActive(l.styles)) bits.push('fx');
    meta.appendChild(el('span', 'layer-sub', bits.join(' · ')));

    rowEl.append(eye, thumbs, meta);

    rowEl.addEventListener('pointerdown', (ev) => {
      if ((ev.target as HTMLElement).closest('.eye')) return;
      if (ev.button !== 0) return;
      this.beginDrag(l.id, ev.clientY);
    });
    rowEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        this.store.select(l.id);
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
    if (this.store.moveLayerTo(d.id, target)) this.onChange();
  }

  /** Model index the dragged layer would land on, given a pointer position. */
  private dropIndex(clientY: number): number | null {
    const rows = Array.from(this.list.querySelectorAll<HTMLElement>('.layer'));
    if (!rows.length) return null;
    const n = this.store.layers.length;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!.getBoundingClientRect();
      // Rows read top-first, so DOM position i is model index n-1-i.
      if (clientY < r.top + r.height / 2) return n - 1 - i;
    }
    return 0;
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
    this.propsRoot.textContent = '';
    const l = this.store.activeLayer();
    if (!l) {
      this.propsRoot.appendChild(hint('Select a layer to give it a mask.'));
      return;
    }
    this.propsRoot.appendChild(sign(`Mask of ${l.name}`));
    this.propsRoot.appendChild(this.maskControls(l));
  }

  /**
   * Mask lifecycle. Adding one is the non-destructive way to blend a collage:
   * erase on the mask and the pixels underneath are still there to paint back.
   */
  private maskControls(l: Layer): HTMLElement {
    const wrap = el('div', 'field');

    const act = (fn: () => void) => () => {
      this.history.push();
      fn();
      this.onChange();
    };

    if (!l.mask) {
      wrap.appendChild(
        row(
          button('Add mask', act(() => {
            // A mask is sized to its layer, so the layer has to exist first.
            this.store.materialize(l);
            this.store.addMask(l);
            this.setTarget('mask');
          }), 'chip accent', 'Erase without deleting anything'),
          button('From selection', act(() => {
            this.store.selectionToMask(l);
            this.setTarget('mask');
          }), 'chip', 'Mask this layer to whatever is selected'),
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
        button('From selection', act(() => {
          this.store.selectionToMask(l);
          this.setTarget('mask');
        }), 'chip', 'Replace the mask with whatever is selected'),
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
    this.buttons['mask']!.disabled = i < 0;
  }
}
