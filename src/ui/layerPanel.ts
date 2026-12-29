import { boundsOf, layerToDoc, placementOf, rotationOf, scaleXOf, scaleYOf } from '../core/transform';
import { rasterRef, maskRef } from '../core/tiles/layer';
import type { TiledSurface } from '../core/tiles/surface';
import { flag } from '../core/flags';
import { wasmTier, wasmTierEnabled } from '../core/tiles/wasmTier';
import { inIdle } from '../core/idle';
import { ctx2d, newCanvas } from '../core/canvas';
import { tracer } from '../core/trace';
import type { History } from '../core/history';
import type { Store, StoreChangeReason } from '../core/store';
import { BLEND_LABELS, BLEND_MODES, LAYER_COLORS, type BlendMode, type EditTarget, type Layer, type LayerColor } from '../core/types';
import { getFilter } from '../filters/registry';
import { adjustmentFilters } from '../core/adjustments';
import { clipBaseOf, isLocked, panelRows, type LockKind } from '../core/layerTree';
import { EFFECT_KINDS, EFFECT_LABELS, itemLabel, patchItem, styleIsActive, styleItems } from '../effects/style';
import type { StyleFocus } from './layerStyleDialog';
import { button, checkbox, colorField, el, hint, iconButton, scrubField, sign, slider, selectField } from './controls';
import { closePopups, openPopup, popMenu, popupAnchor, type PopItem } from './popMenu';
import { curveField } from './curveField';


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
  add: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M12 8v8M8 12h8"/>',
  remove: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  fx: '<text x="12" y="16.5" text-anchor="middle" fill="currentColor" stroke="none" font-size="10" font-family="Segoe UI, sans-serif">fx</text>',
  mask: '<rect x="4" y="4" width="16" height="16" rx="2"/><circle cx="12" cy="12" r="4.5"/>',
  adjust: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>',
  folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z"/>',
  shading: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M20 6v12a2 2 0 0 1-2 2H6z" fill="currentColor" stroke="none"/>',
};

/** The lock row, in Photoshop's order: transparent pixels, image pixels, position, all. */
const LOCKS: { kind: LockKind; field: 'lockTransparency' | 'lockPixels' | 'lockPosition' | 'lockAll'; title: string; icon: string }[] = [
  { kind: 'transparency', field: 'lockTransparency', title: 'Lock transparent pixels', icon: '<rect x="4" y="4" width="16" height="16" stroke-dasharray="2.2 2"/>' },
  { kind: 'pixels', field: 'lockPixels', title: 'Lock image pixels', icon: '<path d="M18 4l2 2-9 9-4 1 1-4 9-9z"/><path d="M4 20h4"/>' },
  { kind: 'position', field: 'lockPosition', title: 'Lock position', icon: '<path d="M12 3v18M3 12h18M12 3l-2.5 2.5M12 3l2.5 2.5M12 21l-2.5-2.5M12 21l2.5-2.5M3 12l2.5-2.5M3 12l2.5 2.5M21 12l-2.5-2.5M21 12l2.5 2.5"/>' },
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

/**
 * What a row says beside its name, as Photoshop's panel puts it there: nothing
 * for a layer that draws plain at full opacity, else its blend mode and what is
 * left of it. A pass-through group has no blend of its own — its children blend
 * with what is below it as if it were not there — so only the opacity is worth
 * saying, and a group that is off pass-through says its mode like any layer.
 */
function rowBadge(l: Layer): string {
  const bits: string[] = [];
  if ((l.kind !== 'group' || l.passThrough === false) && l.blend !== 'source-over') bits.push(BLEND_LABELS[l.blend]);
  if (l.opacity < 1) bits.push(`${Math.round(l.opacity * 100)}%`);
  return bits.join(' · ');
}

const LOCK_GLYPH = '<rect x="6" y="11" width="12" height="9" rx="1.5"/><path d="M9 11V8a3 3 0 0 1 6 0v3"/>';const CARET_OPEN = '<path d="M7 10l5 5 5-5"/>';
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
  /** Switch to the Pages tab in the sidebar. */
  showPages?(): void;
  /** Run a registered command by id. */
  runCommand(id: string): void;
  /** Why a command cannot run here, or true: the panel reads the command, not a copy of its rule. */
  commandState(id: string): boolean | string;
  /** Say something in the status bar, as a menu item does when it refuses. */
  status(text: string): void;
  /** Select › Subject and Select › Select and Mask, the same two the menus run. */
  selectSubject?(): Promise<void>;
  selectAndMask?(): void;
  /** Enter inline editing on a live text layer. */
  editTextLayer?(layer: Layer): void;
  /** Make another page of the notebook the active one, and select `layerId` on it. */
  selectPage?(index: number, layerId?: number): void;
}

function svgBox(inner: string): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

/** From one row of the list to the next: 28 px of `.layer` and the 1 px gap of `.layer-list`. */
const ROW_H = 29;
/** One line of an unfolded effects list (`.fx-row`). */
const FX_ROW_H = 19;
/** What a layer's row takes, with its effects list when that is unfolded. */
function rowHeight(l: Layer): number {
  const n = l.fxCollapsed || !l.styles ? 0 : styleItems(l.styles).length;
  return n ? ROW_H + 1 + (n + 1) * FX_ROW_H : ROW_H;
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
  private rowAsked = 0;
  /** Pointer height during a reorder drag, for the edge auto-scroll. */
  private dragY = 0;
  private scrollFrame = 0;
  private renderedLayers: Layer[] | null = null;
  private renderedLayerCount = -1;
  private rowState = new Map<number, { layer: Layer; depth: number; clipped: boolean; locked: boolean; parent: number | null; clip: boolean; collapsed: boolean; lockAll: boolean; fxCollapsed: boolean }>();
  private revealFrame = 0;
  private revealTimer: number | null = null;
  private pendingRender: { reason?: 'selection' } | null = null;
  private renderQueued = 0;
  /** Page headers and the rows of pages other than the active one, keyed 'h:<page>' / 'p:<page>:<id>'. */
  private pageRows = new Map<string, { el: HTMLElement; sig: string }>();

  constructor(
    private store: Store,
    private history: History,
    /** `fast` while a control is still being dragged; a full render follows on release. */
    private onChange: (fast?: boolean) => void,
    private getTarget: () => EditTarget,
    private setTarget: (t: EditTarget) => void,
    private actions: LayerActions,
  ) {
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
    this.propsRoot = el('div', 'pprops');

    // One subscription replaces a render call in every handler.
    this.store.subscribe((reason, changedIds) => this.queueRender(reason, changedIds), { ui: true });
    // Part 11.4: re-render visible window when scrolling a virtualized (200+ layer) list.
    let scrollRaf = 0;
    this.list.addEventListener('scroll', () => {
      if (!flag('changedLayers') || this.store.layers.length <= 200 || scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; this.render(); });
    }, { passive: true });
  }

  /**
   * The bar along the foot of the panel, in Photoshop's order and with its set:
   * link, layer style, layer mask, fill or adjustment, group | new layer,
   * delete. Duplicate, merge and the arrangements sit in the row's own menu
   * here, as they do in Photoshop's New Layer button menus.
   */
  private buildFoot(): HTMLElement {
    const foot = el('div', 'layer-foot');

    this.buttons['link'] = iconButton('ly-link', 'Link layers', ICONS.link, () => {});
    this.buttons['link'].disabled = true;

    const fx = iconButton('ly-fx', 'Add a layer style', ICONS.fx, () => this.menuFrom(fx, () => this.fxItems()));
    this.buttons['fx'] = fx;

    this.buttons['mask'] = iconButton('ly-mask', 'Add layer mask', ICONS.mask, () => this.maskAction());

    const adjust = iconButton('ly-adjust', 'Create new fill or adjustment layer', ICONS.adjust, () => this.menuFrom(adjust, () => this.adjustItems()));
    this.buttons['adjust'] = adjust;

    this.buttons['folder'] = iconButton('ly-group', 'Create a new group', ICONS.folder, () => this.actions.runCommand('layer.newGroup'));

    this.buttons['shading'] = iconButton('ly-shading', 'Create a shading layer, clipped to the selected layer or group', ICONS.shading, () => this.actions.runCommand('layer.new.shading'));

    this.buttons['add'] = iconButton('ly-add', 'Create a new layer', ICONS.add, () => this.actions.runCommand('layer.new.layer'));

    // Through the command, so a layer that cannot be deleted says why instead
    // of leaving the empty undo step a refused edit would record.
    this.buttons['remove'] = iconButton('ly-del', 'Delete layer', ICONS.remove, () => this.actions.runCommand('layer.delete'));

    foot.append(
      this.buttons['link'],
      fx,
      this.buttons['mask'],
      adjust,
      this.buttons['folder'],
      // Photoshop puts the two that make and unmake a layer at the far end,
      // away from the five that change what a layer is made of.
      el('span', 'foot-gap'),
      this.buttons['shading'],
      this.buttons['add'],
      this.buttons['remove'],
    );
    return foot;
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

  /**
   * The menu on a row: Photoshop's Layers menu in miniature, and where the
   * duplicate, merge and arrangements live now that the foot bar carries
   * Photoshop's seven buttons. Every entry is a command, so an entry that
   * cannot run here is greyed and says why rather than doing nothing — and the
   * panel does not hold a second copy of the rule.
   */
  private rowItems(l: Layer): PopItem[] {
    const items: PopItem[] = [];
    const add = (id: string, label: string, separatorBefore = false): void => {
      const why = this.actions.commandState(id);
      items.push({
        label,
        separatorBefore,
        disabled: why !== true,
        title: typeof why === 'string' ? why : undefined,
        run: () => this.actions.runCommand(id),
      });
    };
    add('layer.layerStyle.blendingOptions', 'Blending Options…');
    add('layer.layerStyle.copy', 'Copy Layer Style');
    add('layer.layerStyle.paste', 'Paste Layer Style');
    add('layer.layerStyle.clear', 'Clear Layer Style');
    add('layer.layerStyle.rasterize', 'Rasterize Layer Style');
    if (l.text) add('layer.rasterizeType', 'Rasterize Type');
    add('layer.clippingMask', l.clip ? 'Release Clipping Mask' : 'Create Clipping Mask', true);
    add('layer.group', 'Group Layers');
    add('layer.ungroup', 'Ungroup Layers');
    add('layer.arrange.bringToFront', 'Bring to Front', true);
    add('layer.arrange.bringForward', 'Bring Forward');
    add('layer.arrange.sendBackward', 'Send Backward');
    add('layer.arrange.sendToBack', 'Send to Back');
    // One shortcut, two commands: a set or a group merges as one, as the menu says.
    add('layer.mergeDown', this.store.layerTargets().length > 1 || l.kind === 'group' ? 'Merge Layers' : 'Merge Down', true);
    add('layer.mergeLayers', 'Merge Layers');
    add('layer.duplicate', 'Duplicate Layer', true);
    add('layer.delete', 'Delete Layer');
    // Photoshop's colour labels, for every highlighted row at once.
    const setColor = (c: LayerColor | undefined, label: string): void => {
      const targets = this.store.layerTargets();
      if (!targets.length || targets.every((t) => t.color === c)) return;
      this.history.push(label);
      for (const t of targets) { if (c) t.color = c; else delete t.color; }
      this.store.emit();
      this.onChange();
    };
    items.push({ label: 'No Color', swatch: '', separatorBefore: true, run: () => setColor(undefined, 'Layer Color') });
    for (const c of LAYER_COLORS) items.push({ label: c.label, swatch: c.css, run: () => setColor(c.value, 'Layer Color') });
    return items;
  }

  /** Add a mask if there is none, then show the mask controls. */
  private maskAction(): void {
    const l = this.store.activeLayer();
    if (!l) return;
    if (!maskRef(l)) {
      this.history.push('Add Mask');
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
  /** Files being opened whose picture is not up yet: thumbnails of unread tiles wait for it. */
  private holds = 0;
  private afterOpening: (() => void)[] = [];
  /** Single time-sliced idle queue for all thumbnail renders so requestIdleCallback never exceeds ~8 ms. */
  private thumbQueue: (() => void)[] = [];
  private thumbIdleCancel: (() => void) | null = null;
  private enqueueThumb(fn: () => void): void {
    this.thumbQueue.push(fn);
    if (this.thumbIdleCancel) return;
    const drain = (deadline?: IdleDeadline): void => {
      this.thumbIdleCancel = null;
      const start = performance.now();
      let ran = 0;
      while (this.thumbQueue.length) {
        if (ran > 0 && (performance.now() - start >= 6 || (deadline && deadline.timeRemaining() <= 2))) break;
        const job = this.thumbQueue.shift()!;
        job();
        ran++;
      }
      if (this.thumbQueue.length) this.thumbIdleCancel = inIdle(drain);
    };
    this.thumbIdleCancel = inIdle(drain);
  }
  /** Hold those thumbnails back; the answer lets go of them, once. */
  holdThumbnails(): () => void {
    this.holds++; let held = true;
    const flushHeld = (): void => {
      if (this.holds) return;
      while (this.afterOpening.length) this.enqueueThumb(this.afterOpening.shift()!);
    };
    return () => { if (!held) return; held = false; if (!--this.holds && this.afterOpening.length) flushHeld(); };
  }
  private blank = '';
  private blankThumb(): string {
    if (!this.blank) { const c = newCanvas(34, 26), x = ctx2d(c); x.fillStyle = '#0c0e11'; x.fillRect(0, 0, 34, 26); this.blank = c.toDataURL(); }
    return this.blank;
  }
  private assignThumbnail(image: HTMLImageElement, slot: string, canvas: HTMLCanvasElement, surface: TiledSurface | undefined, make: () => string): void {
    const revision = this.store.canvasRevision(canvas);
    // No reduced copy to show: drawing asks for the tiles, and it is drawn again
    // once they are here. A pause between tries, as they may leave again at once.
    let plain = false, tries = 0;
    const later = (): void => {
      if (tries++ < 20) void surface?.ready().then(() => { setTimeout(settle, tries > 1 ? 250 : 0); }).catch(() => {});
    };
    const settle = (): void => {
      if (!image.isConnected || this.store.canvasRevision(canvas) !== revision) return;
      const done = this.thumbs.get(canvas);
      if (done?.v === revision) { image.src = done.url; this.shown.set(slot, done.url); return; }
      const cold = surface !== undefined && coldTiles(surface);
      // The picture comes first: a thumbnail of tiles still in the file had
      // them decoded one by one, for this alone, ahead of the page's own.
      if (cold && this.holds) { this.afterOpening.push(settle); return; }
      // The store's reduced copy (below) needs no tile brought back for it.
      const reduced = cold && !plain && flag('tileMinis') && wasmTierEnabled();
      if (!reduced || !image.src) { image.src = reduced ? this.blankThumb() : make(); if (!reduced) this.shown.set(slot, image.src); }
      // Tiles read from a file start cold and draw as nothing. Their revision does not
      // move when they load, so the row is kept as it is: redraw it here once they arrive.
      if (surface && cold) {
        if (reduced) {
          void wasmTier().then(t => t.surfaceMiniCanvas(surface, 2)).then(mini => {
            if (!image.isConnected || this.store.canvasRevision(canvas) !== revision) return;
            if (!mini) { plain = true; settle(); return; }
            const c = newCanvas(34, 26), x = ctx2d(c);
            x.fillStyle = '#0c0e11'; x.fillRect(0, 0, 34, 26);
            const r = Math.min(34 / mini.width, 26 / mini.height), w = mini.width * r, h = mini.height * r;
            x.drawImage(mini, (34 - w) / 2, (26 - h) / 2, w, h);
            const url = c.toDataURL();
            image.src = url; this.shown.set(slot, url);
            this.thumbs.set(canvas, { v: revision, url });
          }).catch(() => { plain = true; settle(); });
        } else {
          later();
        }
      }
    };
    if (!flag('idleSettle')) { settle(); return; }
    const hit = this.thumbs.get(canvas)?.url ?? this.shown.get(slot); if (hit) image.src = hit;
    this.enqueueThumb(settle);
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
    else if (l.solidFill) { x.fillStyle = l.solidFill; x.fillRect(0, 0, 34, 26); }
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
      objectId(l), depth, clipped, l.kind, Boolean(l.text), active, selected, active ? this.getTarget() : '',
      this.drag?.id === l.id && this.drag.moved, l.visible, l.collapsed === true, l.name,
      l.passThrough !== false, l.blend, l.opacity, l.scaleX, l.scaleY, l.rotation, hasActiveStyle(l), l.styles ? objectId(l.styles) : 0, l.fxCollapsed, thumb, mask, l.maskEnabled,
      l.lockAll === true, l.lockPixels === true, l.lockPosition === true, l.lockTransparency === true,
      locked, this.labelOf(l) ?? '',
    ].join('|');
  }

  /**
   * A render of its own, one task later, while an undo or redo is landing.
   *
   * Undo emits twice (the store's and the history's) and the panel's 71 rows
   * were rebuilt inside the same task as the snapshot restore and the engine
   * frame, which is where 30 ms of the 120-130 ms went. DOM work cannot leave
   * the main thread, but it can leave that task: the undo and its frame land
   * first, and the panel follows once, off the critical path. Every other
   * emit renders at once, as it always did.
   */
  private queueRender(reason?: StoreChangeReason, changedIds?: readonly number[]): void {
    if (flag('oneRepaint')) {
      // Store.emit() already coalesces UI listeners into one animation frame after the canvas.
      this.pendingRender = null;
      if (this.renderQueued) { clearTimeout(this.renderQueued); this.renderQueued = 0; }
      this.render(reason, changedIds);
      return;
    }
    if (!this.store.applyingHistory) {
      this.pendingRender = null;
      if (this.renderQueued) { clearTimeout(this.renderQueued); this.renderQueued = 0; }
      this.render(reason, changedIds);
      return;
    }
    if (reason === 'selection') this.pendingRender ??= { reason };
    else this.pendingRender = {};
    if (this.renderQueued) return;
    this.renderQueued = window.setTimeout(() => {
      this.renderQueued = 0;
      const pending = this.pendingRender;
      this.pendingRender = null;
      if (pending) this.render(pending.reason);
    }, 0);
  }

  render(reason?: StoreChangeReason, changedIds?: readonly number[]): void {
    if (reason === 'selection' && this.renderedLayers === this.store.doc.layers) {
      this.renderSelection();
      return;
    }
    const doc = this.store.doc;
    // Trap #5: O(changedIds) fast path for single-layer / small non-structural edits
    // (e.g. brush commit, opacity/visibility/blend/name change) so we never scan all
    // 10,000 layers or rebuild panelRows() when only a few rows changed in place.
    if (
      changedIds && changedIds.length > 0 && changedIds.length <= 32 &&
      this.renderedLayers === doc.layers &&
      this.renderedLayerCount === doc.layers.length &&
      this.store.pages.length === 1 &&
      doc.layers.length > 0
    ) {
      let structuralChange = false;
      for (let i = 0; i < changedIds.length; i++) {
        const id = changedIds[i]!;
        const l = this.store.layerById(id);
        if (!l) { structuralChange = true; break; }
        const st = this.rowState.get(id);
        if (st) {
          if (
            st.layer !== l ||
            st.parent !== (l.parent ?? null) ||
            st.clip !== Boolean(l.clip) ||
            st.collapsed !== Boolean(l.collapsed) ||
            st.lockAll !== Boolean(l.lockAll) ||
            st.fxCollapsed !== Boolean(l.fxCollapsed)
          ) {
            structuralChange = true;
            break;
          }
        } else {
          // Off-screen edit might have toggled collapsed/parent/clip/lockAll.
          structuralChange = true;
          break;
        }
      }
      if (!structuralChange) {
        const end = tracer.begin('layerPanel.incremental', 'ui', { layers: doc.layers.length, changed: changedIds.length });
        let updated = 0;
        for (let i = 0; i < changedIds.length; i++) {
          const id = changedIds[i]!;
          const row = this.rows.get(id);
          const st = this.rowState.get(id);
          if (!row || !st) continue;
          const isSel = this.store.isSelected(id);
          const sig = this.rowSignature(st.layer, st.depth, st.clipped, isSel, st.locked);
          if (row.sig === sig) continue;
          const fresh = this.buildRow(st.layer, st.depth, isSel);
          row.el.replaceWith(fresh);
          this.rows.set(id, { el: fresh, sig });
          updated++;
        }
        this.revealActive(doc.activeId);
        this.renderTop();
        this.renderProps();
        this.syncButtons();
        end({ rowsUpdated: updated });
        return;
      }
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
    // One panel for the whole notebook: with more than one page, each page's
    // layers follow a header of its own. The active page's rows are the full,
    // editable ones below; the others are short rows that bring their page
    // (and that layer) forward when pressed.
    const pages = this.store.pages, activePage = this.store.activePageIndex, multi = pages.length > 1;
    const usedExtra = new Set<string>();
    const placeExtra = (key: string, sig: string, build: () => HTMLElement): void => {
      usedExtra.add(key);
      let row = this.pageRows.get(key);
      if (!row || row.sig !== sig) {
        const fresh = build();
        if (row) { if (row.el === cursor) cursor = cursor.nextSibling; row.el.remove(); }
        row = { el: fresh, sig };
        this.pageRows.set(key, row);
      }
      if (row.el === cursor) cursor = cursor.nextSibling;
      else this.list.insertBefore(row.el, cursor);
    };
    const header = (index: number): void => {
      const count = pages[index]!.layers.length, isActive = index === activePage;
      placeExtra(`h:${index}`, `${isActive}|${count}`, () => {
        const h = el('div', isActive ? 'page-header active' : 'page-header');
        h.append(el('span', 'page-header-name', `Page ${index + 1}`), el('span', 'page-header-count', `${count}`));
        h.title = isActive ? 'The page you are working on' : `Go to page ${index + 1}`;
        h.addEventListener('pointerdown', (ev) => { if (ev.button !== 0) return; ev.preventDefault(); if (index !== this.store.activePageIndex) this.actions.selectPage?.(index); });
        return h;
      });
    };
    const otherPage = (index: number): void => {
      header(index);
      const pageDoc = pages[index]!;
      for (const r of panelRows(pageDoc)) {
        const l = r.layer;
        const sig = [objectId(l), r.depth, l.name, l.visible, l.kind, Boolean(l.text), l.lockAll === true, rasterRef(l) ? `${objectId(rasterRef(l))}@${this.store.canvasRevision(rasterRef(l))}` : ''].join('|');
        placeExtra(`p:${index}:${l.id}`, sig, () => {
          const row = el('div', 'layer page-proxy');
          row.style.paddingLeft = `${8 + r.depth * 14}px`;
          row.append(el('span', 'page-proxy-eye', l.visible ? '●' : '○'));
          if (l.text) row.append(el('span', 'thumb text-thumb', 'T'));
          else if (l.kind !== 'group') {
            const img = el('img', 'thumb');
            img.draggable = false;
            this.assignThumbnail(img, `p${index}:${l.id}`, rasterRef(l), l.surface, () => this.thumbnail(l));
            img.alt = '';
            row.append(img);
          }
          row.append(el('span', 'name', l.name));
          if (l.lockAll) row.append(el('span', 'page-proxy-lock', '🔒'));
          row.title = `On page ${index + 1}: select to work on it`;
          row.addEventListener('pointerdown', (ev) => { if (ev.button !== 0) return; ev.preventDefault(); this.actions.selectPage?.(index, l.id); });
          return row;
        });
      }
    };
    const makeOverflowNote = (text: string): HTMLElement => {
      const note = el('div', 'page-header', text);
      if (this.actions.showPages) {
        note.style.cursor = 'pointer';
        note.title = 'Open Pages tab';
        note.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.preventDefault();
          this.actions.showPages?.();
        });
      }
      return note;
    };
    const windowStart = pages.length > 20 ? Math.max(0, activePage - 2) : 0;
    const windowEnd = pages.length > 20 ? Math.min(pages.length - 1, activePage + 2) : pages.length - 1;
    if (windowStart > 0) {
      placeExtra('more-before', String(windowStart), () =>
        makeOverflowNote(`… ${windowStart} earlier page${windowStart === 1 ? '' : 's'} (use Pages tab)`),
      );
    }
    if (multi) for (let i = windowStart; i < activePage; i++) otherPage(i);
    if (multi) header(activePage);
    // Part 11.4 changedLayers: always virtualize rows when the active page has >200 layers.
    // Never disable virtualization just because a styled layer has its effects unfolded, or
    // mounting 10,000 DOM rows synchronously inside rAF causes a 2-4 s main-thread freeze.
    const virtualize = flag('changedLayers') && !multi && rows.length > 200;
    this.windowed = virtualize ? rows.map((r) => r.layer.id) : null;
    if (virtualize) {
      const idxMap = new Map<number, number>();
      for (let i = 0; i < rows.length; i++) idxMap.set(rows[i]!.layer.id, i);
      this.windowedIndex = idxMap;
    } else {
      this.windowedIndex = null;
    }
    const viewH = this.list.clientHeight || 600;
    // Where each row starts, and in the last place where the list ends: rows with
    // their effects unfolded are several times as tall as the others.
    const tops = virtualize ? new Float64Array(rows.length + 1) : null;
    if (tops) for (let i = 0; i < rows.length; i++) tops[i + 1] = tops[i]! + rowHeight(rows[i]!.layer);
    this.windowedTops = tops;
    /** The row at `y`: the last one that starts at or above it. */
    const rowAt = (y: number): number => {
      let lo = 0, hi = rows.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (tops![mid]! <= y) lo = mid; else hi = mid - 1; }
      return lo;
    };
    const vStart = virtualize ? Math.max(0, rowAt(this.list.scrollTop) - 15) : 0;
    const vEnd = virtualize ? Math.min(rows.length, rowAt(this.list.scrollTop + viewH) + 16) : rows.length;
    if (virtualize && vStart > 0) {
      const h = tops![vStart]! - 1;
      placeExtra('virt-top', String(h), () => { const d = el('div'); d.style.height = `${h}px`; d.style.flexShrink = '0'; return d; });
    }
    for (let idx = vStart; idx < vEnd; idx++) {
      const r = rows[idx]!;
      const l = r.layer;
      const rowInfo = { layer: l, depth: r.depth, clipped: clipped.has(l.id), locked: allLocked(l), parent: l.parent ?? null, clip: Boolean(l.clip), collapsed: Boolean(l.collapsed), lockAll: Boolean(l.lockAll), fxCollapsed: Boolean(l.fxCollapsed) };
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
    if (virtualize && vEnd < rows.length) {
      const h = tops![rows.length]! - tops![vEnd]! - 1;
      placeExtra('virt-bot', String(h), () => { const d = el('div'); d.style.height = `${h}px`; d.style.flexShrink = '0'; return d; });
    }
    if (multi) for (let i = activePage + 1; i <= windowEnd; i++) otherPage(i);
    if (windowEnd < pages.length - 1) {
      const rest = pages.length - 1 - windowEnd;
      placeExtra('more-after', String(rest), () =>
        makeOverflowNote(`… ${rest} later page${rest === 1 ? '' : 's'} (use Pages tab)`),
      );
    }
    for (const [key, row] of this.pageRows) {
      if (!usedExtra.has(key)) { row.el.remove(); this.pageRows.delete(key); }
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
    this.renderedLayerCount = doc.layers.length;
    end({ rowsRebuilt: rebuilt, treeMs, signatureMs, rowsMs, scrollMs, controlsMs });
  }

  private renderSelection(): void {
    const end = tracer.begin('layerPanel.selection', 'ui', { layers: this.store.layers.length });
    // 8.4: Inspect only the ~30 rows currently in the DOM instead of iterating
    // over every selected layer ID (3,553+ layers took 16 ms).
    let updated = 0;
    for (const [id, row] of this.rows) {
      const state = this.rowState.get(id);
      if (!state) continue;
      const isSel = this.store.isSelected(id);
      const sig = this.rowSignature(state.layer, state.depth, state.clipped, isSel, state.locked);
      if (row.sig === sig) continue;
      const fresh = this.buildRow(state.layer, state.depth, isSel);
      row.el.replaceWith(fresh);
      this.rows.set(id, { el: fresh, sig });
      updated++;
    }
    this.revealActive(this.store.doc.activeId);
    this.renderTop();
    this.renderProps();
    this.syncButtons();
    end({ rowsUpdated: updated });
  }

  /** The ids of every row, in order, while only the rows near the view are in the list. */
  private windowed: number[] | null = null;
  private windowedIndex: Map<number, number> | null = null;
  /** Where each row of that list starts, in pixels; one more for its end. */
  private windowedTops: Float64Array | null = null;

  private revealActive(active: number | null): void {
    if (active === this.revealed && this.rowAsked === this.store.rowAsked || this.drag) return;
    this.revealed = active; this.rowAsked = this.store.rowAsked;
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
        const row = this.rows.get(active);
        if (row) { row.el.scrollIntoView({ block: 'nearest' }); return; }
        // Outside the window of rows that exist: scroll to where it will be in O(1).
        const at = this.windowedIndex?.get(active) ?? this.windowed?.indexOf(active) ?? -1;
        if (at >= 0) this.list.scrollTop = Math.max(0, (this.windowedTops?.[at] ?? at * ROW_H) - this.list.clientHeight / 2);
      }, 0);
    });
  }


  /**
   * One number of the panel, as Photoshop's scrubby caption and box.
   *
   * The caption sweeps the value, the box takes a typed one, and `slider` adds
   * the little arrow that drops a slider under it, which is how Photoshop's
   * Layers panel offers opacity and fill.
   *
   * While the value moves, `apply` writes the model and the frame is drawn
   * fast, with no store event: emitting would rebuild the panel under the
   * pointer and the gesture would end at its first step. The gesture lands with
   * one history step, taken from `revert` — the value the field was rendered
   * with — so the step records the state before the drag, not after it.
   */
  private numberField(o: {
    label: string;
    min: number;
    max: number;
    unit?: string;
    /** The value to show now. */
    value: number;
    /** Writes the value to the model, live. */
    apply: (v: number) => void;
    /** Puts the value the gesture started from back, for the history step. */
    revert: () => void;
    /** The undo step's name. */
    history: string;
    /** The field is not an edit here: show it greyed. */
    disabled?: boolean;
    /** Why it is greyed, for its tooltip. */
    reason?: string;
    /** True when the value is already what the set holds: nothing to record. */
    unchanged?: (v: number) => boolean;
    slider?: boolean;
  }): HTMLElement {
    const before = Math.round(o.value);
    const live = (v: number): void => { o.apply(v); this.onChange(true); };
    const land = (v: number): void => {
      if (o.unchanged ? o.unchanged(v) : v === before) { this.onChange(); return; }
      o.revert();
      this.history.push(o.history);
      o.apply(v);
      this.store.emit();
      this.onChange();
    };
    const field = scrubField({ label: o.label, min: o.min, max: o.max, unit: o.unit, value: o.value, onInput: live, onCommit: land });
    if (o.disabled) {
      // Nothing to edit here: the box is shut and the caption cannot be grabbed.
      field.querySelector('input')!.disabled = true;
      field.classList.add('off');
      if (o.reason) field.title = o.reason;
    } else if (o.slider) {
      field.appendChild(this.sliderTrigger(o.label, o.min, o.max, before, live, land));
    }
    return field;
  }

  /**
   * The arrow beside an opacity or fill field: Photoshop drops a slider under
   * the box rather than spending a row on one, and it follows the same
   * live-then-commit path as the field, so both end in one undo step.
   */
  private sliderTrigger(
    label: string,
    min: number,
    max: number,
    value: number,
    onInput: (v: number) => void,
    onCommit: (v: number) => void,
  ): HTMLElement {
    const trigger = el('button', 'scrub-drop', '▾');
    trigger.type = 'button';
    trigger.title = `Slide ${label}`;
    trigger.setAttribute('aria-label', `Slide ${label}`);
    trigger.addEventListener('click', () => {
      const pop = el('div', 'scrub-slider');
      const range = el('input');
      range.type = 'range';
      range.min = String(min);
      range.max = String(max);
      range.value = String(value);
      range.setAttribute('aria-label', label);
      range.addEventListener('input', () => onInput(Number(range.value)));
      range.addEventListener('change', () => { onCommit(Number(range.value)); closePopups(); });
      pop.appendChild(range);
      openPopup(trigger, pop, 'below');
    });
    return trigger;
  }

  /** The colour label a row shows: its own, or the nearest group's. */
  private labelOf(l: Layer): string | null {
    for (let cur: Layer | null = l, guard = 0; cur && guard < 256; guard++) {
      if (cur.color) return LAYER_COLORS.find((c) => c.value === cur!.color)?.css ?? null;
      cur = cur.parent != null ? this.store.layerById(cur.parent) : null;
    }
    return null;
  }

  private menuAnchor: HTMLElement | null = null;

  /** The last press on a layer's name, to tell a double-click from two presses. */
  private namePress = { id: -1, at: 0, x: 0, y: 0 };

  /** Rename the row of layer `id` as it is drawn now. */
  private renameRow(id: number): void {
    const l = this.store.layerById(id);
    const nameEl = this.list.querySelector<HTMLElement>(`[data-layer-id="${id}"] .layer-name`);
    if (l && nameEl) this.startRename(l, nameEl);
  }

  private startRename(l: Layer, nameEl: HTMLElement): void {
    const currentName = l.name;
    const input = el('input', 'layer-rename-input') as HTMLInputElement;
    input.type = 'text';
    input.value = currentName;
    nameEl.replaceWith(input);
    input.focus();
    input.select();

    let committed = false;
    const commit = () => {
      if (committed) return;
      committed = true;
      const newName = input.value.trim();
      if (newName && newName !== currentName) {
        this.history.push('Rename Layer');
        l.name = newName;
        this.store.emit();
      }
      this.render();
    };

    input.addEventListener('pointerdown', (e) => e.stopPropagation());
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { commit(); }
      if (e.key === 'Escape') { committed = true; this.render(); }
    });
    input.addEventListener('blur', commit);
  }

  private renderTop(): void {
    this.top.textContent = '';
    const l = this.store.activeLayer();
    if (!l) return;

    // Two rows, as the Layers panel has had them since CS6: the blend mode and
    // the opacity, then the locks and the fill.
    const row1 = el('div', 'lp-row');

    const blend = el('select', 'lp-blend');
    blend.setAttribute('aria-label', 'Blend mode');
    blend.title = 'Blend mode';
    for (const b of BLEND_MODES) {
      const o = el('option');
      o.value = b;
      o.textContent = BLEND_LABELS[b];
      blend.appendChild(o);
    }
    if (l.kind === 'group') {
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

    // One opacity for the whole highlighted set, as the highlighted rows promise.
    const opacityBefore = this.store.layerTargets().map((t) => [t, t.opacity] as const);
    const opacityField = this.numberField({
      label: 'Opacity',
      min: 0,
      max: 100,
      unit: '%',
      slider: true,
      value: l.opacity * 100,
      apply: (v) => {
        for (const cur of this.store.layerTargets()) cur.opacity = v / 100;
      },
      revert: () => {
        for (const [t, v] of opacityBefore) t.opacity = v;
      },
      unchanged: (v) => opacityBefore.every(([, val]) => val === v / 100),
      history: 'Opacity',
    });

    row1.append(blend, opacityField);
    this.top.appendChild(row1);

    const row2 = el('div', 'lp-row');

    const lockGroup = el('div', 'lp-locks');
    lockGroup.appendChild(el('span', 'lp-lock-title', 'Lock:'));
    const locks = el('div', 'lp-lock-buttons');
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
        this.history.push('Lock');
        cur[lk.field] = !cur[lk.field];
        this.store.emit();
        this.onChange();
      });
      locks.appendChild(b);
    }
    lockGroup.appendChild(locks);

    // Fill opacity: what the layer's own pixels keep of themselves, while its
    // effects stay at full strength. An adjustment layer has no pixels of its
    // own to fill, so the field is there but greyed, as Photoshop's is.
    const stylesBefore = l.styles;
    const setFill = (v: number): void => {
      l.styles = { ...(l.styles ?? { effectsVisible: true, items: [] }), fillOpacity: v / 100 };
    };
    row2.append(lockGroup, this.numberField({
      label: 'Fill',
      min: 0,
      max: 100,
      unit: '%',
      slider: true,
      disabled: l.kind === 'adjustment',
      value: (l.styles?.fillOpacity ?? 1) * 100,
      apply: setFill,
      revert: () => { l.styles = stylesBefore; },
      history: 'Fill Opacity',
    }));
    this.top.appendChild(row2);
    this.top.appendChild(this.opacityBar(l, opacityBefore));
  }

  /**
   * Opacity as a bar across the panel, as SAI shows it over its layer list:
   * always there, one drag from any value, on the same live-then-land path as
   * the field, so a drag is one undo step for every highlighted layer.
   */
  private opacityBar(l: Layer, before: readonly (readonly [Layer, number])[]): HTMLElement {
    const row = el('div', 'lp-row lp-opacity');
    const label = el('span', 'lp-opacity-label', 'Opacity');
    const range = el('input');
    range.type = 'range';
    range.min = '0';
    range.max = '100';
    range.step = '1';
    range.value = String(Math.round(l.opacity * 100));
    range.setAttribute('aria-label', 'Layer opacity');
    const value = el('span', 'lp-opacity-value', `${range.value}%`);
    const set = (v: number): void => { for (const cur of this.store.layerTargets()) cur.opacity = v / 100; };
    range.addEventListener('input', () => {
      const v = Number(range.value);
      value.textContent = `${v}%`;
      set(v);
      this.onChange(true);
    });
    range.addEventListener('change', () => {
      const v = Number(range.value);
      if (before.every(([, o]) => o === v / 100)) { this.onChange(); return; }
      for (const [t, o] of before) t.opacity = o;
      this.history.push('Opacity');
      set(v);
      this.store.emit();
      this.onChange();
    });
    row.append(label, range, value);
    return row;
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
      this.history.push('Layer Visibility');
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
      const nameEl = el('span', 'layer-name', l.name);
      nameEl.title = 'Double-click to rename';
      // A row already drawn when the double-click lands (the active one) gets
      // it here; the presses in finishRow cover a row redrawn between clicks.
      nameEl.addEventListener('dblclick', (ev) => { ev.stopPropagation(); if (nameEl.isConnected) this.startRename(l, nameEl); });
      meta.appendChild(nameEl);
      const badge = rowBadge(l);
      if (badge) meta.appendChild(el('span', 'layer-badge', badge));
      rowEl.append(eye, caret, folder, meta);
      this.finishRow(rowEl, l);
      return this.withEffects(rowEl, l, depth);
    }

    const thumb = l.text ? el('span', 'thumb text-thumb', 'T') : el('img', 'thumb');
    if (l.text) {
      thumb.title = 'Editable text layer (double-click to edit)';
      thumb.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        this.actions.editTextLayer?.(l);
      });
    } else if (thumb instanceof HTMLImageElement) {
      if (l.kind === 'adjustment') thumb.src = `data:image/svg+xml,${encodeURIComponent(svgBox(ICONS.adjust))}`;
      else this.assignThumbnail(thumb, `${l.id}`, rasterRef(l), l.surface, () => this.thumbnail(l));
      thumb.alt = l.kind === 'adjustment' ? 'Adjustment parameters' : 'Layer pixels';
      thumb.draggable = false;
      thumb.title = l.kind === 'adjustment' ? 'Edit adjustment parameters' : 'Edit the layer';
    }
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
    const nameEl = el('span', 'layer-name', l.name);
    nameEl.title = 'Double-click to rename';
    // A row already drawn when the double-click lands (the active one) gets
    // it here; the presses in finishRow cover a row redrawn between clicks.
    nameEl.addEventListener('dblclick', (ev) => { ev.stopPropagation(); if (nameEl.isConnected) this.startRename(l, nameEl); });
    meta.appendChild(nameEl);

    const badges: string[] = [];
    if (maskRef(l) && !l.maskEnabled) badges.push('mask off');
    const badge = [rowBadge(l), ...badges].filter(Boolean).join(' · ');
    if (badge) meta.appendChild(el('span', 'layer-badge', badge));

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
    if (!s || !styleItems(s).length) return rowEl;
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
      for (const x of ev.altKey ? this.store.doc.layers : [l]) if (x.styles && styleItems(x.styles).length) x.fxCollapsed = fold;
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
      this.history.push('Layer Style');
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
    // A colour label shows behind the eye, as in Photoshop; a layer with none
    // shows its group's.
    const color = this.labelOf(l);
    if (color) { rowEl.classList.add('has-color'); rowEl.style.setProperty('--layer-color', color); }
    if (l.shading) {
      const badge = el('span', 'shading-badge');
      badge.innerHTML = svgBox(ICONS.shading);
      badge.title = 'Shading layer: the cel pens paint here and read the layer or group below';
      rowEl.appendChild(badge);
    }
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
      // The double-click on a name is read from the presses, not from
      // `dblclick`: the first press selects the layer and the row is drawn
      // again, so the second click lands on a new element and the browser
      // never reports a double-click on a layer that was not already active.
      if ((ev.target as HTMLElement).closest('.layer-name') && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        const now = performance.now(), last = this.namePress;
        if (last.id === l.id && now - last.at < 500 && Math.hypot(ev.clientX - last.x, ev.clientY - last.y) < 6) {
          this.namePress = { id: -1, at: 0, x: 0, y: 0 };
          ev.preventDefault();
          this.renameRow(l.id);
          return;
        }
        this.namePress = { id: l.id, at: now, x: ev.clientX, y: ev.clientY };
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
      // At the pointer: selecting draws the row again, and the old row, gone
      // from the page, measured as the window's top-left corner.
      this.menuAnchor ??= document.body.appendChild(Object.assign(el('div'), { className: 'pointer-anchor' }));
      Object.assign(this.menuAnchor.style, { position: 'fixed', width: '1px', height: '1px', pointerEvents: 'none', left: `${ev.clientX}px`, top: `${ev.clientY}px` });
      popMenu(this.menuAnchor, this.rowItems(l), 'below');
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
      this.history.push('Move Layer');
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
    // A rebuild destroys the field the caret is in, so remember it first (B8).
    const focused = this.focusedAdjustmentField();
    this.propsRoot.textContent = '';
    const l = this.store.activeLayer();
    if (!l) {
      this.propsRoot.appendChild(el('p', 'pprops-note', 'Select a layer to see what it is made of.'));
      return;
    }

    // What this layer is, at the top, as Photoshop's Properties panel heads
    // itself: a picture of the kind, then its kind and name.
    const head = el('div', 'pprops-header');
    const iconWrap = el('span', 'pprops-header-icon');
    if (l.kind === 'group') {
      iconWrap.innerHTML = svgBox(ICONS.folder);
    } else if (l.kind === 'adjustment') {
      iconWrap.innerHTML = svgBox(ICONS.adjust);
    } else {
      iconWrap.innerHTML = svgBox('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>');
    }
    const metaWrap = el('div', 'pprops-header-meta');
    const kindText = l.kind === 'group' ? 'Group' : l.kind === 'adjustment' ? 'Adjustment Layer' : 'Pixel Layer';
    metaWrap.appendChild(el('span', 'pprops-kind', kindText));
    metaWrap.appendChild(el('span', 'pprops-title', l.name));
    head.append(iconWrap, metaWrap);
    this.propsRoot.appendChild(head);

    // Where the layer sits, how large it draws and how far it is turned, then
    // the three commands that change any of that. An adjustment layer has no
    // place of its own — it has the size of the document and no transform — so
    // the section is only for the layers that do.
    if (l.kind !== 'adjustment') {
      const xfSec = el('div', 'pprops-section');
      xfSec.appendChild(el('span', 'pprops-section-title', 'Transform'));

      const pixels = rasterRef(l);
      const baseW = pixels ? pixels.width : this.store.doc.width;
      const baseH = pixels ? pixels.height : this.store.doc.height;
      // The size the layer draws at: the picture it holds times the scale on
      // it. A negative scale is a flip, so only the size is shown. Every field
      // keeps the value it was built with, which is the one a gesture lands on
      // and reverts to for the history step.
      const x0 = l.x, y0 = l.y, sx0 = scaleXOf(l), sy0 = scaleYOf(l), rot0 = rotationOf(l);
      // X and Y are where the layer shows: the top-left of its box on the
      // document, as Photoshop's panel reads, not the corner of its own grid
      // (which a turn or a flip puts somewhere else). Width and height keep
      // that corner where it is; the angle turns about the centre.
      const box0 = boundsOf(placementOf(l), 0, 0, baseW, baseH);
      const centre0 = layerToDoc(placementOf(l), baseW / 2, baseH / 2);
      const keepCorner = (): void => {
        const b = boundsOf(placementOf(l), 0, 0, baseW, baseH);
        l.x += box0.x - b.x; l.y += box0.y - b.y;
      };
      const restore = (): void => { l.x = x0; l.y = y0; l.scaleX = sx0; l.scaleY = sy0; l.rotation = rot0; };
      // Lock Position (or Lock All, its own or a group's) stops the Move and
      // Transform tools; the numbers are the same edit by another door.
      const locked = this.store.lockReason(l, 'position');
      const fixed = { disabled: locked !== null, reason: locked ?? undefined };
      const grid = el('div', 'pprops-grid');
      // A group has no place of its own: its layers have. Free Transform
      // moves them together.
      if (l.kind !== 'group') grid.append(
        this.numberField({
          ...fixed, label: 'X', min: -32768, max: 32768, value: box0.x, history: 'Move',
          apply: (v) => { l.x = x0 + v - box0.x; }, revert: restore,
        }),
        this.numberField({
          ...fixed, label: 'Y', min: -32768, max: 32768, value: box0.y, history: 'Move',
          apply: (v) => { l.y = y0 + v - box0.y; }, revert: restore,
        }),
        this.numberField({
          ...fixed, label: 'W', min: 1, max: 32768, unit: 'px', value: baseW * Math.abs(sx0), history: 'Scale',
          apply: (v) => { l.x = x0; l.y = y0; l.scaleX = (v / Math.max(1, baseW)) * (sx0 < 0 ? -1 : 1); keepCorner(); },
          revert: restore,
        }),
        this.numberField({
          ...fixed, label: 'H', min: 1, max: 32768, unit: 'px', value: baseH * Math.abs(sy0), history: 'Scale',
          apply: (v) => { l.x = x0; l.y = y0; l.scaleY = (v / Math.max(1, baseH)) * (sy0 < 0 ? -1 : 1); keepCorner(); },
          revert: restore,
        }),
        this.numberField({
          ...fixed, label: '∠', min: -180, max: 180, unit: '°', value: (rot0 * 180) / Math.PI, history: 'Rotate',
          apply: (v) => {
            l.rotation = (v * Math.PI) / 180;
            const c = layerToDoc({ ...placementOf(l), x: 0, y: 0 }, baseW / 2, baseH / 2);
            l.x = centre0.x - c.x; l.y = centre0.y - c.y;
          },
          revert: restore,
        }),
      );
      xfSec.appendChild(grid);

      const btnRow = el('div', 'pprops-btn-row');
      btnRow.append(
        button('Transform', () => this.actions.runCommand('edit.freeTransform'), 'pprops-btn', 'Edit › Free Transform (Ctrl+T)'),
        button('Flip H', () => this.actions.runCommand('edit.transform.flipHorizontal'), 'pprops-btn', 'Edit › Transform › Flip Horizontal'),
        button('Flip V', () => this.actions.runCommand('edit.transform.flipVertical'), 'pprops-btn', 'Edit › Transform › Flip Vertical'),
      );
      xfSec.appendChild(btnRow);
      this.propsRoot.appendChild(xfSec);
    }

    // The mask, if there is one, or the two ways of getting one: Photoshop's
    // Masks section, and the only place a mask is made from a selection.
    const maskSec = el('div', 'pprops-section');
    maskSec.appendChild(el('span', 'pprops-section-title', 'Masks'));
    maskSec.appendChild(this.maskControls(l));
    this.propsRoot.appendChild(maskSec);

    // The two commands that do the work of several, as Photoshop's Quick
    // Actions offer them: pick the subject out of the layer, or keep it and
    // drop the rest — both leave the pixels under a mask. They need pixels of
    // their own to look at, so a group, which has none, is not offered them.
    if (l.kind !== 'group' && l.kind !== 'adjustment') {
      const qaSec = el('div', 'pprops-section');
      qaSec.appendChild(el('span', 'pprops-section-title', 'Quick Actions'));
      const qaCol = el('div', 'pprops-quick-actions');

      // Select Subject is the Select menu's own command, so it loads the model
      // on first use and reports its progress in the status line.
      qaCol.appendChild(button('Select Subject', () => {
        if (!this.actions.selectSubject) return;
        void this.actions.selectSubject();
      }, 'pprops-btn quick-action', 'Select › Subject'));

      // Remove Background, as Photoshop's Properties panel offers it: select the
      // subject, then keep it with a layer mask, which leaves the pixels whole.
      qaCol.appendChild(button('Remove Background', () => {
        void this.removeBackground(l);
      }, 'pprops-btn quick-action', 'Select the subject and keep it with a layer mask'));

      qaCol.appendChild(button('Duplicate Layer', () => this.actions.runCommand('layer.duplicate'), 'pprops-btn quick-action', 'Layer › Duplicate Layer'));

      qaSec.appendChild(qaCol);
      this.propsRoot.appendChild(qaSec);
    }

    // An adjustment layer is its parameters and its mask, in that order.
    if (l.kind === 'adjustment') {
      const adjSec = el('div', 'pprops-section');
      adjSec.appendChild(this.adjustmentControls(l));
      this.propsRoot.appendChild(adjSec);
    }

    // What only a group can do from here.
    if (l.kind === 'group') {
      const grpSec = el('div', 'pprops-section');
      grpSec.appendChild(el('span', 'pprops-section-title', 'Group Options'));
      // No "new layer in the group" here: Layer › New Layer already puts one
      // inside an open group, and forcing a parent on a collapsed one would
      // leave the tree and the stack's order disagreeing.
      const grpRow = el('div', 'pprops-btn-row');
      grpRow.appendChild(button('Ungroup Layers', () => this.actions.runCommand('layer.ungroup'), 'pprops-btn', 'Layer › Ungroup Layers (Ctrl+Shift+G)'));
      grpSec.appendChild(grpRow);
      this.propsRoot.appendChild(grpSec);
    }

    // The parameter fields are new nodes; the caret goes back into the one it
    // was in (B8).
    this.restoreAdjustmentFocus(focused);
  }

  /**
   * Select › Subject, then a layer mask from what it selected: the pixels stay
   * under the mask, so the background can be painted back in later.
   */
  private async removeBackground(l: Layer): Promise<void> {
    if (!this.actions.selectSubject) return;
    const doc = this.store.doc;
    const selectionVersion = this.store.selection.version;
    this.actions.status('Selecting the subject...');
    try {
      await this.actions.selectSubject();
    } catch (error) {
      this.actions.status(`The subject could not be selected: ${String(error)}`);
      return;
    }
    if (this.store.doc !== doc || !doc.layers.includes(l) || this.store.activeLayer() !== l) {
      this.actions.status('The active layer changed before the subject was selected.');
      return;
    }
    if (this.store.selection.empty || this.store.selection.version === selectionVersion) {
      this.actions.status('No subject was found in this layer.');
      return;
    }
    if (this.store.targetLockReason(l, 'mask')) {
      this.actions.status('This layer cannot have a mask.');
      return;
    }
    this.history.push('Remove Background');
    this.store.materialize(l);
    if (!this.store.selectionToMask(l)) {
      this.history.abandonIfUnchanged();
      this.actions.status('The subject could not be applied as a layer mask.');
      return;
    }
    this.setTarget('mask');
    this.store.clearSelection();
    this.onChange();
    this.actions.status('Background removed: the subject is kept by a layer mask.');
  }

  /**
   * Mask lifecycle controls.
   */
  private maskControls(l: Layer): HTMLElement {
    const blocked = this.store.targetLockReason(l, 'mask');
    if (blocked) return hint(blocked);

    const act = (fn: () => void) => () => {
      this.history.push('Layer Mask');
      fn();
      this.onChange();
    };

    if (!maskRef(l)) {
      const wrap = el('div', 'pprops-btn-row');
      const fromSelection = button('From Selection', () => {
        if (this.store.selection.empty || !this.store.doc.layers.includes(l)) return;
        this.history.push('Mask from Selection');
        if (!this.store.selectionToMask(l)) {
          this.history.abandonIfUnchanged();
          return;
        }
        this.setTarget('mask');
        this.onChange();
      }, 'pprops-btn', this.store.selection.empty ? 'Select something first' : 'Mask this layer to whatever is selected');
      fromSelection.disabled = this.store.selection.empty;
      wrap.append(
        button('Add Mask', act(() => {
          // A mask is sized to its layer, so the layer has to exist first.
          this.store.materialize(l);
          this.store.addMask(l);
          this.setTarget('mask');
        }), 'pprops-btn primary', 'Add a mask that reveals the whole layer, then erase to hide'),
        fromSelection,
      );
      if (this.actions.selectAndMask) {
        wrap.appendChild(button('Select and Mask…', () => this.actions.selectAndMask?.(), 'pprops-btn',
          'Select › Select and Mask (Ctrl+Alt+R)'));
      }
      return wrap;
    }

    const card = el('div', 'pprops-mask-box');
    const prevRow = el('div', 'pprops-mask-preview-row');
    const mask = maskRef(l)!;
    const mthumb = el('img', 'pprops-mask-thumb') as HTMLImageElement;
    this.assignThumbnail(mthumb, `${l.id}:props-mask`, mask, l.maskSurface, () => this.maskThumbnail(mask, l.maskSurface));
    mthumb.alt = 'Layer mask';
    mthumb.title = 'Paint the mask instead of the layer';
    mthumb.addEventListener('click', () => {
      this.setTarget('mask');
      this.onChange();
    });

    const info = el('div', 'pprops-mask-info');
    info.appendChild(el('span', 'pprops-mask-name', 'Layer Mask'));
    const onMask = this.getTarget() === 'mask';
    if (onMask) mthumb.classList.add('targeted');
    info.appendChild(el('span', 'pprops-mask-status',
      !l.maskEnabled ? 'Mask disabled' : onMask ? 'Painting the mask' : 'Painting the layer'));
    prevRow.append(mthumb, info);
    card.appendChild(prevRow);

    const btnRow = el('div', 'pprops-btn-row');
    const apply = button('Apply', act(() => {
      this.store.applyMask(l);
      this.setTarget('pixels');
    }), 'pprops-btn', 'Bake the mask into the pixels and drop it');
    // A mask bakes into pixels, which a group and an adjustment layer have none
    // of: Photoshop greys Apply out for both, and so does the panel.
    apply.disabled = l.kind === 'group' || l.kind === 'adjustment';
    btnRow.append(
      button(l.maskEnabled ? 'Disable' : 'Enable', act(() => this.store.toggleMask(l)), 'pprops-btn',
        'Compare the layer with and without its mask'),
      button('Invert', act(() => this.store.invertMask(l)), 'pprops-btn', 'Swap what is hidden for what is shown'),
    );
    // Two to a row, as Photoshop's Properties panel lays its buttons out: a
    // fourth on the first row would leave one of them stretched on a line.
    const applyRow = el('div', 'pprops-btn-row');
    applyRow.append(
      apply,
      button('Delete', act(() => {
        this.store.removeMask(l);
        this.setTarget('pixels');
      }), 'pprops-btn danger', 'Discard the mask and show the whole layer'),
    );
    const fillRow = el('div', 'pprops-btn-row');
    fillRow.append(
      button('Reveal All', act(() => this.store.fillMask(l, true)), 'pprops-btn', 'Reset the mask to fully visible'),
      button('Hide All', act(() => this.store.fillMask(l, false)), 'pprops-btn', 'Hide the layer, then brush it back in'),
    );
    const rows = el('div', 'stack');
    rows.append(btnRow, applyRow, fillRow);
    card.appendChild(rows);

    if (this.actions.selectAndMask) {
      card.appendChild(button('Select and Mask…', () => this.actions.selectAndMask?.(), 'pprops-btn',
        'Select › Select and Mask (Ctrl+Alt+R)'));
    }
    return card;
  }

  private syncButtons(): void {
    // The commands own the rules; the panel only shows what they say.
    const state = this.actions.commandState('layer.delete');
    this.buttons['remove']!.disabled = state !== true;
    this.buttons['remove']!.title = typeof state === 'string' ? state : 'Delete layer';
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
        if (!pushed) { this.history.push(f.label); pushed = true; }
        this.store.setAdjustment(l, { ...l.adjustment!.values, [p.key]: v }, !live);
        // While a slider moves, one quick frame per display frame; the full
        // render, every pass encoded, comes on release.
        this.onChange(live);
      };
      const commit = () => { pushed = false; this.store.emit(); this.onChange(); };
      const v = a.values[p.key] ?? p.default;
      const control = p.kind === 'range'
        ? slider({ label: p.label, min: p.min, max: p.max, step: p.step, unit: p.unit, value: Number(v), onInput: n => update(n, true), onCommit: commit })
        : p.kind === 'toggle'
          ? checkbox(p.label, Boolean(v), n => update(n))
          : p.kind === 'choice'
            ? selectField(p.label, p.options, String(v), n => update(n))
            : p.kind === 'curve'
              ? curveField(p.label, String(v), n => update(n, true), commit)
              : colorField(p.label, String(v), n => update(n, true));
      // The rebuild finds this field again by its parameter key (B8).
      const controlInput = control.querySelector<HTMLElement>('input, select, canvas');
      if (controlInput) controlInput.dataset['adjust'] = p.key;
      if (p.kind === 'color') control.querySelector('input')?.addEventListener('change', commit);
      wrap.appendChild(control);
    }
    return wrap;
  }

  /**
   * The adjustment field the caret is in, if any: what a rebuild owes back.
   *
   * The properties are rebuilt wholesale on every emit, which is what keeps
   * them honest after undo; it is also what used to pull the caret out of a
   * field as soon as the field committed (B8). The key is the parameter key,
   * so the same control is found again in the new tree.
   */
  private focusedAdjustmentField(): { key: string; layerId: number; start: number | null; end: number | null } | null {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !this.propsRoot.contains(active)) return null;
    const key = active.dataset['adjust'];
    const layer = this.store.activeLayer();
    if (!key || !layer) return null;
    const field = active as HTMLInputElement;
    const textual = typeof field.selectionStart === 'number';
    return {
      key,
      layerId: layer.id,
      start: textual ? field.selectionStart : null,
      end: textual ? field.selectionEnd : null,
    };
  }

  /** Put the caret back where `focusedAdjustmentField` found it. */
  private restoreAdjustmentFocus(focus: { key: string; layerId: number; start: number | null; end: number | null } | null): void {
    if (!focus || this.store.activeLayer()?.id !== focus.layerId) return;
    const target = Array.from(this.propsRoot.querySelectorAll<HTMLElement>('[data-adjust]'))
      .find(f => f.dataset['adjust'] === focus.key);
    if (!target) return;
    target.focus();
    if (focus.start !== null && target instanceof HTMLInputElement) {
      try { target.setSelectionRange(focus.start, focus.end ?? focus.start); }
      catch { /* A range or colour input has no selection. */ }
    }
  }

}
