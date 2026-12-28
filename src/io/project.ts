import { rotationOf, scaleXOf, scaleYOf } from '../core/transform';
import { ctx2d, loadImage, newCanvas } from '../core/canvas';
import { cloneArrows, normalizeArrows } from '../core/arrows';
import { normalizeTextData } from '../core/text';
import type { BlendMode, DocAnnotation, DocArrow, DocState, Layer, LayerKind, TextData } from '../core/types';
import { normalizeLight, normalizeStyle, styleIsActive, type GlobalLight, type LayerStyle } from '../effects/style';
import { normalizeAdjustment } from '../core/adjustments';
import type { Adjustment } from '../core/types';
import { BLEND_MODES, isLayerColor } from '../core/types';

/**
 * What a project says about its document and layers, apart from pixels.
 *
 * Two formats share it. The legacy one is JSON with every layer's pixels as a
 * PNG data URL (versions 1–6, `.lossy.json`). The current one is the binary
 * container in `lossyFile.ts`, whose manifest is this same metadata with tile
 * tables where the data URLs were (version 7 on, `.lossy`).
 */

export const LEGACY_EXTENSION = 'lossy.json';
export const FORMAT = 'lossy-layers-project';
/** The last version written as JSON. The binary format's manifest starts at 7. */
export const LEGACY_VERSION = 6;

export interface SerialLayer {
  id: number;
  name: string;
  x: number;
  y: number;
  /** Added in format 9: the plane's two axes and its turn, split out of `scale`. */
  scaleX: number;
  scaleY: number;
  /** Radians, clockwise on screen, as `CanvasRenderingContext2D.rotate`. */
  rotation: number;
  /** Formats 1–8: one uniform scale. Read only; `migrateScale` turns it into the fields above. */
  scale?: number;
  visible: boolean;
  opacity: number;
  blend: BlendMode;
  kind: LayerKind;
  adjustment?: Adjustment;
  width: number;
  height: number;
  /** PNG data URL, so alpha survives a round trip. */
  pixels: string;
  /**
   * A paint layer's full extent in its pixels' coordinates, when the pixels
   * are cropped to what is painted (see `Layer.frame`). Absent otherwise, and
   * ignored by readers that predate it, which then just see a smaller layer.
   */
  frame?: { x: number; y: number; w: number; h: number };
  /** Added in format 2. Absent on version 1 files, which had no masks. */
  mask?: string | null;
  maskEnabled?: boolean;
  /** Added in format 3: the layer style, absent when the layer has none. */
  styles?: LayerStyle;
  /** Added in format 5: groups, clipping and locks, each absent when unset. */
  parent?: number;
  clip?: boolean;
  /** A cel shading layer. Older readers ignore it and keep a plain clipped layer. */
  shading?: boolean;
  lockTransparency?: boolean;
  lockPixels?: boolean;
  lockPosition?: boolean;
  lockAll?: boolean;
  passThrough?: boolean;
  collapsed?: boolean;
  /** Added in format 8: the Layers panel shows the layer's effects folded. */
  fxCollapsed?: boolean;
  /** The Layers panel's colour label; absent when none. Older readers ignore it. */
  color?: string;
  /** Editable text metadata when this layer is a live text layer. */
  text?: TextData;
}

/** The format 5 fields that are plain flags, copied when true. */
const FLAGS = ['clip', 'shading', 'lockTransparency', 'lockPixels', 'lockPosition', 'lockAll', 'collapsed', 'fxCollapsed'] as const;

interface SerialProject {
  annotations?: DocAnnotation[];
  arrows?: DocArrow[];
  format: typeof FORMAT;
  version: number;
  savedAt: string;
  width: number;
  height: number;
  matte: string;
  activeId: number | null;
  /** Added in format 8. */
  globalLight?: GlobalLight;
  /** The compression stage saved with the document. Older readers ignore it. */
  crunch?: unknown;
  /** Topic ID in a multi-topic notebook (format 11+). */
  topicId?: string;
  /** Hierarchical notebook page metadata (format 11+). */
  pageId?: string;
  title?: string;
  parentPageId?: string;
  collapsed?: boolean;
  layers: SerialLayer[];
}

/** Everything about a layer except its pixels, as both formats store it. */
export type LayerMeta = Omit<SerialLayer, 'width' | 'height' | 'pixels' | 'mask'>;

/** Everything about the document except its layers. */
export type DocMeta = Omit<SerialProject, 'layers' | 'version'>;

/**
 * Brings a layer from before format 9 up to it: one number becomes both axes.
 *
 * Called on every layer a reader accepts, so the rest of the app only ever
 * sees the two axes and a turn, and a document written by an older build
 * still opens exactly where it was drawn.
 */
export function migrateScale(l: { scaleX?: number; scaleY?: number; rotation?: number; scale?: number }): void {
  if (typeof l.scaleX === 'number' && typeof l.scaleY === 'number') {
    if (!Number.isFinite(l.rotation)) l.rotation = 0;
    return;
  }
  const one = typeof l.scale === 'number' && Number.isFinite(l.scale) && l.scale > 0 ? l.scale : 1;
  l.scaleX = one;
  l.scaleY = one;
  l.rotation = 0;
}

export function layerMeta(l: Layer): LayerMeta {
  return {
    id: l.id,
    name: l.name,
    x: l.x,
    y: l.y,
    scaleX: scaleXOf(l),
    scaleY: scaleYOf(l),
    rotation: rotationOf(l),
    visible: l.visible,
    opacity: l.opacity,
    blend: l.blend,
    kind: l.kind,
    ...(l.kind === 'adjustment' ? { adjustment: l.adjustment } : {}),
    ...(l.frame ? { frame: { x: l.frame.x, y: l.frame.y, w: l.frame.w, h: l.frame.h } } : {}),
    maskEnabled: l.maskEnabled,
    ...(styleIsActive(l.styles) ? { styles: l.styles } : {}),
    ...(l.parent != null ? { parent: l.parent } : {}),
    ...Object.fromEntries(FLAGS.filter((f) => l[f]).map((f) => [f, true])),
    ...(l.kind === 'group' ? { passThrough: l.passThrough !== false } : {}),
    ...(l.color ? { color: l.color } : {}),
    ...(l.text ? { text: { ...l.text } } : {}),
  };
}

export function docMeta(doc: DocState): DocMeta {
  return {
    format: FORMAT,
    savedAt: new Date().toISOString(),
    width: doc.width,
    height: doc.height,
    matte: doc.matte,
    activeId: doc.activeId,
    annotations: (doc.annotations ?? []).map(a => ({ ...a })),
    ...(doc.arrows?.length ? { arrows: cloneArrows(doc.arrows) } : {}),
    ...(doc.globalLight ? { globalLight: { ...doc.globalLight } } : {}),
    ...(doc.crunch !== undefined ? { crunch: doc.crunch } : {}),
    ...(doc.topicId ? { topicId: doc.topicId } : {}),
    ...(doc.pageId ? { pageId: doc.pageId } : {}),
    ...(doc.title ? { title: doc.title } : {}),
    ...(doc.parentPageId ? { parentPageId: doc.parentPageId } : {}),
    ...(doc.collapsed ? { collapsed: true } : {}),
  };
}

/**
 * A legacy project. PNG rather than JPEG because layers carry alpha, and a
 * lossy intermediate would quietly degrade the document every reopen.
 *
 * The app no longer saves this: one string holding every layer runs into the
 * engine's string limit on a large document, and the PNG encodes run one
 * after the other on the main thread. The regression pages still use it.
 */
export function serialize(doc: DocState): string {
  const layers: SerialLayer[] = doc.layers.map((l) => ({
    ...layerMeta(l),
    width: l.canvas.width,
    height: l.canvas.height,
    pixels: l.canvas.toDataURL('image/png'),
    mask: l.mask ? l.mask.toDataURL('image/png') : null,
  }));
  const project: SerialProject = { ...docMeta(doc), version: LEGACY_VERSION, layers };
  return JSON.stringify(project);
}

export class ProjectError extends Error {}

/**
 * Checks a parsed project's header and layer metadata, for either format.
 * Pixels are each format's own business.
 */
export function checkProject<L extends LayerMeta>(raw: unknown, maxVersion: number): DocMeta & { version: number; layers: L[] } {
  if (typeof raw !== 'object' || raw === null) {
    throw new ProjectError('That file is not a project.');
  }
  const p = raw as Partial<DocMeta & { version: number; layers: L[] }>;
  if (p.format !== FORMAT) {
    throw new ProjectError('That file was not saved by Lossy.');
  }
  if (typeof p.version !== 'number' || !Number.isSafeInteger(p.version) || p.version < 1 || p.version > maxVersion) {
    throw new ProjectError(`That project needs a newer version of the app (format ${String(p.version)}).`);
  }
  if (!Array.isArray(p.layers) || !Number.isSafeInteger(p.width) || !Number.isSafeInteger(p.height) || p.width! <= 0 || p.height! <= 0 || p.width! > 32767 || p.height! > 32767) {
    throw new ProjectError('That project has invalid document dimensions or layers.');
  }
  if (p.matte !== undefined && typeof p.matte !== 'string') {
    throw new ProjectError('That project has invalid document metadata.');
  }
  const byId = new Map(p.layers.map((l) => [l.id, l]));
  if (byId.size !== p.layers.length || p.layers.some((l) => !Number.isSafeInteger(l.id) || l.id < 1 || !['paint', 'image', 'group', 'adjustment'].includes(l.kind))) {
    throw new ProjectError('That project has invalid layer identities or kinds.');
  }
  // The active layer is not checked here: a notebook's manifest names the active
  // page's one while its layers are listed per page (validateOnce checks each).
  for (const l of p.layers) {
    // Formats before 9 carry one scale; every reader sees the two axes.
    migrateScale(l);
    if (
      typeof l.name !== 'string' ||
      typeof l.visible !== 'boolean' ||
      ![l.x, l.y, l.scaleX, l.scaleY, l.opacity].every(Number.isFinite) ||
      (l.rotation !== undefined && !Number.isFinite(l.rotation)) ||
      l.scaleX === 0 || l.scaleY === 0 ||
      l.opacity < 0 || l.opacity > 1 ||
      !BLEND_MODES.includes(l.blend)
    ) {
      throw new ProjectError('That project has invalid layer metadata.');
    }
    if (l.frame && (![l.frame.x, l.frame.y, l.frame.w, l.frame.h].every(Number.isFinite) || l.frame.w <= 0 || l.frame.h <= 0)) {
      throw new ProjectError('That project has an invalid layer frame.');
    }
    if (l.kind === 'adjustment' && !normalizeAdjustment(l.adjustment)) throw new ProjectError('That project has an unsupported or invalid adjustment.');
    if (l.text !== undefined && !normalizeTextData(l.text)) throw new ProjectError('That project has invalid text layer metadata.');
    const seen = new Set([l.id]);
    let parent = l.parent;
    while (parent != null) {
      const g = byId.get(parent);
      if (!g || g.kind !== 'group' || seen.has(parent) || seen.size >= 64) {
        throw new ProjectError('That project has an invalid or excessively deep layer group tree.');
      }
      seen.add(parent);
      parent = g.parent;
    }
  }
  if (p.annotations !== undefined && (!Array.isArray(p.annotations) || p.annotations.some(a =>
    !a || !Number.isSafeInteger(a.id) || a.id < 1 || !['note', 'count'].includes(a.kind) ||
    !Number.isFinite(a.x) || !Number.isFinite(a.y) || typeof a.text !== 'string') ||
    new Set(p.annotations.map(a => a.id)).size !== p.annotations.length)) {
    throw new ProjectError('That project has invalid annotations.');
  }
  if (p.arrows !== undefined) {
    const normalized = normalizeArrows(p.arrows);
    if (!normalized) throw new ProjectError('That project has invalid arrows.');
    p.arrows = normalized;
  }
  return p as DocMeta & { version: number; layers: L[] };
}

export function layerFromMeta(s: LayerMeta, canvas: HTMLCanvasElement, mask: HTMLCanvasElement | null): Layer {
  const f = s.frame;
  const frame = f && [f.x, f.y, f.w, f.h].every(Number.isSafeInteger) && f.w > 0 && f.h > 0 && s.kind === 'paint' && !mask
    ? { x: f.x, y: f.y, w: f.w, h: f.h } : undefined;
  const text = s.text !== undefined ? normalizeTextData(s.text) : null;
  return {
    id: s.id,
    name: s.name,
    canvas,
    mask,
    ...(frame ? { frame } : {}),
    maskEnabled: s.maskEnabled ?? true,
    x: s.x,
    y: s.y,
    scaleX: s.scaleX,
    scaleY: s.scaleY,
    rotation: rotationOf(s),
    visible: s.visible,
    opacity: s.opacity,
    blend: s.blend,
    kind: s.kind,
    ...(s.kind === 'adjustment' ? { adjustment: normalizeAdjustment(s.adjustment)! } : {}),
    styles: normalizeStyle(s.styles),
    ...(typeof s.parent === 'number' ? { parent: s.parent } : {}),
    ...Object.fromEntries(FLAGS.filter((f) => s[f] === true).map((f) => [f, true])),
    ...(s.kind === 'group' ? { passThrough: s.passThrough !== false } : {}),
    ...(isLayerColor(s.color) ? { color: s.color } : {}),
    ...(text ? { text } : {}),
  };
}

export function docFromMeta(p: DocMeta, layers: Layer[]): DocState {
  return {
    width: p.width,
    height: p.height,
    matte: p.matte ?? '#000000',
    activeId: p.activeId ?? (layers.length ? layers[layers.length - 1]!.id : null),
    layers,
    annotations: (p.annotations ?? []).map(a => ({ ...a })),
    ...(p.arrows?.length ? { arrows: cloneArrows(p.arrows) } : {}),
    ...(p.globalLight !== undefined ? { globalLight: normalizeLight(p.globalLight) } : {}),
    ...(p.crunch !== undefined ? { crunch: p.crunch } : {}),
    ...(typeof p.topicId === 'string' && p.topicId ? { topicId: p.topicId } : {}),
    ...(typeof p.pageId === 'string' && p.pageId ? { pageId: p.pageId } : {}),
    ...(typeof p.title === 'string' && p.title ? { title: p.title } : {}),
    ...(typeof p.parentPageId === 'string' && p.parentPageId ? { parentPageId: p.parentPageId } : {}),
    ...(p.collapsed === true ? { collapsed: true } : {}),
  };
}

export async function deserialize(text: string): Promise<DocState> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProjectError('That file is not valid JSON.');
  }
  const p = checkProject<SerialLayer>(raw, LEGACY_VERSION);

  const layers: Layer[] = [];
  for (const s of p.layers) {
    const img = await loadImage(s.pixels);
    const canvas = newCanvas(s.width || img.naturalWidth, s.height || img.naturalHeight);
    ctx2d(canvas).drawImage(img, 0, 0);

    let mask: HTMLCanvasElement | null = null;
    if (s.mask) {
      const mimg = await loadImage(s.mask);
      // A group's mask covers the document; its raster is a 1×1 placeholder.
      mask = s.kind === 'group' ? newCanvas(mimg.naturalWidth, mimg.naturalHeight) : newCanvas(canvas.width, canvas.height);
      ctx2d(mask).drawImage(mimg, 0, 0);
    }
    layers.push(layerFromMeta(s, canvas, mask));
  }
  return docFromMeta(p, layers);
}
