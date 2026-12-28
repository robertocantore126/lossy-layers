import { placementOf, regionToLayer, scaleXOf, scaleYOf } from '../core/transform';
import { ctx2d, hexToRgb, newCanvas } from '../core/canvas';
import { rect, type Rect } from '../core/rect';
import { flag } from '../core/flags';
import { canDefer, deferMap, deferReach } from '../core/tiles/defer';
import { prepareLayers } from '../core/tiles/layer';
import { setLiveRecipePreview, type RecipeNode } from '../gpu/recipes';
import type { TiledSurface } from '../core/tiles/surface';
import type { History } from '../core/history';
import { drawsDirectly, isLocked } from '../core/layerTree';
import { maskToLayerSpace } from '../core/selection';
import type { Store } from '../core/store';
import { gaussianSurface } from '../core/tiles/regions';
import { defaultsOf, type Layer, type ParamSpec, type ParamValues } from '../core/types';
import { styleIsActive } from '../effects/style';
import { rememberFilter } from '../filters/last';
import { AUTO_LABELS, autoSettings, type AutoAdjust } from '../filters/auto';
import { getFilter } from '../filters/registry';
import { runFilterAsync, scaleParams } from '../filters/run';
import { cutBands, filterSurface, isTileFilter, proxyOf } from '../filters/tiled';
import { layerMaskTile } from '../core/selectionTiles';
import type { Filter } from '../filters/types';
import { button, checkbox, el } from './controls';
import { curveGraph } from './curveField';

/** Pixels shown in place of a layer's own, without being part of the document. */
export interface PixelPreview {
  layerId: number;
  canvas: HTMLCanvasElement;
  /** Preview pixels per layer pixel, when `canvas` is a downscaled proxy. */
  scale?: number;
}

export interface FilterDeps {
  store: Store;
  history: History;
  refresh(fast: boolean): void;
  /** Show filtered pixels in place of the layer's own, or stop (null). */
  setPreview(p: PixelPreview | null): void;
  status(text: string): void;
  /** Whether the view is drawn by the GPU engine right now, which can preview a filter itself. */
  gpuView?(): boolean;
  /** Visible document rect and zoom scale for N7 visible-only filter previews. */
  viewRect?(): { rect: Rect; scale: number };
}

/**
 * Above this many layer pixels the live preview runs on a downscaled copy
 * (pixel sizes scaled with it, as PhotoCraft's proxy preview does) and is
 * shown enlarged; OK always filters the real pixels.
 */
const PREVIEW_MAX_PIXELS = 4_000_000;

/** Why the active layer cannot be filtered, or null when it can. */
function refusal(store: Store, l: Layer | null): string | null {
  if (!l) return 'Select a layer to filter.';
  if (l.kind === 'adjustment') return 'This is an adjustment layer: edit it in Properties, or pick a pixel layer to filter.';
  if (l.kind === 'group') return 'A group has no pixels of its own to filter.';
  return store.lockReason(l, 'pixels');
}

/**
 * A tiled selection is not a canvas: the canvas path would read no selection
 * and filter the whole layer. Only per-tile filters run inside one.
 */
function tiledSelectionRefusal(store: Store, l: Layer, f: Filter): string | null {
  // Above 16384 px only per-tile filters exist: the canvas path cannot have the layer.
  if (l.surface && Math.max(l.surface.width, l.surface.height) > 16384 && !isTileFilter(f, l.surface.width, l.surface.height)) {
    if (f.wholeBands && cutBands(f, l.surface.width, l.surface.height)) {
      return `${f.label} needs whole ${f.rasterBands === 'horizontal' ? 'rows' : 'columns'}, so it is not available yet on layers ${f.rasterBands === 'horizontal' ? 'wider' : 'taller'} than 16384 px.`;
    }
    return `${f.label} depends on where pixels are, so it is not available yet on layers above 16384 px.`;
  }
  if (!store.selection.tiled || tiledFilter(store, l, f)) return null;
  return l.surface
    ? `${f.label} depends on where pixels are, so it cannot run inside a selection on a document above 16384 px yet.`
    : 'Filtering inside this selection needs a tiled layer.';
}

function layerMask(store: Store, l: Layer): HTMLCanvasElement | null {
  const sel = store.selection.mask;
  return sel ? maskToLayerSpace(sel, l, store.doc) : null;
}

function storedGaussian(store: Store, layer: Layer, id: string): boolean {
  return id === 'blur' && flag('wasmRegions') && flag('wasmStore') && !!layer.surface && store.selection.empty;
}

/** Apply without reading layer.canvas, including validation and alpha lock. */
async function applyStoredGaussian(deps: FilterDeps, layer: Layer, values: ParamValues): Promise<boolean> {
  const { store, history } = deps;
  if (!storedGaussian(store, layer, 'blur') || store.lockReason(layer, 'pixels')) return false;
  const source = layer.surface!;
  source.flushRaster();
  const doc = store.doc, version = source.tilesVersion, revision = history.version;
  const preserveAlpha = isLocked(doc, layer, 'transparency');
  const abort = new AbortController();
  const current = (): boolean => store.doc === doc && store.layers.includes(layer) && layer.surface === source
    && source.tilesVersion === version && history.version === revision && store.selection.empty
    && !store.lockReason(layer, 'pixels') && isLocked(doc, layer, 'transparency') === preserveAlpha;
  let result;
  try {
    result = await gaussianSurface(source, typeof values.radius === 'number' ? values.radius : 3, {
      signal: abort.signal, preserveAlpha,
      onProgress: () => { if (!current()) abort.abort(); },
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return false;
    throw error;
  }
  if (!result || !current()) return false;
  history.push('Gaussian Blur');
  layer.surface = result;
  store.emit(); deps.refresh(false);
  rememberFilter('blur', values);
  deps.status('Gaussian Blur applied.');
  return true;
}

/**
 * Per-tile filtering (M4): a halo filter on a tiled layer runs one tile at a
 * time and never asks for `layer.canvas`. Opt-in with `tileFilters`, and the
 * only path above 16384 px, where `materialize` refuses.
 */
function tiledFilter(store: Store, layer: Layer, f: Filter): boolean {
  const s = layer.surface;
  return !!s && isTileFilter(f, s.width, s.height) && (flag('tileFilters') || store.selection.tiled || Math.max(s.width, s.height) > 16384);
}

/** Apply per tile, validating that nothing changed while it ran. */
async function applyTiledFilter(deps: FilterDeps, layer: Layer, f: Filter, values: ParamValues, remember = true): Promise<boolean> {
  const { store, history } = deps;
  if (!tiledFilter(store, layer, f) || store.lockReason(layer, 'pixels')) return false;
  const source = layer.surface!;
  source.flushRaster();
  // A tiled selection settles asynchronously; filter the state it settles to.
  const sel = store.selection.mask ?? (store.selection.tiled ? await store.selection.ready() : null);
  const doc = store.doc, version = source.tilesVersion, revision = history.version, selVersion = store.selection.version;
  const preserveAlpha = isLocked(doc, layer, 'transparency');
  const abort = new AbortController();
  const current = (): boolean => store.doc === doc && store.layers.includes(layer) && layer.surface === source
    && source.tilesVersion === version && history.version === revision && store.selection.version === selVersion
    && !store.lockReason(layer, 'pixels') && isLocked(doc, layer, 'transparency') === preserveAlpha;
  let shown = 0;
  let result;
  try {
    result = await filterSurface(source, f, values, {
      signal: abort.signal, preserveAlpha,
      selection: sel ? { mask: sel, layer, doc } : null,
      onProgress: (done, total) => {
        if (!current()) { abort.abort(); return; }
        const now = performance.now();
        if (now - shown > 250) { shown = now; deps.status(`${f.label}: ${done} of ${total} tiles…`); }
      },
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') { deps.status(`${f.label} cancelled: the layer changed.`); return false; }
    throw error;
  }
  if (!result) { deps.status('Nothing selected on this layer.'); return false; }
  if (!current()) return false;
  history.push(f.label);
  layer.surface = result;
  store.emit(); deps.refresh(false);
  if (remember) rememberFilter(f.id, values);
  deps.status(`${f.label} applied.`);
  return true;
}

/** The selection drawn into a proxy of the layer at scale `k`, as `maskToLayerSpace` then a downscale would. */
async function proxyMask(store: Store, layer: Layer, proxy: HTMLCanvasElement, k: number): Promise<HTMLCanvasElement | null> {
  const sel = store.selection.mask;
  if (!sel) {
    const tiles = store.selection.tiled ? await store.selection.ready() : null;
    // Proxy pixels are layer pixels times k: the layer at scale s / k.
    return tiles ? layerMaskTile(tiles, { x: layer.x, y: layer.y, scaleX: scaleXOf(layer) / k, scaleY: scaleYOf(layer) / k }, 0, 0, proxy.width, proxy.height) : null;
  }
  const out = newCanvas(proxy.width, proxy.height), c = ctx2d(out), sx = scaleXOf(layer), sy = scaleYOf(layer);
  c.imageSmoothingQuality = 'high';
  c.setTransform(k / sx, 0, 0, k / sy, -layer.x * k / sx, -layer.y * k / sy);
  c.drawImage(sel, 0, 0, store.doc.width, store.doc.height);
  return out;
}

/** Write a filtered canvas into the layer as one history step. */
function commit(deps: FilterDeps, l: Layer, f: Filter, result: HTMLCanvasElement): void {
  deps.history.push(f.label);
  const before = l.canvas;
  // The result is a canvas nothing else holds, so it becomes the layer's
  // pixels outright: copy-on-write without the copy.
  l.canvas = result;
  deps.store.preserveAlpha(l, before);
  deps.store.settle(l);
  deps.store.emit();
  deps.refresh(false);
}

/** Pixels and nothing else: text, fill and cropped layers have to be turned into pixels first. */
function deferrable(store: Store, l: Layer): boolean {
  return flag('deferredTiles') && canDefer() && !!l.surface && !l.text && !l.solidFill && !l.frame && store.selection.empty;
}

/** The filters the GPU engine can preview: those that read one pixel at a time. */
function buildGpuNode(id: string, values: ParamValues): RecipeNode | null {
  const num = (k: string, d: number): number => (typeof values[k] === 'number' ? values[k] as number : d);
  if (id === 'invert') {
    const lut = new Uint8Array(768);
    for (let i = 0; i < 256; i++) { const v = 255 - i; lut[i] = v; lut[256 + i] = v; lut[512 + i] = v; }
    return { kind: 'lut3', lut };
  }
  if (id === 'posterize') {
    const levels = Math.max(2, Math.round(num('levels', 4)));
    const lut = new Uint8Array(768);
    for (let i = 0; i < 256; i++) { const v = Math.max(0, Math.min(255, Math.round(Math.floor((i / 256) * levels) * (255 / (levels - 1))))); lut[i] = v; lut[256 + i] = v; lut[512 + i] = v; }
    return { kind: 'lut3', lut };
  }
  if (id === 'levels') {
    return { kind: 'levels', params: [num('brightness', 100) / 100, num('contrast', 100) / 100, num('saturate', 100) / 100, num('hue', 0) * Math.PI / 180] };
  }
  if (id === 'threshold') {
    return { kind: 'threshold', params: [num('level', 128)] };
  }
  if (id === 'hue-saturation') {
    return { kind: 'hueSat', params: [num('hue', 0) / 360, num('sat', 0) / 100, num('light', 0) / 100, values['colorize'] ? 1 : 0] };
  }
  if (id === 'gradient-map') {
    const [r0, g0, b0] = hexToRgb(String(values['from'] ?? '#1a0f3a'));
    const [r1, g1, b1] = hexToRgb(String(values['to'] ?? '#ffd27a'));
    return { kind: 'gradientMap', params: [r0 / 255, g0 / 255, b0 / 255, num('mix', 100) / 100, r1 / 255, g1 / 255, b1 / 255] };
  }
  return null;
}

/** Build a synchronous deferred surface for filters with a Rust kernel (Part 5.6). */
function buildDeferredFilter(surface: TiledSurface, id: string, values: ParamValues, lockAlpha: boolean): TiledSurface | null {
  const num = (k: string, d: number): number => (typeof values[k] === 'number' ? values[k] as number : d);
  const gpuNode = buildGpuNode(id, values) ?? undefined;
  if (id === 'invert' || id === 'posterize') {
    return gpuNode?.lut ? deferMap(surface, 'lut3', gpuNode.lut, { lockAlpha, gpuNode }) : null;
  }
  if (id === 'levels') {
    return gpuNode?.params ? deferMap(surface, 'levels', gpuNode.params, { lockAlpha, gpuNode }) : null;
  }
  if (id === 'threshold') {
    return gpuNode?.params ? deferMap(surface, 'threshold', gpuNode.params, { lockAlpha, gpuNode }) : null;
  }
  if (id === 'hue-saturation') {
    return gpuNode?.params ? deferMap(surface, 'hue_sat', gpuNode.params, { lockAlpha, gpuNode }) : null;
  }
  if (id === 'gradient-map') {
    return gpuNode?.params ? deferMap(surface, 'gradient_map', gpuNode.params, { lockAlpha, gpuNode }) : null;
  }
  // Defaults and reach as the filters themselves declare them. A radius of 0
  // changes nothing, which the ordinary path already knows.
  const sigma = num('radius', id === 'unsharp' ? 1.5 : id === 'high-pass' ? 6 : 3);
  if (id === 'blur' || id === 'unsharp' || id === 'high-pass') {
    if (sigma <= 0) return null;
    const reach = Math.ceil(sigma * 3) + 1;
    if (id === 'blur') return deferReach(surface, 'gaussian', [sigma], reach, { lockAlpha, gpuNode: { kind: 'gaussianBlur', params: [sigma] } satisfies RecipeNode });
    if (id === 'unsharp') {
      const amount = num('amount', 100) / 100, threshold = num('threshold', 0);
      return deferReach(surface, 'unsharp', [sigma, amount, threshold], reach, { lockAlpha, gpuNode: { kind: 'unsharpMask', params: [sigma, amount, threshold] } satisfies RecipeNode });
    }
    return deferReach(surface, 'high_pass', [sigma], reach, { lockAlpha, gpuNode: { kind: 'highPass', params: [sigma] } satisfies RecipeNode });
  }
  if (id === 'box-blur') {
    const r = Math.max(1, Math.round(num('radius', 4)));
    return deferReach(surface, 'box_blur', [r], r + 1, { lockAlpha, gpuNode: { kind: 'boxBlur', params: [r] } satisfies RecipeNode });
  }
  if (id === 'motion-blur') {
    // The kernel reads this far to each side of a pixel, so half the distance;
    // angles go up the screen, where y goes down.
    const half = num('distance', 20) / 2, angle = -num('angle', 0) * Math.PI / 180;
    return deferReach(surface, 'motion_blur', [half, angle], Math.ceil(Math.max(1, half)) + 1, { lockAlpha, gpuNode: { kind: 'motionBlur', params: [half, angle] } satisfies RecipeNode });
  }
  return null;
}

/**
 * Image › Auto Tone and its neighbours: the settings come from the layer's own
 * pixels (inside the selection when there is one), and what is applied is an
 * ordinary filter, so locks, selections and large layers behave as they do there.
 */
export async function autoAdjust(deps: FilterDeps, kind: AutoAdjust): Promise<void> {
  const { store } = deps, l = store.activeLayer(), why = refusal(store, l), revision = deps.history.version;
  if (why || !l) { deps.status(why ?? 'Select a layer first.'); return; }
  let picture: HTMLCanvasElement, k: number;
  if (l.surface) ({ canvas: picture, k } = await proxyOf(l.surface, 1_000_000));
  else {
    store.materialize(l);
    k = Math.min(1, Math.sqrt(1_000_000 / (l.canvas.width * l.canvas.height)));
    picture = newCanvas(Math.max(1, Math.round(l.canvas.width * k)), Math.max(1, Math.round(l.canvas.height * k)));
    ctx2d(picture).drawImage(l.canvas, 0, 0, picture.width, picture.height);
  }
  const settings = autoSettings(kind, picture, await proxyMask(store, l, picture, k));
  if (store.activeLayer() !== l || deps.history.version !== revision) return;
  if (!settings) { deps.status(`${AUTO_LABELS[kind]}: nothing to change here.`); return; }
  await applyFilter(deps, settings.id, settings.values, AUTO_LABELS[kind]);
}

/** Apply a filter to the active layer with these settings, no dialog (Last Filter). `as`: a command's own name, which Last Filter does not repeat. */
export async function applyFilter(deps: FilterDeps, id: string, values: ParamValues, as?: string): Promise<boolean> {
  const found = getFilter(id), f = found && as ? { ...found, label: as } : found;
  const l = deps.store.activeLayer();
  const why = refusal(deps.store, l);
  if (!f || why || !l) { deps.status(why ?? 'That filter is no longer available.'); return false; }
  const selWhy = tiledSelectionRefusal(deps.store, l, f);
  if (selWhy) { deps.status(selWhy); return false; }
  if (deferrable(deps.store, l)) {
    const deferred = buildDeferredFilter(l.surface!, id, values, isLocked(deps.store.doc, l, 'transparency'));
    if (deferred) {
      deps.history.push(f.label);
      l.surface = deferred;
      deps.store.emit();
      deps.refresh(false);
      if (!as) rememberFilter(id, values);
      deps.status(`${f.label} applied.`);
      return true;
    }
  }
  if (storedGaussian(deps.store, l, id)) return applyStoredGaussian(deps, l, values);
  if (tiledFilter(deps.store, l, f)) return applyTiledFilter(deps, l, f, values, !as);
  deps.store.materialize(l);
  const source = l.canvas, revision = deps.history.version;
  const result = await runFilterAsync(f, source, values, { mask: layerMask(deps.store, l) });
  if (!deps.store.layers.includes(l) || l.canvas !== source || deps.history.version !== revision) return false;
  if (result === l.canvas) { deps.status('Nothing selected on this layer.'); return false; }
  commit(deps, l, f, result);
  if (!as) rememberFilter(id, values);
  deps.status(`${f.label} applied.`);
  return true;
}

let open: { close(): void } | null = null;

/**
 * A filter's dialog, generated from its parameter spec (PhotoCraft's
 * `filter_dialog`): one control per parameter, a Preview checkbox, OK,
 * Cancel and Reset. The preview never enters the document; OK applies the
 * filter as one history step and makes it the Last Filter.
 */
export function openFilterDialog(deps: FilterDeps, id: string, initial?: ParamValues): void {
  open?.close();
  const found = getFilter(id);
  const { store } = deps;
  const active = store.activeLayer();
  const why = refusal(store, active);
  if (!found || why || !active) { deps.status(why ?? 'That filter is no longer available.'); return; }
  const selWhy = tiledSelectionRefusal(store, active, found);
  if (selWhy) { deps.status(selWhy); return; }
  const f = found;
  const layer: Layer = active;
  const stored = storedGaussian(store, layer, id);
  const tiled = !stored && tiledFilter(store, layer, f);
  // A downscaled tiled preview stands in for the layer as a plain canvas, so
  // a layer mask or effects (drawn at the layer's own size) would misplace it.
  const tiledPreview = (tiled || stored) && !layer.maskSurface && !styleIsActive(layer.styles);
  let values: ParamValues = { ...defaultsOf(f.params), ...(initial ?? {}) };
  const useGpuPreview = flag('gpuRecipes') && !!layer.surface && store.selection.empty && !!deps.gpuView?.() && drawsDirectly(store.doc, layer) && !!buildGpuNode(id, values);
  // A layer that has never been drawn on is one pixel until it is used.
  if (!useGpuPreview && !stored && !tiled) store.materialize(layer);

  let previewOn = useGpuPreview || (!stored && !tiled) || tiledPreview;
  let shown: { source: HTMLCanvasElement; values: string; result: HTMLCanvasElement; exact: boolean } | null = null;
  const mask = useGpuPreview || stored || tiled ? null : layerMask(store, layer);
  let tiledProxy: Promise<{ canvas: HTMLCanvasElement; k: number; mask: HTMLCanvasElement | null }> | null = null;

  // ------------------------------------------------------------- preview

  let proxy: { k: number; source: HTMLCanvasElement; mask: HTMLCanvasElement | null } | null = null;
  const proxyFor = (src: HTMLCanvasElement): typeof proxy => {
    const px = src.width * src.height;
    if (px <= PREVIEW_MAX_PIXELS) return null;
    if (proxy && proxy.source.width === Math.round(src.width * proxy.k)) return proxy;
    const k = Math.sqrt(PREVIEW_MAX_PIXELS / px);
    const scaled = (c: HTMLCanvasElement): HTMLCanvasElement => {
      const out = newCanvas(Math.max(1, Math.round(c.width * k)), Math.max(1, Math.round(c.height * k)));
      const x = ctx2d(out);
      x.imageSmoothingQuality = 'high';
      x.drawImage(c, 0, 0, out.width, out.height);
      return out;
    };
    proxy = { k, source: scaled(src), mask: mask ? scaled(mask) : null };
    return proxy;
  };

  let frame: number | null = null;
  let settle: number | null = null;
  const noPreview = !useGpuPreview && (stored || tiled) && !tiledPreview;
  const timing = el('p', 'hint', noPreview ? 'Preview is unavailable for this layer. Apply to see the result.' : '');
  let renderVersion = 0, dialogAlive = true;
  const render = async (): Promise<void> => {
    const version = ++renderVersion, renderedValues = { ...values };
    frame = null;
    if (!previewOn) { setLiveRecipePreview(null); deps.setPreview(null); deps.refresh(false); return; }
    // Zooming with the dialog open can hand the view to another renderer.
    if (useGpuPreview && deps.gpuView?.()) {
      const node = buildGpuNode(id, renderedValues);
      if (node) {
        setLiveRecipePreview({ layerId: layer.id, node });
        deps.refresh(true);
        return;
      }
    }
    if (useGpuPreview) setLiveRecipePreview(null);
    if (tiled || stored) {
      // The proxy is drawn tile by tile once per dialog; the filter runs on it.
      const t = performance.now();
      tiledProxy ??= proxyOf(layer.surface!, PREVIEW_MAX_PIXELS).then(async p => ({ ...p, mask: await proxyMask(store, layer, p.canvas, p.k) }));
      const p = await tiledProxy;
      const scaledVals = scaleParams(f, renderedValues, p.k);
      let small: HTMLCanvasElement;
      const visDoc = flag('visibleFilterPreview') && (f.halo || f.tone || f.colourMap) ? deps.viewRect?.() : undefined;
      const visLocal = visDoc ? regionToLayer(placementOf(layer), layer.surface!.width, layer.surface!.height, visDoc.rect, 0) : null;
      const pxVis = visLocal ? rect(
        Math.max(0, Math.floor(visLocal.x * p.k)),
        Math.max(0, Math.floor(visLocal.y * p.k)),
        Math.min(p.canvas.width, Math.ceil((visLocal.x + visLocal.w) * p.k)) - Math.max(0, Math.floor(visLocal.x * p.k)),
        Math.min(p.canvas.height, Math.ceil((visLocal.y + visLocal.h) * p.k)) - Math.max(0, Math.floor(visLocal.y * p.k)),
      ) : null;
      const reachPx = f.halo ? Math.ceil(f.halo(scaledVals)) + 2 : 0;
      const padX0 = pxVis ? Math.max(0, pxVis.x - reachPx) : 0;
      const padY0 = pxVis ? Math.max(0, pxVis.y - reachPx) : 0;
      const padX1 = pxVis ? Math.min(p.canvas.width, pxVis.x + pxVis.w + reachPx) : 0;
      const padY1 = pxVis ? Math.min(p.canvas.height, pxVis.y + pxVis.h + reachPx) : 0;
      const padW = padX1 - padX0, padH = padY1 - padY0;
      if (pxVis && pxVis.w > 0 && pxVis.h > 0 && padW * padH < p.canvas.width * p.canvas.height * 0.6) {
        const cropSrc = newCanvas(padW, padH);
        ctx2d(cropSrc).drawImage(p.canvas, padX0, padY0, padW, padH, 0, 0, padW, padH);
        let cropMask: HTMLCanvasElement | null = null;
        if (p.mask) {
          cropMask = newCanvas(padW, padH);
          ctx2d(cropMask).drawImage(p.mask, padX0, padY0, padW, padH, 0, 0, padW, padH);
        }
        const filteredCrop = await runFilterAsync(f, cropSrc, scaledVals, { mask: cropMask });
        if (!dialogAlive || version !== renderVersion) return;
        small = newCanvas(p.canvas.width, p.canvas.height);
        const sc = ctx2d(small);
        sc.drawImage(p.canvas, 0, 0);
        sc.clearRect(pxVis.x, pxVis.y, pxVis.w, pxVis.h);
        sc.drawImage(filteredCrop, pxVis.x - padX0, pxVis.y - padY0, pxVis.w, pxVis.h, pxVis.x, pxVis.y, pxVis.w, pxVis.h);
      } else {
        small = await runFilterAsync(f, p.canvas, scaledVals, { mask: p.mask });
        if (!dialogAlive || version !== renderVersion) return;
      }
      const ms = performance.now() - t;
      timing.textContent = p.k < 1
        ? `Preview at ${Math.round(p.k * 100)}% size (${Math.round(ms)} ms); OK filters the full layer.`
        : ms >= 50 ? `Preview took ${Math.round(ms)} ms.` : '';
      deps.setPreview({ layerId: layer.id, canvas: small, ...(p.k < 1 ? { scale: p.k } : {}) });
      deps.refresh(true);
      if (settle !== null) clearTimeout(settle);
      settle = window.setTimeout(() => { settle = null; deps.refresh(false); }, 160);
      return;
    }
    if (useGpuPreview) { await prepareLayers([layer]); if (!dialogAlive || version !== renderVersion) return; store.materialize(layer); }
    const src = layer.canvas;
    const t = performance.now();
    // N7: When zoomed in on a large layer, filter only the visible viewport + halo at exact 100%.
    const visDoc = flag('visibleFilterPreview') && (f.halo || f.tone || f.colourMap) ? deps.viewRect?.() : undefined;
    const visLocal = visDoc ? regionToLayer(placementOf(layer), src.width, src.height, visDoc.rect, 0) : null;
    if (visLocal && visLocal.w > 0 && visLocal.h > 0) {
      const vx0 = Math.max(0, Math.floor(visLocal.x)), vy0 = Math.max(0, Math.floor(visLocal.y));
      const vx1 = Math.min(src.width, Math.ceil(visLocal.x + visLocal.w)), vy1 = Math.min(src.height, Math.ceil(visLocal.y + visLocal.h));
      const vw = vx1 - vx0, vh = vy1 - vy0;
      const reach = f.halo ? Math.ceil(f.halo(renderedValues)) + 2 : 0;
      const px0 = Math.max(0, vx0 - reach), py0 = Math.max(0, vy0 - reach);
      const px1 = Math.min(src.width, vx1 + reach), py1 = Math.min(src.height, vy1 + reach);
      const pw = px1 - px0, ph = py1 - py0;
      if (vw > 0 && vh > 0 && pw * ph <= PREVIEW_MAX_PIXELS && pw * ph < src.width * src.height * 0.6) {
        const cropSrc = newCanvas(pw, ph);
        ctx2d(cropSrc).drawImage(src, px0, py0, pw, ph, 0, 0, pw, ph);
        let cropMask: HTMLCanvasElement | null = null;
        if (mask) {
          cropMask = newCanvas(pw, ph);
          ctx2d(cropMask).drawImage(mask, px0, py0, pw, ph, 0, 0, pw, ph);
        }
        const filteredCrop = await runFilterAsync(f, cropSrc, renderedValues, { mask: cropMask });
        if (!dialogAlive || version !== renderVersion) return;
        const result = newCanvas(src.width, src.height);
        const rc = ctx2d(result);
        rc.drawImage(src, 0, 0);
        rc.clearRect(vx0, vy0, vw, vh);
        rc.drawImage(filteredCrop, vx0 - px0, vy0 - py0, vw, vh, vx0, vy0, vw, vh);
        const ms = performance.now() - t;
        timing.textContent = `Visible preview at 100% (${Math.round(ms)} ms); OK filters the full layer.`;
        shown = null;
        deps.setPreview({ layerId: layer.id, canvas: result });
        deps.refresh(true);
        if (settle !== null) clearTimeout(settle);
        settle = window.setTimeout(() => { settle = null; deps.refresh(false); }, 160);
        return;
      }
    }
    const p = proxyFor(src);
    let result: HTMLCanvasElement;
    if (p) {
      const small = await runFilterAsync(f, p.source, scaleParams(f, renderedValues, p.k), { mask: p.mask });
      result = newCanvas(src.width, src.height);
      const x = ctx2d(result);
      x.imageSmoothingQuality = 'high';
      x.drawImage(small, 0, 0, src.width, src.height);
    } else {
      result = await runFilterAsync(f, src, renderedValues, { mask });
    }
    if (!dialogAlive || version !== renderVersion) return;
    const ms = performance.now() - t;
    timing.textContent = p
      ? `Preview at ${Math.round(p.k * 100)}% size (${Math.round(ms)} ms); OK filters the full layer.`
      : ms >= 50 ? `Preview took ${Math.round(ms)} ms.` : '';
    shown = { source: src, values: JSON.stringify(renderedValues), result, exact: !p };
    deps.setPreview({ layerId: layer.id, canvas: result });
    deps.refresh(true);
    if (settle !== null) clearTimeout(settle);
    settle = window.setTimeout(() => { settle = null; deps.refresh(false); }, 160);
  };
  const preview = (): void => {
    if (frame === null) frame = requestAnimationFrame(() => { void render().catch(error => deps.status(String(error))); });
  };

  // ---------------------------------------------------------------- DOM

  const overlay = el('div', 'ls-overlay');
  const card = el('div', 'ls-dialog fd-dialog');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', f.label);
  const title = el('div', 'ls-title', f.label);
  const fields = el('div', 'fd-fields');
  const side = el('div', 'fd-side');
  const body = el('div', 'fd-body');
  body.append(fields, side);
  card.append(title, body);
  overlay.appendChild(card);

  const buildFields = (): void => {
    fields.textContent = '';
    if (!f.params.length) fields.appendChild(el('p', 'hint', 'This filter has no settings.'));
    for (const spec of f.params) fields.appendChild(control(spec));
    fields.appendChild(el('p', 'hint', !store.selection.empty
      ? 'Filters only inside the selection, feathering included.'
      : 'Filters the whole layer.'));
    fields.appendChild(timing);
  };

  function control(spec: ParamSpec): HTMLElement {
    const r = el('label', 'ls-field');
    r.appendChild(el('span', 'ls-label', spec.label));
    const set = (v: number | boolean | string): void => { values = { ...values, [spec.key]: v }; preview(); };
    switch (spec.kind) {
      case 'range': {
        const slider = el('input');
        slider.type = 'range';
        slider.min = String(spec.min); slider.max = String(spec.max); slider.step = String(spec.step ?? 1);
        slider.value = String(values[spec.key] ?? spec.default);
        slider.setAttribute('aria-label', spec.label);
        const box = el('input');
        box.type = 'number';
        box.className = 'ls-num';
        box.min = slider.min; box.max = slider.max; box.step = slider.step;
        box.value = slider.value;
        box.setAttribute('aria-label', `${spec.label} value`);
        slider.addEventListener('input', () => { box.value = slider.value; set(Number(slider.value)); });
        box.addEventListener('input', () => {
          const n = Number(box.value);
          if (!Number.isFinite(n)) return;
          const c = Math.min(spec.max, Math.max(spec.min, n));
          slider.value = String(c);
          set(c);
        });
        r.append(slider, box, el('span', 'ls-unit', (spec.unit ?? '').trim()));
        return r;
      }
      case 'toggle': {
        const c = el('input');
        c.type = 'checkbox';
        c.checked = Boolean(values[spec.key] ?? spec.default);
        c.setAttribute('aria-label', spec.label);
        c.addEventListener('change', () => set(c.checked));
        r.appendChild(c);
        return r;
      }
      case 'color': {
        const c = el('input');
        c.type = 'color';
        c.className = 'colorpick';
        c.value = String(values[spec.key] ?? spec.default);
        c.setAttribute('aria-label', spec.label);
        c.addEventListener('input', () => set(c.value));
        r.appendChild(c);
        return r;
      }
      case 'curve': {
        r.appendChild(curveGraph(String(values[spec.key] ?? spec.default), set));
        return r;
      }
      case 'choice': {
        const s = el('select');
        for (const o of spec.options) {
          const opt = el('option');
          opt.value = o.value;
          opt.textContent = o.label;
          s.appendChild(opt);
        }
        s.value = String(values[spec.key] ?? spec.default);
        s.setAttribute('aria-label', spec.label);
        s.addEventListener('change', () => set(s.value));
        r.appendChild(s);
        return r;
      }
    }
  }

  side.append(
    button('OK', () => { void finish(true).catch((err) => { deps.status(String(err)); }); }, 'chip accent'),
    button('Cancel', () => finish(false), 'chip'),
    button('Reset', () => { values = defaultsOf(f.params); buildFields(); preview(); }, 'chip', 'Back to the default settings'),
    checkbox('Preview', previewOn, (v) => { previewOn = v; preview(); }),
  );
  if (noPreview) {
    const previewControl = side.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (previewControl) previewControl.disabled = true;
  }

  // Dragged by the title, so it can be moved off the area being judged.
  title.addEventListener('pointerdown', (ev) => {
    const r = card.getBoundingClientRect();
    const dx = ev.clientX - r.left, dy = ev.clientY - r.top;
    title.setPointerCapture(ev.pointerId);
    const move = (e: PointerEvent): void => {
      card.style.left = `${Math.max(0, e.clientX - dx)}px`;
      card.style.top = `${Math.max(0, e.clientY - dy)}px`;
      card.style.transform = 'none';
    };
    const up = (): void => { title.removeEventListener('pointermove', move); title.removeEventListener('pointerup', up); };
    title.addEventListener('pointermove', move);
    title.addEventListener('pointerup', up);
  });

  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); return; }
    if (ev.key === 'Enter' && !(ev.target instanceof HTMLSelectElement)) { ev.preventDefault(); ev.stopPropagation(); void finish(true).catch((err) => { deps.status(String(err)); }); return; }
    // Keys typed into the dialog are the dialog's, not the app's shortcuts.
    if (ev.target instanceof HTMLElement && card.contains(ev.target)) ev.stopPropagation();
  };

  async function finish(apply: boolean): Promise<void> {
    dialogAlive = false; renderVersion++;
    if (frame !== null) cancelAnimationFrame(frame);
    if (settle !== null) clearTimeout(settle);
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    open = null;
    setLiveRecipePreview(null);
    deps.setPreview(null);
    if (!apply || !store.doc.layers.includes(layer)) { deps.refresh(false); return; }
    if (deferrable(store, layer)) {
      const deferred = buildDeferredFilter(layer.surface!, f.id, values, isLocked(store.doc, layer, 'transparency'));
      if (deferred) {
        deps.history.push(f.label);
        layer.surface = deferred;
        store.emit();
        deps.refresh(false);
        rememberFilter(f.id, values);
        deps.status(`${f.label} applied.`);
        return;
      }
    }
    if (stored) {
      if (!storedGaussian(store, layer, f.id)) { deps.refresh(false); return; }
      await applyStoredGaussian(deps, layer, values);
      return;
    }
    if (tiled) {
      if (!(await applyTiledFilter(deps, layer, f, values))) deps.refresh(false);
      return;
    }
    if (useGpuPreview) {
      // The engine drew the preview, so the layer's pixels were never read here.
      const revision = deps.history.version;
      await prepareLayers([layer]);
      if (!store.layers.includes(layer) || deps.history.version !== revision) { deps.refresh(false); return; }
      store.materialize(layer);
    }
    // The preview is the result when it was made at full size, from these
    // pixels, with these settings; otherwise the filter runs now.
    const reuse = shown && shown.exact && shown.source === layer.canvas && shown.values === JSON.stringify(values);
    const source = layer.canvas, revision = deps.history.version;
    const result = reuse ? shown!.result : await runFilterAsync(f, source, values, { mask });
    if (!store.layers.includes(layer) || layer.canvas !== source || deps.history.version !== revision) return;
    if (result === layer.canvas) { deps.status('Nothing selected on this layer.'); deps.refresh(false); return; }
    commit(deps, layer, f, result);
    rememberFilter(f.id, values);
    deps.status(`${f.label} applied.`);
  }

  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(overlay);
  open = { close: () => finish(false) };
  buildFields();
  preview();
}

/** Close an open filter dialog without applying it (another edit is about to start). */
export function cancelFilterDialog(): void {
  open?.close();
}

