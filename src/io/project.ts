import { ctx2d, loadImage, newCanvas } from '../core/canvas';
import type { Store } from '../core/store';
import type { BlendMode, DocAnnotation, DocState, Layer, LayerKind } from '../core/types';
import { normalizeStyle, styleIsActive, type LayerStyle } from '../effects/style';
import { normalizeAdjustment } from '../core/adjustments';
import type { Adjustment } from '../core/types';

export const PROJECT_EXTENSION = 'lossy.json';
const FORMAT = 'lossy-layers-project';
const VERSION = 6;

interface SerialLayer {
  id: number;
  name: string;
  x: number;
  y: number;
  scale: number;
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
  lockTransparency?: boolean;
  lockPixels?: boolean;
  lockPosition?: boolean;
  lockAll?: boolean;
  passThrough?: boolean;
  collapsed?: boolean;
}

/** The format 5 fields that are plain flags, copied when true. */
const FLAGS = ['clip', 'lockTransparency', 'lockPixels', 'lockPosition', 'lockAll', 'collapsed'] as const;

interface SerialProject {
  annotations?: DocAnnotation[];
  format: typeof FORMAT;
  version: number;
  savedAt: string;
  width: number;
  height: number;
  matte: string;
  activeId: number | null;
  layers: SerialLayer[];
}

/**
 * Projects are JSON with each layer's pixels as a PNG data URL.
 *
 * PNG rather than JPEG because layers carry alpha, and a lossy intermediate
 * would quietly degrade the document every time it was reopened. The file is
 * larger for it, which is the right trade for a source document.
 */
export function serialize(doc: DocState): string {
  const layers: SerialLayer[] = doc.layers.map((l) => ({
    id: l.id,
    name: l.name,
    x: l.x,
    y: l.y,
    scale: l.scale,
    visible: l.visible,
    opacity: l.opacity,
    blend: l.blend,
    kind: l.kind,
    ...(l.kind === 'adjustment' ? { adjustment: l.adjustment } : {}),
    width: l.canvas.width,
    height: l.canvas.height,
    pixels: l.canvas.toDataURL('image/png'),
    ...(l.frame ? { frame: { x: l.frame.x, y: l.frame.y, w: l.frame.w, h: l.frame.h } } : {}),
    mask: l.mask ? l.mask.toDataURL('image/png') : null,
    maskEnabled: l.maskEnabled,
    ...(styleIsActive(l.styles) ? { styles: l.styles } : {}),
    ...(l.parent != null ? { parent: l.parent } : {}),
    ...Object.fromEntries(FLAGS.filter((f) => l[f]).map((f) => [f, true])),
    ...(l.kind === 'group' ? { passThrough: l.passThrough !== false } : {}),
  }));

  const project: SerialProject = {
    format: FORMAT,
    version: VERSION,
    savedAt: new Date().toISOString(),
    width: doc.width,
    height: doc.height,
    matte: doc.matte,
    activeId: doc.activeId,
    annotations: (doc.annotations ?? []).map(a => ({ ...a })),
    layers,
  };
  return JSON.stringify(project);
}

export class ProjectError extends Error {}

function parse(text: string): SerialProject {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProjectError('That file is not valid JSON.');
  }
  if (typeof raw !== 'object' || raw === null) {
    throw new ProjectError('That file is not a project.');
  }
  const p = raw as Partial<SerialProject>;
  if (p.format !== FORMAT) {
    throw new ProjectError('That file was not saved by Lossy Layers.');
  }
  if (typeof p.version !== 'number' || p.version > VERSION) {
    throw new ProjectError(`That project needs a newer version of the app (format ${String(p.version)}).`);
  }
  if (!Array.isArray(p.layers) || typeof p.width !== 'number' || typeof p.height !== 'number') {
    throw new ProjectError('That project is missing its document or layers.');
  }
  const byId = new Map(p.layers.map((l) => [l.id, l]));
  if (byId.size !== p.layers.length || p.layers.some((l) => !Number.isSafeInteger(l.id) || l.id < 1 || !['paint', 'image', 'group', 'adjustment'].includes(l.kind))) {
    throw new ProjectError('That project has invalid layer identities or kinds.');
  }
  for (const l of p.layers) {
    if (l.kind === 'adjustment' && !normalizeAdjustment(l.adjustment)) throw new ProjectError('That project has an unsupported or invalid adjustment.');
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
  return p as SerialProject;
}

export async function deserialize(text: string): Promise<DocState> {
  const p = parse(text);

  const layers: Layer[] = [];
  for (const s of p.layers) {
    const img = await loadImage(s.pixels);
    const canvas = newCanvas(s.width || img.naturalWidth, s.height || img.naturalHeight);
    ctx2d(canvas).drawImage(img, 0, 0);

    let mask: HTMLCanvasElement | null = null;
    if (s.mask) {
      const mimg = await loadImage(s.mask);
      mask = newCanvas(canvas.width, canvas.height);
      ctx2d(mask).drawImage(mimg, 0, 0);
    }

    const f = s.frame;
    const frame = f && [f.x, f.y, f.w, f.h].every(Number.isSafeInteger) && f.w > 0 && f.h > 0 && s.kind === 'paint' && !mask
      ? { x: f.x, y: f.y, w: f.w, h: f.h } : undefined;
    layers.push({
      id: s.id,
      name: s.name,
      canvas,
      mask,
      ...(frame ? { frame } : {}),
      maskEnabled: s.maskEnabled ?? true,
      x: s.x,
      y: s.y,
      scale: s.scale,
      visible: s.visible,
      opacity: s.opacity,
      blend: s.blend,
      kind: s.kind,
      ...(s.kind === 'adjustment' ? { adjustment: normalizeAdjustment(s.adjustment)! } : {}),
      styles: normalizeStyle(s.styles),
      ...(typeof s.parent === 'number' ? { parent: s.parent } : {}),
      ...Object.fromEntries(FLAGS.filter((f) => s[f] === true).map((f) => [f, true])),
      ...(s.kind === 'group' ? { passThrough: s.passThrough !== false } : {}),
    });
  }

  return {
    width: p.width,
    height: p.height,
    matte: p.matte ?? '#000000',
    activeId: p.activeId ?? (layers.length ? layers[layers.length - 1]!.id : null),
    layers,
    annotations: (p.annotations ?? []).map(a => ({ ...a })),
  };
}

export function projectBlob(store: Store): Blob {
  return new Blob([serialize(store.doc)], { type: 'application/json' });
}
