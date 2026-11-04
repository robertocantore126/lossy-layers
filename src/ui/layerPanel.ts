import { rotationOf, scaleXOf, scaleYOf } from '../core/transform';
import { rasterRef, maskRef } from '../core/tiles/layer';
import type { TiledSurface } from '../core/tiles/surface';
import { flag } from '../core/flags';
import { inIdle } from '../core/idle';
import { ctx2d, newCanvas } from '../core/canvas';
import { tracer } from '../core/trace';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import { BLEND_LABELS, BLEND_MODES, type BlendMode, type EditTarget, type Layer } from '../core/types';
import { getFilter } from '../filters/registry';
import { adjustmentFilters } from '../core/adjustments';
import { clipBaseOf, isLocked, panelRows, type LockKind } from '../core/layerTree';
import { EFFECT_KINDS, EFFECT_LABELS, itemLabel, patchItem, styleIsActive } from '../effects/style';
import type { StyleFocus } from './layerStyleDialog';
import { button, checkbox, colorField, el, hint, iconButton, row, sign, slider, selectField } from './controls';
import { closePopups, popMenu, popupAnchor, type PopItem } from './popMenu';


/** Stable ids for objects compared by identity in row signatures. */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
function objectId(o: object): number {
  let id = objectIds.get(o);
  if (id === undefined) { id = nextObjectId++; objectIds.set(o, id); }
  return id;
}

/** True while some tile of the surface has no pixels in memory yet, so a draw of it skips that tile. */
function coldTiles(surface: TiledSurface): boolean {
  // Called per row and per thumbnail: walk the tiles in place and stop at the
  // first cold one, instead of building an array of every tile of the layer.
  for (const tile of surface.tiles.values()) if (!tile.hot && tile.solid === undefined) return true;
  return false;
}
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

/** The lock row, in Photoshop's order: transparent pixels, image pixels, position, all. */
const LOCKS: { kind: LockKind; field: 'lockTransparency' | 'lockPixels' | 'lockPosition' | 'lockAll'; title: string; icon: string }[] = [
  { kind: 'transparency', field: 'lockTransparency', title: 'Lock transparent pixels', icon: '<rect x="4" y="4" width="16" height="16" stroke-dasharray="2.2 2"/>' },
  { kind: 'pixels', field: 'lockPixels', title: 'Lock image pixels', icon: '<path d="M4 19l5-8 4 5 3-3 4 6z"/>' },
  { kind: 'position', field: 'lockPosition', title: 'Lock position', icon: '<path d="M12 3v18M3 12h18"/>' },
  { kind: 'all', field: 'lockAll', title: 'Lock all (can then only be picked here, not on the canvas)', icon: '<rect x="5" y="11" width="14" height="9" rx="1.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>' },
];
const activeStyleCache = new WeakMap<object, boolean>();
function hasActiveStyle(l: Layer): boolean {
  const style = l.styles;
  if (!style) return false;
  const cached = activeStyleCache.get(style);
  if (cached !== undefined) return cached;
  const active = styleIsActive(style);
  activeStyleCache.set(style, active);
  return active;
}

const LOCK_GLYPH = '<rect x="6" y="11" width="12" height="9" rx="1.5"/><path d="M9 11V8a3 3 0 0 1 6 0v3"/>';
const CARET_OPEN = '<path d="M7 10l5 5 5-5"/>';
const CARET_SHUT = '<path d="M10 7l5 5-5 5"/>';

/** Below this the gesture is a click, above it a reorder drag. */
const DRAG_THRESHOLD = 4;

interface DragState {
  id: number;
  startY: number;
  moved: boolean;
  /** History is recorded once, on the first actual move. */
  pushed: boolean;
  /** A click without a move: Ctrl adds/removes the row, Shift selects a range (Photoshop). */
  mods: { toggle: boolean; range: boolean };
}

/** What the layer panel can ask the rest of the shell to show. */
export interface LayerActions {
  /** Open the Layer Style dialog on an effect, Blending Options or the Styles list. */
  openStyle(focus?: StyleFocus): void;
  /** Bring up the properties page: the layer's mask and the filters. */
  showProps(): void;
  /** Run a registered command by id. */
  runCommand(id: string): void;
  /** Why a command cannot run here, or true: the panel reads the command, not a copy of its rule. */
  commandState(id: string): boolean | string;
  /** Say something in the status bar, as a menu item does when it refuses. */
  status(text: string): void;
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
  /** The active layer the list last showed, so a change of it scrolls its row into view. */
  private revealed: number | null = null;
  /** Pointer height during a reorder drag, for the edge auto-scroll. */
  private dragY = 0;
  private scrollFrame = 0;
  private renderedLayers: Layer[] | null = null;
  private renderedSelected = new Set<number>();
  private rowState = new Map<number, { layer: Layer; depth: number; clipped: boolean; locked: boolean }>();
  private revealFrame = 0;
  private revealTimer: number | null = null;

  constructor(
    private store: Store,
    private history: History,
    /** `fast` while a control is still being dragged; a full render follows on release. */
    private onChange: (fast?: boolean) => void,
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
    this.buttons['duplicate'] = iconButton('ly-dup', 'Duplicate layer', ICONS.duplicate, act(() => this.store.duplicateSelected()));
    this.buttons['up'] = iconButton('ly-up', 'Move up', ICONS.up, act(() => this.store.arrangeSelected(1)));
    this.buttons['down'] = iconButton('ly-down', 'Move down', ICONS.down, act(() => this.store.arrangeSelected(-1)));
    // `act` takes the undo step before its command runs, so a merge that cannot
    // happen would leave a step that does nothing. Ask first, as the menu does,
    // and say why: a button that refuses in silence looks like a broken one.
    this.buttons['merge'] = iconButton('ly-merge', 'Merge down', ICONS.merge, () => {
      const why = this.store.mergeDownBlocker();
      if (why) { this.actions.status(why); this.onChange(); return; }
      this.history.push();
      this.store.mergeDown();
      this.onChange();
    });
    this.buttons['remove'] = iconButton('ly-del', 'Delete layer', ICONS.remove, act(() => this.store.deleteSelected()));

    this.top = el('div', 'layer-top');
    this.list = el('div', 'layer-list');
    this.list.setAttribute('role', 'listbox');
    this.list.setAttribute('aria-label', 'Layers');
    // More than one row can be selected: say so, and drive it from the keyboard.
    this.list.setAttribute('aria-multiselectable', 'true');
    this.list.addEventListener('keydown', (ev) => this.listKey(ev));
    this.foot = this.buildFoot();

    this.root = el('div', 'layer-panel');
    this.root.append(this.top, this.list, this.foot);
    this.propsRoot = el('div', 'block');

    // One subscription replaces a render call in every handler.
    this.store.subscribe(reason => this.render(reason));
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

    this.buttons['folder'] = iconButton('ly-group', 'New group (Ctrl+G puts the selected layer in one)', ICONS.folder, () => {
      this.history.push();
      this.store.addGroup();
      this.onChange();
    });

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
    const disabled = !this.store.activeLayer() || this.store.activeLayer()?.kind === 'adjustment';
    const items: PopItem[] = [
      { label: 'Blending Options…', disabled, run: () => this.actions.openStyle('blending') },
    ];
    EFFECT_KINDS.forEach((kind, i) => {
      items.push({ label: `${EFFECT_LABELS[kind]}…`, disabled, separatorBefore: i === 0, run: () => this.actions.openStyle({ kind }) });
    });
    return items;
  }

  private adjustItems(): PopItem[] {
    return adjustmentFilters()
      .map((f) => ({
        label: `${f.label}…`,
        run: () => this.actions.runCommand(`layer.adjustment.${f.id}`),
      }));
  }

  /** Add a mask if there is none, then show the mask controls. */
  private maskAction(): void {
    const l = this.store.activeLayer();
    if (!l) return;
    if (!maskRef(l)) {
      this.history.push();
      // A mask is sized to its layer, so the layer has to exist first (a group's covers the document).
      if (l.kind !== 'group') this.store.materialize(l);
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
  private thumbs = new WeakMap<HTMLCanvasElement, { v: string; url: string }>();
  /** One row per layer, kept between renders, with the signature it was built from. */
  private rows = new Map<number, { el: HTMLElement; sig: string }>();
  private emptyEl = el('div', 'empty', 'No layers yet. Add an image, or drop one anywhere on the page.');

  /**
   * The picture each row slot showed last, by layer id and slot. A stroke
   * commits into a copy of the surface, so the row is rebuilt around a canvas
   * the cache has never seen; until the idle callback draws it, the new image
   * shows the old picture instead of nothing (the thumbnail blinked on every
   * click of a tool).
   */
  private shown = new Map<string, string>();
  private assignThumbnail(image: HTMLImageElement, slot: string, canvas: HTMLCanvasElement, surface: TiledSurface | undefined, make: () => string): void {
    const revision = this.store.canvasRevision(canvas);
    const settle = (): void => {
      if (!image.isConnected || this.store.canvasRevision(canvas) !== revision) return;
      image.src = make(); this.shown.set(slot, image.src);
      // Tiles read from a file start cold and draw as nothing. Their revision does not
      // move when they load, so the row is kept as it is: redraw it here once they arrive.
      if (surface && coldTiles(surface)) void surface.ready().then(settle).catch(() => {});
    };
    if (!flag('idleSettle')) { settle(); return; }
    const hit = this.thumbs.get(canvas)?.url ?? this.shown.get(slot); if (hit) image.src = hit;
    inIdle(settle);
  }

  private cachedThumb(c: HTMLCanvasElement, surface: TiledSurface | undefined, make: () => string): string {
    // Per canvas: a stroke on one layer used to redraw, and re-encode as PNG,
    // the thumbnail of every layer in the document.
    const v = this.store.canvasRevision(c);
    const hit = this.thumbs.get(c);
    if (hit && hit.v === v) return hit.url;
    const incomplete = surface !== undefined && coldTiles(surface);
    const url = make();
    if (!incomplete) this.thumbs.set(c, { v, url });
    return url;
  }

  private thumbnail(l: Layer): string {
    return this.cachedThumb(rasterRef(l), l.surface, () => this.drawThumbnail(l));
  }

  private drawThumbnail(l: Layer): string {
    const c = newCanvas(34, 26);
    const x = ctx2d(c);
    x.fillStyle = '#0c0e11';
    x.fillRect(0, 0, 34, 26);
    // A cropped paint layer is shown at its full extent, as it was before.
    const f = l.frame ?? { x: 0, y: 0, w: rasterRef(l).width, h: rasterRef(l).height };
    const r = Math.min(34 / f.w, 26 / f.h);
    const w = f.w * r;
    const h = f.h * r;
    if (l.surface) l.surface.draw(x, { x: 0, y: 0, w: l.surface.width, h: l.surface.height }, (34 - w) / 2 - f.x * r, (26 - h) / 2 - f.y * r, r);
    else x.drawImage(l.canvas, (34 - w) / 2 - f.x * r, (26 - h) / 2 - f.y * r, l.canvas.width * r, l.canvas.height * r);
    return c.toDataURL();
  }

  /**
   * The mask drawn the way people read masks: white where the layer shows,
   * black where it is hidden. Internally it is an alpha channel, so this
   * flattens it onto black to make the alpha visible.
   */
  private maskThumbnail(mask: HTMLCanvasElement, surface: TiledSurface | undefined): string {
    return this.cachedThumb(mask, surface, () => this.drawMaskThumbnail(mask, surface));
  }

  private drawMaskThumbnail(mask: HTMLCanvasElement, surface: TiledSurface | undefined): string {
    const c = newCanvas(34, 26);
    const x = ctx2d(c);
    x.fillStyle = '#000000';
    x.fillRect(0, 0, 34, 26);
    const r = Math.min(34 / mask.width, 26 / mask.height);
    const w = mask.width * r;
    const h = mask.height * r;
    // A tiled mask's reference canvas is only its identity: the pixels are in the tiles.
    if (surface) surface.draw(x, { x: 0, y: 0, w: surface.width, h: surface.height }, (34 - w) / 2, (26 - h) / 2, r);
    else x.drawImage(mask, (34 - w) / 2, (26 - h) / 2, w, h);
    return c.toDataURL();
  }

  /**
   * Everything a row shows, and the layer object its handlers hold. A row
   * whose signature is unchanged is kept as it is.
   */
  private rowSignature(l: Layer, depth: number, clipped: boolean, selected: boolean, locked: boolean): string {
    const doc = this.store.doc;
    const active = l.id === doc.activeId;
    const pixels = l.kind === 'group' || l.kind === 'adjustment' ? null : rasterRef(l);
    const maskCanvas = maskRef(l);
    const thumb = pixels ? `${objectId(pixels)}@${this.store.canvasRevision(pixels)}` : '';
    const mask = maskCanvas ? `${objectId(maskCanvas)}@${this.store.canvasRevision(maskCanvas)}` : '-';
    return [
      objectId(l), depth, clipped, l.kind, active, selected, active ? this.getTarget() : '',
      this.drag?.id === l.id && this.drag.moved, l.visible, l.collapsed === true, l.name,
      l.passThrough !== false, l.blend, l.opacity, l.scaleX, l.scaleY, l.rotation, hasActiveStyle(l), l.styles ? objectId(l.styles) : 0, l.fxCollapsed, thumb, mask, l.maskEnabled,
      l.lockAll === true, l.lockPixels === true, l.lockPosition === true, l.lockTransparency === true,
      locked,
    ].join('|');
  }

  render(reason?: 'selection'): void {
    if (reason === 'selection' && this.renderedLayers === this.store.doc.layers) {
      this.renderSelection();
      return;
    }
    const end = tracer.begin('layerPanel.render', 'ui', { layers: this.store.layers.length });
    let rebuilt = 0;
    const layers = this.store.layers;

    if (!layers.length) {
      if (!this.emptyEl.isConnected) this.list.appendChild(this.emptyEl);
    } else {
      this.emptyEl.remove();
    }

    // Top of the stack reads first, the way every layer panel does it; a
    // group's contents follow its row, indented, unless it is collapsed.
    //
    // Rows are kept between renders and rebuilt only when what they show
    // changes. Rebuilding all of them on every change, then laying the list
    // out again to scroll the active row into view, was most of what adding
    // a layer cost once a document had hundreds.
    const doc = this.store.doc;
    const byId = new Map(doc.layers.map(l => [l.id, l]));
    const clipped = new Set<number>();
    const lastBase = new Set<number | null>();
    for (const l of doc.layers) {
      const parent = l.parent ?? null;
      if (l.clip) {
        if (lastBase.has(parent)) clipped.add(l.id);
      } else {
        lastBase.add(parent);
      }
    }
    const inheritedLock = new Map<number, boolean>();
    const selected = new Set(this.store.selectedLayers().map(l => l.id));
    const allLocked = (l: Layer): boolean => {
      const known = inheritedLock.get(l.id);
      if (known !== undefined) return known;
      const chain: Layer[] = [];
      let current: Layer | undefined = l;
      let locked = false;
      for (let depth = 0; current && depth < 64; depth++) {
        const value = inheritedLock.get(current.id);
        if (value !== undefined) { locked = value; break; }
        chain.push(current);
        current = current.parent == null ? undefined : byId.get(current.parent);
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        locked ||= Boolean(chain[i]!.lockAll);
        inheritedLock.set(chain[i]!.id, locked);
      }
      return inheritedLock.get(l.id) ?? locked;
    };
    const timing = tracer.enabled;
    const treeStart = timing ? performance.now() : 0;
    const rows = panelRows(doc);
    const treeMs = timing ? performance.now() - treeStart : 0;
    const shown = new Set<number>();
    this.rowState.clear();
    let cursor: ChildNode | null = this.list.firstChild;
    const active = doc.activeId;
    let signatureMs = 0;
    let rowsMs = 0;
    for (const r of rows) {
      const l = r.layer;
      const rowInfo = { layer: l, depth: r.depth, clipped: clipped.has(l.id), locked: allLocked(l) };
      this.rowState.set(l.id, rowInfo);
      shown.add(l.id);
      const signatureStart = timing ? performance.now() : 0;
      const sig = this.rowSignature(l, r.depth, rowInfo.clipped, selected.has(l.id), rowInfo.locked);
      if (timing) signatureMs += performance.now() - signatureStart;
      let row = this.rows.get(l.id);
      const rowStart = timing ? performance.now() : 0;
      if (!row || row.sig !== sig) {
        const fresh = this.buildRow(l, r.depth, selected.has(l.id));
        rebuilt++;
        if (row) {
          // Step past the old row before dropping it, or the cursor would
          // point at a node no longer in the list.
          if (row.el === cursor) cursor = cursor.nextSibling;
          row.el.remove();
        }
        row = { el: fresh, sig };
        this.rows.set(l.id, row);
      }
      if (row.el === cursor) cursor = cursor.nextSibling;
      else this.list.insertBefore(row.el, cursor);
      if (timing) rowsMs += performance.now() - rowStart;
    }
    for (const [id, row] of this.rows) {
      if (!shown.has(id)) {
        row.el.remove();
        this.rows.delete(id);
        this.shown.delete(`${id}`); this.shown.delete(`${id}:mask`);
      }
    }

    // Whenever the active layer changes — a click on the canvas with
    // Auto-Select, a menu command, undo — its row is scrolled into view, just
    // enough to show it (PhotoCraft, as Photoshop does). Scrolling away is
    // left alone until the next change.
    const scrollStart = timing ? performance.now() : 0;
    this.revealActive(active);
    const scrollMs = timing ? performance.now() - scrollStart : 0;

    const controlsStart = timing ? performance.now() : 0;
    this.renderTop();
    this.renderProps();
    this.syncButtons();
    const controlsMs = timing ? performance.now() - controlsStart : 0;
    this.renderedLayers = doc.layers;
    this.renderedSelected = selected;
    end({ rowsRebuilt: rebuilt, treeMs, signatureMs, rowsMs, scrollMs, controlsMs });
  }

  private renderSelection(): void {
    const end = tracer.begin('layerPanel.selection', 'ui', { layers: this.store.layers.length });
    const selected = new Set(this.store.selectedLayers().map(l => l.id));
    const changed = new Set([...this.renderedSelected, ...selected]);
    for (const id of changed) {
      const state = this.rowState.get(id);
      const row = this.rows.get(id);
      if (!state || !row) continue;
      const sig = this.rowSignature(state.layer, state.depth, state.clipped, selected.has(id), state.locked);
      if (row.sig === sig) continue;
      const fresh = this.buildRow(state.layer, state.depth, selected.has(id));
      row.el.replaceWith(fresh);
      this.rows.set(id, { el: fresh, sig });
    }
    this.renderedSelected = selected;
    this.revealActive(this.store.doc.activeId);
    this.renderTop();
    this.renderProps();
    this.syncButtons();
    end({ rowsUpdated: changed.size });
  }

  private revealActive(active: number | null): void {
    if (active === this.revealed || this.drag) return;
    this.revealed = active;
    cancelAnimationFrame(this.revealFrame);
    if (this.revealTimer !== null) clearTimeout(this.revealTimer);
    this.revealTimer = null;
    if (active === null) return;
    // Let the selection paint before measuring and scrolling through a large virtualized row list.
    this.revealFrame = requestAnimationFrame(() => {
      this.revealFrame = 0;
      this.revealTimer = window.setTimeout(() => {
        this.revealTimer = null;
        if (this.store.doc.activeId !== active || this.revealed !== active || this.drag) return;
        this.rows.get(active)?.el.scrollIntoView({ block: 'nearest' });
      }, 0);
    });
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
    if (l.kind === 'group') {
      // A group's default: its contents blend with what is below as if it
      // were not there. Any other mode composites the group as one image.
      const o = el('option');
      o.value = 'pass-through';
      o.textContent = 'Pass Through';
      blend.prepend(o);
    }
    blend.value = l.kind === 'group' && l.passThrough !== false ? 'pass-through' : l.blend;
    blend.addEventListener('change', () => {
      const targets = this.store.layerTargets();
      if (!targets.length) return;
      this.history.push('Blend Mode');
      // One blend for the whole set, as the highlighted rows promise.
      for (const cur of targets) {
        if (blend.value === 'pass-through') cur.passThrough = true;
        else {
          if (cur.kind === 'group') cur.passThrough = false;
          cur.blend = blend.value as BlendMode;
        }
      }
      this.store.emit();
      this.onChange();
    });
    this.top.appendChild(blend);

    // Captured before any drag, so the commit can record the pre-drag value.
    const opacityBefore = this.store.layerTargets().map((t) => [t, t.opacity] as const);
    const opacityRow = el('div', 'lp-row');
    opacityRow.appendChild(el('span', 'lp-label', 'Opacity'));
    const range = el('input');
    range.type = 'range';
    range.min = '0';
    range.max = '100';
    range.step = '1';
    range.value = String(Math.round(l.opacity * 100));
    range.setAttribute('aria-label', 'Opacity');
    const mixed = this.store.layerTargets().some((t) => t.opacity !== l.opacity);
    const readout = el('span', 'lp-value mono', mixed ? '—' : `${Math.round(l.opacity * 100)}%`);
    range.addEventListener('input', () => {
      const targets = this.store.layerTargets();
      if (!targets.length) return;
      const n = Number(range.value);
      for (const cur of targets) cur.opacity = n / 100;
      readout.textContent = `${n}%`;
      this.onChange(true);
    });
    range.addEventListener('change', () => {
      const applied = Number(range.value) / 100;
      // Back where it started: no history step, but the fast frames still settle.
      if (opacityBefore.every(([, v]) => v === applied)) { this.onChange(); return; }
      // Snapshot the values the drag started from, then re-apply to the set.
      for (const [t, v] of opacityBefore) t.opacity = v;
      this.history.push('Opacity');
      for (const [t] of opacityBefore) t.opacity = applied;
      this.store.emit();
      this.onChange();
    });
    opacityRow.append(range, readout);
    this.top.appendChild(opacityRow);

    const lockRow = el('div', 'lp-row');
    lockRow.appendChild(el('span', 'lp-label', 'Lock'));
    const locks = el('div', 'lp-locks');
    for (const lk of LOCKS) {
      const b = el('button', 'lock-btn');
      b.type = 'button';
      const on = Boolean(l[lk.field]);
      b.title = lk.title;
      b.disabled = l.kind === 'group' && (lk.kind === 'transparency' || lk.kind === 'pixels');
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (on) b.classList.add('on');
      b.innerHTML = svgBox(lk.icon);
      b.addEventListener('click', () => {
        const cur = this.store.activeLayer();
        if (!cur) return;
        this.history.push();
        cur[lk.field] = !cur[lk.field];
        this.store.emit();
        this.onChange();
      });
      locks.appendChild(b);
    }
    lockRow.appendChild(locks);
    const fill = el('button', 'lp-link mono', `Fill ${Math.round((l.styles?.fillOpacity ?? 1) * 100)}%`);
    fill.type = 'button';
    fill.disabled = l.kind === 'adjustment';
    fill.title = 'Fill opacity is set in Layer Style';
    fill.addEventListener('click', () => this.actions.openStyle('blending'));
    lockRow.appendChild(fill);
    this.top.appendChild(lockRow);
  }

  private buildRow(l: Layer, depth: number, selected: boolean): HTMLElement {
    const rowEl = el('div', 'layer');
    const clipped = clipBaseOf(this.store.doc, l) !== null;
    // Nesting shows as indent; a clipped layer is indented a little further,
    // under the arrow that points down at the layer it is clipped to.
    rowEl.style.paddingLeft = `${4 + depth * 16}px`;
    if (l.kind === 'group') rowEl.classList.add('group');
    if (clipped) rowEl.classList.add('clipped');
    // The base of a clipping chain is where Alt+click releases the whole stack.
    if (this.store.clipChainAbove(l).length) rowEl.classList.add('clip-base');
    rowEl.dataset['layerId'] = String(l.id);
    rowEl.setAttribute('role', 'option');
    // Roving tabindex: Tab reaches the panel once, arrows move inside it.
    rowEl.tabIndex = l.id === this.store.doc.activeId ? 0 : -1;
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

    if (l.kind === 'group') {
      const caret = el('button', 'caret');
      caret.type = 'button';
      caret.title = l.collapsed ? 'Expand group' : 'Collapse group';
      caret.setAttribute('aria-label', caret.title);
      caret.innerHTML = svgBox(l.collapsed ? CARET_SHUT : CARET_OPEN);
      caret.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      caret.addEventListener('click', (ev) => {
        ev.stopPropagation();
        // A view change, not an edit: no history step.
        l.collapsed = !l.collapsed;
        this.store.emit();
      });
      const folder = el('span', 'thumb folder-thumb');
      folder.innerHTML = svgBox(ICONS.folder);
      const meta = el('div', 'layer-meta');
      meta.appendChild(el('span', 'layer-name', l.name));
      const bits = [l.passThrough !== false ? 'Pass Through' : BLEND_LABELS[l.blend]];
      if (l.opacity < 1) bits.push(`${Math.round(l.opacity * 100)}%`);
      meta.appendChild(el('span', 'layer-sub', bits.join(' · ')));
      rowEl.append(eye, caret, folder, meta);
      this.finishRow(rowEl, l);
      return this.withEffects(rowEl, l, depth);
    }

    const thumb = el('img', 'thumb');
    if (l.kind === 'adjustment') thumb.src = `data:image/svg+xml,${encodeURIComponent(svgBox(ICONS.adjust))}`;
    else this.assignThumbnail(thumb, `${l.id}`, rasterRef(l), l.surface, () => this.thumbnail(l));
    thumb.alt = l.kind === 'adjustment' ? 'Adjustment parameters' : 'Layer pixels';
    thumb.draggable = false;
    thumb.title = l.kind === 'adjustment' ? 'Edit adjustment parameters' : 'Edit the layer';
    if (isActive && maskRef(l) && target === 'pixels') thumb.classList.add('targeted');
    thumb.addEventListener('pointerdown', (ev) => {
      if (!maskRef(l)) return;
      ev.stopPropagation();
      this.store.select(l.id);
      this.setTarget('pixels');
      if (l.kind === 'adjustment') this.actions.showProps();
      this.onChange();
    });
    if (l.kind === 'adjustment') thumb.addEventListener('dblclick', () => {
      this.store.select(l.id);
      this.setTarget('pixels');
      this.actions.showProps();
    });

    const thumbs = el('div', 'thumb-pair');
    thumbs.appendChild(thumb);

    if (maskRef(l)) {
      const mthumb = el('img', 'thumb mask-thumb');
      const mask = maskRef(l)!;
      const maskSurface = l.maskSurface;
      this.assignThumbnail(mthumb, `${l.id}:mask`, mask, maskSurface, () => this.maskThumbnail(mask, maskSurface));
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
    if (l.kind === 'adjustment') bits.unshift('Adjustment');
    if (l.opacity < 1) bits.push(`${Math.round(l.opacity * 100)}%`);
    if (scaleXOf(l) !== 1 || scaleYOf(l) !== 1) bits.push(scaleXOf(l) === scaleYOf(l)
      ? `${Math.round(scaleXOf(l) * 100)}% scale`
      : `${Math.round(scaleXOf(l) * 100)}×${Math.round(scaleYOf(l) * 100)}% scale`);
    if (rotationOf(l) !== 0) bits.push(`${Math.round(rotationOf(l) * 180 / Math.PI)}°`);
    if (maskRef(l) && !l.maskEnabled) bits.push('mask off');
    meta.appendChild(el('span', 'layer-sub', bits.join(' · ')));

    if (clipped) {
      const arrow = el('span', 'clip-mark', '↳');
      arrow.title = 'Clipped to the layer below (Alt+click the row to release)';
      rowEl.append(eye, arrow, thumbs, meta);
    } else {
      rowEl.append(eye, thumbs, meta);
    }
    this.finishRow(rowEl, l);
    return this.withEffects(rowEl, l, depth);
  }

  /**
   * The effects under a layer's row, as Photoshop and PhotoCraft list them:
   * an fx badge with a disclosure triangle on the row, then, unfolded, an
   * "Effects" line whose eye hides them all and one line per effect with its
   * own eye. A double-click on an effect opens the dialog on it.
   */
  private withEffects(rowEl: HTMLElement, l: Layer, depth: number): HTMLElement {
    const s = l.styles;
    if (!s || !s.items.length) return rowEl;
    const badge = el('span', 'fx-badge');
    const caret = el('button', 'fx-caret');
    caret.type = 'button';
    caret.title = l.fxCollapsed ? 'Show effects (Alt: every layer)' : 'Hide effects list (Alt: every layer)';
    caret.setAttribute('aria-label', caret.title);
    caret.innerHTML = svgBox(l.fxCollapsed ? CARET_SHUT : CARET_OPEN);
    caret.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    caret.addEventListener('click', (ev) => {
      ev.stopPropagation();
      // A view change, not an edit: no history step.
      const fold = !l.fxCollapsed;
      for (const x of ev.altKey ? this.store.doc.layers : [l]) if (x.styles?.items.length) x.fxCollapsed = fold;
      this.store.emit();
    });
    badge.append(el('span', 'fx-mark', 'fx'), caret);
    rowEl.appendChild(badge);

    const wrap = el('div', 'layer-item');
    wrap.appendChild(rowEl);
    if (l.fxCollapsed) return wrap;

    const list = el('div', 'fx-list');
    const indent = `${4 + depth * 16 + 26}px`;
    const line = (label: string, on: boolean, toggle: () => void, open: () => void, master = false): HTMLElement => {
      const r = el('div', master ? 'fx-row fx-master' : 'fx-row');
      r.style.paddingLeft = indent;
      if (!on) r.classList.add('off');
      const eye = el('button', 'eye');
      eye.type = 'button';
      eye.title = on ? `Hide ${label}` : `Show ${label}`;
      eye.setAttribute('aria-label', eye.title);
      eye.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">${on ? EYE_ON : EYE_OFF}</svg>`;
      eye.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      eye.addEventListener('click', (ev) => { ev.stopPropagation(); toggle(); });
      r.append(eye, el('span', 'fx-name', label));
      r.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        this.store.select(l.id);
        this.onChange();
      });
      r.addEventListener('dblclick', (ev) => { ev.stopPropagation(); this.store.select(l.id); open(); });
      return r;
    };
    const edit = (fn: () => void): void => {
      this.history.push();
      fn();
      this.store.emit();
      this.onChange();
    };
    list.appendChild(line('Effects', s.effectsVisible,
      () => edit(() => { l.styles = { ...l.styles!, effectsVisible: !l.styles!.effectsVisible }; }),
      () => this.actions.openStyle('blending'), true));
    s.items.forEach((fx, i) => {
      list.appendChild(line(itemLabel(s, i), fx.enabled && s.effectsVisible,
        () => edit(() => { if (l.styles) l.styles = patchItem(l.styles, i, { enabled: !l.styles.items[i]!.enabled }); }),
        () => this.actions.openStyle({ kind: fx.kind, index: i })));
    });
    wrap.appendChild(list);
    return wrap;
  }

  /** The parts every row shares: the lock badge, selection and drag. */
  private finishRow(rowEl: HTMLElement, l: Layer): void {
    if (l.lockAll || l.lockPixels || l.lockPosition || l.lockTransparency) {
      const badge = el('span', 'lock-badge');
      badge.innerHTML = svgBox(LOCK_GLYPH);
      badge.title = l.lockAll ? 'Locked' : 'Partly locked';
      if (!l.lockAll) badge.classList.add('partial');
      rowEl.appendChild(badge);
    }
    if (isLocked(this.store.doc, l, 'all') && !l.lockAll) rowEl.classList.add('inherits-lock');
    rowEl.addEventListener('pointerdown', (ev) => {
      if ((ev.target as HTMLElement).closest('.eye')) return;
      if (ev.button !== 0) return;
      if (ev.altKey) {
        // Photoshop's Alt+click: on the row, or on the line under it, clips that
        // row to the one below; on the line above it, the row above (the line
        // between two rows always clips the upper one to the lower).
        ev.preventDefault();
        const box = rowEl.getBoundingClientRect();
        const rows = panelRows(this.store.doc).map((r) => r.layer);
        const target = ev.clientY < box.top + 3 ? rows[rows.indexOf(l) - 1] ?? l : l;
        this.history.push('Clip Layers');
        this.store.toggleClip(target);
        this.onChange();
        return;
      }
      this.beginDrag(l.id, ev.clientY, { toggle: ev.ctrlKey || ev.metaKey, range: ev.shiftKey });
    });
    rowEl.addEventListener('dblclick', (ev) => {
      // Photoshop: a double-click on the row (not the name or thumbnail) opens Blending Options.
      if ((ev.target as HTMLElement).closest('.eye, .thumb, .layer-name, .caret, .fx-caret, button')) return;
      if (l.kind === 'adjustment') return;
      this.store.select(l.id);
      this.actions.openStyle('blending');
    });
    rowEl.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      // A row already in the set keeps the set: the menu then acts on all of
      // it, as PhotoCraft's does. Right-clicking outside the set selects it.
      if (!this.store.isSelected(l.id)) this.store.select(l.id);
      this.onChange();
      const run = (id: string) => () => this.actions.runCommand(id);
      const hasStyle = !!l.styles;
      popMenu(rowEl, [
        { label: 'Blending Options…', disabled: l.kind === 'adjustment', run: () => this.actions.openStyle('blending') },
        { label: 'Copy Layer Style', disabled: !hasStyle, separatorBefore: true, run: run('layer.layerStyle.copy') },
        { label: 'Paste Layer Style', disabled: l.kind === 'adjustment', run: run('layer.layerStyle.paste') },
        { label: 'Clear Layer Style', disabled: !hasStyle, run: run('layer.layerStyle.clear') },
        { label: 'Rasterize Layer Style', disabled: !styleIsActive(l.styles) || l.kind === 'group', run: run('layer.layerStyle.rasterize') },
        { label: 'Duplicate Layer', separatorBefore: true, run: run('layer.duplicate') },
        { label: 'Delete Layer', run: run('layer.delete') },
      ], 'below');
    });
    rowEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        this.store.select(l.id);
        if (l.kind === 'adjustment') this.actions.showProps();
        this.onChange();
      }
    });
  }

  // ------------------------------------------------------------ reordering

  /**
   * Drag tracking lives on the window, not the row, because reordering
   * re-renders the list and destroys the element the gesture started on.
   */
  private beginDrag(id: number, startY: number, mods = { toggle: false, range: false }): void {
    this.drag = { id, startY, moved: false, pushed: false, mods };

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
    this.dragY = ev.clientY;
    if (!this.scrollFrame) this.scrollFrame = requestAnimationFrame((t) => this.edgeScroll(t, t));
    this.dropAt(ev.clientY);
  }

  /** The element that scrolls the rows: the list itself, or the panel holding it. */
  private scroller(): HTMLElement {
    let e: HTMLElement | null = this.list;
    while (e) {
      const o = getComputedStyle(e).overflowY;
      if ((o === 'auto' || o === 'scroll') && e.scrollHeight > e.clientHeight) return e;
      e = e.parentElement;
    }
    return this.list;
  }

  /**
   * Dragging a row to the top or bottom edge of the list scrolls it, faster
   * the further past the edge the pointer is, and keeps scrolling while the
   * pointer rests there (PhotoCraft): otherwise a layer can only be dropped
   * among the rows already in view.
   */
  private edgeScroll(now: number, last: number): void {
    this.scrollFrame = 0;
    const d = this.drag;
    if (!d?.moved) return;
    const box = this.scroller();
    const r = box.getBoundingClientRect();
    const zone = 32;
    let v = 0;
    if (this.dragY < r.top + zone) v = -(r.top + zone - this.dragY);
    else if (this.dragY > r.bottom - zone) v = this.dragY - (r.bottom - zone);
    if (v) {
      // 150 px/s at the edge of the zone, up to 8000 px/s well past it.
      const speed = Math.sign(v) * Math.min(8000, 150 + Math.abs(v) * 40);
      box.scrollTop += speed * Math.min(0.05, (now - last) / 1000);
      this.dropAt(this.dragY);
    }
    this.scrollFrame = requestAnimationFrame((t) => this.edgeScroll(t, now));
  }

  private dropAt(clientY: number): void {
    const d = this.drag;
    if (!d) return;
    const drop = this.dropTarget(clientY);
    if (!drop || drop.ref === d.id) return;
    const l = this.store.layerById(d.id);
    const ref = this.store.layerById(drop.ref);
    if (!l || !ref || this.store.isWithin(ref.id, l.id)) return;
    // Already there: nothing to do, and no history step for it.
    const rows = panelRows(this.store.doc).map((r) => r.layer.id);
    const at = rows.indexOf(l.id), refAt = rows.indexOf(ref.id);
    if (drop.where === 'above' && at === refAt - 1 && (l.parent ?? null) === (ref.parent ?? null)) return;
    if (drop.where === 'below' && at === refAt + 1 && (l.parent ?? null) === (ref.parent ?? null)) return;
    if (drop.where === 'into' && (l.parent ?? null) === ref.id && at === refAt + 1) return;

    if (!d.pushed) {
      this.history.push();
      d.pushed = true;
    }
    // Mid-drag: rendered fast, and exactly once the drag ends.
    // A dragged row that is part of the selection carries the whole set.
    const moved = this.store.isSelected(d.id)
      ? this.store.moveSelectionRelative(drop.ref, drop.where)
      : this.store.placeRelative(d.id, drop.ref, drop.where);
    if (moved) this.onChange(true);
  }

  /**
   * Where a drop at `clientY` puts the dragged layer: above or below the row
   * under the pointer, in that row's group; into a group when dropped on the
   * middle of a group's row, or on the lower half of an open one (its
   * contents follow it there).
   */
  private dropTarget(clientY: number): { ref: number; where: 'above' | 'below' | 'into' } | null {
    const rows = Array.from(this.list.querySelectorAll<HTMLElement>('.layer'));
    if (!rows.length) return null;
    // Rows scrolled out of the list's view do not take the drop.
    const view = this.scroller().getBoundingClientRect();
    const y = Math.max(view.top, Math.min(view.bottom - 1, clientY));
    let row = rows[rows.length - 1]!;
    for (const r of rows) {
      if (y < r.getBoundingClientRect().bottom) { row = r; break; }
    }
    const ref = this.store.layerById(Number(row.dataset['layerId']));
    if (!ref) return null;
    const b = row.getBoundingClientRect();
    const f = (y - b.top) / Math.max(1, b.height);
    if (ref.kind === 'group') {
      if (f > 0.3 && f < 0.7) return { ref: ref.id, where: 'into' };
      if (f >= 0.7 && !ref.collapsed) return { ref: ref.id, where: 'into' };
    }
    return { ref: ref.id, where: f < 0.5 ? 'above' : 'below' };
  }

  private endDrag(): void {
    const d = this.drag;
    this.drag = null;
    if (this.scrollFrame) cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = 0;
    this.list.classList.remove('reordering');
    if (!d) return;
    if (d.moved) {
      this.render();
      this.onChange();
    } else {
      if (d.mods.toggle) this.store.toggleSelected(d.id);
      else if (d.mods.range) this.store.selectRange(d.id);
      else this.store.select(d.id);
      if (this.store.activeLayer()?.kind === 'adjustment') this.actions.showProps();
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
    if (l.kind === 'group') {
      this.propsRoot.appendChild(sign(l.name));
      this.propsRoot.appendChild(hint('A group has no pixels of its own: filters work on the layers inside it. Its blend mode, opacity, layer style and mask apply to the whole group.'));
    }
    if (l.kind === 'adjustment') this.propsRoot.appendChild(this.adjustmentControls(l));
    this.propsRoot.appendChild(sign(`Mask of ${l.name}`));
    this.propsRoot.appendChild(this.maskControls(l));
  }

  /**
   * Mask lifecycle. Adding one is the non-destructive way to blend a collage:
   * erase on the mask and the pixels underneath are still there to paint back.
   */
  private maskControls(l: Layer): HTMLElement {
    const blocked = this.store.targetLockReason(l, 'mask');
    if (blocked) return hint(blocked);
    const wrap = el('div', 'field');

    const act = (fn: () => void) => () => {
      this.history.push();
      fn();
      this.onChange();
    };

    if (!maskRef(l)) {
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
        ...(l.kind === 'adjustment' || l.kind === 'group' ? [] : [button('Apply', act(() => {
          this.store.applyMask(l);
          this.setTarget('pixels');
        }), 'chip', 'Bake the mask into the pixels and drop it')]),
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
    // The commands own the rules; the panel only shows what they say.
    const apply = (key: string, id: string, label: string): void => {
      const state = this.actions.commandState(id);
      this.buttons[key]!.disabled = state !== true;
      this.buttons[key]!.title = typeof state === 'string' ? state : label;
    };
    apply('duplicate', 'layer.duplicate', 'Duplicate layer');
    apply('remove', 'layer.delete', 'Delete layer');
    apply('up', 'layer.arrange.bringForward', 'Move up');
    apply('down', 'layer.arrange.sendBackward', 'Move down');
    apply('merge', 'layer.mergeDown', this.store.activeLayer()?.kind === 'adjustment' ? 'Merge down: apply this adjustment to the layer below' : 'Merge down');
    const active = this.store.activeLayer();
    // A group can carry a mask (document-sized), so the button stays available.
    this.buttons['mask']!.disabled = !active || Boolean(this.store.targetLockReason(active, 'mask'));
  }

  /**
   * Roving navigation on the listbox: arrows move the active row, Shift+arrow
   * extends from the anchor, Ctrl+Space toggles, Home/End jump, Page keys page.
   */
  private listKey(ev: KeyboardEvent): void {
    const rows = panelRows(this.store.doc).map((r) => r.layer.id);
    if (!rows.length) return;
    const active = this.store.doc.activeId;
    const i = active === null ? -1 : rows.indexOf(active);
    const go = (to: number): void => {
      const id = rows[Math.max(0, Math.min(rows.length - 1, to))]!;
      if (ev.shiftKey) this.store.selectRange(id); else this.store.select(id);
      this.rows.get(id)?.el.focus();
      this.onChange();
    };
    // Rows run top to bottom as shown: up is the previous row.
    const step: Record<string, number> = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10 };
    if (ev.key in step) { ev.preventDefault(); ev.stopPropagation(); go((i < 0 ? 0 : i) + step[ev.key]!); return; }
    if (ev.key === 'Home') { ev.preventDefault(); go(0); return; }
    if (ev.key === 'End') { ev.preventDefault(); go(rows.length - 1); return; }
    if (ev.key === ' ' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); if (active !== null) { this.store.toggleSelected(active); this.onChange(); } }
  }

  private adjustmentControls(l: Layer): HTMLElement {
    const wrap = el('fieldset', 'stack');
    const a = l.adjustment, f = a && getFilter(a.filterId);
    if (!a || !f) return wrap;
    wrap.append(sign(f.label), hint('Non-destructive adjustment of the layers below. Paint its mask to limit the effect.'));
    wrap.disabled = isLocked(this.store.doc, l, 'all') || isLocked(this.store.doc, l, 'pixels');
    for (const p of f.params) {
      let pushed = false;
      const update = (v: number | string | boolean, live = false) => {
        if (isLocked(this.store.doc, l, 'all') || isLocked(this.store.doc, l, 'pixels')) return;
        if (l.adjustment?.values[p.key] === v) return;
        if (!pushed) { this.history.push(); pushed = true; }
        this.store.setAdjustment(l, { ...l.adjustment!.values, [p.key]: v }, !live);
        // While a slider moves, one quick frame per display frame; the full
        // render, every pass encoded, comes on release.
        this.onChange(live);
      };
      const commit = () => { pushed = false; this.store.emit(); this.onChange(); };
      const v = a.values[p.key] ?? p.default;
      if (p.kind === 'range') wrap.appendChild(slider({ label: p.label, min: p.min, max: p.max, step: p.step, unit: p.unit, value: Number(v), onInput: n => update(n, true), onCommit: commit }));
      else if (p.kind === 'toggle') wrap.appendChild(checkbox(p.label, Boolean(v), n => update(n)));
      else if (p.kind === 'choice') wrap.appendChild(selectField(p.label, p.options, String(v), n => update(n)));
      else {
        const field = colorField(p.label, String(v), n => update(n, true));
        field.querySelector('input')!.addEventListener('change', commit);
        wrap.appendChild(field);
      }
    }
    return wrap;
  }
}
