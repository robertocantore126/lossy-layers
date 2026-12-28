import type { TiledSurface } from './tiles/surface';
import type { Rect } from './rect';
/** Shared vocabulary for the whole editor. */

import type { GlobalLight, LayerStyle } from '../effects/style';

/** Canvas composite operations we expose as layer blend modes. */
export type BlendMode =
  | 'source-over'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'lighten'
  | 'darken'
  | 'difference'
  | 'exclusion'
  | 'hard-light'
  | 'soft-light'
  | 'color-dodge'
  | 'color-burn'
  | 'lighter'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity';

export const BLEND_MODES: readonly BlendMode[] = [
  'source-over', 'multiply', 'screen', 'overlay', 'lighten', 'darken',
  'difference', 'exclusion', 'hard-light', 'soft-light', 'color-dodge',
  'color-burn', 'lighter',
  // The component modes, last as in Photoshop: each takes one property from
  // the layer (its hue, its saturation, both, or its luminosity) and the rest
  // from what is underneath.
  'hue', 'saturation', 'color', 'luminosity',
];

export const BLEND_LABELS: Record<BlendMode, string> = {
  'source-over': 'Normal',
  'multiply': 'Multiply',
  'screen': 'Screen',
  'overlay': 'Overlay',
  'lighten': 'Lighten',
  'darken': 'Darken',
  'difference': 'Difference',
  'exclusion': 'Exclusion',
  'hard-light': 'Hard light',
  'soft-light': 'Soft light',
  'color-dodge': 'Dodge',
  'color-burn': 'Burn',
  'lighter': 'Add',
  'hue': 'Hue',
  'saturation': 'Saturation',
  'color': 'Color',
  'luminosity': 'Luminosity',
};

/**
 * `group` is a folder: no pixels of its own (a 1×1 empty canvas), its
 * contents are the layers whose `parent` is its id.
 */
export type LayerKind = 'image' | 'paint' | 'group' | 'adjustment';

export type TextAlign = 'left' | 'center' | 'right';

export type TextShapeKind =
  | 'rounded'
  | 'rect'
  | 'capsule'
  | 'ellipse'
  | 'circle'
  | 'diamond'
  | 'hexagon'
  | 'triangle'
  | 'parallelogram'
  | 'process'
  | 'document'
  | 'cylinder'
  | 'note'
  | 'callout'
  | 'cloud'
  | 'star'
  | 'arrowRight'
  | 'doubleArrow'
  | 'trapezoid'
  | 'step'
  | 'octagon';

export interface TextShapeData {
  kind: TextShapeKind;
  width: number;
  height: number;
  fill: string;
  stroke: string;
  strokeWidth: number;
}

export interface TextData {
  content: string;
  font: string;
  size: number;
  weight: 'normal' | 'bold';
  italic: boolean;
  color: string;
  align: TextAlign;
  /** Line-height multiplier (e.g. 1.25). */
  lineHeight: number;
  /** Extra letter spacing in px (e.g. 0). */
  letterSpacing: number;
  /** Wrapping box width in px, or null for unwrapped point text. */
  boxWidth: number | null;
  /** Optional explicit box height in px for plain text vertical alignment (R-node style). */
  boxHeight?: number | null;
  /**
   * Formatted text (a paste from Word, a web page, R-node; or Ctrl+B/I/U in
   * the editor). Absent when the text is plain; when present, `content` is
   * its plain text, kept for the layer's name and older readers.
   */
  runs?: TextRun[];
  /** When set, this text layer renders inside a vector diagram shape container. */
  shape?: TextShapeData;
}

/** A stretch of text in one format; R-node's run, with `size` a multiple of the layer's size. */
export interface TextRun {
  text: string;
  /** true or false where it differs from the layer's own weight; absent: the layer's. */
  bold?: boolean;
  /** As `bold`, for italic. */
  italic?: boolean;
  underline?: boolean;
  /** #hex; absent: the layer's colour. */
  color?: string;
  /** Times the layer's font size (a heading is ~1.6). Absent: 1. */
  size?: number;
  /** Extra space above the paragraph this run starts. */
  paraGap?: boolean;
  /** This run starts a bullet item at this depth (1 = top level). */
  listIndent?: number;
}

/** Immutable, serializable parameters. Replace the whole object when editing. */
export interface Adjustment {
  filterId: string;
  values: ParamValues;
}

/** Which surface of a layer the tools write to. */
export type EditTarget = 'pixels' | 'mask';

export interface Layer {
  surface?: TiledSurface;
  maskSurface?: TiledSurface;
  id: number;
  name: string;
  /** The layer's own pixels, at its own natural size. */
  canvas: HTMLCanvasElement;
  /**
   * Optional alpha mask, same size as `canvas`.
   *
   * Stored as an alpha channel rather than greyscale: opaque means the layer
   * shows, transparent means it is hidden, and the compositor applies it with
   * one `destination-in`. Painting the mask never touches the layer's own
   * pixels, which is the whole point of blending a collage this way.
   */
  mask: HTMLCanvasElement | null;
  /** A mask can be held without being applied, so you can compare. */
  maskEnabled: boolean;
  /**
   * The layer's full extent in `canvas` coordinates, when `canvas` has been
   * cropped to its content (see `Store.settle`). Absent means the canvas is
   * the whole layer. Anything that cares about the layer's size or corner
   * calls `Store.uncrop` first, so cropping never changes behaviour.
   */
  frame?: Rect;
  /** Placement in document space. */
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  visible: boolean;
  /** 0..1 */
  opacity: number;
  blend: BlendMode;
  kind: LayerKind;
  adjustment?: Adjustment;
  /**
   * Layer style (drop shadow, bevel, stroke…), computed from the layer's shape
   * at composite time. Immutable: replace it, never mutate it — history
   * snapshots share it by reference. Absent means no effects.
   */
  styles?: LayerStyle | null;
  /**
   * The group this layer is in, or absent/null at the top level. The stack is
   * still one bottom-first array: a group's contents are the layers that
   * name it, in their array order, and the group sits where its own index
   * puts it among its siblings. All fields below are plain values, so the
   * history's shallow copies keep them exact.
   */
  parent?: number | null;
  /**
   * Clipped to the layer below: shows only where the nearest unclipped layer
   * under it in the same group has pixels (Photoshop's clipping mask).
   */
  clip?: boolean;
  /** A shading layer: the cel pens paint here, reading the colours of what it sits on. */
  shading?: boolean;
  /** Painting keeps the layer's transparency: only existing pixels change. */
  lockTransparency?: boolean;
  /** No tool or filter may change the layer's pixels. */
  lockPixels?: boolean;
  /** The layer cannot be moved or transformed. */
  lockPosition?: boolean;
  /**
   * Everything locked; the canvas also ignores the layer — a click passes
   * through it, so it can only be picked in the Layers panel.
   */
  lockAll?: boolean;
  /** Groups: blend straight into what is below (true, the default) or as one isolated image. */
  passThrough?: boolean;
  /** Groups: contents hidden in the Layers panel. */
  collapsed?: boolean;
  /** Its effects are folded away in the Layers panel. View state: not an edit, never in history. */
  fxCollapsed?: boolean;
  /** Photoshop's colour label in the Layers panel. Absent: no colour. */
  color?: LayerColor;
  /** Editable text metadata when this layer is a live text layer. */
  text?: TextData;
  /**
   * Solid CSS fill colour for a plain background in non-tiled mode, avoiding
   * allocating a full-document pixel canvas until something paints on it.
   */
  solidFill?: string;
}

/** The Layers panel's colour labels, Photoshop's seven. */
export const LAYER_COLORS = [
  { value: 'red', label: 'Red', css: '#c8504b' },
  { value: 'orange', label: 'Orange', css: '#d4813a' },
  { value: 'yellow', label: 'Yellow', css: '#c8b23c' },
  { value: 'green', label: 'Green', css: '#5a9e4b' },
  { value: 'blue', label: 'Blue', css: '#4b7fc0' },
  { value: 'violet', label: 'Violet', css: '#8a62b8' },
  { value: 'gray', label: 'Gray', css: '#8a8a8a' },
] as const;
export type LayerColor = typeof LAYER_COLORS[number]['value'];
export function isLayerColor(v: unknown): v is LayerColor {
  return LAYER_COLORS.some((c) => c.value === v);
}

/** Non-printing document annotations. Markers are canvas chrome, never artwork. */
export interface DocAnnotation {
  id: number;
  kind: 'note' | 'count';
  x: number;
  y: number;
  text: string;
}

export type ConnectorStyle = 'curved' | 'straight' | 'elbow';
export type ArrowHead = 'none' | 'triangle' | 'open' | 'diamond' | 'circle';
export type ArrowLineStyle = 'solid' | 'dashed' | 'dotted';

/** Point on an attached layer's box border in normalized 0..1 coordinates. */
export interface ArrowAnchor {
  x: number;
  y: number;
}

/** Endpoint of a `DocArrow`: attached to a layer (optionally pinned at `anchor`), or free at `(x, y)`. */
export interface ArrowEndpoint {
  layerId?: number;
  anchor?: ArrowAnchor;
  x: number;
  y: number;
}

/** Diagram / connector arrow in document space (modeled after R-node's Relationship). */
export interface DocArrow {
  id: string;
  from: ArrowEndpoint;
  to: ArrowEndpoint;
  connector?: ConnectorStyle;
  lineStyle?: ArrowLineStyle;
  startArrow?: ArrowHead;
  endArrow?: ArrowHead;
  color?: string;
  width?: number;
  label?: string;
  /** Bend / control offsets relative to `boxesMid(fromRect, toRect)` in document space. */
  waypoints?: ArrowAnchor[];
  labelOffset?: ArrowAnchor;
}

export interface DocState {
  /** Temporary packed-project preview while visible tiles load. */
  preview?: HTMLCanvasElement;
  annotations?: DocAnnotation[];
  arrows?: DocArrow[];
  width: number;
  height: number;
  /** JPEG has no alpha, so erased areas fall through to this. */
  matte: string;
  /** Bottom-first, matching paint order. */
  layers: Layer[];
  activeId: number | null;
  /** Shared by the effects set to Use Global Light; Photoshop's 120° / 30° when absent. */
  globalLight?: GlobalLight;
  /** The compression stage from the file, as stored; `normalizeCrunch` makes it usable. */
  crunch?: unknown;
  /** Topic ID this page belongs to, if grouped in the notebook. */
  topicId?: string | null;
  /** Stable unique ID for linking subpages in hierarchical notebooks. */
  pageId?: string;
  /** Optional custom page title displayed in the Pages panel and exports. */
  title?: string;
  /** Parent page's `pageId` when nested as a subpage (pretext document hierarchy). */
  parentPageId?: string | null;
  /** Whether nested subpages are collapsed in the Pages panel. */
  collapsed?: boolean;
}

/** One question of a chapter quiz (`Topic.quizzes`). Exactly four answers. */
export interface QuizQuestion {
  q: string;
  answers: string[];
  correct: number;
  explain?: string;
  /** Chapter page/layer outline identifiers that support this question. */
  sourceNodeIds?: string[];
}

/** A quiz carried by a chapter (`Topic`), opened from the chapter's menu. */
export interface QuizInfo {
  id: string;
  name?: string;
  questions: QuizQuestion[];
  score?: { last: number; best: number; attempts: number };
  lastAnswers?: number[];
}

/** Flashcard self-rating: red "don't know", yellow "partly", green "know it". */
export type FlashcardRating = 'red' | 'yellow' | 'green';

export interface Flashcard {
  topic?: string;
  term: string;
  definition: string;
  rating?: FlashcardRating;
}

export interface FlashcardDeck {
  id: string;
  name?: string;
  cards: Flashcard[];
}

/** A named group of contiguous pages in a notebook (displayed as a Chapter). */
export interface Topic {
  id: string;
  name: string;
  collapsed?: boolean;
  quizzes?: QuizInfo[];
  flashcards?: FlashcardDeck[];
  showQuizMistakes?: boolean;
}

/** Multi-page notebook state: each page is a complete DocState. */
export interface Notebook {
  pages: DocState[];
  active: number;
  topics?: Topic[];
}

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

/**
 * A crop frame, in document coordinates.
 *
 * Before it is applied it is a rectangle on the picture and may reach past the
 * document edges, because dragging one outward is how canvas is added. Once
 * applied it *is* the document: `x` and `y` become the new origin, and every
 * layer is moved by their negation.
 */
export interface CropFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * A point given to the object finder.
 *
 * Positive keeps what sits under it, negative rejects it. This is a gesture
 * rather than document state: the model is re-asked whenever the set changes,
 * and nothing about the picture moves because a point was placed — the tool
 * keeps the set, which is why leaving the canvas must not throw it away.
 */
export interface PromptPoint {
  x: number;
  y: number;
  positive: boolean;
}

/**
 * The keys that change what a gesture means.
 *
 * Read at pointer-down and held for the whole gesture, the same way a paint
 * stroke locks its opacity: working out mid-drag that Shift went up would
 * change what is being built rather than what it becomes.
 */
export interface PointerMods {
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** Ctrl (Photoshop's ⌘ on Windows): the Move tool's Auto-Select inverts while it is held. */
  ctrl?: boolean;
}

/**
 * A marquee still being dragged, in document coordinates.
 *
 * A polygon is flat `[x0, y0, x1, y1, …]` because a lasso can carry thousands
 * of points and this is handed over on every pointer move.
 */
export type MarqueeShape =
  | { kind: 'rect'; x: number; y: number; width: number; height: number }
  | { kind: 'polygon'; points: readonly number[]; open?: boolean; checkpoints?: readonly number[] };

/**
 * A stroke in progress. The compositor draws it over its layer without
 * committing, so the layer's pixels stay untouched until the pointer lifts.
 */
export interface StrokeOverlay {
  layerId: number;
  buffer: HTMLCanvasElement;
  originX?: number;
  originY?: number;
  /** Whether the stroke lands on the layer's pixels or on its mask. */
  target: EditTarget;
  /** How the buffer merges into that surface. */
  mode: GlobalCompositeOperation;
  alpha: number;
  /**
   * The part of the buffer drawn since the compositor last asked, in layer
   * pixels, or null if nothing was. Lets a frame redraw a brush dab's worth
   * of the document instead of the whole layer. Leave it out and every frame
   * redraws the whole layer, as before.
   */
  takeDirty?(): Rect | null;
  /**
   * Changes whenever the buffer may hold new pixels. The buffer canvas keeps
   * its identity through a stroke, so a renderer that keys finished frames
   * (the view worker) cannot otherwise tell the stroke moved on.
   */
  version?(): number;
  /** Everything the stroke has touched so far, in layer pixels, or null if nothing. */
  bounds?(): Rect | null;
  /** Optional 1-byte coverage reader for GPU StrokeShader (Part 8.3). */
  coverage?: {
    /** Stable stroke token so the GPU engine recognizes continuing frames of the same stroke. */
    token: object;
    width: number;
    height: number;
    colorWord: number;
    readMask(area: Rect): Uint8Array;
  };
}

/** Parameters a tool or filter exposes to the options panel. */
export type ParamSpec =
  | { kind: 'range'; key: string; label: string; min: number; max: number; step?: number; unit?: string; default: number }
  | { kind: 'toggle'; key: string; label: string; default: boolean }
  | { kind: 'color'; key: string; label: string; default: string }
  | { kind: 'choice'; key: string; label: string; options: { value: string; label: string }[]; default: string }
  | { kind: 'curve'; key: string; label: string; default: string };

export type ParamValues = Record<string, number | boolean | string>;

export function defaultsOf(specs: readonly ParamSpec[]): ParamValues {
  const out: ParamValues = {};
  for (const s of specs) out[s.key] = s.default;
  return out;
}
