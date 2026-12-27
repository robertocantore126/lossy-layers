import type { BrushSettings, StrokeSample } from '../core/brush';
import type { History } from '../core/history';
import type { CursorOutline } from '../ui/brushCursor';
import type { SegmenterClient } from '../segment/client';
import type { Store } from '../core/store';
import type { Rect } from '../core/rect';
import type {
  CropFrame,
  DocAnnotation,
  EditTarget,
  Layer,
  MarqueeShape,
  PointerMods,
  PromptPoint,
  StrokeOverlay,
} from '../core/types';

/** What a tool wants drawn over the canvas, in document space. */
export interface TransformFrame {
  cx: number;
  cy: number;
  /**
   * Signed: dragging a side past the opposite one carries on into a mirror
   * image, as in Photoshop and Photopea, and a negative size is that flip.
   */
  width: number;
  height: number;
  /** Clockwise radians. */
  angle: number;
  /** Distance of the rotation handle below the top edge, in document units. */
  rotateInset: number;
  /** Currently dragged handle index (0..7 resize, 8/9 rotate), for active highlight. */
  activeHandle?: number | null;
  /** Live dimension or angle readout shown beside the box while dragging. */
  hud?: string | null;
}

/** A warp frame the tool is dragging, in document space. */
export interface WarpGuide {
  /** The layer's own quad before the warp, drawn as a reference. */
  base: readonly { x: number; y: number }[];
  /** The quad being dragged: four corners, clockwise from the top left. */
  quad: readonly { x: number; y: number }[];
  /** Puppet pins, where they sit now. */
  pins: readonly { x: number; y: number; active: boolean }[];
  /** Warp's envelope: its curves, its corners, and each edge handle with the corner it hangs from. */
  mesh?: { lines: readonly { x: number; y: number }[][]; corners: readonly { x: number; y: number }[]; handles: readonly { at: { x: number; y: number }; from: { x: number; y: number } }[] };
}

export interface SelectionGuide {
  annotations?: readonly DocAnnotation[];
  transform?: TransformFrame | null;
  warp?: WarpGuide | null;
  /** A marquee still being dragged. */
  shape: MarqueeShape | null;
  /**
   * A crop frame being dragged, in document coordinates.
   *
   * Kept apart from `shape` because the two mean opposite things: a marquee is
   * the pixels being selected and is drawn inside the picture, while a crop
   * frame is the picture's own new edge and may legitimately sit outside it.
   */
  crop?: CropFrame | null;
  /**
   * Points the object finder has been given, in document coordinates.
   *
   * Drawn on the canvas because a prompt is otherwise invisible: what comes
   * back from the model is a mask, so without the points on screen there is no
   * way to see which click produced the answer or where the next one goes.
   */
  points?: readonly PromptPoint[] | null;
  /** The object under the pointer, opaque where it covers. */
  preview: { canvas: HTMLCanvasElement; width: number; height: number; key: number } | null;
}

/** Everything a tool is allowed to reach. Tools never touch the DOM shell. */
export interface ToolContext {
  navigation?: {
    wheelMode?: 'pan' | 'zoom';
    setWheelMode?(mode: 'pan' | 'zoom'): void;
    zoomBy(factor: number, x?: number, y?: number): void;
    fit(): void;
    /** Delta in document coordinates. */
    panBy(dx: number, dy: number): void;
  };
  store: Store;
  history: History;
  brushSettings: BrushSettings;
  /**
   * Which surface of the active layer the tools write to. Already resolved:
   * it is never 'mask' unless the active layer actually has one.
   */
  target: EditTarget;
  /** The document as it is on screen, flattened. What a model should look at. */
  composite(): HTMLCanvasElement;
  compositeAsync?(): Promise<HTMLCanvasElement>;
  sampleRegionAsync?(area: Rect): Promise<HTMLCanvasElement>;
  sampleView?(x: number, y: number): [number, number, number] | null;
  /**
   * The flattened pixels of one document-space area, drawn on demand.
   *
   * For a tool that only needs a few pixels — an eyedropper picking a colour —
   * flattening the whole document is work nobody reads. Where `composite` can
   * be a picture of thousands of layers at full size, this draws only the
   * layers that reach `area`, so a sample stays cheap next to the picture.
   */
  sampleRegion?(area: Rect): HTMLCanvasElement;
  /** The object finder. Shared, so the model is loaded at most once. */
  segmenter: SegmenterClient;
  /** `fast` renders a single compression pass so dragging stays responsive. */
  requestRender(fast: boolean): void;
  /** Show pixels in place of the layer's own, without writing them (null clears). */
  setPixelPreview?(p: { layerId: number; canvas: HTMLCanvasElement; scale?: number; replace?: boolean } | null): void;
  /**
   * Layers a drag is about to move, or null when it ends. On a large document
   * they are drawn over a backdrop rendered once without them, so they follow
   * the pointer without recomposing the stack; the exact frame follows release.
   */
  liftLayers?(layers: readonly Layer[] | null, options?: { overEngine?: boolean }): void;
  /**
   * Displayed pixels per document pixel on the canvas in view.
   *
   * For a tool that hit-tests its own chrome: a grab tolerance is a distance
   * the pointer has to cover on screen, and one document pixel is only a fixed
   * fraction of that at one particular zoom.
   */
  docScale(): number;
  /**
   * Redraw the canvas chrome only.
   *
   * This is the cheap path, and a tool that highlights things as the pointer
   * moves over them has to use it: `requestRender` runs the compression stage,
   * so calling it on a hover would encode the document several times a second
   * to move a tint.
   */
  requestOverlay(): void;
  /** Rebuild the tool's own options panel, after a tool changes its settings. */
  refreshOptions(): void;
  /** One line in the status bar, for a tool that refuses (a locked layer). */
  status?(text: string): void;
  /** Mount or clear a floating DOM overlay inside the active clean viewport holder. */
  mountCanvasOverlay?(el: HTMLElement | null): void;
  /** Active-page document coordinates -> CSS coordinates relative to the clean holder. */
  documentToHolder?(x: number, y: number): { x: number; y: number };
  /** Client coordinates -> active-page document coordinates. */
  screenToDocument?(clientX: number, clientY: number): { x: number; y: number };
  /** Subscribe to viewport pan/zoom/resize changes; returns an unsubscribe callback. */
  onViewportGeometry?(fn: () => void): () => void;
}

/**
 * A tool owns pointer behaviour and its own options panel.
 *
 * Adding one means writing a file here and registering it; nothing in the UI
 * shell needs to know the tool exists.
 *
 * The pointer methods take an optional third argument so that the tools which
 * do not care about modifier keys never have to mention them.
 */
export interface Tool {
  readonly id: string;
  readonly label: string;
  /** Inner SVG markup, drawn into a 24x24 stroked viewBox by the toolbar. */
  readonly icon: string;
  readonly hint: string;
  /** Single character, matched case-insensitively. */
  readonly shortcut?: string;
  /**
   * Tools that share a group share one button in the tool strip, and the
   * button's flyout lists them. Absent: the tool's own id is its group.
   */
  readonly group?: string;

  /** Build the options panel. Called whenever the tool or selection changes. */
  buildOptions(host: HTMLElement, ctx: ToolContext): void;

  /**
   * Build the options bar's row, when it is not simply the panel again. The
   * panel then lives only in the bar's settings popover.
   */
  buildBar?(host: HTMLElement, ctx: ToolContext): void;

  /**
   * The tip outline to show at the pointer over the canvas, in screen pixels,
   * for a tool that paints with one. Absent or null: the system pointer.
   */
  brushOutline?(ctx: ToolContext): CursorOutline | null;
  /** CSS cursor name at document point `p` when hovering over the canvas. */
  cursor?(p: StrokeSample, ctx: ToolContext): string | null;

  /**
   * The tool has just been picked up.
   *
   * Where `onPointerLeave` is how a tool lets go, this is how it takes hold:
   * a tool whose chrome is a piece of state — a crop frame around the document
   * — needs to arm it against the document it just landed on, and the toolbar
   * click is the only moment that is known to have happened.
   */
  onActivate?(ctx: ToolContext): void;

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void;
  onPointerMove(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void;
  onPointerUp(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void;

  /** Movement with no button held. Only the tools that preview things want it. */
  onPointerHover?(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void;
  /** The pointer left the canvas, so anything it was lighting up should go. */
  onPointerLeave?(ctx: ToolContext): void;
  /** Discard pending selection work before undo, redo or deselect. */
  onCancel?(ctx: ToolContext): void;

  /**
   * The right button on the canvas, before the app's own use of it (paint
   * mode's fill, the context menu). Return true to claim it.
   */
  onContext?(p: StrokeSample, ctx: ToolContext): boolean;

  /** A key the tool wants first. Return true to claim it from the app. */
  onKey?(e: KeyboardEvent, ctx: ToolContext): boolean;

  /** The in-progress stroke, if this tool has one to show. */
  overlay?(): StrokeOverlay | null;

  /** Selection chrome to draw over the canvas, if this tool makes selections. */
  guide?(): SelectionGuide | null;
  /**
   * Whether a click now continues work the tool has open (a polygon, a
   * spline, a pending transform), so a double-click is the tool's own
   * "finish" and must not also start a text box.
   */
  pendingClicks?(): boolean;
}
