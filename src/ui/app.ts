import { performanceDialog } from './performance';
import { purgeMips } from '../core/mips';
import { tileStats, evictPageTiles } from '../core/tiles/residency';
import { scratchBytes } from '../core/tiles/scratch';
import { wasmTier, wasmTierEnabled } from '../core/tiles/wasmTier';
import { GPUCompositor } from '../gpu/compositor';
import ViewWorker from '../core/view.worker?worker&inline';
import {setViewWorkerFactory} from '../core/viewWorker';
setViewWorkerFactory(()=>new ViewWorker());
import EngineWorker from '../gpu/engine.worker?worker&inline';
import {setEngineWorkerFactory} from '../gpu/engineClient';
setEngineWorkerFactory(()=>new EngineWorker());
import { maskRef, prepareLayers, snapshotLayer, pinLayers, rasterRef } from '../core/tiles/layer';
import { onTilesReady } from '../core/tiles/surface';
import { streamJpeg } from '../pipeline/streamEncode';
import { codecForEncoder } from '../pipeline/wasmCodec';
import { flag } from '../core/flags';
import { CellCache } from '../pipeline/cellCache';
import { blockLocal, type CellSource } from '../pipeline/crunch';
import { onMipReady } from '../core/mips';
import { bytesByCategory } from '../core/memory';
import { defaultBrush, type BrushSettings, type StrokeSample } from '../core/brush';
import { recall, remember } from '../core/brush-memory';
import { setBrushCursor } from './brushCursor';
import { onRegistryChanged } from '../core/registryEvents';
import { registerCommand } from '../commands/registry';
import { PluginManager } from '../plugins/manager';
import { aiPrompt, copyText, installFile, openPluginManager, pickPluginFile } from '../plugins/panel';
import { heapMb, tracer, Track } from '../core/trace';
import { copyCanvas, ctx2d, formatBytes, markDirty, newCanvas, newReadableCanvas, resizeCanvas, toBlob } from '../core/canvas';
import { Compositor, toLayerSpace } from '../core/compositor';
import { History } from '../core/history';
import { traceMask } from '../core/outline';
import { surfacePreview } from '../core/selectionTiles';
import { canvasSelectionClip, SelectionClipUnavailable } from '../tools/clip';
import { CanvasWall } from '../core/tiles/surface';
import { Store } from '../core/store';
import type { ArrowAnchor, ArrowEndpoint, DocArrow, DocState, EditTarget, Layer, Notebook, Point, PointerMods, QuizQuestion, TextData } from '../core/types';
import {
  anchorPoint,
  arrowRoute,
  bendHandles,
  borderAnchor,
  cloneArrow,
  connectHandles,
  dragElbowSegment,
  hitTestArrow,
  layerArrowBox,
  NEW_ARROW_DEFAULTS,
  resolveEndpointRect,
  worldWaypoints,
  type ArrowPt,
  type ArrowRect,
  type BendHandle,
} from '../core/arrows';
import {
  chapterMistakeTargets,
  chapterStudyOutline,
  parseQuiz,
  quizClipText,
  quizSearchTiers,
} from '../core/quiz';
import { flashcardsClipText, parseFlashcards } from '../core/flashcards';
import { rect, union, type Rect } from '../core/rect';
import { boundsOf, layerToDoc, matrixOf, placementOf, rotationOf } from '../core/transform';
import { SegmenterClient } from '../segment/client';
import { registerBuiltinFilters } from '../filters/builtin';
import { allFilters, getFilter } from '../filters/registry';
import { adjustmentFilters } from '../core/adjustments';
import { acceptFiles, asFile, IMAGE_TYPES, isLegacyProject, isProject, projectName, toInputFiles, type InputFile } from '../io/files';
import { deserialize, serialize } from '../io/project';
import { PROJECT_EXTENSION, findRecoverableOffset, previewSide, readNotebook, recoverNotebook, writeNotebook, writeNotebookBytes, commitProject, preserveProjectSource, forgetProjectSource, projectAppendOffset, validateProject } from '../io/lossyFile';
import { clearRecoverySnapshot } from '../io/recovery';
import { wholeAsBlob } from '../io/bytes';
import { SaveProgress } from './saveProgress';
import { chooseCleanExport, cleanExtension } from './exportImage';
import { choosePdfExport } from './exportPdf';
import { PagePreviews } from './pagePreviews';
import { QUICK_TOOLS, openQuickInsert, type QuickShape } from './quickInsert';
import { DEFAULT_SHAPE_SIZES, SHAPE_LABELS } from '../core/diagramShapes';
import { buildPdf, parsePageRange, type PdfBookmarkInput, type PdfPageInput } from '../io/pdfWriter';
import { copyNotebookTextToClipboard, exportNotebookText, exportPageText, exportTopicText } from '../core/notebookText';
import { findInNotebook, replaceMatchInTextData, type FindMatch } from '../core/notebookFind';
import { renderTextToCanvas, rerenderTextLayer, shapeInnerWidth, textLayerName, textPadding } from '../core/text';
import { runsFormatted, runsToPlain } from '../core/richText';
import { clipboardRuns } from '../tools/textRich';
import { FindBar } from './findBar';
import { QuizWindowController } from './quizWindow';
import { FlashcardWindowController } from './flashcardWindow';
import { openCanvasContextMenu } from './canvasContextMenu';
import { closeArrowContextMenu, openArrowContextMenu } from './arrowContextMenu';
import { OpenProgress } from './openProgress';
import { Diagnostics } from './diagnostics';
import { saveFile } from '../io/save';
import { canWrite, dropHandles, fileInfo, pickOpen, pickSave, writeTo } from '../io/fileAccess';
import { registerBuiltinCodecs } from '../pipeline/builtinCodecs';
import { allCodecs, getCodec } from '../pipeline/codecs';
import { crunch, crunchFingerprint, defaultCrunch, loadCrunchSettings, normalizeCrunch, paramsFor, saveCrunchSettings, type CrunchSettings } from '../pipeline/crunch';
import { registerTool, allTools, getTool, toolForShortcut } from '../tools/registry';
import { brushTool, eraserTool, featherBrushTool, featherEraserTool, inkPenTool, pixelBrushTool } from '../tools/paint';
import { celHighlightTool, celShadowTool } from '../tools/celShade';
import { splineBrushTool } from '../tools/splineBrush';
import { rgbOf, saiCurveTool, saiLineTool, saiPenTool } from '../tools/saiLinework';
import { saiFill, saiZone } from '../core/sai/fill';
import { ZoneAirbrush } from '../tools/saiAirbrush';
import { cropTool } from '../tools/crop';
import { moveTool } from '../tools/move';
import { transformTool } from '../tools/transform';
import { descendantsOf, isLocked, isShown } from '../core/layerTree';

/**
 * The tools that write the active layer's pixels: refused on a group or a
 * pixel-locked layer, and kept inside existing pixels under Lock Transparent
 * Pixels.
 */
const PIXEL_TOOLS = new Set([
  'brush', 'eraser', 'pixel-brush', 'ink-pen', 'feather-brush', 'feather-eraser', 'gradient', 'paint-bucket', 'magic-eraser',
  'clone-stamp', 'healing-brush', 'spot-healing', 'blur', 'sharpen', 'smudge',
  'dodge', 'burn', 'sponge', 'background-eraser', 'history-brush',
  'rectangle-shape', 'ellipse-shape', 'triangle-shape', 'polygon-shape', 'line-shape', 'custom-shape',
  'sai-curve', 'sai-line', 'sai-pen',
]);

/** Sentinel used on startup before any tool is picked from the strip. */
const idleTool: Tool = {
  id: 'none',
  label: '',
  icon: '',
  hint: 'Pick a tool, or double-click the canvas to insert text or a shape.',
  buildOptions(host) {
    host.append(el('span', 'hint', 'No tool selected — pick a tool or double-click the canvas.'));
  },
  cursor: () => 'default',
  onPointerDown() {},
  onPointerMove() {},
  onPointerUp() {},
};
import { handTool, zoomTool } from '../tools/navigation';
import { paintBucketTool, magicEraserTool, eyedropperTool } from '../tools/fill';
import { noteColour, offeredColours, paintMode, PAINT_MODE_BRUSHES, setPaintMode, type PaintModePen } from '../tools/paintMode';
import { areaOnLayer, fillArea, referenceDoc } from '../tools/paintFill';
import { retouchTools } from '../tools/retouch';
import { shapeTools } from '../tools/shapes';
import { textTool } from '../tools/text';
import { rulerTool } from '../tools/ruler';
import { magneticLassoTool } from '../tools/magneticLasso';
import { noteTool, countTool } from '../tools/annotations';
import { historyBrushTool } from '../tools/historyBrush';
import { gradientTool } from '../tools/gradient';
import { ellipseMarqueeTool, lassoTool, polygonLassoTool, rectMarqueeTool } from '../tools/marquee';
import { objectSelectionTool as objectSelect, selectSubject } from '../tools/objectSelect';
import { magicWandTool, quickSelectionTool } from '../tools/wand';
import { openColorRange } from './colorRange';
import { openSelectAndMask } from './selectAndMask';
import type { Tool, ToolContext } from '../tools/types';
import { button, el, sign } from './controls';
import { askNumber } from './askNumber';
import { askForm } from './askForm';
import { askSaveChanges } from './askSaveChanges';
import { MenuBar } from './menu';
import { closePopups, openPopup, popupAnchor } from './popMenu';
import { registerBuiltinCommands, pasteFile, pasteResolved } from '../commands/builtin';
import { ClipStore } from '../commands/clipboard';
import { commandForKey, getCommand } from '../commands/registry';
import type { Command, CommandContext } from '../commands/types';
import type { ArrowOverlayChrome, RangePreview, SelectionChrome } from './selectionOverlay';
import type { EngineTransformBox } from '../gpu/transformOverlay';
// Engine 2 is loaded lazily only when `?perf=engine2` is explicitly enabled,
// keeping the canonical pipeline free of Engine 2 bridge/bundle overhead.
type LazyEngine2Bridge = {
  tryRender(
    doc: DocState,
    view: { rect: Rect; scale: number },
    transformBox: Parameters<App['gpuTransformBox']>[0],
    docScale: number,
  ): boolean;
};
import type { TransformFrame } from '../tools/types';
import { CrunchPanel } from './crunchPanel';
import { GeneratePanel } from './generatePanel';
import { applyFilter, autoAdjust, cancelFilterDialog, openFilterDialog, type FilterDeps } from './filterDialog';
import { lastFilter } from '../filters/last';
import { LayerPanel } from './layerPanel';
import { PagesPanel } from './pagesPanel';
import { onFontsChanged } from '../core/fontEngine';
import { loadBundledFonts } from '../core/fontBundle';
import { askRasterizeText } from './askRasterizeText';
import { openNewDocument } from './newDocument';
import { openStartScreen, type StartScreenHandle } from './startScreen';
import { recordRecentFile } from '../io/recentFiles';
import { VectorWorkspace } from '../vector/workspace';
import { blankDoc, fromSvg, type VectorDoc } from '../vector/model';
import { seedDocument } from './seed';
import { openLayerStyle, type StyleFocus } from './layerStyleDialog';
import { TabGroup } from './tabs';
import { groupOfTool, toolSlots, NOT_YET } from './toolLayout';
import { ToolStrip, svgIcon, type StripEntry } from './toolStrip';
import { swatchPair, type SwatchPair } from './colorPicker';
import { Viewport, type ViewMode, type Zoom } from './viewport';
import { warpTool } from '../tools/warp';

/** Commands that rewrite the active layer's pixels: on a text layer they ask to rasterize first. */
const TEXT_PIXEL_COMMANDS: ReadonlySet<string> = new Set([
  'edit.cut', 'edit.clear', 'edit.fill', 'layer.new.viaCut',
  'image.autoTone', 'image.autoContrast', 'image.autoColor', 'image.adjustments.equalize', 'image.adjustments.desaturate',
  'edit.puppetWarp', 'edit.transform.warp', 'edit.transform.distort', 'edit.transform.perspective',
]);

/** The tabs of the right-hand dock, and which of its two groups each sits in. */
type TabId = 'props' | 'layers' | 'pages' | 'crunch' | 'generate';

interface DevToolsConsole extends Console {
  profile?: (label?: string) => void;
  profileEnd?: (label?: string) => void;
}

const SIDE_TABS: readonly { id: TabId; label: string; icon: string }[] = [
  {
    id: 'props', label: 'Properties',
    icon: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  },
  {
    id: 'layers', label: 'Layers',
    icon: '<path d="M12 4l8 4-8 4-8-4z"/><path d="M4 12l8 4 8-4M4 16l8 4 8-4"/>',
  },
  {
    id: 'pages', label: 'Pages',
    icon: '<rect x="4" y="3" width="11" height="14" rx="1.5"/><path d="M9 7h11v14H9z"/>',
  },
  {
    id: 'crunch', label: 'Compression',
    icon: '<path d="M4 15a8 8 0 1 1 16 0"/><path d="M12 15l4-4"/>',
  },
  {
    id: 'generate', label: 'Generate',
    icon: '<path d="M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/><path d="M19 3v4M17 5h4"/>',
  },
];

/**
 * The tools that paint with the brush engine. They stroke straight into tiled
 * layers, so they skip the pin-and-prepare the other pixel tools wait on.
 */
const PAINT_TOOLS = ['brush', 'eraser', 'pixel-brush', 'ink-pen', 'spline-brush', 'feather-brush', 'feather-eraser'];
/** Tools that lay a stroke along the pointer's path, so every pen sample counts. */
const STROKE_TOOLS = new Set([...PAINT_TOOLS, 'sai-pen', 'clone-stamp', 'healing-brush', 'blur', 'sharpen', 'smudge', 'dodge', 'burn', 'sponge', 'background-eraser', 'history-brush']);

/**
 * What a frame is allowed to cost, and when a missing one is worth recording.
 *
 * The threshold is one and a half frames: a single 16.7 ms frame lands there
 * from timer jitter alone, and a trace full of those hides the real stalls.
 */
const FRAME_BUDGET_MS = 1000 / 60;
const FRAME_GAP_MS = 24;

export class App {
  private store = new Store();
  private history = new History(this.store);
  private compositor = new Compositor(
    () => this.store.pixelsVersion,
    () => this.store.untargetedVersion,
  );

  /** Brush and Eraser's shared brush, as it was last left in this browser. */
  private brushSettings: BrushSettings = recall('shared', defaultBrush());
  /** Which surface of the active layer the tools write to. */
  private editTarget: EditTarget = 'pixels';
  private crunchSettings: CrunchSettings = defaultCrunch();
  private segmenter = new SegmenterClient();

  /** The last flattened document, which is what the object finder looks at. */
  private compositeCanvas: HTMLCanvasElement | null = null;
  private toolComposite: { doc: DocState; revision: string; promise: Promise<HTMLCanvasElement> } | null = null;
  /** Outline of the current selection, retraced only when the selection moves. */
  private outlineCache: { version: number; contours: number[][] } | null = null;
  private outlineTracing = -1;

  private tool: Tool;
  private viewport: Viewport;
  private layerPanel: LayerPanel;
  private pagesPanel: PagesPanel;
  private crunchPanel: CrunchPanel;
  private generatePanel: GeneratePanel;
  private notebookMode = false;
  private visibleRange = { first: 0, last: 0, center: 0 };
  private evictTimer = 0;
  private autoActivateTimer = 0;
  private autosaveTimer = 0;
  private recoveryBanner: HTMLElement | null = null;
  private findBar!: FindBar;
  private quizWindow = new QuizWindowController();
  private flashcardWindow = new FlashcardWindowController();
  private previewCompositor = new Compositor(() => this.store.pixelsVersion, () => this.store.untargetedVersion);
  /** Pictures of the pages other than the active one: see pagePreviews.ts. */
  private pagePreviews = new PagePreviews({
    pages: () => this.store.pages,
    activeIndex: () => this.store.activePageIndex,
    revision: (doc) => this.store.pageRevision(doc),
    cold: (doc) => this.hasColdTiles(doc),
    prepare: (doc) => prepareLayers(doc.layers),
    compositor: this.previewCompositor,
    shown: () => this.viewport?.refreshPreviewCanvasesOnly(),
    thumbShown: (doc) => this.pagesPanel?.refreshThumbnail(doc),
  });
  private notebookBtn: HTMLButtonElement | null = null;
  private pageIndicatorEl: HTMLElement | null = null;
  private pageIndicatorText: HTMLElement | null = null;
  private pagePrevBtn: HTMLButtonElement | null = null;
  private pageNextBtn: HTMLButtonElement | null = null;
  private geometryListeners = new Set<() => void>();
  private askingRasterize = false;
  private rasterizeTimer: ReturnType<typeof setTimeout> | undefined;
  private selectedArrowId: string | null = null;
  private hoverConnectIndex = -1;
  private arrowDrag: {
    kind: 'create' | 'endpoint' | 'bend' | 'select';
    arrowId?: string;
    end?: 'from' | 'to';
    bend?: BendHandle;
    from?: ArrowEndpoint;
    draft?: DocArrow;
    snapBox?: ArrowRect | null;
    snapPt?: ArrowPt | null;
    before?: DocArrow;
    moved: boolean;
  } | null = null;
  private arrowLabelEditor: HTMLInputElement | null = null;

  /** The tool strip, and the two tab groups of the right-hand dock. */
  private strip: ToolStrip | null = null;
  /** The foreground and background swatches at the foot of the strip. */
  private swatches: SwatchPair | null = null;
  private menuBar: MenuBar | null = null;
  private plugins!: PluginManager;
  private topTabs: TabGroup | null = null;
  private bottomTabs: TabGroup | null = null;
  private sideIcons = new Map<TabId, HTMLButtonElement>();

  /** The options bar: the tool's name, its inline controls, and the settings popover. */
  private optLabel = el('span', 'opt-tool');
  private optBar = el('div', 'optbar-host');
  private optMore: HTMLButtonElement | null = null;
  private optPop = el('div', 'optpop');
  /** The full options panel of the active tool, shown in the popover. */
  private popHost = el('div', 'block optpop-body');

  private docTab = el('div', 'doctab', 'Untitled-1');
  /** The vector document editor, made the first time one is opened; shown instead of the raster shell. */
  private vector: VectorWorkspace | null = null;
  private appEl: HTMLElement | null = null;
  /** The document's name, shown in its tab and offered by Save As. */
  private docName = 'Untitled-1';
  private untitledCount = 1;
  /** The file Save writes to, when the browser gave one (Open or Save As). */
  private fileHandle: FileSystemFileHandle | null = null;
  /** `History.version` when the document was last saved or opened. */
  private savedVersion = 0;
  private zoomTag = el('span', 'zoom-tag mono', '100%');
  private docSizeTag = el('span', 'mono', '');
  private stats: Record<string, HTMLElement> = {};
  private historyButtons: Record<string, HTMLButtonElement> = {};
  private clipboard = new ClipStore();
  private fileInput: HTMLInputElement | null = null;
  private saveBtn: HTMLButtonElement | null = null;
  private exportBtn: HTMLButtonElement | null = null;
  /** The status bar itself, so the developer buttons can come and go (U3). */
  private statusbar: HTMLElement | null = null;
  /** Starts the tracer, or stops it and downloads the trace; also Ctrl+Alt+Shift+P. */
  private traceBtn: HTMLButtonElement | null = null;
  /** Compact loading indicator beside the trace button for long-running actions. */
  private loadingBar: HTMLElement | null = null;
  private loadingFill: HTMLElement | null = null;
  private loadingLabel: HTMLElement | null = null;
  private loadingTasks = new Set<{ label: string; fraction: number | null; visible: boolean; timer: number | undefined }>();
  /** Starts or stops Chrome DevTools' JavaScript CPU profiler. */
  private cpuProfileBtn: HTMLButtonElement | null = null;
  /** Shown while a trace records: marks the moment something looks wrong. */
  private markBtn: HTMLButtonElement | null = null;
  private diagnostics = new Diagnostics({
    doc: () => this.store.doc,
    compositor: this.compositor,
    view: () => this.viewport.viewRect(),
    canvas: () => document.querySelector<HTMLCanvasElement>('#clean-canvas'),
    state: () => ({
      document: this.docName, dirty: this.dirty, tool: this.tool.id, viewMode: this.viewport.mode,
      zoom: this.viewport.zoomValue, docScale: this.viewport.docScale(), camera: this.viewport.viewState,
      fastFrames: this.viewFast, selected: this.store.selectedLayers().map((l) => l.id),
      selection: !this.store.selection.empty, saving: this.saving,
    }),
  });
  private cpuProfileLabel = '';
  private newBtn: HTMLButtonElement | null = null;
  /** Set by Ctrl+Shift+V's keydown for the paste event that follows it. */
  private pasteInPlace = false;
  private statusEl = el('p', 'note status-msg');

  /** Cost of the last full render, used to budget the drag preview. */
  private lastFullMs = 0;
  private lastFullPasses = 0;

  private renderSeq = 0;
  private renderBusy = false;
  private renderQueued: false | 'fast' | 'full' = false;
  /** What the compressed view currently shows, so an identical encode is skipped. */
  private lastEncodeKey = '';
  /** The last encode's full-size result and its settings, for region re-encoding. */
  private lastResult: { canvas: HTMLCanvasElement; key: string } | null = null;
  private frameHandle = 0;
  private microFlushQueued = false;
  /** The composite version the clean view and the encoder last saw. */
  private shownVersion = -1;
  private framePending: false | 'fast' | 'full' = false;
  /**
   * Whether a tool gesture (drag, stroke, slider) is in progress. The worker
   * view may then compose fast frames and repair them exactly when it ends,
   * the same bargain the clean-canvas path makes through `fxDraft`.
   */
  private viewFast = false;
  /** Renders tools asked for; a live overlay is keyed on it. */
  private toolRenders = 0;
  /**
   * A document-sized placeholder handed to `showClean` when the clean view is
   * composed at screen resolution. Resized, never reallocated, so a frame does
   * not churn a full-document buffer.
   */
  private viewPlaceholder: HTMLCanvasElement | null = null;
  private startScreen: StartScreenHandle | null = null;
  private engine2Bridge: LazyEngine2Bridge | null = null;
  private engine2Loading = false;

  private ensureEngine2Bridge(): void {
    if (this.engine2Bridge || this.engine2Loading || !flag('engine2')) return;
    this.engine2Loading = true;
    void Promise.all([
      import('../engine2/support'),
      import('../engine2/unsupported'),
      import('../engine2/appBridge'),
    ]).then(([supMod, unsupMod, bridgeMod]) => {
      this.engine2Loading = false;
      if (!flag('engine2')) return;
      const sup = supMod.checkEngine2Support();
      if (!sup.supported && sup.reason) {
        this.status(sup.reason);
        return;
      }
      const refusal = unsupMod.engine2UnsupportedReason(this.store.doc);
      if (refusal) this.status(unsupMod.formatEngine2FallbackMessage(refusal));
      if (supMod.engine2Enabled()) {
        this.engine2Bridge = new bridgeMod.Engine2AppBridge(this.viewport, (msg) => this.status(msg), () => this.refresh(false));
        this.refresh(false);
      }
    }).catch(() => {
      this.engine2Loading = false;
    });
  }

  constructor(private mount: HTMLElement) {
    // The tile store is the default tier: start its worker now, so the first
    // command does not wait ~0.1–0.2 s for the WASM module and OPFS to open.
    if (wasmTierEnabled()) void wasmTier().catch(() => { /* markUnavailable already fell back */ });
    remember('shared', () => this.brushSettings);
    this.watchBrushColour();
    registerBuiltinFilters();
    registerBuiltinCodecs();
    // Only now can the saved stage be validated: the settings name a codec and
    // its parameters, so the registry has to exist before it is read back.
    this.crunchSettings = loadCrunchSettings() ?? this.crunchSettings;
    registerBuiltinCommands(allFilters());
    // Photoshop's order down the strip: move, marquees, lassos, the W group,
    // crop, then painting.
    registerTool(moveTool);
    registerTool(transformTool);
    registerTool(warpTool);
    registerTool(rectMarqueeTool);
    registerTool(ellipseMarqueeTool);
    registerTool(lassoTool);
    registerTool(polygonLassoTool);
    registerTool(magneticLassoTool);
    registerTool(objectSelect);
    registerTool(quickSelectionTool);
    registerTool(magicWandTool);
    registerTool(cropTool);
    registerTool(brushTool);
    registerTool(pixelBrushTool);
    registerTool(inkPenTool);
    registerTool(splineBrushTool);
    registerTool(saiCurveTool);
    registerTool(saiLineTool);
    registerTool(saiPenTool);
    registerTool(celShadowTool);
    registerTool(celHighlightTool);
    registerTool(featherBrushTool);
    registerTool(eraserTool);
    registerTool(featherEraserTool);
    registerTool(gradientTool);
    registerTool(paintBucketTool);
    registerTool(magicEraserTool);
    registerTool(eyedropperTool);
    for (const tool of retouchTools) registerTool(tool);
    for (const tool of shapeTools) registerTool(tool);
    registerTool(textTool);
    registerTool(rulerTool);
    registerTool(noteTool);
    registerTool(countTool);
    registerTool(historyBrushTool);
    registerTool(handTool);
    registerTool(zoomTool);
    this.tool = idleTool;

    this.viewport = new Viewport({
      onDown: (p, m) => this.dispatch('down', p, m),
      onMove: (p, m, between) => this.dispatch('move', p, m, between),
      onUp: (p, m) => this.dispatch('up', p, m),
      onCancel: () => {
        this.viewport.inkOverlay.end();
        this.pendingTileInput = null; this.tileInputRelease?.(); this.tileInputRelease = null;
        this.refused = false;
        this.keepAlpha = null;
        this.arrowDrag = null;
        this.tool.onCancel?.(this.context());
        if (this.ctrlMoveFrom) { this.tool = this.ctrlMoveFrom; this.ctrlMoveFrom = null; }
        if (this.tool === moveTool || this.tool === transformTool) transformTool.sync(this.context());
        this.viewport.requestSelectionDraw();
        this.refresh(false);
      },
      isHand: () => this.tool === handTool,
      wantsAllSamples: () => STROKE_TOOLS.has(this.tool.id),
      // Tools whose handles or frame can sit past the document's edge.
      acceptsOutside: () => {
        const textBoxSelected = this.tool === textTool && !textTool.editing && Boolean(this.store.activeLayer()?.text);
        return this.tool === moveTool || this.tool === transformTool || this.tool.id === 'crop' || textBoxSelected;
      },
      claimsOutsidePoint: (p) => {
        const textBoxSelected = this.tool === textTool && !textTool.editing && Boolean(this.store.activeLayer()?.text);
        return (this.tool === transformTool || (this.tool === moveTool && moveTool.showTransform) || textBoxSelected)
          && transformTool.hit(p, this.context()) !== null;
      },
      onPageSelect: (index) => this.switchToPage(index, false),
      onAddPage: () => { void this.runCommandId('page.add'); },
      onNeedPagePreview: (index, scale) => {
        const doc = this.store.pages[index];
        return doc ? this.pagePreviews.base(doc, scale) : null;
      },
      onNeedPageTile: (index, level, col, row) => {
        const doc = this.store.pages[index];
        return doc ? this.pagePreviews.tile(doc, level, col, row) : null;
      },
      onWantPageTiles: (list) => this.pagePreviews.wantTiles(list),
      onVisiblePagesChanged: (range) => {
        this.visibleRange = range;
        this.pagePreviews.setVisible(range);
        this.scheduleFarEviction();
      },
      onUserScroll: () => this.scheduleAutoActivatePage(),
      onHover: (p, m) => {
        const ctx = this.context();
        this.tool.onPointerHover?.(p, ctx, m);
        this.overCanvas = true;
        const ch = this.hitConnectHandle(p);
        const nextHover = ch ? ch.index : -1;
        if (nextHover !== this.hoverConnectIndex) {
          this.hoverConnectIndex = nextHover;
          this.viewport.requestSelectionDraw();
        }
        const aCur = this.arrowCursor(p);
        this.viewport.setCursor(aCur ?? this.tool.cursor?.(p, ctx) ?? null);
        this.syncBrushCursor();
      },
      onLeave: () => {
        this.tool.onPointerLeave?.(this.context());
        this.overCanvas = false;
        if (this.hoverConnectIndex !== -1) {
          this.hoverConnectIndex = -1;
          this.viewport.requestSelectionDraw();
        }
        this.viewport.setCursor(this.tool === moveTool || this.tool === idleTool ? 'default' : this.tool === textTool ? 'text' : null);
        this.syncBrushCursor();
        this.closeGesture();
      },
      onOutsideCanvas: () => {
        this.cancelSelectionWork();
        this.runCommandId('select.deselect');
      },
      onContext: (p, x, y) => this.afterZoneDrag() || this.tool.onContext?.({ x: p.x, y: p.y, pressure: 1 }, this.context()) || this.lineworkFill(p, x, y) || this.paintModeFill(p, x, y) || this.layerMenu(p, x, y),
      onSecondaryDown: (p, x, y) => this.zoneDown(p, x, y),
      onSecondaryMove: (p, x, y) => this.zoneMove(p, x, y),
      onSecondaryUp: () => this.zoneUp(),
      // As in draw.io, with every tool (Rob's rule): a double-click on a text
      // box edits it; anywhere else on the page it opens the insert menu
      // there (a text box, shapes, the main tools). What the two clicks did
      // with the tool (two dabs, a fill, a selection) is taken back first:
      // the double-click meant this. A tool whose own double-click finishes
      // open work (a polygon, a spline, a pending transform) keeps it.
      onDoubleClick: (p) => {
        const ctx = this.context();
        const arrowHit = hitTestArrow(this.store.doc, p, 10 / this.viewport.docScale());
        if (arrowHit && !textTool.editing) {
          this.takeBackClicks(p);
          this.selectedArrowId = arrowHit.id;
          this.viewport.requestSelectionDraw();
          this.openArrowLabelEditor(arrowHit);
          return true;
        }
        const hit = textTool.textLayerAt(p, ctx);
        if (hit && textTool.editingLayer === hit) return true;
        if (this.tool === textTool && !hit) return false;
        if (this.clickRun.busy && performance.now() - this.clickRun.at < 800) return false;
        if (!hit) {
          const doc = this.store.doc;
          if (p.x < 0 || p.y < 0 || p.x >= doc.width || p.y >= doc.height) return false;
        }
        // A Rasterize question from the first click is dropped: the clicks meant text.
        if (this.rasterizeTimer !== undefined) { clearTimeout(this.rasterizeTimer); this.rasterizeTimer = undefined; this.askingRasterize = false; }
        this.takeBackClicks(p);
        if (hit) { this.textAt(p, hit); return true; }
        const at = this.viewport.documentToScreen(p.x, p.y);
        const tools = QUICK_TOOLS.map((id) => getTool(id)).filter((t): t is Tool => !!t)
          .map((t) => ({ id: t.id, label: t.label, icon: t.icon }));
        openQuickInsert(at.x, at.y, tools, {
          text: () => this.textAt(p, null),
          arrow: () => this.insertStandaloneArrow(p),
          shape: (kind) => this.insertQuickShape(kind, p),
          tool: (id) => { const t = getTool(id); if (t) this.selectTool(t); },
        });
        return true;
      },
    });
    this.viewport.setSelectionSource(() => this.selectionChrome());
    this.viewport.setCursor('default');
    // Tiled selections settle after the gesture: redraw the ants and the menus then.
    this.store.selection.onSettled(() => { this.viewport.requestSelectionDraw(); this.buildToolOptions(); });
    onMipReady(() => this.refresh(true));
    onTilesReady(() => this.refresh(true));
    window.addEventListener('lossy-view-ready',()=>this.refresh(true));
    window.addEventListener('lossy-view-progress',event=>{
      const pending=(event as CustomEvent<{pending:boolean}>).detail.pending;
      this.viewport.root.setAttribute('aria-busy',String(pending));
      if(!this.saving)this.status(pending?'Rendering view…':'View ready.');
    });
    window.addEventListener('lossy-style-progress',event=>{
      const pending=(event as CustomEvent<{pending:number}>).detail.pending;
      tracer.counter('styleWorkers',{pending});
      this.viewport.root.setAttribute('aria-busy',String(pending>0));
      if(!this.saving)this.status(pending?`Rendering layer styles… ${pending} pending.`:'Layer styles ready.');
    });
    window.addEventListener('lossy-style-ready',()=>this.refresh(true));
    window.addEventListener('lossy-canvas-lost', () => { this.compositor.purgeFx(); this.viewport.showGPU(null); this.status('A canvas context was lost. Tiled pixels will reload; inspect raster-only layers before saving.'); this.refresh(false); });
    window.addEventListener('lossy-gpu-lost', () => { this.viewport.showGPU(null); this.refresh(false); });
    window.addEventListener('lossy-perf-warning', event => this.status(String((event as CustomEvent).detail)));
    if (flag('engine2')) {
      this.ensureEngine2Bridge();
    }
    const defaultShowEngineFrame = this.viewport.showEngineFrame;
    const defaultOnEngineFrame: typeof this.compositor.onEngineFrame = (bitmap, view, size) => this.viewport.showEngineFrame(bitmap, view, size);
    this.compositor.onEngineFrame = defaultOnEngineFrame;
    this.compositor.wantsEngineBitmap = () =>
      this.compositor.onEngineFrame !== defaultOnEngineFrame || this.viewport.showEngineFrame !== defaultShowEngineFrame;
    this.compositor.acquireDirectEngineCanvas = () =>
      !this.compositor.wantsEngineBitmap?.() ? this.viewport.acquireDirectEngineCanvas() : null;
    this.compositor.releaseDirectEngineCanvas = () => this.viewport.releaseDirectEngineCanvas();
    this.compositor.onLiftFrame = (picture, view) => this.viewport.showLiftFrame(picture, view);
    this.viewport.setViewRenderer((view, target) => {
      if (this.deferOpenRender) return target;
      const overlay = this.tool.overlay?.() ?? null, revision = this.toolRenders;
      // Every tool redraws its buffer before asking for a render.
      if (overlay) overlay.version ??= () => revision;
      if (flag('engine2') && !overlay && this.viewport.mode === 'clean') {
        if (!this.engine2Bridge) this.ensureEngine2Bridge();
        if (this.engine2Bridge?.tryRender(this.store.doc, view, this.tool.guide?.()?.transform ?? null, this.viewport.docScale())) {
          return target;
        }
      }
      this.compositor.engine?.setPointerDoc(this.viewport.pointerDoc);
      return this.compositor.compositeView(
        this.store.doc,
        overlay,
        view,
        target,
        true,
        this.viewFast || this.viewport.wheelZooming,
        this.gpuTransformBox(this.tool.guide?.()?.transform ?? null),
      );
    });
    this.viewport.onModeChange = mode => {
      if (mode === 'clean') { this.cellCache.setActive(false); this.viewport.setCellRenderer(null); clearTimeout(this.fullIdleTimer); this.fullIdleTimer = undefined; }
      else this.encode(false);
    };
    // Zoom and pan only repaint the CPU view; settle the GPU frame once the camera rests.
    this.viewport.onViewChange = () => {
      if (this.deferOpenRender) return;
      ++this.gpuFrame; ++this.sampleViewKey; clearTimeout(this.gpuViewTimer);
      if (flag('gpuCompose') && flag('gpuRestView') && !this.compositor.engineActive) this.gpuViewTimer = setTimeout(() => this.renderGPU(this.tool.overlay?.() != null), 150);
    };
    this.viewport.onGeometry(() => {
      for (const fn of this.geometryListeners) fn();
      this.updateZoomReadout();
      if (this.viewport.mode === 'compressed' && (flag('crunchCells') || flag('tiles')) && this.store.layers.length && this.cellCache) {
        const registered = getCodec(this.crunchSettings.codecId), settings = this.crunchSettings;
    const codec = registered ? codecForEncoder(registered, settings.encoder, String(settings.codecParams[registered.id]?.['wasmMode'] ?? 'baseline')) : null;
        if (codec && blockLocal(codec) && !settings.maxDimension && settings.squishX === 1 && settings.squishY === 1 && !settings.border.enabled)
          this.cellCache.update(this.cellSource(), codec, paramsFor(settings, registered!), this.cellPasses, `${this.cellPasses}|${JSON.stringify(settings)}`, null, this.viewport.viewRect().rect, this.viewport.viewRect().scale);
      }
    });
    // The model's state is part of the tool panel, and it changes on its own
    // schedule, so the panel has to hear about it rather than only being built
    // when the tool changes.
    this.segmenter.subscribe(
      () => {
        if (this.tool === objectSelect || this.tool === quickSelectionTool) this.buildToolOptions();
      },
    );

    this.layerPanel = new LayerPanel(
      this.store,
      this.history,
      (fast) => {
        if (!fast) this.buildToolOptions();
        this.refresh(Boolean(fast));
      },
      () => this.resolvedTarget(),
      (t) => { this.editTarget = t; },
      {
        openStyle: (focus) => this.openStyle(focus),
        showProps: () => this.showTab('props'),
        showPages: () => this.showTab('pages'),
        runCommand: (id) => this.runCommandId(id),
        commandState: (id) => {
          const cmd = getCommand(id);
          if (!cmd) return true;
          return cmd.enabled ? cmd.enabled(this.commandContext()) : true;
        },
        status: (text) => this.status(text),
        selectPage: (index, layerId) => {
          this.switchToPage(index, true);
          if (layerId !== undefined && this.store.doc.layers.some((l) => l.id === layerId)) {
            this.store.select(layerId);
            this.store.emit('selection');
          }
        },
        editTextLayer: (layer) => {
          if (!layer.text) return;
          if (this.tool !== textTool) this.selectTool(textTool);
          textTool.editLayer(layer, this.context());
        },
        // The Properties panel offers the same two the Select menu does, so the
        // panel and the menu cannot drift apart.
        ...this.selectionActions(),
      },
    );
    this.pagesPanel = new PagesPanel(
      this.store,
      this.history,
      {
        selectPage: (index) => this.switchToPage(index, true),
        getThumbnail: (doc) => this.pagePreviews.thumb(doc),
        runCommand: (id) => { void this.runCommandId(id); },
        refresh: () => {
          this.syncViewportPages();
          this.refresh(false);
          this.viewport.ensureActivePageVisible();
        },
        copyTopicText: (topicId) => { void this.copyNotebookText('topic', topicId); },
        copyPageText: (pageIndex) => { void this.copyNotebookText('page', undefined, pageIndex); },
        exportTopicPdf: (topicId) => { void this.exportPdf(topicId); },
        copyChapterQuizPrompt: (topicId) => { void this.copyChapterStudyPrompt('quiz', topicId); },
        copyChapterFlashcardsPrompt: (topicId) => { void this.copyChapterStudyPrompt('flashcards', topicId); },
        pasteChapterStudy: (topicId, preferredKind) => this.pasteChapterStudy(topicId, preferredKind).then(() => {}),
        openChapterQuiz: (topicId, quizId) => this.openChapterQuiz(topicId, quizId),
        removeChapterQuiz: (topicId, quizId) => {
          this.history.pushNotebook('Delete Quiz');
          if (this.store.removeTopicQuiz(topicId, quizId)) {
            const ak = this.quizWindow.activeKey;
            if (ak && ak.chapterId === topicId && ak.quizId === quizId) this.quizWindow.close();
            this.status('Removed quiz from chapter.');
          }
        },
        toggleChapterQuizMistakes: (topicId) => {
          const t = this.store.topicById(topicId);
          if (!t) return;
          this.history.pushNotebook('Toggle Quiz Mistakes');
          this.store.setTopicQuizMistakesVisible(topicId, !t.showQuizMistakes);
        },
        openChapterFlashcards: (topicId, deckId) => this.openChapterFlashcards(topicId, deckId),
        removeChapterFlashcards: (topicId, deckId) => {
          this.history.pushNotebook('Delete Flashcards');
          if (this.store.removeTopicFlashcards(topicId, deckId)) {
            const ak = this.flashcardWindow.activeKey;
            if (ak && ak.chapterId === topicId && ak.deckId === deckId) this.flashcardWindow.close();
            this.status('Removed flashcard deck from chapter.');
          }
        },
        activeQuizKey: () => this.quizWindow.activeKey,
        activeFlashcardKey: () => this.flashcardWindow.activeKey,
      },
    );
    this.findBar = new FindBar(this.store, {
      goToMatch: (m) => this.goToFindMatch(m),
      replaceMatch: (m, rep) => this.replaceFindMatch(m, rep),
      replaceAll: (matches, rep) => this.replaceAllFindMatches(matches, rep),
      onClose: () => this.viewport.setFindHighlight(null),
    });
    this.viewport.root.appendChild(this.findBar.root);
    this.crunchPanel = new CrunchPanel(
      this.crunchSettings,
      () => this.store.doc.matte,
      (v) => { if (v === this.store.doc.matte) return; this.history.push('Matte Colour'); this.store.doc.matte = v; },
      (fast) => { this.syncExportLabel(); this.updateDocTitle(); this.refresh(fast); },
      () => {
        saveCrunchSettings(this.crunchSettings);
        this.status('Compression settings saved. They come back the next time the app starts.');
      },
      (enabled) => {
        // The switch itself is kept at once; the other settings still wait
        // for "remember", as before.
        const stored = loadCrunchSettings() ?? defaultCrunch();
        saveCrunchSettings({ ...stored, enabled });
        this.syncCompression();
        this.updateDocTitle();
        this.status(enabled ? 'Compression on: the Compressed view and Export show the crunched result.' : 'Compression off: nothing is encoded, Export saves the clean image.');
        this.refresh(false);
      },
    );

    this.generatePanel = new GeneratePanel({
      store: this.store,
      history: this.history,
      status: (t) => this.status(t),
      changed: () => {
        this.store.emit();
        this.buildToolOptions();
        this.viewport.requestSelectionDraw();
        this.refresh(false);
      },
    });

    this.plugins = new PluginManager({
      store: this.store,
      history: this.history,
      status: (t) => this.status(t),
      refresh: (fast) => this.refresh(Boolean(fast)),
    });
    this.registerPluginCommands();

    this.build();
    this.history.subscribe(() => {
      this.syncHistoryButtons();
      this.updateDocTitle();
    });
    window.addEventListener('beforeunload', (e) => {
      if (!this.dirty && !this.vector?.dirty) return;
      e.preventDefault();
      e.returnValue = '';
    });
    // The transform box follows the active layer however it changes — the
    // Layers panel, a command, undo — not only a press on the canvas.
    // While tracing: which layers a change added, removed or turned into
    // another kind, whatever made it (panel, command, tool, undo).
    let traced = new Map<number, string>();
    this.store.subscribe(() => {
      if (!tracer.enabled) { if (traced.size) traced = new Map(); return; }
      const now = new Map(this.store.layers.map((l) => [l.id, l.kind] as const));
      if (traced.size) {
        const added = this.store.layers.filter((l) => !traced.has(l.id)).slice(0, 20).map((l) => ({ id: l.id, name: l.name, kind: l.kind, parent: l.parent ?? null }));
        const removed = [...traced.keys()].filter((id) => !now.has(id)).slice(0, 20);
        const kind = this.store.layers.filter((l) => traced.has(l.id) && traced.get(l.id) !== l.kind).slice(0, 20).map((l) => ({ id: l.id, from: traced.get(l.id), to: l.kind }));
        if (added.length || removed.length || kind.length) tracer.instant('layers changed', 'document', { count: now.size, added, removed, kind });
      }
      traced = now;
    });
    this.store.subscribe((reason) => {
      if (reason === 'page') {
        this.selectedArrowId = null;
        this.arrowDrag = null;
        this.hoverConnectIndex = -1;
        closeArrowContextMenu();
        this.closeArrowLabelEditor();
        this.viewport.showGPU(null);
        this.viewport.showEngineFrame(null, null);
        this.viewport.showLiftFrame(null, null);
        this.compositor.purgeFx();
        this.compositeCanvas = null;
        this.lastEncodeKey = '';
        if (!this.store.doc.preview) {
          const pic = this.pagePreviews.cachedPicture(this.store.doc);
          if (pic) this.store.doc.preview = pic;
        }
        this.syncViewportPages();
        this.buildToolOptions();
        if (!this.deferOpenRender) this.renderNow(false);
        this.viewport.ensureActivePageVisible();
      }
    });
    this.store.subscribe((reason) => {
      this.syncStudyWindowsAndMistakes();
      if (reason === 'selection') {
        const sel = this.store.selectedLayers();
        if (sel.length) this.compositor.engine?.scheduleWarmSelection(sel.map((l) => l.id));
      }
      if ((this.tool === moveTool && moveTool.showTransform) || this.tool === transformTool) {
        transformTool.sync(this.context());
        this.viewport.requestSelectionDraw();
      } else if (this.tool === textTool) {
        // A selected text box shows its frame with the Text tool too.
        textTool.syncBox(this.context());
        if (!textTool.editing) transformTool.sync(this.context());
        this.viewport.requestSelectionDraw();
      }
    }, { ui: true });

    // The text font that ships with the app (Photopea's default); text drawn
    // before it arrives is redrawn when it does.
    onFontsChanged(() => this.refresh(false));
    void loadBundledFonts();
    seedDocument(this.store);
    this.syncViewportPages();
    this.layerPanel.render();
    this.pagesPanel.render();
    this.buildToolOptions();
    this.refresh(false);
    if (!new URLSearchParams(location.search).has('noStart')) {
      this.showStartScreen();
    }

    // Plugins add and remove tools, filters, methods and commands at runtime;
    // everything that lists them is rebuilt when they do.
    onRegistryChanged(() => this.extensionsChanged());
    setTimeout(() => {
      void this.plugins.restore();
      void clearRecoverySnapshot();
    }, 0);
  }

  /** Plugins → Manage Plugins, Load Plugin File, Copy Instructions for AI. */
  private registerPluginCommands(): void {
    const status = (t: string): void => this.status(t);
    registerCommand({ id: 'plugins.manage', label: 'Manage Plugins…', menu: ['Plugins'], reads: 'none', run: () => openPluginManager(this.plugins, status) });
    registerCommand({ id: 'plugins.load', label: 'Load Plugin File…', menu: ['Plugins'], reads: 'none', run: () => pickPluginFile(this.plugins, status) });
    registerCommand({
      id: 'plugins.copyPrompt', label: 'Copy Instructions for AI', menu: ['Plugins'], reads: 'none',
      run: () => {
        void copyText(aiPrompt()).then((ok) => status(ok
          ? 'Plugin instructions copied. Paste them into an AI chat, describe the plugin, then load or paste the reply in Plugins → Manage Plugins.'
          : 'Could not reach the clipboard here; the instructions are in src/plugins/guide.md.'));
      },
    });
  }

  /**
   * The registries changed (a plugin came or went): rebuild the menus, the
   * tool strip, the filter picker and the method picker, and step off a tool
   * or method that no longer exists.
   */
  private extensionsChanged(): void {
    this.menuBar?.rebuild();
    if (this.strip) {
      const next = new ToolStrip(this.stripEntries());
      this.strip.root.replaceWith(next.root);
      this.strip = next;
    }
    if (!getCodec(this.crunchSettings.codecId)) this.crunchSettings.codecId = 'jpeg';
    this.crunchPanel.render();
    if (this.tool !== idleTool && !allTools().includes(this.tool)) this.selectTool(getTool('brush') ?? allTools()[0]!);
    else this.strip?.refresh();
    this.refresh(false);
  }

  // ------------------------------------------------------------- tool context

  private context(): ToolContext {
    return {
      store: this.store,
      history: this.history,
      brushSettings: this.brushSettings,
      target: this.resolvedTarget(),
      composite: () => this.composite(),
      sampleRegion: (area) => this.sampleRegion(area),
      compositeAsync: () => this.compositeAsync(),
      sampleRegionAsync: (area) => this.compositor.compositeBandAsync(this.store.doc, area, newCanvas(area.w, area.h)),
      sampleView: (x, y) => this.sampleView(x, y),
      segmenter: this.segmenter,
      requestRender: (fast) => { this.toolRenders++; this.viewFast = fast; this.refresh(fast); },
      setPixelPreview: (p) => { this.compositor.pixelPreview = p; },
      liftLayers: (layers, options) => { this.compositor.liftLayers(this.store.doc, layers, options?.overEngine); if (layers) { this.viewFast = true; this.refresh(true); } },
      requestOverlay: () => this.viewport.requestSelectionDraw(),
      docScale: () => this.viewport.docScale(),
      navigation: {
        wheelMode: this.viewport.wheelBehavior,
        setWheelMode: (mode) => this.viewport.setWheelBehavior(mode),
        zoomBy: (factor, x, y) => this.viewport.zoomAtDocument(factor, x, y),
        fit: () => this.viewport.setZoom('fit'),
        panBy: (dx, dy) => this.viewport.panBy(dx, dy),
      },
      refreshOptions: () => this.buildToolOptions(),
      status: (text) => this.status(text),
      mountCanvasOverlay: (node) => this.viewport.setTextOverlay(node),
      documentToHolder: (x, y) => this.viewport.documentToHolder(x, y),
      screenToDocument: (x, y) => this.viewport.screenToDocument(x, y),
      onViewportGeometry: (fn) => {
        this.geometryListeners.add(fn);
        return () => this.geometryListeners.delete(fn);
      },
    };
  }

  private hasColdTiles(doc: DocState): boolean {
    for (const l of doc.layers) {
      for (const s of [l.surface, l.maskSurface]) {
        if (!s) continue;
        for (const t of s.tiles.values()) {
          if (!t.hot && t.solid === undefined) return true;
        }
      }
    }
    return false;
  }

  private scheduleFarEviction(): void {
    if (this.evictTimer) clearTimeout(this.evictTimer);
    this.evictTimer = window.setTimeout(() => {
      this.evictTimer = 0;
      void this.evictFarPagesNow();
    }, 150);
  }

  private collectHotDocs(): { hotDocs: Set<DocState>; keepHotTiles: Set<number> } {
    const pages = this.store.pages;
    const hotIndices = new Set<number>([this.store.activePageIndex]);
    const lo = Math.max(0, this.visibleRange.first - 2);
    const hi = Math.min(pages.length - 1, this.visibleRange.last + 2);
    for (let i = lo; i <= hi; i++) hotIndices.add(i);

    const hotDocs = new Set<DocState>();
    const keepHotTiles = new Set<number>();
    for (const i of hotIndices) {
      const p = pages[i];
      if (!p) continue;
      hotDocs.add(p);
      for (const l of p.layers) {
        for (const s of [l.surface, l.maskSurface]) {
          for (const t of s?.tiles.values() ?? []) keepHotTiles.add(t.id);
        }
      }
    }
    return { hotDocs, keepHotTiles };
  }

  private async evictFarPagesNow(): Promise<number> {
    const pages = this.store.pages;
    if (pages.length <= 1) return 0;
    const { hotDocs, keepHotTiles } = this.collectHotDocs();
    const farPages = pages.filter((p) => !hotDocs.has(p));

    this.pagePreviews.evict(hotDocs);
    if (!farPages.length) return 0;
    return evictPageTiles(farPages, keepHotTiles);
  }

  private syncViewportPages(): void {
    this.viewport.setPages(
      this.store.pages.map((p) => ({ width: p.width, height: p.height })),
      this.store.activePageIndex,
      this.notebookMode,
    );
    this.syncPageIndicator();
  }

  private syncPageIndicator(): void {
    this.notebookBtn?.setAttribute('aria-pressed', String(this.notebookMode));
    const stacked = this.notebookMode || this.store.pageCount() > 1;
    if (this.pageIndicatorEl) this.pageIndicatorEl.hidden = !stacked;
    const active = this.store.activePageIndex;
    const count = this.store.pageCount();
    if (this.pageIndicatorText) this.pageIndicatorText.textContent = `Page ${active + 1} / ${count}`;
    if (this.pagePrevBtn) this.pagePrevBtn.disabled = active <= 0;
    if (this.pageNextBtn) this.pageNextBtn.disabled = active >= count - 1;
  }

  private toggleNotebookMode(): void {
    this.notebookMode = !this.notebookMode;
    this.syncViewportPages();
    this.status(this.notebookMode ? 'Notebook mode on: pages stack vertically.' : 'Notebook mode off.');
  }

  private clearAutoActivateTimer(): void {
    if (this.autoActivateTimer) { clearTimeout(this.autoActivateTimer); this.autoActivateTimer = 0; }
  }

  private scheduleAutoActivatePage(): void {
    this.clearAutoActivateTimer();
    if (this.store.pageCount() <= 1 || this.viewport.docScale() < 0.15) return;
    this.autoActivateTimer = window.setTimeout(() => {
      this.autoActivateTimer = 0;
      if (this.store.pageCount() <= 1 || this.saving) return;
      if (this.viewport.docScale() < 0.15) return;
      if (this.viewport.isInteracting) { this.scheduleAutoActivatePage(); return; }
      if (textTool.editing || transformTool.pending) return;
      const target = this.visibleRange.center;
      if (target >= 0 && target < this.store.pageCount() && target !== this.store.activePageIndex) {
        this.switchToPage(target, false);
      }
    }, 120);
  }

  private switchToPage(index: number, reveal = false): void {
    this.clearAutoActivateTimer();
    if (index === this.store.activePageIndex) {
      if (reveal) this.viewport.ensureActivePageVisible();
      return;
    }
    if (transformTool.pending) transformTool.commitPending(this.context());
    if (textTool.editing) textTool.commitPending(this.context());
    if (!this.hasColdTiles(this.store.doc)) this.pagePreviews.snapshot(this.store.doc, this.viewport.docScale());
    this.store.setActivePage(index);
    if (reveal) this.viewport.ensureActivePageVisible();
    this.scheduleFarEviction();
  }

  /**
   * The flattened document, for anything that needs to look at the picture.
   *
   * Handed out as a canvas of its own, never the compositor's reusable buffer:
   * the object finder awaits before it reads this, and the buffer is rewritten
   * by the next frame, so a caller that held on to it would read whatever was
   * drawn over it in the meantime. A copy is far cheaper than that bug. It is
   * built on demand rather than by every refresh, because a second full pass
   * over the stack on each pointer move is real work for a finder that may not
   * even be switched on.
   */
  private composite(): HTMLCanvasElement {
    if (!this.compositeCanvas) {
      // Without a live stroke: a half-drawn one would teach the finder about
      // pixels that are about to change.
      // Nor a filter preview: the finder caches by `Store.revision()`, which a
      // preview does not change, so it would remember pixels that never existed.
      const preview = this.compositor.pixelPreview;
      this.compositor.pixelPreview = null;
      this.compositeCanvas = copyCanvas(this.compositor.composite(this.store.doc, null));
      this.compositor.pixelPreview = preview;
    }
    return this.compositeCanvas;
  }

  /**
   * The active layer alone, placed on the document: what Color Range samples.
   *
   * The composite is the wrong picture for it — a red layer over a green one
   * would select the green too — so the layer's own pixels are drawn through
   * its placement and cut by its mask, with no opacity, blend or effects.
   */
  private layerPicture(): HTMLCanvasElement {
    const doc = this.store.doc, layer = this.store.activeLayer();
    const out = newCanvas(doc.width, doc.height);
    if (!layer || layer.kind === 'group' || layer.kind === 'adjustment') return out;
    const place = placementOf(layer);
    const turned = rotationOf(layer) !== 0;
    const c = ctx2d(out);
    // A surface is drawn tile by tile straight into the picture. Materialising
    // the whole layer first built a layer-sized canvas and pulled every tile
    // into memory, which is what cost the view its frames on a big picture.
    if (layer.surface && !turned) {
      layer.surface.draw(c, { x: 0, y: 0, w: layer.surface.width, h: layer.surface.height }, place.x, place.y, place.scaleX, place.scaleY);
    } else {
      this.drawLayerBody(c, layer, place, layer.surface ? layer.surface.materialize({ x: 0, y: 0, w: layer.surface.width, h: layer.surface.height }) : layer.canvas);
    }
    if (layer.maskEnabled && (layer.maskSurface || layer.mask)) {
      const cut = newCanvas(doc.width, doc.height), mc = ctx2d(cut);
      if (layer.maskSurface && !turned) {
        layer.maskSurface.draw(mc, { x: 0, y: 0, w: layer.maskSurface.width, h: layer.maskSurface.height }, place.x, place.y, place.scaleX, place.scaleY);
      } else {
        this.drawLayerBody(mc, layer, place, layer.maskSurface ? layer.maskSurface.materialize({ x: 0, y: 0, w: layer.maskSurface.width, h: layer.maskSurface.height }) : layer.mask!);
      }
      c.globalCompositeOperation = 'destination-in';
      c.drawImage(cut, 0, 0);
    }
    return out;
  }

  /** One canvas of layer pixels at 0,0 of its own grid, through the layer placement. */
  private drawLayerBody(c: CanvasRenderingContext2D, layer: Layer, place: ReturnType<typeof placementOf>, pixels: CanvasImageSource): void {
    const [a, b, cc, d, e, f] = matrixOf(place);
    c.save();
    c.transform(a, b, cc, d, e, f);
    c.translate(layer.frame?.x ?? 0, layer.frame?.y ?? 0);
    c.drawImage(pixels, 0, 0);
    c.restore();
  }

  private compositeAsync(): Promise<HTMLCanvasElement> {
    const doc = this.store.doc, revision = this.store.revision(), hit = this.toolComposite;
    if (hit?.doc === doc && hit.revision === revision) return hit.promise;
    this.status('Computing composite...');
    const promise = (async () => {
      // Bands bound the worker's temporary surfaces, even for a large document.
      const out = newCanvas(doc.width, doc.height), c = ctx2d(out);
      for (let y = 0; y < doc.height; y += 256) {
        for (let x = 0; x < doc.width; x += 4096) {
          if (this.store.doc !== doc || this.store.revision() !== revision) throw new Error('The image changed; try again.');
          const area = { x, y, w: Math.min(4096, doc.width - x), h: Math.min(256, doc.height - y) };
          const band = await this.compositor.compositeBandAsync(doc, area, newCanvas(area.w, area.h));
          c.drawImage(band, x, y);
        }
      }
      return out;
    })();
    const entry = { doc, revision, promise }; this.toolComposite = entry;
    void promise.then(() => { if (this.toolComposite === entry) this.status('Composite ready.'); }, () => {
      if (this.toolComposite === entry) this.toolComposite = null;
    });
    return promise;
  }

  /**
   * A CPU-side copy of the presentation canvas, for reading single pixels.
   *
   * The presentation canvas is accelerated: it lives on the GPU, so every
   * `getImageData` on it is a synchronous readback, and the eyedropper does one
   * per pointer move (performance scan P07). Copying the frame into a software
   * canvas costs the same once per frame and nothing per sample, so a dragged
   * sample reads from memory instead of stalling the compositor.
   */
  private sampleCanvas: HTMLCanvasElement | null = null;
  private sampleReadable: { canvas: HTMLCanvasElement; key: string } | null = null;
  private sampleViewKey = 0;
  private readableView(cv: HTMLCanvasElement, key: string, w = cv.width, h = cv.height): HTMLCanvasElement {
    const hit = this.sampleReadable;
    if (hit && hit.canvas === cv && hit.key === key && this.sampleCanvas
      && this.sampleCanvas.width === w && this.sampleCanvas.height === h) return this.sampleCanvas;
    let copy = this.sampleCanvas;
    if (!copy || copy.width !== w || copy.height !== h) {
      copy = newReadableCanvas(w, h); this.sampleCanvas = copy; this.sampleReadable = null;
    }
    const c = ctx2d(copy);
    c.clearRect(0, 0, copy.width, copy.height);
    c.drawImage(cv, 0, 0, w, h);
    this.sampleReadable = { canvas: cv, key };
    return copy;
  }
  private pixelAt(cv: HTMLCanvasElement, px: number, py: number, key: string, w = cv.width, h = cv.height): [number, number, number] | null {
    const d = ctx2d(this.readableView(cv, key, w, h)).getImageData(px, py, 1, 1).data;
    return d[3] ? [d[0]!, d[1]!, d[2]!] : null;
  }

  private sampleView(x: number, y: number): [number, number, number] | null {
    // Under the engine route `clean` only holds the matte and the backdrop; the
    // picture the user sees is the frame laid over it, in document coordinates.
    const engine = this.viewport.engineFrame();
    if (engine) {
      const ex = Math.floor((x - engine.rect.x) * engine.scale), ey = Math.floor((y - engine.rect.y) * engine.scale);
      if (ex >= 0 && ey >= 0 && ex < engine.width && ey < engine.height)
        return this.pixelAt(engine.canvas, ex, ey, `engine:${engine.serial}`, engine.width, engine.height);
    }
    const cv = this.viewport.clean, k = this.viewport.docScale(), doc = this.store.doc;
    const cropped = cv.style.position === 'absolute';
    const left = cropped ? parseFloat(cv.style.left) / k : 0, top = cropped ? parseFloat(cv.style.top) / k : 0;
    const width = cropped ? parseFloat(cv.style.width) / k : doc.width;
    const height = cropped ? parseFloat(cv.style.height) / k : doc.height;
    const px = Math.floor((x - left) * cv.width / width), py = Math.floor((y - top) * cv.height / height);
    if (!Number.isFinite(px + py) || px < 0 || py < 0 || px >= cv.width || py >= cv.height) return null;
    // The copy is keyed by the shown frame and by the camera: pan and zoom
    // repaint `clean` without advancing the compositor version.
    return this.pixelAt(cv, px, py, `clean:${this.shownVersion}:${this.sampleViewKey}`);
  }

  /**
   * Flatten just one document-space area, for a tool that samples pixels.
   *
   * A caller that only wants a colour must not pay for the whole picture: the
   * compositor culls to the layers the area reaches, so an eyedropper stays
   * cheap on a document with thousands of layers.
   */
  private sampleRegion(area: Rect): HTMLCanvasElement {
    return this.compositor.compositeBand(this.store.doc, area, newCanvas(area.w, area.h));
  }

  /**
   * Everything the selection looks like on screen.
   *
   * The outline is cached against the selection's version, because tracing a
   * contour is the one part of drawing the marquee that scales with the size of
   * the document, while the animated ants redraw at a reduced rate.
   */
  /** Color Range's on-canvas preview, owned by its dialog. */
  private rangePreview: RangePreview | null = null;
  private rangePreviewKey = 0;

  /** Color Range's on-canvas preview, or null to take it down. */
  setColorRangePreview(preview: Omit<RangePreview, 'key'> | null): void {
    this.rangePreview = preview ? { ...preview, key: ++this.rangePreviewKey } : null;
    this.viewport.requestSelectionDraw();
  }

  /** 8.3: Build GPU transform box parameters when the GPU engine owns the view and the box fits inside the document. */
  private gpuTransformBox(f: TransformFrame | null): EngineTransformBox | null {
    if (!f || !flag('gpuTransformBox') || !this.compositor.engineActive || !this.compositor.engine?.hasFrame || this.viewport.mode !== 'clean') return null;
    const doc = this.store.doc, k = this.viewport.docScale();
    const cos = Math.abs(Math.cos(f.angle)), sin = Math.abs(Math.sin(f.angle));
    const hw = Math.abs(f.width) * 0.5, hh = Math.abs(f.height) * 0.5;
    const pad = 12 / Math.max(1e-4, k);
    const ex = hw * cos + hh * sin + pad, ey = hw * sin + hh * cos + pad;
    if (f.cx - ex < 0 || f.cy - ey < 0 || f.cx + ex > doc.width || f.cy + ey > doc.height) return null;
    return { cx: f.cx, cy: f.cy, width: f.width, height: f.height, angle: f.angle, activeHandle: f.activeHandle ?? -1, dpr: window.devicePixelRatio || 1 };
  }

  private selectionChrome(): SelectionChrome | null {
    const doc = this.store.doc;
    const sel = this.store.selection;
    const mask = sel.mask;

    let contours: number[][] = [];
    if (mask) {
      if (this.outlineCache?.version !== sel.version) {
        this.outlineCache = { version: sel.version, contours: traceMask(mask) };
      }
      contours = this.outlineCache.contours;
    } else if (sel.surface) {
      // Tiled: trace a downscaled copy drawn from the tiles, once per version;
      // the previous outline stays up while it is made.
      const tiles = sel.surface, version = sel.version;
      if (this.outlineCache?.version !== version && this.outlineTracing !== version) {
        this.outlineTracing = version;
        void surfacePreview(tiles, 1024).then((small) => {
          if (sel.version !== version) return;
          const k = tiles.width / small.width;
          const traced = traceMask(small);
          for (const loop of traced) for (let i = 0; i < loop.length; i++) loop[i] = loop[i]! * k;
          this.outlineCache = { version, contours: traced };
          this.viewport.requestSelectionDraw();
        });
      }
      contours = this.outlineCache?.contours ?? [];
    } else if (!sel.tiled) {
      this.outlineCache = null;
    }

    const guide = this.tool.guide?.() ?? null;
    const crop = guide?.crop ?? null;
    const transform = guide?.transform ?? null;
    const transformGpu = !!this.gpuTransformBox(transform);
    const annotations = guide?.annotations ?? [];
    const points = guide?.points ?? null;
    // The warp frame, its pins and its envelope: never handed over before, so
    // none of the Warp tool's handles were ever on screen.
    const warp = guide?.warp ?? null;
    if (this.selectedArrowId && !doc.arrows?.some((a) => a.id === this.selectedArrowId)) {
      this.selectedArrowId = null;
    }
    const connectLayer = !this.arrowDrag ? this.connectTargetLayer() : null;
    const connectLayerBox = connectLayer ? layerArrowBox(connectLayer) : null;
    const arrowsChrome: ArrowOverlayChrome | null =
      (connectLayerBox || this.selectedArrowId || this.arrowDrag?.draft)
        ? {
            doc,
            connectLayerBox,
            hoverConnect: this.hoverConnectIndex,
            selectedArrowId: this.selectedArrowId,
            draftArrow: this.arrowDrag?.draft ?? null,
            snapTargetBox: this.arrowDrag?.snapBox ?? null,
            snapAnchorPt: this.arrowDrag?.snapPt ?? null,
          }
        : null;
    if (!contours.length && !guide?.shape && !guide?.preview && !crop && !transform && !warp && !points?.length && !annotations.length && !this.rangePreview && !arrowsChrome) return null;
    return {
      docWidth: doc.width,
      docHeight: doc.height,
      contours,
      preview: guide?.preview ?? null,
      shape: guide?.shape ?? null,
      points,
      crop,
      transform,
      transformGpu,
      warp,
      annotations,
      arrowsChrome,
      range: this.rangePreview,
    };
  }

  /**
   * The edit target, guarded: a layer with no mask can only be painted on
   * directly, so the tools never have to check for a missing surface.
   */
  private resolvedTarget(): EditTarget {
    const l = this.store.activeLayer();
    // `l.mask` would draw the whole mask into one canvas to answer this.
    if (this.editTarget === 'mask' && (!l || !maskRef(l))) return 'pixels';
    return this.editTarget;
  }

  /** A press refused because its layer is locked: the rest of the gesture is swallowed. */
  private refused = false;

  /**
   * One gesture: press to release, as the unit a person feels.
   *
   * `tool input` already times each pointer event, but a stroke is thirty of
   * them plus the commit, the composite and the encode that follow the release,
   * and those have no span of their own. This wraps the whole thing, so a trace
   * answers "how long did one brush stroke take" instead of "how long did each
   * pointer move take".
   */
  private gestureEnd: ReturnType<typeof tracer.begin> | null = null;
  private gestureStart = 0;
  private gestureEvents = 0;

  /**
   * `History.pushMark` when the open gesture began, or null when none is open:
   * only a step the gesture pushed is the gesture's to take back. A replayed
   * press (tiles still loading) keeps the first mark.
   */
  private gestureMark: number | null = null;

  private openGesture(mods: PointerMods): void {
    this.gestureMark ??= this.history.pushMark;
    this.history.doing = this.tool.label;
    if (!tracer.enabled || this.gestureEnd) { this.gestureEvents++; return; }
    const held = [mods.shift ? 'shift' : '', mods.alt ? 'alt' : '', mods.meta ? 'meta' : ''].filter(Boolean).join('+');
    this.gestureStart = performance.now();
    this.gestureEvents = 1;
    // The wait before this gesture was the user's, not a late frame.
    this.lastFrameAt = 0;
    this.gestureEnd = tracer.begin('gesture', 'input', {
      tool: this.tool.id,
      mods: held || null,
      layers: this.store.layers.length,
      doc: `${this.store.doc.width}x${this.store.doc.height}`,
    });
  }

  private closeGesture(): void {
    // A pointer gesture that pushed a step and changed nothing leaves no Undo
    // step behind (B7). A pointer leaving the canvas with no gesture open is
    // not one, and must not touch a step a panel made.
    const mark = this.gestureMark;
    this.gestureMark = null;
    if (mark !== null) { this.history.abandonIfUnchanged(mark); this.history.doing = ''; }
    const end = this.gestureEnd;
    if (!end) return;
    this.gestureEnd = null;
    end({ events: this.gestureEvents, ms: +(performance.now() - this.gestureStart).toFixed(1) });
  }
  /** The layer's pixels before a stroke on a layer with Lock Transparent Pixels. */
  private keepAlpha: { id: number; pixels: HTMLCanvasElement } | null = null;

  private tileInputRelease: (() => void) | null = null;
  private pendingTileInput: { phase: 'down' | 'move' | 'up'; p: StrokeSample; mods: PointerMods }[] | null = null;
  /**
   * A text box at `p` (or `hit` opened for editing), typed into at once. As
   * R-node's freeform items: once the editor closes the box stays selected
   * with the Move tool, so it can be dragged straight away and a
   * double-click inside it edits it again. With nothing typed, the tool that
   * was picked comes back.
   */
  private textAt(p: Point, hit: Layer | null): void {
    const back = this.tool !== textTool ? this.tool : null;
    if (back) this.selectTool(textTool);
    if (hit) textTool.editLayer(hit, this.context());
    else textTool.startAt(p, this.context());
    textTool.afterSession = back ? () => {
      if (this.tool !== textTool || textTool.editing) return;
      const made = textTool.lastCommitted && this.store.layerById(textTool.lastCommitted.id);
      if (made) { this.store.select(made.id); this.selectTool(moveTool); }
      else this.selectTool(back);
    } : null;
  }

  /**
   * R-node / draw.io's insert: a shape text-container of a default size centred
   * on `p`, on a live text layer of its own, selected with the Move tool so it
   * can be dragged, resized, or double-clicked to edit text inside it. One undo step.
   */
  private insertQuickShape(kind: QuickShape, p: Point): Layer {
    if (transformTool.pending) transformTool.commitPending(this.context());
    const def = DEFAULT_SHAPE_SIZES[kind];
    const shape = {
      kind,
      width: def.w,
      height: def.h,
      fill: '#ffffff',
      stroke: this.brushSettings.color || '#4f7df3',
      strokeWidth: 2,
    };
    const base = textTool.defaultStyle(this.context());
    const textData: TextData = {
      ...base,
      content: '',
      align: 'center',
      color: '#1e293b',
      boxWidth: shapeInnerWidth(shape),
      shape,
    };
    const rendered = renderTextToCanvas(textData);
    const label = SHAPE_LABELS[kind];
    this.history.push(`Insert ${label}`);
    const layer = this.store.makeLayer(rendered.canvas, label, 'image');
    layer.text = textData;
    layer.x = Math.round(p.x - rendered.canvas.width / 2);
    layer.y = Math.round(p.y - rendered.canvas.height / 2);
    this.store.placeNew(layer);
    this.store.select(layer.id);
    this.selectTool(moveTool);
    this.store.emit();
    this.refresh(false);
    this.status(`${label} added. Drag or resize with handles, or double-click to edit text.`);
    return layer;
  }

  /** Disabled: outer blue notebook arrow connection handles clutter image selection. */
  private connectTargetLayer(): Layer | null {
    return null;
  }

  private hitConnectHandle(p: Point): { layer: Layer; index: number; anchor: ArrowAnchor } | null {
    const l = this.connectTargetLayer();
    if (!l) return null;
    const s = Math.max(0.1, this.viewport.docScale());
    const box = layerArrowBox(l);
    const handles = connectHandles(box, s);
    const hitR = Math.max(11 / s, 8);
    let bestIdx = -1;
    let bestD = Infinity;
    for (let i = 0; i < handles.length; i++) {
      const h = handles[i]!;
      const d = Math.hypot(p.x - h.x, p.y - h.y);
      if (d <= hitR && d < bestD) { bestD = d; bestIdx = i; }
    }
    return bestIdx >= 0 ? { layer: l, index: bestIdx, anchor: handles[bestIdx]!.anchor } : null;
  }

  private findSnapLayer(p: Point, excludeId?: number): { layer: Layer; box: ArrowRect; anchor: ArrowAnchor; pt: ArrowPt } | null {
    const s = Math.max(0.1, this.viewport.docScale());
    const margin = Math.max(14 / s, 10);
    const layers = this.store.doc.layers;
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i]!;
      if (l.id === excludeId || l.kind === 'group' || !isShown(this.store.doc, l)) continue;
      const box = layerArrowBox(l);
      if (p.x >= box.x - margin && p.x <= box.x + box.w + margin && p.y >= box.y - margin && p.y <= box.y + box.h + margin) {
        const anchor = borderAnchor(box, p);
        return { layer: l, box, anchor, pt: anchorPoint(box, anchor) };
      }
    }
    return null;
  }

  private hitSelectedArrowHandle(
    p: Point,
  ): { arrow: DocArrow; kind: 'endpoint'; end: 'from' | 'to' } | { arrow: DocArrow; kind: 'bend'; bend: BendHandle } | null {
    const arrow = this.store.arrowById(this.selectedArrowId);
    if (!arrow) return null;
    const s = Math.max(0.1, this.viewport.docScale());
    const tol = Math.max(10 / s, 8);
    const route = arrowRoute(this.store.doc, arrow);
    if (Math.hypot(p.x - route.start.tip.x, p.y - route.start.tip.y) <= tol) {
      return { arrow, kind: 'endpoint', end: 'from' };
    }
    if (Math.hypot(p.x - route.end.tip.x, p.y - route.end.tip.y) <= tol) {
      return { arrow, kind: 'endpoint', end: 'to' };
    }
    const wps = worldWaypoints(arrow, resolveEndpointRect(this.store.doc, arrow.from), resolveEndpointRect(this.store.doc, arrow.to));
    for (const bh of bendHandles(arrow, route, wps)) {
      if (Math.hypot(p.x - bh.at.x, p.y - bh.at.y) <= tol) {
        return { arrow, kind: 'bend', bend: bh };
      }
    }
    return null;
  }

  private arrowCursor(p: Point): string | null {
    if (this.arrowDrag) return 'grabbing';
    if (this.tool !== moveTool && this.tool !== transformTool && this.tool !== idleTool) return null;
    if (this.hitConnectHandle(p)) return 'crosshair';
    if (this.hitSelectedArrowHandle(p)) return 'grab';
    if (hitTestArrow(this.store.doc, p, 8 / Math.max(0.1, this.viewport.docScale()))) return 'pointer';
    return null;
  }

  private insertStandaloneArrow(p: Point): DocArrow {
    if (transformTool.pending) transformTool.commitPending(this.context());
    if (textTool.editing) textTool.commitPending(this.context());
    this.history.push('Add Arrow');
    const created = this.store.addArrow({
      from: { x: Math.round(p.x - 60), y: Math.round(p.y) },
      to: { x: Math.round(p.x + 60), y: Math.round(p.y) },
      ...NEW_ARROW_DEFAULTS,
    });
    this.selectedArrowId = created.id;
    this.selectTool(moveTool);
    this.refresh(false);
    this.viewport.requestSelectionDraw();
    this.status('Arrow added. Drag endpoints to connect boxes, right-click to style, or double-click to label.');
    return created;
  }

  private closeArrowLabelEditor(): void {
    this.arrowLabelEditor?.remove();
    this.arrowLabelEditor = null;
  }

  private openArrowLabelEditor(arrow: DocArrow): void {
    this.closeArrowLabelEditor();
    const route = arrowRoute(this.store.doc, arrow);
    const at = this.viewport.documentToScreen(route.mid.x, route.mid.y);
    const input = el('input', 'arrow-label-input') as HTMLInputElement;
    input.type = 'text';
    input.value = arrow.label ?? '';
    input.placeholder = 'Arrow label...';
    input.style.left = `${Math.max(70, Math.min(window.innerWidth - 70, at.x))}px`;
    input.style.top = `${Math.max(28, Math.min(window.innerHeight - 28, at.y))}px`;
    document.body.appendChild(input);
    this.arrowLabelEditor = input;
    input.focus();
    input.select();

    let done = false;
    const finish = (commit: boolean): void => {
      if (done) return;
      done = true;
      const val = input.value.trim();
      this.closeArrowLabelEditor();
      if (commit && val !== (arrow.label ?? '')) {
        this.history.push('Edit Arrow Label');
        this.store.updateArrow(arrow.id, { label: val || undefined });
        this.refresh(false);
      }
      this.viewport.requestSelectionDraw();
    };
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  /** The tool a Ctrl press borrowed the Move tool from, until that gesture ends. */
  private ctrlMoveFrom: Tool | null = null;

  /**
   * The clicks of a possible double-click: the document state before the
   * first, so what they did can be taken back when the double-click turns
   * into text, and whether the tool had open work at the last press (then
   * the double-click is the tool's own).
   */
  private clickRun = { at: 0, x: 0, y: 0, version: -1, busy: false, presses: 0 };

  private takeBackClicks(p: Point): void {
    const run = this.clickRun;
    // Only the two presses of this very double-click: never older history.
    if (run.version < 0 || run.presses < 2 || performance.now() - run.at > 800
      || Math.hypot(p.x - run.x, p.y - run.y) * this.viewport.docScale() > 8) return;
    let guard = 4;
    while (this.history.version !== run.version && this.history.canUndo && guard-- > 0) this.history.undo();
    if (guard < 4) { this.store.emit(); this.refresh(false); }
  }

  /** N8: True when the active stroke can safely draw ahead on the desynchronized ink overlay. */
  private canInkAhead(): boolean {
    if (!flag('inkAhead') || this.viewport.mode !== 'clean' || !this.store.selection.empty) return false;
    if (this.tool.id !== 'brush' && this.tool.id !== 'ink-pen') return false;
    if (this.editTarget === 'mask') return false;
    const layer = this.store.activeLayer();
    if (!layer || layer.kind !== 'image' || !layer.visible || layer.lockAll || layer.lockPixels || layer.lockTransparency || layer.opacity < 1 || layer.blend !== 'source-over' || layer.maskEnabled || layer.parent != null) return false;
    // Must be the top-most visible layer (nothing above it that would cover the ink).
    const layers = this.store.layers;
    const idx = layers.indexOf(layer);
    if (idx < 0) return false;
    for (let i = idx + 1; i < layers.length; i++) {
      if (layers[i]!.visible && layers[i]!.opacity > 0) return false;
    }
    return true;
  }

  private dispatch(phase: 'down' | 'move' | 'up', p: StrokeSample, mods: PointerMods, between = false): void {
    if (phase === 'down') {
      if (this.canInkAhead()) {
        this.viewport.inkOverlay.begin();
        const b = this.brushSettings;
        this.viewport.pushInkAhead([{ x: p.x, y: p.y, radius: Math.max(1, b.size * 0.5), color: b.color, opacity: b.opacity * b.flow, hardness: b.hardness }]);
      }
      const now = performance.now(), run = this.clickRun;
      const near = Math.hypot(p.x - run.x, p.y - run.y) * this.viewport.docScale() < 8;
      run.busy = this.tool.pendingClicks?.() ?? false;
      // A new run unless this press is the second click of a double-click.
      if (now - run.at > 500 || !near) { run.version = this.history.version; run.presses = 0; }
      run.presses++;
      run.at = now; run.x = p.x; run.y = p.y;
    }
    // Ctrl+click with any tool selects the layer under the pointer, and a drag
    // moves it: the Move tool for that one gesture, as Photoshop's Ctrl.
    if (phase === 'down' && mods.ctrl && !this.ctrlMoveFrom && this.tool !== moveTool && this.tool !== transformTool && !textTool.editing) {
      this.ctrlMoveFrom = this.tool;
      this.tool = moveTool;
    }
    if (phase === 'move' && this.viewport.inkOverlay.isActive) {
      const b = this.brushSettings;
      const r = Math.max(1, b.size * 0.5), op = b.opacity * b.flow;
      const real = [{ x: p.x, y: p.y, radius: r, color: b.color, opacity: op, hardness: b.hardness }];
      const pred = !between ? this.viewport.predictedDocPoints.map(pt => ({ x: pt.x, y: pt.y, radius: r, color: b.color, opacity: op * 0.75, hardness: b.hardness })) : [];
      this.viewport.pushInkAhead(real, pred);
    }
    try { this.dispatchTo(phase, p, mods, between); }
    finally {
      if (phase === 'up') this.viewport.inkOverlay.end();
      // A release queued behind tile loading is replayed later: give the tool back then.
      if (phase === 'up' && this.ctrlMoveFrom && !this.pendingTileInput) {
        const back = this.ctrlMoveFrom;
        this.ctrlMoveFrom = null;
        if (this.tool === moveTool) { this.tool = back; this.viewport.requestSelectionDraw(); this.syncBrushCursor(); }
      }
    }
  }

  private handleArrowPointer(phase: 'down' | 'move' | 'up', p: StrokeSample, ctx: ToolContext): boolean {
    if (phase === 'down') {
      if (textTool.editing) return false;
      if (this.tool !== moveTool && this.tool !== transformTool && this.tool !== idleTool) return false;
      const ch = this.hitConnectHandle(p);
      if (ch) {
        if (transformTool.pending) transformTool.commitPending(ctx);
        const ep: ArrowEndpoint = { layerId: ch.layer.id, anchor: ch.anchor, x: p.x, y: p.y };
        this.arrowDrag = {
          kind: 'create',
          from: ep,
          draft: { id: '__draft__', from: ep, to: { x: p.x, y: p.y }, ...NEW_ARROW_DEFAULTS },
          moved: false,
        };
        this.viewport.requestSelectionDraw();
        return true;
      }
      const ah = this.hitSelectedArrowHandle(p);
      if (ah) {
        if (transformTool.pending) transformTool.commitPending(ctx);
        this.arrowDrag = {
          kind: ah.kind,
          arrowId: ah.arrow.id,
          ...(ah.kind === 'endpoint' ? { end: ah.end } : { bend: ah.bend }),
          before: cloneArrow(ah.arrow),
          moved: false,
        };
        return true;
      }
      const tCur = this.tool === transformTool || (this.tool === moveTool && moveTool.showTransform)
        ? transformTool.cursor(p, ctx)
        : null;
      const overResize = Boolean(tCur && tCur.endsWith('-resize'));
      if (!overResize) {
        const hit = hitTestArrow(this.store.doc, p, 8 / Math.max(0.1, this.viewport.docScale()));
        if (hit) {
          this.selectedArrowId = hit.id;
          this.arrowDrag = { kind: 'select', arrowId: hit.id, moved: false };
          this.viewport.requestSelectionDraw();
          return true;
        }
      }
      if (this.selectedArrowId) {
        this.selectedArrowId = null;
        this.viewport.requestSelectionDraw();
      }
      return false;
    }

    const drag = this.arrowDrag;
    if (!drag) return false;

    if (phase === 'move') {
      if (drag.kind === 'select') return true;
      if (drag.kind === 'create' && drag.draft && drag.from) {
        const snap = this.findSnapLayer(p, drag.from.layerId);
        drag.snapBox = snap?.box ?? null;
        drag.snapPt = snap?.pt ?? null;
        drag.draft.to = snap
          ? { layerId: snap.layer.id, anchor: snap.anchor, x: snap.pt.x, y: snap.pt.y }
          : { x: p.x, y: p.y };
        drag.moved = true;
        this.viewport.requestSelectionDraw();
        return true;
      }
      if (drag.kind === 'endpoint' && drag.arrowId && drag.end) {
        const arrow = this.store.arrowById(drag.arrowId);
        if (!arrow) return true;
        const otherId = drag.end === 'from' ? arrow.to.layerId : arrow.from.layerId;
        const snap = this.findSnapLayer(p, otherId);
        drag.snapBox = snap?.box ?? null;
        drag.snapPt = snap?.pt ?? null;
        const ep: ArrowEndpoint = snap
          ? { layerId: snap.layer.id, anchor: snap.anchor, x: snap.pt.x, y: snap.pt.y }
          : { x: p.x, y: p.y };
        this.store.updateArrow(arrow.id, { [drag.end]: ep }, true);
        drag.moved = true;
        this.refresh(true);
        this.viewport.requestSelectionDraw();
        return true;
      }
      if (drag.kind === 'bend' && drag.arrowId && drag.bend) {
        const arrow = this.store.arrowById(drag.arrowId);
        if (!arrow) return true;
        const bh = drag.bend;
        if (bh.kind === 'segment') {
          const route = arrowRoute(this.store.doc, arrow);
          const a = resolveEndpointRect(this.store.doc, arrow.from);
          const b = resolveEndpointRect(this.store.doc, arrow.to);
          const res = dragElbowSegment(route, bh.index, p, a, b);
          if (res) {
            this.store.updateArrow(arrow.id, {
              waypoints: res.waypoints,
              ...(res.fromAnchor ? { from: { ...arrow.from, anchor: res.fromAnchor } } : {}),
              ...(res.toAnchor ? { to: { ...arrow.to, anchor: res.toAnchor } } : {}),
            }, true);
          }
        } else if (bh.kind === 'insert') {
          const wps = [...(arrow.waypoints ?? [])];
          wps.splice(bh.index, 0, { x: Math.round(p.x), y: Math.round(p.y) });
          drag.bend = { kind: 'point', index: bh.index, at: { x: p.x, y: p.y } };
          this.store.updateArrow(arrow.id, { waypoints: wps }, true);
        } else {
          const wps = [...(arrow.waypoints ?? [])];
          wps[bh.index] = { x: Math.round(p.x), y: Math.round(p.y) };
          this.store.updateArrow(arrow.id, { waypoints: wps }, true);
        }
        drag.moved = true;
        this.refresh(true);
        this.viewport.requestSelectionDraw();
        return true;
      }
      return true;
    }

    this.arrowDrag = null;
    if (drag.kind === 'create' && drag.moved && drag.draft) {
      const route = arrowRoute(this.store.doc, drag.draft);
      if (Math.hypot(route.end.tip.x - route.start.tip.x, route.end.tip.y - route.start.tip.y) >= 8) {
        this.history.push('Add Arrow');
        const created = this.store.addArrow({
          from: drag.draft.from,
          to: drag.draft.to,
          ...NEW_ARROW_DEFAULTS,
        });
        this.selectedArrowId = created.id;
        this.refresh(false);
      }
    } else if ((drag.kind === 'endpoint' || drag.kind === 'bend') && drag.moved && drag.before && drag.arrowId) {
      const after = this.store.arrowById(drag.arrowId);
      if (after) {
        const final = cloneArrow(after);
        this.store.replaceArrow(drag.before, false);
        this.history.push('Edit Arrow');
        this.store.replaceArrow(final, true);
        this.refresh(false);
      }
    }
    this.tileInputRelease?.();
    this.tileInputRelease = null;
    this.viewport.requestSelectionDraw();
    return true;
  }

  private dispatchTo(phase: 'down' | 'move' | 'up', p: StrokeSample, mods: PointerMods, between = false): void {
    // The gesture opens before the first input span so every one of them nests
    // inside it, and closes after the last, so the commit belongs to it too.
    if (phase === 'down') this.openGesture(mods);
    else this.gestureEvents++;
    const inputEnd=tracer.begin('tool input','input',{phase,tool:this.tool.id,activeId:this.store.doc.activeId});
    let queued = false;
    try {
    if (this.pendingTileInput) { queued = true; this.pendingTileInput.push({ phase, p, mods }); return; }
    const active = this.store.activeLayer();
    if (phase === 'down' && active?.surface && !this.tileInputRelease && ![...PAINT_TOOLS,'move'].includes(this.tool.id)) this.tileInputRelease = pinLayers([active]);
    if (phase === 'down' && active?.surface && !PAINT_TOOLS.includes(this.tool.id)
      && [...active.surface.tiles.values(), ...(active.maskSurface?.tiles.values() ?? [])].some(t => t.pending || (!t.hot && t.solid === undefined))) {
      this.pendingTileInput = [{ phase, p, mods }];
      void prepareLayers([active]).then(() => {
        const events = this.pendingTileInput; this.pendingTileInput = null;
        for (const event of events ?? []) this.dispatch(event.phase, event.p, event.mods);
      }).catch(error => {
        const events = this.pendingTileInput; this.pendingTileInput = null;
        if (this.ctrlMoveFrom) { this.tool = this.ctrlMoveFrom; this.ctrlMoveFrom = null; }
        // The release never reaches the replay: close the gesture it belongs to.
        if (events?.some(event => event.phase === 'up')) this.closeGesture();
        this.status(String(error));
      });
      return;
    }
    const ctx = this.context();
    if (this.handleArrowPointer(phase, p, ctx)) return;
    if (phase === 'down') {
      this.refused = false;
      this.keepAlpha = null;
      if (textTool.consumeOutsideCommit()) {
        if (this.tool === textTool) {
          if (!textTool.textLayerAt(p, ctx)) { this.refused = true; return; }
        } else if (this.tool !== moveTool && this.tool !== transformTool) {
          this.refused = true; return;
        }
      }
      const l = this.store.activeLayer();
      // A click on empty canvas deselects every layer: say why a brush then does nothing.
      if (!l && (PIXEL_TOOLS.has(this.tool.id) || PAINT_TOOLS.includes(this.tool.id))) {
        this.status('No layer is selected: click one in the Layers panel, or Ctrl+click it on the canvas.');
      }
      if (l && l.text && (PIXEL_TOOLS.has(this.tool.id) || PAINT_TOOLS.includes(this.tool.id)) && this.resolvedTarget() === 'pixels') {
        this.refused = true;
        if (!this.askingRasterize) {
          this.askingRasterize = true;
          // Asked once the double-click time has passed: a double-click means
          // a text box (draw.io), and a dialog up after its first click would
          // swallow the second.
          clearTimeout(this.rasterizeTimer);
          this.rasterizeTimer = setTimeout(() => {
            this.rasterizeTimer = undefined;
            void askRasterizeText(l.name).then((ok) => {
              this.askingRasterize = false;
              if (ok && this.store.activeLayer() === l && l.text) {
                void this.runCommandId('layer.rasterizeType');
              }
            });
          }, 400);
        }
        return;
      }
      if (l && PIXEL_TOOLS.has(this.tool.id)) {
        const target = this.resolvedTarget();
        const why = this.store.targetLockReason(l, target) ||
          (target === 'pixels' && isLocked(this.store.doc, l, 'transparency') && ['eraser', 'feather-eraser', 'background-eraser', 'magic-eraser'].includes(this.tool.id) ? 'Unlock transparent pixels to erase.' : null);
        if (why) {
          this.refused = true;
          this.status(why);
          return;
        }
        if (target === 'pixels' && isLocked(this.store.doc, l, 'transparency')) {
          // The canvas kept has to line up with the one the stroke lands in.
          this.store.uncrop(l);
          try { this.keepAlpha = { id: l.id, pixels: l.canvas }; }
          catch (error) {
            if (!(error instanceof CanvasWall)) throw error;
            this.refused = true; this.status(error.message); return;
          }
        }
      }
    }
    if (this.refused) {
      if (phase === 'up') this.refused = false;
      return;
    }
    try {
      if (phase === 'down') this.tool.onPointerDown(p, ctx, mods);
      else if (phase === 'move') { this.tool.onPointerMove(p, ctx, mods); if (!between) { this.overCanvas = true; this.syncBrushCursor(); } }
      else {
        this.tool.onPointerUp(p, ctx, mods);
        this.restoreAlpha(); this.tileInputRelease?.(); this.tileInputRelease = null;
      }
    } catch (error) {
      // A tool that needs a canvas the layer cannot have stops here, with a
      // reason, instead of leaving a gesture half-started.
      if (!(error instanceof SelectionClipUnavailable) && !(error instanceof CanvasWall)) throw error;
      this.status(error.message); this.refused = phase !== 'up';
      this.tool.onCancel?.(ctx);
      this.restoreAlpha(); this.tileInputRelease?.(); this.tileInputRelease = null;
    }
    } finally { inputEnd(); if (phase === 'up' && !queued) this.closeGesture(); }
  }

  /**
   * Lock Transparent Pixels: what the stroke painted where the layer was
   * transparent is taken back off, so only existing pixels changed. The
   * stroke has committed into a canvas of its own (copy-on-write), while the
   * pixels before it are the ones the history holds; they are only read.
   */
  private restoreAlpha(): void {
    const k = this.keepAlpha;
    this.keepAlpha = null;
    if (!k) return;
    const l = this.store.layerById(k.id);
    if (!l || l.canvas === k.pixels) return;
    this.store.preserveAlpha(l, k.pixels);
    this.refresh(false);
  }

  /**
   * Right-click on the canvas: opens the R-node-style context menu paired with
   * the live ColorWheelPanel (fill/border/text or brush color, no custom topics).
   */
  private layerMenu(p: Point, x: number, y: number): boolean {
    if (textTool.editing) textTool.commitPending(this.context());
    const arrowHit = hitTestArrow(this.store.doc, p, 10 / Math.max(0.1, this.viewport.docScale()));
    if (arrowHit) {
      this.selectedArrowId = arrowHit.id;
      this.viewport.requestSelectionDraw();
      openArrowContextMenu({
        clientX: x,
        clientY: y,
        arrow: arrowHit,
        store: this.store,
        history: this.history,
        onRefresh: (fast) => this.refresh(Boolean(fast)),
        onEditLabel: (a) => this.openArrowLabelEditor(a),
        onDeleted: (id) => {
          if (this.selectedArrowId === id) this.selectedArrowId = null;
          this.viewport.requestSelectionDraw();
        },
      });
      return true;
    }
    const ctx = this.context();
    const sample = { x: p.x, y: p.y, pressure: 1 };
    const hitLayers = moveTool.contextLayers(sample, ctx);
    const textHit = textTool.textLayerAt(sample, ctx);
    const targetLayer = textHit ?? hitLayers[0] ?? null;
    if (targetLayer && this.store.activeLayer()?.id !== targetLayer.id) {
      if (transformTool.pending) transformTool.commitPending(ctx);
      this.store.select(targetLayer.id);
      this.store.showRow(targetLayer.id); this.store.emit();
      this.buildToolOptions();
      this.viewport.requestSelectionDraw();
    }
    openCanvasContextMenu({
      clientX: x,
      clientY: y,
      docPoint: p,
      hitLayers,
      targetLayer,
      store: this.store,
      history: this.history,
      brushColor: this.brushSettings.color,
      onBrushColor: (hex) => {
        this.brushSettings.color = hex;
        this.buildToolOptions();
      },
      onRefresh: (fast) => this.refresh(Boolean(fast)),
      onEditText: (layer) => this.textAt(p, layer),
      onInsertText: (pt) => this.textAt(pt, null),
      onInsertShape: (cx, cy, pt) => {
        const tools = QUICK_TOOLS.map((id) => getTool(id)).filter((t): t is Tool => Boolean(t))
          .map((t) => ({ id: t.id, label: t.label, icon: t.icon }));
        openQuickInsert(cx, cy, tools, {
          text: () => this.textAt(pt, null),
          arrow: () => this.insertStandaloneArrow(pt),
          shape: (kind) => this.insertQuickShape(kind, pt),
          tool: (id) => { const t = getTool(id); if (t) this.selectTool(t); },
        });
      },
      onSelectLayer: (l) => {
        if (transformTool.pending) transformTool.commitPending(this.context());
        this.store.select(l.id);
        this.buildToolOptions();
        this.viewport.requestSelectionDraw();
      },
      onRunCommand: (id) => { void this.runCommandId(id); },
    });
    return true;
  }

  /**
   * Paint mode's right button, as in cpaint: fill under the pointer in the
   * current colour, then offer the last colours used under the pointer. A pick
   * takes the fill back and fills again in that colour: one undo step.
   */
  private paintModeFill(p: Point, x: number, y: number): boolean {
    if (!paintMode.on || !PAINT_MODE_BRUSHES.has(this.tool.id)) return false;
    const colour = this.brushSettings.color;
    void this.fillWith(p, colour).then((version) => {
      if (version === null) return;
      noteColour(colour);
      this.offerRecolour(p, x, y, colour, version);
    });
    return true;
  }

  /**
   * The SAI Curve and Line tools' right button with no stroke open: paint
   * mode's fill, read the same way (the layer or its group, gap fill), but
   * with SAI's bucket, which climbs a line's antialiased edge to its middle
   * instead of stopping where the edge begins (see core/sai/fill.ts).
   */
  /** The SAI tools' right-drag in progress: the zone airbrush (tools/saiAirbrush.ts). */
  private zoneDrag: {
    start: { x: number; y: number };
    moved: boolean;
    /** Document points so far; `fed` of them are in the brush. */
    points: Point[];
    fed: number;
    layer: Layer;
    brush: ZoneAirbrush | null;
    /** The history step taken for the stroke, to drop if it paints nothing. */
    pushed: number | null;
    ready: Promise<void>;
  } | null = null;
  /** When a right-drag ended: the `contextmenu` the release brings is not a click. */
  private zoneDragEnded = 0;

  private zoneDown(p: Point, x: number, y: number): boolean {
    if (this.tool !== saiCurveTool && this.tool !== saiLineTool && this.tool !== saiPenTool) return false;
    if (this.tool.pendingClicks?.()) return false;
    const layer = this.store.activeLayer();
    if (!layer) return false;
    this.zoneDrag = { start: { x, y }, moved: false, points: [{ x: p.x, y: p.y }], fed: 0, layer, brush: null, pushed: null, ready: Promise.resolve() };
    return true;
  }

  private zoneMove(p: Point, x: number, y: number): void {
    const d = this.zoneDrag;
    if (!d) return;
    // Under a few pixels it is still a click, and the click is the fill.
    if (!d.moved) {
      if (Math.hypot(x - d.start.x, y - d.start.y) < 4) return;
      d.moved = true;
      this.recolourPop?.close();
      d.ready = this.zonePrepare(d).catch((error) => { console.error(error); this.zoneDrop(d); });
    }
    const last = d.points[d.points.length - 1]!;
    if (Math.hypot(p.x - last.x, p.y - last.y) * this.viewport.docScale() < 1.5) return;
    d.points.push({ x: p.x, y: p.y });
    this.zoneFeed(d);
  }

  private zoneUp(): void {
    const d = this.zoneDrag;
    if (!d) return;
    if (!d.moved) { this.zoneDrag = null; return; }
    this.zoneDragEnded = performance.now();
    void d.ready.then(() => this.zoneLand(d));
  }

  /** True once, for the `contextmenu` that follows a right-drag's release. */
  private afterZoneDrag(): boolean {
    if (!this.zoneDragEnded) return false;
    const recent = performance.now() - this.zoneDragEnded < 1000;
    this.zoneDragEnded = 0;
    return recent;
  }

  /**
   * The zone under the press, found as the right-click fill finds it (the
   * layer or its group as one picture, gap fill, SAI's climb), and the layer
   * opened for the stroke: one history step, dropped if nothing is painted.
   */
  private async zonePrepare(d: NonNullable<App['zoneDrag']>): Promise<void> {
    const store = this.store, layer = d.layer, doc = store.doc, target = this.resolvedTarget();
    const why = store.targetLockReason(layer, target);
    if (why) { this.status(why); this.zoneDrop(d); return; }
    if (target !== 'pixels') { this.status('The airbrush paints pixels: pick the layer rather than its mask.'); this.zoneDrop(d); return; }
    if (layer.surface) await prepareLayers([layer]);
    const p = d.points[0]!, x = Math.floor(p.x), y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) { this.zoneDrop(d); return; }
    const picture = await this.compositor.compositeBandAsync(referenceDoc(doc, layer, paintMode.groupReference), rect(0, 0, doc.width, doc.height), newCanvas(doc.width, doc.height));
    if (this.zoneDrag !== d || store.doc !== doc || store.activeLayer() !== layer) { this.zoneDrop(d); return; }
    const { tolerance, contiguous } = paintBucketTool.flood;
    const area = fillArea(picture, x, y, tolerance, contiguous, paintMode.gapFill ? paintMode.gapSize : 0);
    if (!area) { this.zoneDrop(d); return; }
    store.uncrop(layer);
    if (layer.surface && Math.max(layer.surface.width, layer.surface.height) > 16384) { this.status('The airbrush needs a layer up to 16384 px.'); this.zoneDrop(d); return; }
    let clipCanvas: HTMLCanvasElement | null;
    try { clipCanvas = canvasSelectionClip(store, layer); }
    catch (error) { if (error instanceof SelectionClipUnavailable) { this.status(error.message); this.zoneDrop(d); return; } throw error; }
    // The step is taken now, before the layer is opened, as the fill does:
    // materialize and detach replace the surface the stroke reads and writes.
    d.pushed = this.history.version;
    this.history.push('Airbrush');
    store.materialize(layer);
    store.detachTarget(layer, 'pixels', true);
    const surface = store.surface(layer, 'pixels');
    if (!surface) { this.zoneDrop(d); return; }
    const w = surface.width, h = surface.height;
    const read = (c: HTMLCanvasElement): Uint8ClampedArray => ctx2d(c).getImageData(0, 0, w, h).data;
    const base = read(surface), ref = read(areaOnLayer(picture, layer, w, h)), region = read(areaOnLayer(area, layer, w, h));
    const inside = new Uint8Array(w * h);
    for (let i = 0; i < inside.length; i++) inside[i] = region[i * 4 + 3]! > 127 ? 1 : 0;
    let clip: Uint8Array | null = null;
    if (clipCanvas) { const m = read(clipCanvas); clip = new Uint8Array(w * h); for (let i = 0; i < clip.length; i++) clip[i] = m[i * 4 + 3]!; }
    const seed = toLayerSpace(p, layer);
    const zone = saiZone({ ref, layer: base, w, h, seedX: Math.floor(seed.x), seedY: Math.floor(seed.y), inside });
    if (!zone) { this.zoneDrop(d); return; }
    d.brush = new ZoneAirbrush({ zone, base, color: rgbOf(this.brushSettings.color), opacity: this.brushSettings.opacity, clip, keepAlpha: isLocked(store.doc, layer, 'transparency') });
    this.zoneFeed(d);
  }

  /** The points the brush has not had yet, then the preview in place of the layer. */
  private zoneFeed(d: NonNullable<App['zoneDrag']>): void {
    const brush = d.brush;
    if (!brush || this.zoneDrag !== d) return;
    let changed = false;
    for (; d.fed < d.points.length; d.fed++) {
      const q = toLayerSpace(d.points[d.fed]!, d.layer);
      if (brush.add(q.x, q.y)) changed = true;
    }
    if (!changed) return;
    const ctx = this.context();
    ctx.setPixelPreview?.({ layerId: d.layer.id, canvas: brush.canvas, replace: true });
    ctx.requestRender(true);
  }

  /** The stroke onto the layer, in the step taken for it. */
  private zoneLand(d: NonNullable<App['zoneDrag']>): void {
    if (this.zoneDrag !== d) return;
    this.zoneDrag = null;
    const ctx = this.context();
    ctx.setPixelPreview?.(null);
    const brush = d.brush, p = brush?.painted;
    const surface = this.store.surface(d.layer, 'pixels');
    if (!brush || !p || p.x1 <= p.x0 || !surface) { this.zoneDrop(d); return; }
    const box = { x: p.x0, y: p.y0, w: p.x1 - p.x0, h: p.y1 - p.y0 };
    ctx2d(surface).putImageData(brush.result, 0, 0, box.x, box.y, box.w, box.h);
    markDirty(surface, box);
    this.store.touchPixels(surface, box);
    this.store.settle(d.layer);
    noteColour(this.brushSettings.color);
    this.store.emit();
    this.refresh(false);
  }

  /** A right-drag that paints nothing: no preview, and no empty undo step. */
  private zoneDrop(d: NonNullable<App['zoneDrag']>): void {
    if (this.zoneDrag === d) this.zoneDrag = null;
    if (d.pushed !== null) { this.history.abandonCancelledPush(d.pushed); d.pushed = null; }
    if (this.compositor.pixelPreview?.layerId === d.layer.id) { this.context().setPixelPreview?.(null); this.context().requestRender(false); }
  }

  private lineworkFill(p: Point, x: number, y: number): boolean {
    if (this.tool !== saiCurveTool && this.tool !== saiLineTool && this.tool !== saiPenTool) return false;
    const colour = this.brushSettings.color;
    void this.fillWith(p, colour, true).then((version) => {
      if (version === null) return;
      noteColour(colour);
      this.offerRecolour(p, x, y, colour, version, true);
    });
    return true;
  }

  /** The Paint Bucket at `p` in `colour`, through the same gate as a click. The history version after it, or null. */
  private async fillWith(p: Point, colour: string, sai = false): Promise<number | null> {
    const layer = this.store.activeLayer();
    if (!layer) return null;
    // Warm first: a press queued for tiles still loading would be replayed
    // after the brush is back, and would land as a dot.
    if (layer.surface) await prepareLayers([layer]);
    // What the fill covers is read from the group (or the layer) drawn as one
    // picture, with gap fill; the bucket then paints it into the active layer.
    const doc = this.store.doc, x = Math.floor(p.x), y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) return null;
    const picture = await this.compositor.compositeBandAsync(referenceDoc(doc, layer, paintMode.groupReference), rect(0, 0, doc.width, doc.height), newCanvas(doc.width, doc.height));
    if (this.store.doc !== doc || this.store.activeLayer() !== layer) return null;
    const { tolerance, contiguous } = paintBucketTool.flood;
    const area = fillArea(picture, x, y, tolerance, contiguous, paintMode.gapFill ? paintMode.gapSize : 0);
    if (!area) return null;
    if (sai) return this.saiFillInto(layer, p, picture, area, colour);
    const before = this.history.version, tool = this.tool, mods: PointerMods = { shift: false, alt: false, meta: false };
    this.brushSettings.color = colour;
    this.tool = paintBucketTool;
    paintBucketTool.presetArea = (l, w, h) => areaOnLayer(area, l, w, h);
    try {
      this.dispatch('down', { x: p.x, y: p.y, pressure: 1 }, mods);
      this.dispatch('up', { x: p.x, y: p.y, pressure: 1 }, mods);
      if (this.pendingTileInput) { this.pendingTileInput = null; this.closeGesture(); return null; }
    } finally { this.tool = tool; paintBucketTool.presetArea = null; }
    await paintBucketTool.lastFill;
    this.buildToolOptions();
    return this.history.version !== before ? this.history.version : null;
  }

  /**
   * SAI's bucket into the active layer: `area` is the seed-like region read
   * from `picture` (both in document pixels), climbed and unmixed in the
   * layer's own grid. One undo step; the history version after it, or null.
   */
  private saiFillInto(layer: Layer, p: Point, picture: HTMLCanvasElement, area: HTMLCanvasElement, colour: string): number | null {
    const store = this.store, target = this.resolvedTarget();
    const why = store.targetLockReason(layer, target);
    if (why) { this.status(why); return null; }
    if (target !== 'pixels') { this.status('The linework fill paints pixels: pick the layer rather than its mask.'); return null; }
    store.uncrop(layer);
    if (layer.surface && Math.max(layer.surface.width, layer.surface.height) > 16384) { this.status('The linework fill needs a layer up to 16384 px.'); return null; }
    let clipCanvas: HTMLCanvasElement | null;
    try { clipCanvas = canvasSelectionClip(store, layer); }
    catch (error) { if (error instanceof SelectionClipUnavailable) { this.status(error.message); return null; } throw error; }
    const keep = isLocked(store.doc, layer, 'transparency') ? layer.canvas : null;
    const before = this.history.version;
    this.history.push();
    store.materialize(layer);
    store.detachTarget(layer, 'pixels', true);
    const surface = store.surface(layer, 'pixels');
    if (!surface) return null;
    const w = surface.width, h = surface.height;
    const read = (c: HTMLCanvasElement): Uint8ClampedArray => ctx2d(c).getImageData(0, 0, w, h).data;
    const ref = read(areaOnLayer(picture, layer, w, h)), region = read(areaOnLayer(area, layer, w, h));
    const inside = new Uint8Array(w * h);
    for (let i = 0; i < inside.length; i++) inside[i] = region[i * 4 + 3]! > 127 ? 1 : 0;
    let clip: Uint8Array | null = null;
    if (clipCanvas) { const m = read(clipCanvas); clip = new Uint8Array(w * h); for (let i = 0; i < clip.length; i++) clip[i] = m[i * 4 + 3]!; }
    const seed = toLayerSpace(p, layer);
    const c = ctx2d(surface), pixels = c.getImageData(0, 0, w, h);
    const box = saiFill({ ref, layer: pixels.data, w, h, seedX: Math.floor(seed.x), seedY: Math.floor(seed.y), inside, color: rgbOf(colour), opacity: this.brushSettings.opacity, clip });
    if (box) {
      c.putImageData(pixels, 0, 0, box.x, box.y, box.w, box.h);
      markDirty(surface, box);
      store.touchPixels(surface, box);
      if (keep && layer.canvas !== keep) store.preserveAlpha(layer, keep);
    }
    store.settle(layer);
    store.emit();
    this.refresh(false);
    return box && this.history.version !== before ? this.history.version : null;
  }

  private recolourPop: { close(): void } | null = null;
  private offerRecolour(p: Point, x: number, y: number, used: string, filled: number, sai = false): void {
    this.recolourPop?.close();
    const colours = offeredColours(used);
    if (!colours.length) return;
    const pop = el('div', 'paint-recolour');
    pop.style.left = `${x + 6}px`;
    pop.style.top = `${y + 6}px`;
    const close = (): void => {
      pop.remove();
      removeEventListener('pointerdown', outside, true);
      removeEventListener('keydown', escape, true);
      if (this.recolourPop === handle) this.recolourPop = null;
    };
    const outside = (ev: PointerEvent): void => { if (!(ev.target instanceof Node && pop.contains(ev.target))) close(); };
    const escape = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } };
    for (const colour of colours) {
      const b = el('button', 'paint-recolour-swatch');
      b.type = 'button';
      b.style.background = colour;
      b.title = `Fill with ${colour}`;
      b.setAttribute('aria-label', `Fill with ${colour}`);
      b.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        close();
        void this.recolour(p, filled, colour, sai);
      });
      pop.appendChild(b);
    }
    const handle = { close };
    this.recolourPop = handle;
    document.body.appendChild(pop);
    addEventListener('pointerdown', outside, true);
    addEventListener('keydown', escape, true);
  }

  private async recolour(p: Point, filled: number, colour: string, sai = false): Promise<void> {
    // Anything done since the fill means the fill is not the step on top.
    if (this.history.version !== filled) return;
    await this.runCommandId('edit.undo');
    const version = await this.fillWith(p, colour, sai);
    if (version !== null) noteColour(colour);
  }

  private paintBtn: HTMLButtonElement | null = null;
  private syncPaintButtons(): void {
    if (!this.paintBtn) return;
    this.paintBtn.setAttribute('aria-pressed', String(paintMode.on));
    this.paintBtn.title = `Paint mode (cpaint) — ${paintMode.on ? 'on' : 'off'}. Right-click or hold for its options.`;
  }

  /**
   * Paint mode's switch, at the foot of the tool strip: a click turns it on
   * or off; the corner triangle, a held press or a right-click opens its
   * options (pencil colour, gap fill, the group as the fill's reference).
   */
  private buildPaintModeButton(): HTMLElement {
    // Not a `.tool`: the strip's slots are the layout's, and this is a switch.
    const b = el('button', 'paint-mode-tool');
    b.type = 'button';
    b.setAttribute('aria-label', 'Paint mode');
    const face = el('span', 'tool-face');
    face.innerHTML = svgIcon('<path d="M3 21l1-4L15 6l3 3L7 20z"/><path d="M13 8l3 3"/><path d="M19 14c1.4 1.8 2 2.9 2 3.7a2 2 0 0 1-4 0c0-.8.6-1.9 2-3.7z"/>', 16);
    const tri = el('i', 'tri');
    tri.setAttribute('aria-hidden', 'true');
    b.append(face, tri);
    let held = false, timer: number | null = null;
    const clear = (): void => { if (timer !== null) { clearTimeout(timer); timer = null; } };
    b.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      held = false;
      clear();
      timer = window.setTimeout(() => { held = true; this.openPaintModeMenu(b); }, 300);
    });
    b.addEventListener('pointerup', clear);
    b.addEventListener('pointerleave', clear);
    b.addEventListener('click', (ev) => {
      if (held) { held = false; return; }
      if ((ev.target as Element).closest('.tri')) { this.openPaintModeMenu(b); return; }
      this.togglePaintMode();
    });
    b.addEventListener('contextmenu', (ev) => { ev.preventDefault(); this.openPaintModeMenu(b); });
    this.paintBtn = b;
    this.syncPaintButtons();
    return b;
  }

  private openPaintModeMenu(anchor: HTMLElement): void {
    if (popupAnchor() === anchor) { closePopups(); return; }
    const pop = el('div', 'menu-pop paint-mode-menu');
    pop.appendChild(el('div', 'pm-title', 'Paint mode'));
    const check = (label: string, title: string, value: boolean, set: (v: boolean) => void): HTMLElement => {
      const row = el('label', 'pm-row');
      row.title = title;
      const box = el('input');
      box.type = 'checkbox';
      box.checked = value;
      box.addEventListener('change', () => set(box.checked));
      row.append(box, el('span', undefined, label));
      return row;
    };
    pop.appendChild(check('On', 'Brushes draw with the pencil; the right button fills.', paintMode.on, (v) => { if (v !== paintMode.on) this.togglePaintMode(); }));
    pop.appendChild(check('Pencil in the current colour', 'Off: the pencil draws black, as in cpaint.', paintMode.coloured, (v) => setPaintMode({ coloured: v })));
    pop.appendChild(el('div', 'menu-sep'));
    const pen = (label: string, title: string, value: PaintModePen): HTMLElement => {
      const row = el('label', 'pm-row');
      row.title = title;
      const box = el('input');
      box.type = 'radio';
      box.name = 'paint-mode-pen';
      box.checked = paintMode.pen === value;
      box.addEventListener('change', () => {
        setPaintMode({ pen: value });
        if (paintMode.on && (this.tool === pixelBrushTool || this.tool === inkPenTool || this.tool === saiPenTool)) this.selectTool(this.paintModePen());
      });
      row.append(box, el('span', undefined, label));
      return row;
    };
    pop.appendChild(pen('Pixel pen', 'Hard square pixels, no antialiasing.', 'pixel'));
    pop.appendChild(pen('Ink pen', 'A clean antialiased line that follows the pen pressure.', 'ink'));
    pop.appendChild(pen('SAI pen', "Freehand with SAI's linework ink, the same line as SAI Curve and Line.", 'sai'));
    const pick = (tool: Tool): HTMLElement => {
      const row = el('button', 'pm-row pm-pick', tool.label);
      row.type = 'button';
      row.title = tool.hint;
      row.addEventListener('click', () => { closePopups(); this.selectTool(tool); });
      return row;
    };
    pop.appendChild(pick(splineBrushTool));
    pop.appendChild(pick(saiCurveTool));
    pop.appendChild(pick(saiLineTool));
    pop.appendChild(pick(celShadowTool));
    pop.appendChild(pick(celHighlightTool));
    pop.appendChild(el('div', 'menu-sep'));
    const gapRow = el('div', 'pm-gap');
    const size = el('input', 'pm-gap-size');
    size.type = 'range';
    size.min = '1';
    size.max = '20';
    size.value = String(paintMode.gapSize);
    size.disabled = !paintMode.gapFill;
    const sizeLabel = el('span', 'pm-gap-value', `${paintMode.gapSize} px`);
    size.addEventListener('input', () => { setPaintMode({ gapSize: Number(size.value) }); sizeLabel.textContent = `${size.value} px`; });
    pop.appendChild(check('Gap fill', 'The fill does not leak through gaps in the lines up to this wide.', paintMode.gapFill, (v) => { setPaintMode({ gapFill: v }); size.disabled = !v; }));
    gapRow.append(size, sizeLabel);
    pop.appendChild(gapRow);
    pop.appendChild(el('div', 'menu-sep'));
    pop.appendChild(check('Fill looks at the whole group', "A layer inside a group is filled following the lines of every layer in it. Off: only the layer's own pixels.", paintMode.groupReference, (v) => setPaintMode({ groupReference: v })));
    openPopup(anchor, pop, 'right');
  }
  private paintModePen(): Tool {
    return paintMode.pen === 'ink' ? inkPenTool : paintMode.pen === 'sai' ? saiPenTool : pixelBrushTool;
  }

  private togglePaintMode(): void {
    setPaintMode({ on: !paintMode.on });
    if (paintMode.on) {
      this.recolourPop?.close();
      if (!PAINT_MODE_BRUSHES.has(this.tool.id)) this.selectTool(this.paintModePen());
      this.status('Paint mode: left button draws, right button fills in the current colour.');
    } else {
      this.recolourPop?.close();
      this.status('Paint mode off.');
    }
    this.syncPaintButtons();
  }

  /** The tool last used in each strip group, for the group's letter. */
  private lastOfGroup = new Map<string, Tool>();

  /** Whether the pointer is over the picture, where a brush shows its outline. */
  private overCanvas = false;

  /** Show the active tool's tip outline at the pointer, or the system pointer. */
  private syncBrushCursor(): void {
    setBrushCursor(this.overCanvas && this.tool.brushOutline ? this.tool.brushOutline(this.context()) : null);
  }

  private selectTool(t: Tool): void {
    this.lastOfGroup.set(groupOfTool(t), t);
    // Picking another tool applies a pending transform (PhotoCraft), where
    // the cancel below would throw it away.
    if (transformTool.pending) transformTool.commitPending(this.context());
    if (textTool.editing && t !== textTool) textTool.commitPending(this.context());
    // Whatever the old tool was showing goes with it.
    this.tool.onCancel?.(this.context());
    this.tool.onPointerLeave?.(this.context());
    this.tool = t;
    // Taking hold comes before the panel is built, so a tool whose chrome is
    // state — the crop frame — has armed it by the time its own controls read
    // it. The redraw is here because nothing else repaints the overlay when the
    // tool changes, and the chrome the last tool was drawing has to go.
    t.onActivate?.(this.context());
    this.viewport.setCursor(t === moveTool || t === idleTool ? 'default' : t === textTool ? 'text' : null);
    this.viewport.requestSelectionDraw();
    this.strip?.refresh();
    this.buildToolOptions();
  }

  /**
   * Rebuild the options bar for the active tool. Tools with a lot of settings
   * also get the full panel in the settings popover, and only their inline
   * subset stays on the bar.
   */
  private buildToolOptions(): void {
    const t = this.tool;
    const ctx = this.context();
    this.optLabel.textContent = t.label;
    this.optLabel.title = t.hint;
    this.optBar.textContent = '';
    this.optBar.className = 'optbar-host';
    this.popHost.textContent = '';

    t.buildOptions(this.popHost, ctx);
    // A tool with a bar of its own (the brushes) keeps its full panel in the
    // popover only; the others show the same controls in both places.
    if (t.buildBar) t.buildBar(this.optBar, ctx);
    else t.buildOptions(this.optBar, ctx);
    if (this.optMore) {
      this.optMore.hidden = t === idleTool;
      this.optMore.textContent = t.buildBar ? 'Brush Settings ▾' : `${t.label} settings ▾`;
    }
    // A new tool, or a new size from the keys: the outline follows at once.
    this.syncBrushCursor();
  }

  // ------------------------------------------------------------------ render

  /**
   * Ask for a recomposite and re-encode. A `fast` pass may trim the pass
   * count so dragging stays interactive; the full count runs when things
   * settle.
   *
   * Fast requests are coalesced to one per animation frame: pointers and
   * sliders fire several events a frame, and compositing for each one was
   * work nobody saw, growing with every layer. A full request renders at once,
   * taking any fast one still waiting with it.
   */
  private deferOpenRender = false;
  private refresh(fast: boolean): void {
    if (this.deferOpenRender) return;
    // The swatches show the document's matte, which a load or a new document
    // has just replaced.
    this.swatches?.refresh();
    // Whatever the finder was holding describes an older document; drop it
    // now rather than at the frame, so nothing in between can read it.
    this.compositeCanvas = null;
    this.framePending = this.framePending === 'full' || !fast ? 'full' : 'fast';
    // Only the in-gesture requests are worth coalescing: they are the ones
    // that arrive several per frame. A settled refresh renders now, as it
    // always did, because callers rely on what it sets up straight after —
    // the viewport's document size, for one, which maps the next pointer
    // event, and a new document's first frame.
    if (!fast && !flag('oneRepaint')) {
      this.flushFrame();
      return;
    }
    if (!fast) {
      // Update document size & viewport geometry immediately for callers that read it right after refresh(false).
      this.viewport.syncDocSize(this.store.doc.width, this.store.doc.height);
    }
    if (this.frameHandle || this.microFlushQueued) return;
    // Dispatch interactive gesture frames immediately in a microtask whenever the GPU
    // engine is idle, so the worker renders before the upcoming vsync instead of waiting
    // an extra 8-16 ms for requestAnimationFrame.
    if (fast && flag('instantInputDispatch') && !this.compositor.engine?.isBusy) {
      this.microFlushQueued = true;
      queueMicrotask(() => {
        this.microFlushQueued = false;
        this.flushFrame();
      });
      return;
    }
    this.frameHandle = requestAnimationFrame(() => this.flushFrame());
  }

  /**
   * The status bar's "View: GPU / workers / CPU" tag, with the reason the GPU
   * engine did not draw the last frame. A refusal is no longer silent: it is
   * on screen, and in a running trace as a `view route` event when it changes.
   */
  private routeTag = el('span', 'sign mono route-tag');
  private routeShown = '';
  // A new trace states the route it starts on, not only later changes.
  readonly unwatchRouteTrace = tracer.watch((on) => { if (on) this.routeShown = ''; });
  private showViewRoute(): void {
    const { route, why } = this.compositor.viewRoute();
    const text = route === 'engine' ? 'View: GPU' : `View: ${route === 'worker' ? 'workers' : 'CPU'}${why ? ` · ${why}` : ''}`;
    if (text === this.routeShown) return;
    this.routeShown = text;
    this.routeTag.textContent = text;
    this.routeTag.title = 'Which renderer drew the last frame, and why the GPU engine did not';
    if (tracer.enabled) tracer.instant('view route', 'render', { route, why });
  }

  /** Run a pending refresh now rather than at the next frame. */
  private performanceStatus: HTMLSpanElement | null = null;
  /** When the last frame ran, for measuring the gap to this one. */
  private lastFrameAt = 0;
  private flushFrame(): void {
    if (this.frameHandle) cancelAnimationFrame(this.frameHandle);
    this.frameHandle = 0;
    this.microFlushQueued = false;
    const pending = this.framePending;
    this.framePending = false;
    if (!pending) return;
    // Work that took long and a frame that arrived late are different faults:
    // the spans say how long each piece ran, this says how long nothing ran.
    const at = performance.now();
    if (tracer.enabled && this.gestureEnd && this.lastFrameAt) {
      const gap = at - this.lastFrameAt;
      if (gap > FRAME_GAP_MS) tracer.at('frame gap', 'render', this.lastFrameAt, gap, { budget: FRAME_BUDGET_MS });
    }
    this.lastFrameAt = at;
    const end = tracer.begin('frame', 'render', { fast: pending === 'fast' });
    this.renderNow(pending === 'fast');
    end();
    this.showViewRoute();
    if (flag('oneRepaint')) this.store.flushUi();
    if (tracer.enabled) {
      const heap = heapMb();
      const memory = bytesByCategory(), tiles = tileStats();
      tracer.counter('memory', memory); tracer.counter('tiles', { ...tiles, scratchBytes, gpuPages: this.gpuCompositor?.pageCount ?? 0, enginePageBytes: this.engineMemory()?.pageBytes ?? 0 });
      this.performanceStatus ??= document.createElement('span'); this.performanceStatus.className = 'sign';
      this.performanceStatus.textContent = `${Object.entries(memory).map(([key, bytes]) => `${key} ${formatBytes(bytes)}`).join(' ? ')} ? tiles ${tiles.hot}/${tiles.warm}/${tiles.cold} ? scratch ${formatBytes(scratchBytes)} ? GPU ${this.enginePages() ?? this.gpuCompositor?.pageCount ?? 0}`;
      if (!this.performanceStatus.isConnected) this.statusEl.parentElement?.append(this.performanceStatus);
      tracer.counter('document', { layers: this.store.layers.length, ...(heap === null ? {} : { heapMb: heap }) });
      const view = this.viewport.viewRect();
      tracer.counter('view', { scale: view.scale, x: view.rect.x, y: view.rect.y, w: view.rect.w, h: view.rect.h, compressed: this.viewport.mode === 'compressed' ? 1 : 0 });
    }
  }

  /** The compressed preview's own compositor, for codecs that compose at a reduced size (see `encode`). */
  private reducedCompositor: Compositor | null = null;
  private reducedTarget: HTMLCanvasElement | null = null;
  private reducedExact: HTMLCanvasElement | null = null;
  /** The exact small picture, kept so a pause after an edit shrinks only what changed. */
  private exactSmall: HTMLCanvasElement | null = null;
  private exactShrinkKey = '';
  private exactSince: Rect | null = null;
  /** False once a frame was composed without the change being recorded here. */
  private exactSinceKnown = false;
  /** The exact small picture is due: the edits paused (see `encode`). */
  private exactReducedDue = false;
  private exactReducedTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Created only when the rest view draws on the GPU. With gpuRestView off it
   * never drew a frame, and the status bar reported its page count — always 0 —
   * as if it were the engine's.
   */
  private gpuCompositor: GPUCompositor | null = null;
  private gpuRest(): GPUCompositor | null {
    if (!flag('gpuRestView')) return null;
    return this.gpuCompositor ??= new GPUCompositor();
  }
  /** The engine's page memory, when the engine is the one drawing the view. */
  private engineMemory(): Record<string, number> | undefined {
    const stats = this.compositor.engine?.stats() as { last?: { memory?: Record<string, number> } } | undefined;
    return stats?.last?.memory;
  }
  private enginePages(): string | null {
    const memory = this.engineMemory();
    return memory ? `${formatBytes(memory.pageBytes ?? 0)} of ${formatBytes(memory.pageCapacity ?? 0)}` : null;
  }
  private gpuFrame = 0;
  private gpuViewTimer: ReturnType<typeof setTimeout> | undefined;
  /** Compose the visible rect on the GPU; shown only if nothing moved or changed meanwhile. */
  private renderGPU(stroking: boolean): void {
    clearTimeout(this.gpuViewTimer); this.gpuViewTimer = undefined;
    // render() redraws the very canvas on screen, so it must come down first.
    const gpuFrame = ++this.gpuFrame; this.viewport.showGPU(null);
    // gpuCompose and gpuEngine are alternatives, not two layers of the same
    // frame: when the engine composes the view in its worker, a second
    // composition here would redo the whole scene on the main thread and
    // allocate a second atlas. Its frame is already on screen.
    if (!flag('gpuCompose') || !flag('gpuRestView') || stroking || this.compositor.engineActive) return;
    const gpu = this.gpuRest();
    if (!gpu) return;
    const revision = this.store.revision(), view = this.viewport.viewRect();
    void gpu.render(this.store.doc, view, false).then(ok => {
      const now = this.viewport.viewRect();
      const same = now.scale === view.scale && now.rect.x === view.rect.x && now.rect.y === view.rect.y && now.rect.w === view.rect.w && now.rect.h === view.rect.h;
      if (ok && same && gpuFrame === this.gpuFrame && revision === this.store.revision()) this.viewport.showGPU(gpu.canvas);
    });
  }
  private renderNow(fast: boolean): void {
    // The clean view is the surface being drawn on, and compositing is cheap.
    // It must never wait behind an encode, or a slow method makes the brush
    // itself feel broken rather than just the preview lagging.
    const overlay = this.tool.overlay?.() ?? null;
    // Mid-gesture frames may show layer effects as drafts; see Compositor.fxDraft.
    this.compositor.fxDraft = fast;
    // Fast frames may draw the top of the stack from its cache; a settled one is exact.
    let composite: HTMLCanvasElement;
    if (flag('tiles')) {
      this.compositor.updateDocument(this.store.doc, overlay);
      // The screen-resolution view does not read this canvas; it only carries
      // the document size to `showClean`. Reuse one canvas instead of
      // allocating a document-sized buffer every frame.
      resizeCanvas(this.viewPlaceholder ??= newCanvas(1, 1), this.store.doc.width, this.store.doc.height);
      composite = this.viewPlaceholder;
    } else composite = this.compositor.composite(this.store.doc, overlay, !fast);
    this.compositor.fxDraft = false;
    this.viewport.showClean(composite, this.compositor.takeChangedForView());
    this.renderGPU(overlay !== null);
    this.shownVersion = this.compositor.version;
    // Whatever the finder was holding describes the previous frame. It is
    // rebuilt when it is next asked for, and the copy it wants is the one
    // *without* a stroke in progress.
    this.compositeCanvas = null;
    const layerCount = String(this.store.layers.length);
    if (this.stats['layers']!.textContent !== layerCount) this.stats['layers']!.textContent = layerCount;
    this.updateZoomReadout();
    // Cheap, and the only place every path that can change a selection — undo,
    // a project load, a new document, a tool — is guaranteed to pass through.
    this.viewport.requestSelectionDraw();

    this.encode(fast);
  }

  /**
   * Encode the compositor's current output. Overlapping calls collapse into
   * one trailing encode, which takes whatever the composite is by then.
   */
  private cellSource(): HTMLCanvasElement | CellSource {
    if (!flag('tiles')) return this.compositor.output;
    const doc = { ...this.store.doc, layers: this.store.layers.map(snapshotLayer) }, compositor = this.compositor, overlay=this.tool.overlay?.()??null;
    return { width: doc.width, height: doc.height,
      readRegion: async area => {
        return compositor.compositeBandAsync(doc, area, newCanvas(area.w, area.h), overlay);
      },
      drawView: (ctx, view) => {
        const target = newCanvas(Math.ceil(view.rect.w*view.scale),Math.ceil(view.rect.h*view.scale));
        compositor.compositeView(doc,overlay,view,target); ctx.drawImage(target,0,0);
      },
    };
  }
  private cellCache = new CellCache(() => this.paintCrunchCells());
  private cellPasses = 1;
  private fullIdleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The pixels and settings an idle hop was already spent waiting for. */
  private idleDeferredFor = '';
  private paintCrunchCells(): void {
    this.viewport.setCellRenderer((view, target) => this.cellCache.draw(ctx2d(target), view));
  }
  private encode(fast: boolean, forceFull = false): void {
    if (this.viewport.mode === 'clean' || !this.crunchSettings.enabled) {
      this.cellCache.setActive(false);
      clearTimeout(this.fullIdleTimer); this.fullIdleTimer = undefined;
      return;
    }
    const registered = getCodec(this.crunchSettings.codecId), settings = this.crunchSettings;
    const codec = registered ? codecForEncoder(registered, settings.encoder, String(settings.codecParams[registered.id]?.['wasmMode'] ?? 'baseline')) : null;
    if (forceFull && (flag('streamEncode') || flag('tiles')) && settings.encoder === 'wasm' && settings.codecId === 'jpeg'
      && !settings.maxDimension && settings.squishX === 1 && settings.squishY === 1 && !settings.border.enabled) {
      const version = this.store.revision();
      void this.streamDocumentJpeg().then(blob => { if (this.store.revision() === version) this.stats['size']!.textContent = formatBytes(blob.size); }).catch(error => this.status(String(error)));
      return;
    }
    if (flag('tiles') && !forceFull && codec?.block && !blockLocal(codec)) {
      // A block codec without a block-local preview can only be encoded whole,
      // which is far too much to pay inside a gesture; an idle hop also lets a
      // codec module that is still loading arrive before the whole document is
      // encoded. One hop per change of pixels or settings, never a repeating
      // timer: re-arming every time it fired left the editor waking twelve
      // times a second to do nothing, and never doing the encode either
      // (performance scan P06). If the hop is spent and the codec is still not
      // block-local, the ordinary path below encodes it instead of waiting
      // forever.
      const idleKey = `${this.compositor.version}|${JSON.stringify(this.crunchSettings)}`;
      if (idleKey !== this.idleDeferredFor) {
        this.idleDeferredFor = idleKey;
        clearTimeout(this.fullIdleTimer);
        this.fullIdleTimer = setTimeout(() => { this.fullIdleTimer = undefined; this.encode(fast); }, 80);
        return;
      }
    }
    if (!forceFull && this.store.layers.length && (flag('crunchCells') || flag('tiles')) && codec && blockLocal(codec) && !settings.maxDimension && settings.squishX === 1 && settings.squishY === 1 && !settings.border.enabled) {
      const passes = fast ? this.dragPasses() : settings.passes;
      this.cellPasses = passes;
      this.cellCache.update(this.cellSource(), codec, paramsFor(settings, registered!), passes,
        `${passes}|${JSON.stringify(settings)}`, this.compositor.takeChanged(), this.viewport.viewRect().rect, this.viewport.viewRect().scale);
      this.exactSinceKnown = false;
      this.cellCache.setActive(true);
      this.paintCrunchCells();
      clearTimeout(this.fullIdleTimer); this.fullIdleTimer = undefined;
      // The displayed cells are the preview. Whole-document encoding belongs
      // to explicit Export; an idle timer must not freeze navigation.
      return;
    }
    if (!forceFull) this.viewport.setCellRenderer(null);
    if (this.renderBusy) {
      // A pending full render outranks a fast one.
      if (this.renderQueued !== 'full') this.renderQueued = fast ? 'fast' : 'full';
      tracer.instant('encode queued', 'encode', { fast }, Track.encode);
      return;
    }

    if (!this.store.layers.length) {
      this.viewport.clearCompressed();
      this.stats['size']!.textContent = '—';
      this.lastEncodeKey = '';
      return;
    }

    const passes = fast ? this.dragPasses() : this.crunchSettings.passes;
    // Selecting a layer, rebuilding a panel or undoing to the same pixels all
    // ask for a render. If the image and the settings are what was last
    // encoded, the compressed view is already right.
    // A codec that first shrinks the whole picture is previewed at that size:
    // composing 12 MP to keep 3% of it, and blowing the result back up to
    // 12 MP, was most of each edit's cost in this view (~225 ms on the main
    // thread, twice per click). While editing, the document is composed
    // straight at the reduced size (a few ms). That is not the export's
    // picture where a blend is not linear (a saturation layer over a detailed
    // backdrop), so once the edits pause the exact one follows: the whole
    // composite, shrunk as the codec shrinks it, still shown small.
    const doc = this.store.doc, codecNow = getCodec(settings.codecId);
    const plain = !settings.maxDimension && settings.squishX === 1 && settings.squishY === 1 && !settings.border.enabled;
    const small = !forceFull && passes === 1 && plain && codecNow?.reduced ? codecNow.reduced(paramsFor(settings, codecNow), doc.width, doc.height) : null;
    const exactSmall = !!small && !fast && this.exactReducedDue;
    if (!fast) this.exactReducedDue = false;
    clearTimeout(this.exactReducedTimer); this.exactReducedTimer = undefined;
    // Selecting a layer, rebuilding a panel or undoing to the same pixels all
    // ask for a render. If the image and the settings are what was last
    // encoded, the compressed view is already right.
    const key = `${this.compositor.version}|${passes}|${JSON.stringify(this.crunchSettings)}|${small ? exactSmall ? 'exact' : 'reduced' : ''}`;
    if (key === this.lastEncodeKey) {
      tracer.instant('encode skipped (unchanged)', 'encode', { fast }, Track.encode);
      return;
    }
    let composite: HTMLCanvasElement;
    if (small && !exactSmall) {
      // Its own compositor, kept warm between edits; synchronous.
      const reducer = this.reducedCompositor ??= new Compositor(() => this.store.pixelsVersion, () => this.store.untargetedVersion);
      const at = this.reducedTarget ??= newCanvas(1, 1);
      reducer.compositeView(doc, this.tool.overlay?.() ?? null, { rect: { x: 0, y: 0, w: doc.width, h: doc.height }, scale: small.width / doc.width }, at, false);
      // compositeView rounds its size up (3000 × 0.17 is 510.00000000000006,
      // so 511): the codec must get exactly its size, or its block grid moves.
      composite = this.reducedExact ??= newCanvas(1, 1);
      resizeCanvas(composite, small.width, small.height);
      const c = ctx2d(composite); c.clearRect(0, 0, small.width, small.height); c.drawImage(at, 0, 0, small.width, small.height, 0, 0, small.width, small.height);
      if (!fast) this.exactReducedTimer = setTimeout(() => { this.exactReducedTimer = undefined; this.exactReducedDue = true; this.encode(false); }, 500);
    } else if (small) {
      const whole = flag('tiles') ? this.compositor.composite(doc, null) : this.compositor.output;
      const since = union(this.exactSince, this.compositor.takeChanged()), shrinkKey = `${doc.width}x${doc.height}>${small.width}x${small.height}`;
      composite = this.exactSmall ??= newCanvas(1, 1);
      // Resized first: a resize resets the context, smoothing quality included.
      const resized = resizeCanvas(composite, small.width, small.height), c = ctx2d(composite); c.imageSmoothingQuality = 'high';
      // The codec's own shrink, so the picture is the one the export sends;
      // only where the document changed since the last one, when it can be.
      if (resized || this.exactShrinkKey !== shrinkKey || !this.exactSinceKnown) {
        c.clearRect(0, 0, small.width, small.height); c.drawImage(whole, 0, 0, small.width, small.height);
      } else if (since) {
        const k = small.width / doc.width, ky = small.height / doc.height;
        const x0 = Math.max(0, Math.floor(since.x * k)), y0 = Math.max(0, Math.floor(since.y * ky));
        const x1 = Math.min(small.width, Math.ceil((since.x + since.w) * k)), y1 = Math.min(small.height, Math.ceil((since.y + since.h) * ky));
        // Drawn with a margin, so the filter reads past the edge as it does
        // over the whole picture, and clipped to the cells that changed.
        const m = 4, sx0 = Math.max(0, x0 - m), sy0 = Math.max(0, y0 - m), sx1 = Math.min(small.width, x1 + m), sy1 = Math.min(small.height, y1 + m);
        c.save(); c.beginPath(); c.rect(x0, y0, x1 - x0, y1 - y0); c.clip(); c.clearRect(x0, y0, x1 - x0, y1 - y0);
        c.drawImage(whole, sx0 / k, sy0 / ky, (sx1 - sx0) / k, (sy1 - sy0) / ky, sx0, sy0, sx1 - sx0, sy1 - sy0); c.restore();
      }
      this.exactShrinkKey = shrinkKey; this.exactSince = null; this.exactSinceKnown = true;
    } else composite = flag('tiles') ? this.compositor.composite(doc, this.tool.overlay?.() ?? null) : this.compositor.output;
    // While dragging, a block codec only re-encodes what changed since the
    // last result made with the same settings. Settling always runs in full,
    // which is also what produces the file size.
    const changed = this.compositor.takeChanged();
    // What the exact small picture will have to catch up with (see above).
    if (small && !exactSmall) this.exactSince = union(this.exactSince, changed);
    else if (!small) this.exactSinceKnown = false;
    const settingsKey = `${passes}|${JSON.stringify(this.crunchSettings)}`;
    const base = this.lastResult?.key === settingsKey ? this.lastResult.canvas : null;
    const patch = fast && base && changed ? { base, changed } : null;
    // Whatever happens next, the old result stops describing the composite.
    this.lastResult = null;
    this.renderBusy = true;
    const seq = ++this.renderSeq;
    const endEncode = tracer.begin('encode', 'encode', {
      codec: this.crunchSettings.codecId, passes, fast, composite: this.compositor.version,
      params: this.crunchSettings.codecParams[this.crunchSettings.codecId] ?? null,
      patch: patch ? changed : null,
    }, Track.encode);
    // `composite` is the compositor's own reusable buffer, and `crunch` copies
    // it before its first await, so this is safe — but only while nothing
    // composites again in between. Both panes showing a stroke as it is drawn
    // depends on nothing doing that, because the buffer being overwritten is
    // what used to hand the encoder a frame from before the stroke.
    void crunch(composite, this.crunchSettings, passes, () => seq !== this.renderSeq, small ? null : patch, false, !!small)
      .then((result) => {
        endEncode({ bytes: result.bytes, elapsedMs: Math.round(result.elapsedMs), partial: result.partial });
        if (seq !== this.renderSeq) return;
        this.lastEncodeKey = key;
        if (result.canvas !== composite) this.lastResult = { canvas: result.canvas, key: settingsKey };
        this.viewport.showCompressed(result.canvas, result.partial ? result.area : undefined);
        if (result.bytes) this.stats['size']!.textContent = formatBytes(result.bytes);
        this.stats['method']!.textContent = getCodec(this.crunchSettings.codecId)?.label ?? '—';
        const reduced = fast && passes < this.crunchSettings.passes;
        this.stats['passes']!.textContent = passes + (reduced ? ' (preview)' : '');
        this.stats['time']!.textContent = `${Math.round(result.elapsedMs)} ms`;
        if (!fast && result.passes > 0) {
          this.lastFullMs = result.elapsedMs;
          this.lastFullPasses = result.passes;
        }
      })
      .catch((err: unknown) => {
        // A newer render superseded this one, or the encoder failed.
        endEncode({ error: String(err) });
      })
      .finally(() => {
        this.renderBusy = false;
        this.drainQueue();
      });
  }

  /** What the document's file holds as its compression stage. */
  private savedCrunch = '';

  private get dirty(): boolean {
    if (this.history.version !== this.savedVersion) return true;
    // Compression is part of the file, so a change to it is unsaved work; a
    // document with no file yet has nothing for it to differ from.
    return this.fileHandle !== null && crunchFingerprint(this.crunchSettings) !== this.savedCrunch;
  }

  /** The tab reads like Photoshop's: name, an asterisk while unsaved, zoom, mode. */
  private updateDocTitle(): void {
    // Reading every codec's settings is only worth it when they may have
    // changed, never per frame: see `writeDocTitle`.
    this.crunchDirty = this.fileHandle !== null && crunchFingerprint(this.crunchSettings) !== this.savedCrunch;
    this.writeDocTitle();
  }

  /** Whether the compression settings differ from the file's, as of the last change to either. */
  private crunchDirty = false;
  private writtenTitle = '';
  /** The title from what is already known. Runs per frame, so it writes only a change. */
  private writeDocTitle(): void {
    const name = `${this.docName}${this.history.version !== this.savedVersion || this.crunchDirty ? '*' : ''}`;
    const written = `${name}\n${this.zoomTag.textContent}\n${this.fileHandle?.name ?? ''}\n${this.vector?.active ?? false}`;
    if (written === this.writtenTitle) return;
    this.writtenTitle = written;
    this.docTab.textContent = `${name} @ ${this.zoomTag.textContent ?? '100%'} (RGB/8)`;
    this.docTab.title = this.fileHandle ? this.fileHandle.name : 'Not saved to a file yet';
    // While a vector document shows, the window is named after it.
    if (!this.vector?.active) document.title = `${name} - Lossy`;
  }

  /** A document that starts over: new, or replaced by an opened project. */
  private adoptDocument(name: string, handle: FileSystemFileHandle | null): void {
    ++this.gpuFrame; clearTimeout(this.gpuViewTimer); this.viewport.showGPU(null);
    this.gpuCompositor?.clear(); this.compositor.purgeFx(); this.store.serviceCompositor.purgeFx(); this.reducedCompositor = null; this.exactSinceKnown = false;
    if (this.evictTimer) { clearTimeout(this.evictTimer); this.evictTimer = 0; }
    this.clearAutoActivateTimer();
    if (this.autosaveTimer) { clearTimeout(this.autosaveTimer); this.autosaveTimer = 0; }
    this.dismissRecoveryBanner();
    this.startScreen?.close();
    this.startScreen = null;
    this.pagePreviews.clear();
    this.findBar.close();
    this.docName = name;
    this.fileHandle = handle;
    if (handle) void recordRecentFile(name, handle);
    this.savedVersion = this.history.version;
    if (this.store.pageCount() > 1) this.notebookMode = true;
    this.syncViewportPages();
    // A file brings its own compression; one saved before that existed, or a
    // new document, leaves the current settings alone.
    const fromFile = normalizeCrunch(this.store.doc.crunch);
    if (fromFile) {
      // In place: the panel holds this object.
      delete this.crunchSettings.encoder;
      Object.assign(this.crunchSettings, fromFile);
      this.crunchPanel.render();
      this.syncCompression();
    }
    this.savedCrunch = crunchFingerprint(this.crunchSettings);
    this.updateDocTitle();
  }

  /**
   * Before the document is replaced: nothing to do when it is saved, else ask.
   * True when the replacement may go ahead.
   */
  private async settleUnsaved(): Promise<boolean> {
    if (this.saving) { this.status('Wait for the current save to finish.'); return false; }
    if (this.rasterAbandoned || !this.dirty) return true;
    const choice = await askSaveChanges(this.docName);
    if (choice === 'cancel') return false;
    if (choice === 'discard') return true;
    return this.saveProject(false);
  }

  /**
   * While a vector document is open, the pixel document behind it was
   * already settled (saved or let go) when the vector one replaced it, and
   * whatever closes the vector document loads a new pixel one over it.
   */
  private rasterAbandoned = false;

  /** Whatever document is showing, asked to save before it is replaced. */
  private settleCurrent(): Promise<boolean> {
    return this.vector?.active ? this.vector.settleUnsaved() : this.settleUnsaved();
  }

  /** Show a vector document in place of the pixel workspace. The caller has settled what was open. */
  private enterVector(doc: VectorDoc, name: string, handle: FileSystemFileHandle | null): void {
    this.startScreen?.close();
    this.startScreen = null;
    if (handle) void recordRecentFile(name, handle);
    if (transformTool.pending) transformTool.commitPending(this.context());
    if (textTool.editing) textTool.commitPending(this.context());
    if (!this.vector) {
      this.vector = new VectorWorkspace({
        status: (t) => this.status(t),
        rasterize: (img, w, h, n) => this.rasterizeVector(img, w, h, n),
        changed: () => undefined,
      });
      this.appEl?.appendChild(this.vector.root);
    }
    this.rasterAbandoned = true;
    this.appEl?.classList.add('vector-mode');
    this.vector.open(doc, name, handle);
  }

  /** Back to the pixel workspace; the caller then loads a pixel document into it. */
  private exitVector(): void {
    if (!this.vector?.active) return;
    this.vector.close();
    this.appEl?.classList.remove('vector-mode');
    this.rasterAbandoned = false;
    this.updateDocTitle();
  }

  /** "To Pixels": the flattened artboard becomes a new pixel document, one layer. */
  private rasterizeVector(img: HTMLImageElement, width: number, height: number, name: string): void {
    this.exitVector();
    this.store.newDocument(width, height, '#ffffff', null);
    this.history.clear();
    this.adoptDocument(name, null);
    this.history.push('Rasterize Vector Document');
    this.store.addImageLayer(img, width, height, name);
    this.buildToolOptions();
    this.crunchPanel.render();
    this.refresh(false);
    this.viewport.setZoom('fit');
    this.status(`"${name}" flattened into a pixel document. The SVG is unchanged.`);
  }

  /** The zoom the docbar's buttons were last set for. */
  private shownZoom: number | 'fit' | null = null;
  private shownZoomBar: Element | null = null;
  /** The zoom and document size, in the document tab and the status line. */
  private updateZoomReadout(): void {
    const pct = Math.round(this.viewport.docScale() * 10000) / 100;
    const text = `${pct}%`;
    // This runs per frame: writing an equal value still dirties the DOM.
    if (this.zoomTag.textContent !== text) this.zoomTag.textContent = text;
    const doc = this.store.doc, size = `${doc.width} × ${doc.height}`;
    if (this.docSizeTag.textContent !== size) this.docSizeTag.textContent = size;
    this.writeDocTitle();
    const zoom = this.viewport.zoomValue;
    const bar = this.mount.querySelector('.docbar .seg button');
    if (!bar || zoom === this.shownZoom && bar === this.shownZoomBar) return;
    this.shownZoom = zoom; this.shownZoomBar = bar;
    for (const b of this.mount.querySelectorAll<HTMLButtonElement>('.docbar .seg button')) {
      const label = b.textContent ?? '';
      if (label === 'Fit' || /^\d+%$/.test(label)) {
        const pressed = label === 'Fit' ? zoom === 'fit' : typeof zoom === 'number' && Math.abs(parseFloat(label) / 100 - zoom) < 0.0001;
        if (b.getAttribute('aria-pressed') !== String(pressed)) b.setAttribute('aria-pressed', String(pressed));
      }
    }
  }

  /**
   * Passes to run while the pointer is down.
   *
   * Showing fewer than the real count makes a strong method look weak exactly
   * when you are judging it, so the default is to show the truth and only
   * trim if the user asks for it.
   */
  private dragPasses(): number {
    const want = this.crunchSettings.passes;
    if (want <= 1) return want;
    switch (this.crunchSettings.livePreview) {
      case 'full':
        return want;
      case 'fast':
        return 1;
      case 'adaptive': {
        if (this.lastFullPasses <= 0 || this.lastFullMs <= 0) return want;
        const perPass = this.lastFullMs / this.lastFullPasses;
        const affordable = Math.floor(120 / Math.max(1, perPass));
        return Math.max(1, Math.min(want, affordable));
      }
    }
  }

  private drainQueue(): void {
    const q = this.renderQueued;
    if (!q) return;
    this.renderQueued = false;
    // The composite is normally already current, kept so by every frame, and
    // only the encode was waiting: recompositing here used to redo the whole
    // stack. If something else composited in between (the object finder asks
    // for a flattened copy without the live stroke), go through a frame.
    if (this.compositor.version !== this.shownVersion) this.refresh(q === 'fast');
    else this.encode(q === 'fast');
  }

  // ---------------------------------------------------------------- commands

  /** Drop a filter preview before anything edits. */
  /** The selected layers and everything inside the selected groups: what a command marked reads: 'selection' can read. */
  private selectionWithContents(): Layer[] {
    const doc = this.store.doc, out = new Set<Layer>();
    for (const l of this.store.selectedLayers()) { out.add(l); if (l.kind === 'group') for (const d of descendantsOf(doc, l.id)) out.add(d); }
    return [...out];
  }
  private revertPreviews(): void {
    cancelFilterDialog();
  }

  /** What the filter dialog and Last Filter work with. */
  private filterDeps(): FilterDeps {
    return {
      store: this.store,
      history: this.history,
      refresh: (fast) => this.refresh(fast),
      setPreview: (p) => { this.compositor.pixelPreview = p; },
      status: (t) => this.status(t),
      gpuView: () => this.compositor.viewRoute().route === 'engine',
      viewRect: () => this.viewport.viewRect(),
    };
  }

  /** The Layer Style dialog for the active layer. */
  private openStyle(focus: StyleFocus = 'blending'): void {
    const l = this.store.activeLayer();
    if (!l) { this.status('Select a layer first.'); return; }
    if (transformTool.pending) transformTool.commitPending(this.context());
    this.revertPreviews();
    openLayerStyle({
      store: this.store,
      history: this.history,
      refresh: (fast) => this.refresh(fast),
      status: (t) => this.status(t),
    }, l, focus);
  }

  private commandContext(): CommandContext {
    return {
      store: this.store,
      history: this.history,
      clipboard: this.clipboard,
      brushSettings: this.brushSettings,
      target: () => this.resolvedTarget(),
      refresh: (fast = false) => this.refresh(fast),
      refreshChrome: () => {
        this.syncDevButtons();
        this.buildToolOptions();
        this.viewport.requestSelectionDraw();
      },
      status: (t) => this.status(t),
      selectTool: (id) => {
        const t = getTool(id);
        if (t && t !== this.tool) this.selectTool(t);
      },
      askNumber,
      askForm,
      shell: {
        warp: (mode) => {
          if (this.tool !== warpTool) this.selectTool(warpTool);
          warpTool.setMode(mode, this.context());
        },
        performance: () => performanceDialog(() => { this.history.trim(); this.crunchPanel.render(); this.refresh(false); }),
        purge: category => {
          if (category === 'undo') this.history.purgeUndo();
          if (category === 'histories' || category === 'all') this.history.purgeHistories();
          if (category === 'clipboard' || category === 'all') this.clipboard.clip = null;
          if (category === 'effects' || category === 'all') { this.compositor.purgeFx(); this.store.serviceCompositor.purgeFx(); }
          if (category === 'mips' || category === 'all') purgeMips();
          if (category === 'cells' || category === 'all') this.cellCache.purge();
          this.status(`${category === 'all' ? 'All caches' : category} purged.`); this.refresh(false);
        },
        newDocument: () => this.newBtn?.click(),
        open: () => { void this.openFiles(); },
        saveProject: () => { void this.saveProject(false); },
        saveProjectAs: () => { void this.saveProject(true); },
        openLayerStyle: (focus) => this.openStyle(focus),
        exportImage: () => this.exportBtn?.click(),
        exportClean: () => { void this.exportClean(); },
        showProperties: () => this.showTab('props'),
        openFilter: (id, values) => {
          // Image › Adjustments makes a non-destructive adjustment layer (the
          // porting plan's rule); every other filter opens its dialog.
          const f = getFilter(id);
          if (f && adjustmentFilters().includes(f)) {
            this.history.push(f.label);
            this.store.addAdjustmentLayer(id);
            this.editTarget = 'pixels';
            this.showTab('props');
            this.buildToolOptions();
            this.refresh(false);
            return;
          }
          openFilterDialog(this.filterDeps(), id, values);
        },
        autoAdjust: (kind) => autoAdjust(this.filterDeps(), kind),
        repeatFilter: (withDialog) => {
          const last = lastFilter();
          if (!last) { this.status('No filter has been applied yet.'); return; }
          if (withDialog) openFilterDialog(this.filterDeps(), last.id, last.values);
          else applyFilter(this.filterDeps(), last.id, last.values);
        },
        setZoom: (z) => this.viewport.setZoom(z),
        zoomBy: (factor) => this.viewport.zoomBy(factor),
        setView: (m) => this.pressSegment(m === 'clean' ? 'Clean' : 'Compressed'),
        isNotebookMode: () => this.notebookMode,
        toggleNotebookMode: () => this.toggleNotebookMode(),
        switchPage: (index, reveal) => this.switchToPage(index, reveal),
        revealActivePage: () => this.viewport.ensureActivePageVisible(),
        movePageToTopic: () => this.movePageToTopic(),
        copyNotebookText: (scope, topicId) => { void this.copyNotebookText(scope, topicId); },
        copyChapterStudyPrompt: (kind, topicId) => { void this.copyChapterStudyPrompt(kind, topicId); },
        openFind: () => this.openFind(),
        exportPdf: (initialTopicId) => { void this.exportPdf(initialTopicId); },
        ...this.selectionActions(),
      },
    };
  }

  /**
   * Select › Subject and Select › Select and Mask, as the Properties panel and
   * the shell both offer them: the model loads on first use and the dialog
   * refines against the pixels already on screen.
   */
  private selectionActions(): { selectSubject: () => Promise<void>; selectAndMask: () => void; colorRange: () => void } {
    return {
      selectSubject: () => selectSubject(this.context()),
      selectAndMask: () => openSelectAndMask(
        this.store,
        this.history,
        () => this.composite(),
        () => { this.buildToolOptions(); this.viewport.requestSelectionDraw(); this.refresh(false); },
        (t) => this.status(t),
      ),
      colorRange: () => {
        const l = this.store.activeLayer();
        if (!l || l.kind === 'group' || l.kind === 'adjustment') {
          this.status("Color Range samples one layer's pixels; select an image or paint layer first.");
          return;
        }
        openColorRange(
        this.store,
        this.history,
        () => this.layerPicture(),
        () => { this.buildToolOptions(); this.viewport.requestSelectionDraw(); this.refresh(false); },
        (t) => this.status(t),
        (p) => this.setColorRangePreview(p),
        (clientX, clientY) => {
          const p = this.viewport.screenToDocument(clientX, clientY);
          const doc = this.store.doc;
          if (p.x < 0 || p.y < 0 || p.x >= doc.width || p.y >= doc.height) return null;
          return { x: Math.floor(p.x), y: Math.floor(p.y) };
        },
        );
      },
    };
  }

  /** Click a view-bar button by its label, so the bar shows what the menu did. */
  private pressSegment(label: string): void {
    const b = Array.from(this.mount.querySelectorAll<HTMLButtonElement>('.seg button')).find((x) => x.textContent === label);
    b?.click();
  }

  /** The text box typed into and not yet committed (Enter or leaving it). */
  private typingIn: EventTarget | null = null;

  /**
   * Whether a focused control uses this key itself. A slider or a dropdown keeps
   * the focus after it is used, and every shortcut was dead from then on:
   * change the opacity, press Ctrl+Z, and nothing happened.
   */
  private fieldKeeps(field: Element, e: KeyboardEvent): boolean {
    if (field.closest('.modal-overlay, [aria-modal="true"]')) return true;
    const mod = e.ctrlKey || e.metaKey;
    if (field instanceof HTMLSelectElement) return !mod;
    if (field instanceof HTMLInputElement && ['range', 'checkbox', 'radio', 'color', 'button', 'file'].includes(field.type)) {
      return !mod && (e.key === ' ' || e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape' || e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End' || e.key.startsWith('Page'));
    }
    // A number box in a panel: its own undo while something is typed in it, the
    // document's once the value has been taken.
    const undo = mod && !e.altKey && ['z', 'y'].includes(e.key.toLowerCase());
    return !(undo && field instanceof HTMLInputElement && this.typingIn !== field && (field.type === 'number' || field.closest('.field') !== null));
  }

  private runCommand(c: Command): Promise<void> {
    const name = typeof c.label === 'string' ? c.label : c.label(this.commandContext());
    this.history.doing = name.replace(/…$/, '');
    return this.dispatchCommand(c).finally(() => { this.history.doing = ''; });
  }

  private dispatchCommand(c: Command): Promise<void> {
    if (this.vector?.active) {
      if (c.id === 'file.new') { this.newBtn?.click(); return Promise.resolve(); }
      if (c.id === 'file.open') return this.openFiles();
      if (!this.vector.command(c.id)) this.status(`${typeof c.label === 'string' ? c.label.replace(/…$/, '') : c.id} works on pixel documents only.`);
      return Promise.resolve();
    }
    tracer.instant('command', 'input', { id: c.id, layers: this.store.layers.length, activeId: this.store.doc.activeId });
    // With a transform pending, Undo and Redo step through the transform's
    // own changes (as in Photoshop) instead of throwing it away and undoing
    // whatever came before it.
    if (transformTool.pending && c.id === 'edit.undo') { transformTool.undoStep(this.context()); return Promise.resolve(); }
    if (transformTool.pending && c.id === 'edit.redo' && transformTool.canRedoStep) { transformTool.redoStep(this.context()); return Promise.resolve(); }
    // An open SAI Curve or Line steps back one point, as in SAI, instead of
    // being dropped along with the stroke before it.
    const open = this.tool === saiCurveTool ? saiCurveTool : this.tool === saiLineTool ? saiLineTool : null;
    if (c.id === 'edit.undo' && open?.undoPoint(this.context())) return Promise.resolve();
    if (textTool.editing) textTool.commitPending(this.context());
    if (['edit.undo', 'edit.redo', 'select.deselect'].includes(c.id)) this.cancelSelectionWork();
    else if (transformTool.pending && c.id !== 'edit.freeTransform') transformTool.commitPending(this.context());
    const ctx = this.commandContext();
    const state = c.enabled ? c.enabled(ctx) : true;
    if (state !== true) {
      // Invoked from a shortcut: the reason is the only thing the user gets.
      if (typeof state === 'string') this.status(state);
      return Promise.resolve();
    }
    // A command that rewrites the active layer's pixels would leave a text
    // layer whose pixels no longer match its text, and the next edit would
    // re-render over the change. Photoshop asks to rasterize first; so do we.
    const typed = this.store.activeLayer();
    if (typed?.text && this.resolvedTarget() === 'pixels' && this.writesLayerPixels(c.id)) {
      if (this.askingRasterize) return Promise.resolve();
      this.askingRasterize = true;
      const label = typeof c.label === 'string' ? c.label.replace(/…$/, '') : c.id;
      return askRasterizeText(typed.name, `run ${label}`).then(async (ok) => {
        this.askingRasterize = false;
        if (!ok || this.store.activeLayer() !== typed || !typed.text) return;
        await this.runCommandId('layer.rasterizeType');
        await this.runCommand(c);
      });
    }
    this.revertPreviews();
    // A tile-native command loads the tiles it touches as it goes. With narrowReads,
    // every tileNative command skips whole-document pre-decoding regardless of size.
    const narrow = flag('narrowReads');
    const huge = (side: { width: number; height: number } | undefined): boolean => !!side && Math.max(side.width, side.height) > 16384;
    const direct = !!c.tileNative && (narrow || huge(this.store.doc) || huge(this.store.activeLayer()?.surface));
    return Promise.resolve()
      .then(async () => {
        const loader = this.beginLoading(typeof c.label === 'string' ? c.label.replace(/…$/, '…') : 'Working…', 150);
        const reads = c.reads ?? 'document';
        const native = direct || (narrow && reads === 'none');
        const active = this.store.activeLayer();
        const read = native ? []
          : narrow && reads === 'active' ? (active ? [active] : [])
          : reads === 'selection' ? this.selectionWithContents()
          : this.store.layers;
        const release = !read.length ? () => {} : pinLayers(read);
        try { if (flag('tiles') && read.length) await prepareLayers(read); return await c.run(ctx); } finally { release(); loader.done(); }
      })
      .catch((e: unknown) => this.status(e instanceof Error ? e.message : String(e)));
  }

  /** Whether a command rewrites the active layer's own pixels (not its placement, not a new layer). */
  private writesLayerPixels(id: string): boolean {
    if (TEXT_PIXEL_COMMANDS.has(id)) return true;
    // Image › Adjustments makes an adjustment layer; every other filter bakes.
    const filterId = id === 'filter.lastFilter' || id === 'filter.lastFilterSettings' ? lastFilter()?.id
      : id.startsWith('filter.') ? id.slice('filter.'.length) : null;
    if (!filterId) return false;
    const f = getFilter(filterId);
    return !!f && f.group !== 'Adjust';
  }

  private cancelSelectionWork(): void {
    const ctx = this.context();
    objectSelect.onCancel(ctx);
    quickSelectionTool.onCancel(ctx);
    if (this.tool !== objectSelect && this.tool !== quickSelectionTool) this.tool.onCancel?.(ctx);
    this.viewport.requestSelectionDraw();
  }

  private runCommandId(id: string): Promise<void> {
    const c = getCommand(id);
    return c ? this.runCommand(c) : Promise.resolve();
  }

  private toggleTrace(): void {
    if (!tracer.enabled) {
      tracer.clear();
      tracer.start();
      this.diagnostics.begin();
      this.status('Tracing. Reproduce the problem; press Mark (Ctrl+Alt+Shift+M) when something looks wrong, then Stop & save trace (Ctrl+Alt+Shift+P).');
      this.syncTraceButton();
      return;
    }
    tracer.stop();
    this.syncTraceButton();
    const loader = this.beginLoading('Saving trace…');
    // Bound diagnostics finalization so an exception or slow verification never prevents saving the trace.
    const diagDone = Promise.race([
      this.diagnostics.end((text) => this.status(text)).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ]);
    void diagDone
      .then(() => this.saveTrace())
      .catch((e: unknown) => this.status(`Trace save failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => loader.done());
  }

  /** Show the status-bar loading indicator (indeterminate by default, or determinate 0..1). */
  private beginLoading(label: string, delayMs = 0): { update(fraction: number | null, text?: string): void; done(): void } {
    const task = { label, fraction: null as number | null, visible: delayMs <= 0, timer: undefined as number | undefined };
    this.loadingTasks.add(task);
    if (delayMs > 0) {
      task.timer = window.setTimeout(() => {
        task.timer = undefined;
        task.visible = true;
        this.syncLoadingBar();
      }, delayMs);
    } else {
      this.syncLoadingBar();
    }
    return {
      update: (fraction: number | null, text?: string) => {
        if (!this.loadingTasks.has(task)) return;
        task.fraction = fraction;
        if (text !== undefined) task.label = text;
        if (!task.visible) { clearTimeout(task.timer); task.timer = undefined; task.visible = true; }
        this.syncLoadingBar();
      },
      done: () => {
        if (task.timer !== undefined) { clearTimeout(task.timer); task.timer = undefined; }
        if (this.loadingTasks.delete(task)) this.syncLoadingBar();
      },
    };
  }

  private syncLoadingBar(): void {
    const bar = this.loadingBar, fill = this.loadingFill, lbl = this.loadingLabel;
    if (!bar || !fill || !lbl) return;
    let active: { label: string; fraction: number | null } | null = null;
    for (const t of this.loadingTasks) if (t.visible) active = t;
    if (!active) { bar.hidden = true; return; }
    bar.hidden = false;
    lbl.textContent = active.label;
    if (active.fraction === null || !Number.isFinite(active.fraction)) {
      fill.classList.add('indeterminate');
      fill.style.width = '';
    } else {
      fill.classList.remove('indeterminate');
      fill.style.width = `${Math.max(0, Math.min(100, Math.round(active.fraction * 100)))}%`;
    }
  }

  /** A marker in the trace, with a screenshot and the state of this instant. */
  private markTrace(): void {
    const n = this.diagnostics.mark();
    this.status(n ? `Marker ${n} saved with a screenshot. Keep going, or Stop & save trace.` : tracer.enabled ? 'Marker limit reached.' : 'Markers need a trace: press Record trace first.');
  }

  private syncTraceButton(): void {
    const b = this.traceBtn;
    if (!b) return;
    b.textContent = tracer.enabled ? '■ Stop & save trace' : '● Record trace';
    if (this.markBtn) this.markBtn.hidden = !tracer.enabled;
    b.classList.toggle('recording', tracer.enabled);
    b.title = tracer.enabled
      ? 'Stop recording and download the trace as JSON (Ctrl+Alt+Shift+P)'
      : 'Record what each frame and encode does, to download as JSON (Ctrl+Alt+Shift+P)';
    this.syncDevButtons();
  }

  /**
   * The CPU profile, Mark and trace buttons are developer controls, not
   * editing ones: they stay out of the status bar unless the `devTools` flag
   * is on, and reappear while a trace or a profile runs so it can be stopped
   * (U3). Their shortcuts work either way.
   */
  private syncDevButtons(): void {
    const bar = this.statusbar;
    const buttons = [this.cpuProfileBtn, this.markBtn, this.traceBtn]
      .filter((b): b is HTMLButtonElement => b !== null);
    if (!bar || !buttons.length) return;
    const wanted = flag('devTools') || tracer.enabled || Boolean(this.cpuProfileLabel);
    for (const b of buttons) {
      if (wanted && !b.isConnected) bar.insertBefore(b, this.exportBtn ?? null);
      else if (!wanted && b.isConnected) b.remove();
    }
  }

  private toggleCpuProfile(): void {
    const devtools = console as DevToolsConsole;
    if (!this.cpuProfileLabel) {
      if (typeof devtools.profile !== 'function' || typeof devtools.profileEnd !== 'function') {
        this.status('CPU profiling is not available in this browser. Use Chrome DevTools > Performance instead.');
        return;
      }
      this.cpuProfileLabel = `Lossy CPU ${new Date().toISOString()}`;
      try {
        devtools.profile(this.cpuProfileLabel);
      } catch (error) {
        this.cpuProfileLabel = '';
        this.status(`Could not start CPU profiling: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      this.syncCpuProfileButton();
      this.status('CPU profile started. Reproduce the slowdown, then stop here and export the profile from Chrome DevTools.');
      return;
    }
    try {
      devtools.profileEnd?.(this.cpuProfileLabel);
    } catch (error) {
      this.status(`Could not stop CPU profiling: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.cpuProfileLabel = '';
    this.syncCpuProfileButton();
    this.status('CPU profile stopped. Export it from Chrome DevTools > JavaScript Profiler.');
  }

  private syncCpuProfileButton(): void {
    const b = this.cpuProfileBtn;
    if (!b) return;
    const recording = Boolean(this.cpuProfileLabel);
    b.textContent = recording ? '■ Stop CPU profile' : '● CPU profile';
    b.classList.toggle('recording', recording);
    b.title = recording
      ? 'Stop the CPU profile; export it from Chrome DevTools > JavaScript Profiler'
      : 'Start a CPU profile using Chrome DevTools (keep DevTools open while profiling)';
    this.syncDevButtons();
  }

  private async saveTrace(): Promise<void> {
    const blob = new Blob([JSON.stringify(tracer.toJSON())], { type: 'application/json' });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outcome = await saveFile(blob, `lossy-trace-${stamp}.json`);
    this.status(
      outcome === 'saved'
        ? `Trace saved, ${tracer.size} events, ${formatBytes(blob.size)}. Open it in DevTools > Performance > Load profile, or ui.perfetto.dev.`
        : outcome === 'downloaded' ? `Trace download started, ${tracer.size} events. Check your browser downloads.`
        : outcome === 'declined' ? 'Trace not saved.' : 'Saving is not available here; use lossy.trace.dump() in the console.',
    );
  }

  private status(text: string): void {
    this.statusEl.textContent = text;
  }

  // ------------------------------------------------------------------- files

  private async handleFiles(files: readonly InputFile[], handles: readonly (FileSystemFileHandle | null)[] = [], fromOpen = false): Promise<void> {
    this.startScreen?.close();
    this.startScreen = null;
    const fileLoader = this.beginLoading(files.length === 1 ? `Opening ${files[0]!.name}…` : 'Opening files…', 120);
    try {
      await this.handleFilesWork(files, handles, fromOpen);
    } finally {
      fileLoader.done();
    }
  }

  private async handleFilesWork(files: readonly InputFile[], handles: readonly (FileSystemFileHandle | null)[] = [], fromOpen = false): Promise<void> {
    // A .js file dropped or opened is a plugin, not a picture.
    const scripts = files.filter((f) => /\.m?js$/i.test(f.name) || f.type === 'text/javascript');
    for (const f of scripts) await installFile(this.plugins, await asFile(f), (t) => this.status(t));
    const given = files;
    files = files.filter((f) => !scripts.includes(f));
    if (!files.length) return;

    // An .svg is a vector document: Open (or a drop onto pixels) opens it;
    // dropped or pasted onto an open vector document, it is placed in it.
    const isSvg = (f: InputFile): boolean => /\.svg$/i.test(f.name) || f.type === 'image/svg+xml';
    const svg = files.find(isSvg);
    const vectorOpen = !!this.vector?.active;
    if (svg && (fromOpen || !vectorOpen) && !files.some(isProject)) {
      if (!await this.settleCurrent()) return;
      try {
        const name = svg.name.replace(/\.svg$/i, '') || 'Untitled';
        const doc = fromSvg(await (await asFile(svg)).text(), svg.name);
        this.enterVector(doc, name, handles[given.indexOf(svg)] ?? null);
        const rest = files.filter((f) => f !== svg);
        if (rest.length) await this.vector!.placeFiles(await Promise.all(rest.map(asFile)));
        this.status(`Opened ${svg.name} as a vector document (${doc.items.length} object${doc.items.length === 1 ? '' : 's'}).`);
      } catch (e) {
        this.status(e instanceof Error ? e.message : `${svg.name} could not be opened.`);
      }
      return;
    }
    if (vectorOpen) {
      if (!files.some(isProject)) {
        await this.vector!.placeFiles(await Promise.all(files.map(asFile)));
        return;
      }
      if (!await this.vector!.settleUnsaved()) return;
      this.exitVector();
      files = files.filter((f) => !isSvg(f));
    }
    if (files.some(isProject) && !await this.settleUnsaved()) return;
    if (transformTool.pending) transformTool.commitPending(this.context());
    if (textTool.editing) textTool.commitPending(this.context());
    const opening = files.find(isProject);
    const progress = opening ? new OpenProgress(projectName(opening)) : null;
    // Opening a project is 9-12 s on a big file, and the trace had no span for
    // the two halves of it: reading the file, then the first exact frame.
    const readEnd = tracer.begin('open file', 'io', { name: opening?.name, bytes: opening?.size });
    let result: Awaited<ReturnType<typeof acceptFiles>>;
    // Suppress intermediate store.emit('page') renders during project open so we
    // don't start a wasted engine snapshot before adoptDocument() + setZoom('fit').
    if (opening) this.deferOpenRender = true;
    const releaseThumbs = opening ? this.layerPanel.holdThumbnails() : () => {};
    let waiting = false;
    try {
      result = await acceptFiles(this.store, files, () => this.history.push('Place Image'));
    } catch (e) {
      this.deferOpenRender = false; releaseThumbs();
      throw e;
    } finally { readEnd({ layers: this.store.layers.length }); }
    try {
      if (result.projectLoaded) {
        this.history.clear();
        const f = result.projectFile!;
        const handle = handles[given.indexOf(f)] ?? null;
        // A legacy .lossy.json is opened, never overwritten: Save asks where the .lossy goes.
        this.adoptDocument(projectName(f), isLegacyProject(f) ? null : handle);
        void clearRecoverySnapshot();
      }
      this.buildToolOptions();
      const viewStart = performance.now();
      // Fit before the first refresh so we never trigger a wasted full-zoom render.
      if (result.projectLoaded) this.viewport.setZoom('fit');
      this.deferOpenRender = false;
      this.refresh(false);
      if (result.projectLoaded) {
        // Ask for the picture now: the first animation frame after a big
        // document is adopted came 170 ms later, with nothing at work meanwhile.
        this.flushFrame();
        const openedDoc = this.store.doc;
        const openedLayers = openedDoc.layers.length;
        const settleLoader = this.beginLoading(`Loading ${openedLayers.toLocaleString()} layers…`, 250);
        // Let the preview/first draft frame show immediately instead of blocking
        // behind OpenProgress for up to 180s waiting for every styled leaf to settle.
        waiting = true;
        void (async () => {
          try {
            const deadline = performance.now() + 180_000;
            while (this.store.doc === openedDoc && !this.compositor.viewSettled(openedDoc) && performance.now() < deadline) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (this.store.doc === openedDoc) {
              tracer.at('open first frame', 'io', viewStart, performance.now() - viewStart, { layers: openedLayers, settled: this.compositor.viewSettled(openedDoc) });
            }
          } finally {
            settleLoader.done();
            releaseThumbs();
          }
        })();
      }

      const parts: string[] = [];
      if (result.projectLoaded) parts.push('Project opened.');
      if (result.imagesAdded) parts.push(`${result.imagesAdded} image${result.imagesAdded > 1 ? 's' : ''} added.`);
      if (result.warnings.length) console.warn(...result.warnings);
      parts.push(...result.warnings);
      parts.push(...result.errors);
      this.status(parts.join(' '));
      if (!result.projectLoaded && result.errors.length && opening && /\.lossy$/i.test(opening.name)) {
        void this.offerFileRecovery(opening);
      }
    } finally { this.deferOpenRender = false; progress?.close(); if (!waiting) releaseThumbs(); }
  }

  /**
   * The document as a JPEG stream. `exporting` makes each band the engine's or
   * nothing (flag engineExport): a preview falls back to the CPU, a file does
   * not, or the saved picture would be two renderers at once.
   */
  private async streamDocumentJpeg(exporting = false): Promise<Blob> {
    const doc = { ...this.store.doc, layers: this.store.layers.map(snapshotLayer) };
    const quality = Number(this.crunchSettings.codecParams['jpeg']?.['quality'] ?? 24);
    return streamJpeg(doc.width, doc.height, quality, this.crunchSettings.passes, r => this.compositor.readBand(doc, r, exporting && flag('engineExport')));
  }

  /** Off means off: no timer, encode in flight, cached cell or copy of the picture is left behind. */
  private releaseCompression(): void {
    this.cellCache.setActive(false);
    this.cellCache.purge();
    this.viewport.setCellRenderer(null);
    clearTimeout(this.fullIdleTimer); this.fullIdleTimer = undefined;
    clearTimeout(this.exactReducedTimer); this.exactReducedTimer = undefined;
    this.exactReducedDue = false; this.idleDeferredFor = '';
    // An encode still running finds its turn gone and shows nothing.
    this.renderSeq++; this.renderQueued = false;
    this.lastEncodeKey = ''; this.lastResult = null;
    this.exactSmall = null; this.exactSinceKnown = false; this.reducedCompositor = null;
    this.viewport.releaseCompressed();
  }

  /**
   * Compression on or off, everywhere it shows: the Compressed view (left for
   * the clean one when switched off), its button, the encoder's readouts and
   * what Export writes.
   */
  private syncCompression(): void {
    const on = this.crunchSettings.enabled;
    if (!on && this.viewport.mode === 'compressed') this.pressSegment('Clean');
    const b = Array.from(this.mount.querySelectorAll<HTMLButtonElement>('.seg button')).find((x) => x.textContent === 'Compressed');
    if (b) { b.disabled = !on; b.title = on ? 'The crunched picture, live' : 'Turn compression on in the Compression tab'; }
    for (const key of ['size', 'method', 'passes', 'time']) {
      const stat = this.stats[key]?.parentElement;
      if (stat) stat.hidden = !on;
    }
    if (!on) this.releaseCompression();
    this.syncExportLabel();
  }

  /** What the export button says: the method that will actually run (U2). */
  private exportLabel(): string {
    if (!this.crunchSettings.enabled) return 'Export Image';
    const codec = getCodec(this.crunchSettings.codecId);
    return `Export ${codec?.label ?? 'Image'}`;
  }

  /** Keep the status-bar button honest when the method changes. */
  private syncExportLabel(): void {
    if (this.exportBtn && !this.exporting) this.exportBtn.textContent = this.exportLabel();
  }

  private exporting = false;

  private async exportJpeg(btn: HTMLButtonElement): Promise<void> {
    if (!this.store.layers.length) return;
    const loader = this.beginLoading('Exporting…');
    try {
      await this.exportJpegWork(btn);
    } finally {
      loader.done();
    }
  }

  private async exportJpegWork(btn: HTMLButtonElement): Promise<void> {
    if (this.exporting) return;
    this.exporting = true;
    btn.textContent = 'Encoding…';
    btn.disabled = true;
    // Export the document, not a filter that has not been applied.
    cancelFilterDialog();
    try {
      const settings = this.crunchSettings;
      const streaming = flag('streamEncode') && settings.encoder === 'wasm' && settings.codecId === 'jpeg'
        && !settings.maxDimension && settings.squishX === 1 && settings.squishY === 1 && !settings.border.enabled;
      const blob = streaming ? await this.streamDocumentJpeg(true) : null;
      const composite = streaming ? null : this.compositor.composite(this.store.doc, null);
      // The save path is the only run allowed to build a file larger than the
      // preview; see `PassContext.forExport`.
      const result = blob ? { blob } : await crunch(composite!, settings, settings.passes, undefined, null, true);
      if (!result.blob) {
        this.status('The encoder returned nothing.');
        return;
      }
      const outcome = await saveFile(result.blob, this.exportName(result.blob.type));
      this.status(
        outcome === 'saved' ? `Saved ${formatBytes(result.blob.size)}.`
          : outcome === 'downloaded' ? `Download started, ${formatBytes(result.blob.size)}. Check your browser downloads.`
          : outcome === 'declined' ? 'Save cancelled.'
            : 'Saving is not available here.',
      );
    } catch (e) {
      // The button is the only sign the job is running, so a throw must not
      // leave it saying "Encoding…" for good (B3).
      console.error(e);
      this.status(`Export failed: ${e instanceof Error ? e.message : String(e)} Nothing was saved.`);
    } finally {
      this.exporting = false;
      btn.disabled = false;
      btn.textContent = this.exportLabel();
    }
  }

  /**
   * File › Export Clean Image: the picture exactly as the Clean view draws it,
   * in an ordinary format, with no crunch. The status-bar Export always runs
   * the selected method, so this is the only way to keep the undamaged
   * composite (U1).
   */
  private async renderCleanPageBlob(
    page: DocState,
    choice: { mime: 'image/png' | 'image/jpeg' | 'image/webp'; quality: number },
    compositor: Compositor = this.compositor,
  ): Promise<Blob> {
    const source = compositor.composite(page, null);
    let canvas = source;
    if (choice.mime === 'image/jpeg') {
      canvas = newCanvas(source.width, source.height);
      const c = ctx2d(canvas);
      c.fillStyle = page.matte;
      c.fillRect(0, 0, canvas.width, canvas.height);
      c.drawImage(source, 0, 0);
    }
    const q = choice.quality > 1 ? choice.quality / 100 : choice.quality;
    const blob = await toBlob(canvas, choice.mime, choice.mime === 'image/png' ? undefined : q);
    if (!blob) throw new Error('this browser could not encode the picture');
    if (blob.type !== choice.mime) throw new Error(`this browser cannot write ${choice.mime}, only ${blob.type || 'nothing'}`);
    return blob;
  }

  private async exportClean(): Promise<void> {
    if (!this.store.pages.some((p) => p.layers.length > 0)) {
      this.status('There is nothing to export yet; open or draw something first.');
      return;
    }
    cancelFilterDialog();
    if (textTool.editing) textTool.commitPending(this.context());
    const pageCount = this.store.pageCount();
    const choice = await chooseCleanExport(this.store.doc.width, this.store.doc.height, this.store.doc.matte, pageCount, this.store.activePageIndex);
    if (!choice) return;
    const ext = cleanExtension(choice.mime);
    try {
      if (choice.scope === 'all' && pageCount > 1) {
        const pad = Math.max(2, String(pageCount).length);
        const dirPicker = (window as { showDirectoryPicker?: (opts?: { mode?: 'readwrite' }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
        let dirHandle: FileSystemDirectoryHandle | null = null;
        if (typeof dirPicker === 'function') {
          try { dirHandle = await dirPicker({ mode: 'readwrite' }); }
          catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') { this.status('Export cancelled.'); return; }
          }
        }
        let totalBytes = 0;
        for (let i = 0; i < pageCount; i++) {
          const page = this.store.pages[i]!;
          await prepareLayers(page.layers);
          const blob = await this.renderCleanPageBlob(page, choice);
          totalBytes += blob.size;
          const fileName = `${this.docName}_page-${String(i + 1).padStart(pad, '0')}.${ext}`;
          if (dirHandle) {
            const fh = await dirHandle.getFileHandle(fileName, { create: true });
            const writable = await fh.createWritable();
            await writable.write(blob);
            await writable.close();
          } else {
            await saveFile(blob, fileName);
          }
        }
        this.status(`Exported ${pageCount} pages (${formatBytes(totalBytes)}).`);
        return;
      }

      if (!this.store.layers.length) { this.status('There is nothing to export yet; open or draw something first.'); return; }
      const blob = await this.renderCleanPageBlob(this.store.doc, choice);
      const outcome = await saveFile(blob, `${this.docName}.${ext}`);
      this.status(
        outcome === 'saved' ? `Saved the clean picture, ${formatBytes(blob.size)}.`
          : outcome === 'downloaded' ? `Download started, ${formatBytes(blob.size)}. Check your browser downloads.`
          : outcome === 'declined' ? 'Save cancelled.'
            : 'Saving is not available here.',
      );
    } catch (e) {
      console.error(e);
      this.status(`Clean export failed: ${e instanceof Error ? e.message : String(e)} Nothing was saved.`);
    }
  }

  private movePageToTopic(): void {
    const pageIndex = this.store.activePageIndex;
    const page = this.store.pages[pageIndex];
    if (!page) return;
    const topics = this.store.topics;
    const overlay = el('div', 'modal-overlay');
    const card = el('div', 'modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Move Page to Chapter');

    const chips = el('div', 'chips');
    const finish = (): void => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(); }
    };
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('pointerdown', (ev) => { if (ev.target === overlay) finish(); });

    for (const t of topics) {
      const b = button(t.name, () => {
        if ((this.store.pages[pageIndex]?.topicId ?? null) === t.id) { finish(); return; }
        this.history.pushNotebook('Move Page to Chapter');
        this.store.movePageToTopic(pageIndex, t.id);
        this.syncViewportPages();
        this.viewport.ensureActivePageVisible();
        this.status(`Moved Page ${this.store.activePageIndex + 1} to “${t.name}”.`);
        finish();
      }, 'chip');
      b.setAttribute('aria-pressed', String(page.topicId === t.id));
      chips.appendChild(b);
    }

    if (page.topicId) {
      chips.appendChild(button('No Chapter (ungroup)', () => {
        this.history.pushNotebook('Remove Page from Chapter');
        this.store.movePageToTopic(pageIndex, null);
        this.syncViewportPages();
        this.viewport.ensureActivePageVisible();
        this.status(`Removed Page ${this.store.activePageIndex + 1} from its chapter.`);
        finish();
      }, 'chip'));
    }

    const newInput = el('input') as HTMLInputElement;
    newInput.type = 'text';
    newInput.placeholder = `Chapter ${topics.length + 1}`;
    newInput.setAttribute('aria-label', 'New chapter name');
    const createBtn = button('Create & Move', () => {
      this.history.pushNotebook('Move Page to New Chapter');
      const created = this.store.addTopic(newInput.value.trim() || undefined, pageIndex);
      this.syncViewportPages();
      this.viewport.ensureActivePageVisible();
      this.status(`Moved Page ${this.store.activePageIndex + 1} to “${created.name}”.`);
      finish();
    }, 'chip accent');
    newInput.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); createBtn.click(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); finish(); }
    });

    const newRow = el('div', 'find-row');
    newRow.append(newInput, createBtn);
    const actions = el('div', 'modal-actions');
    actions.append(button('Cancel', finish, 'chip'));

    card.append(
      el('h2', 'modal-title', `Move Page ${pageIndex + 1} to Chapter`),
      ...(topics.length ? [sign('Existing chapters'), chips] : []),
      sign('Or create new chapter'),
      newRow,
      actions,
    );
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    if (!topics.length) requestAnimationFrame(() => newInput.focus());
  }

  private async copyNotebookText(scope: 'page' | 'topic' | 'notebook', topicId?: string, pageIndex = this.store.activePageIndex): Promise<void> {
    if (textTool.editing) textTool.commitPending(this.context());
    const nb = this.store.notebook;
    const tid = topicId ?? this.store.doc.topicId ?? undefined;
    const result = scope === 'page'
      ? exportPageText(nb, pageIndex)
      : scope === 'topic'
        ? (tid ? exportTopicText(nb, tid) : { markdown: '', json: { app: 'lossy' as const, kind: 'notebook-text' as const, scope: 'topic' as const, topics: [] } })
        : exportNotebookText(nb);

    if (!result.markdown) {
      this.status(scope === 'topic' ? 'No typed text found in this chapter.' : 'No typed text found to copy.');
      return;
    }
    const ok = await copyNotebookTextToClipboard(result);
    if (ok) {
      const count = result.json.topics.reduce((n, t) => n + t.pages.length, 0);
      this.status(`Copied text (${count} page${count === 1 ? '' : 's'}) as Markdown + JSON.`);
    } else {
      this.status('Could not reach the clipboard to copy text.');
    }
  }

  private async copyChapterStudyPrompt(kind: 'quiz' | 'flashcards', topicId?: string): Promise<void> {
    if (textTool.editing) textTool.commitPending(this.context());
    const tid = topicId ?? this.store.doc.topicId ?? undefined;
    const topic = this.store.topicById(tid);
    if (!topic) {
      this.status('Put the active page in a chapter first.');
      return;
    }
    const outline = chapterStudyOutline(this.store.notebook, topic.id);
    if (!outline) {
      this.status('This chapter has no pages yet.');
      return;
    }
    const clip = kind === 'quiz' ? quizClipText(outline) : flashcardsClipText(outline);
    try {
      await navigator.clipboard.writeText(clip);
      this.status(
        kind === 'quiz'
          ? `Copied "${topic.name}" quiz prompt. Paste into any AI chat, then click + in the Chapter menu.`
          : `Copied "${topic.name}" flashcards prompt. Paste into any AI chat, then click + in the Chapter menu.`,
      );
    } catch {
      this.status('Could not reach the clipboard to copy the prompt.');
    }
  }

  private async pasteChapterStudy(topicId: string, preferredKind: 'quiz' | 'flashcards', rawOverride?: string): Promise<boolean> {
    const topic = this.store.topicById(topicId);
    if (!topic) return false;
    let raw = rawOverride ?? '';
    if (!raw) {
      try {
        raw = await navigator.clipboard.readText();
      } catch {
        raw = '';
      }
    }
    if (!raw.trim()) {
      const entered = await this.promptPasteStudyJson(topic.name, preferredKind);
      if (!entered) return false;
      raw = entered;
    }
    const quizSeed = parseQuiz(raw);
    if (quizSeed) {
      const id = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      this.history.pushNotebook('Add Chapter Quiz');
      this.store.addTopicQuiz(topicId, { id, ...quizSeed });
      this.status(`Added quiz "${quizSeed.name ?? topic.name}" (${quizSeed.questions.length} questions).`);
      return true;
    }
    const deckSeed = parseFlashcards(raw);
    if (deckSeed) {
      const id = `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      this.history.pushNotebook('Add Chapter Flashcards');
      this.store.addTopicFlashcards(topicId, { id, ...deckSeed });
      this.status(`Added flashcard deck "${deckSeed.name ?? topic.name}" (${deckSeed.cards.length} cards).`);
      return true;
    }
    this.status('Clipboard does not contain a valid Lossy/R-node quiz or flashcards JSON.');
    return false;
  }

  private promptPasteStudyJson(chapterName: string, kind: 'quiz' | 'flashcards'): Promise<string | null> {
    return new Promise((resolve) => {
      const overlay = el('div', 'modal-overlay');
      const card = el('div', 'modal-card');
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      card.setAttribute('aria-label', `Import ${kind} for ${chapterName}`);

      const area = el('textarea', 'study-paste-area') as HTMLTextAreaElement;
      area.rows = 8;
      area.placeholder = 'Paste JSON from the AI response here…';
      area.setAttribute('aria-label', 'Study JSON');

      let settled = false;
      const finish = (val: string | null): void => {
        if (settled) return;
        settled = true;
        overlay.remove();
        document.removeEventListener('keydown', onKey, true);
        resolve(val);
      };
      const onKey = (ev: KeyboardEvent): void => {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(null); }
      };
      document.addEventListener('keydown', onKey, true);
      overlay.addEventListener('pointerdown', (ev) => { if (ev.target === overlay) finish(null); });
      area.addEventListener('keydown', (ev) => ev.stopPropagation());

      const actions = el('div', 'modal-actions');
      actions.append(
        button('Cancel', () => finish(null), 'chip'),
        button('Import', () => finish(area.value), 'chip accent'),
      );
      card.append(
        el('h2', 'modal-title', `Import ${kind === 'quiz' ? 'Quiz' : 'Flashcards'} — ${chapterName}`),
        area,
        actions,
      );
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      requestAnimationFrame(() => area.focus());
    });
  }

  private openChapterQuiz(topicId: string, quizId: string): void {
    const topic = this.store.topicById(topicId);
    const quiz = topic?.quizzes?.find((q) => q.id === quizId);
    if (!topic || !quiz) return;
    if (textTool.editing) textTool.commitPending(this.context());
    this.flashcardWindow.close();
    this.quizWindow.open({
      chapterId: topic.id,
      chapterName: topic.name,
      quiz,
      onSubmitScore: (cid, qid, correct, answers) => {
        this.history.pushNotebook('Finish Quiz');
        this.store.submitTopicQuizScore(cid, qid, correct, answers);
      },
      onShowMistakes: (cid) => {
        this.history.pushNotebook('Show Quiz Mistakes');
        this.store.setTopicQuizMistakesVisible(cid, true);
      },
      onFindInChapter: (cid, question, answered) => this.findQuizQuestionInChapter(cid, question, answered),
      onClose: () => this.pagesPanel.render(),
    });
    this.pagesPanel.render();
  }

  private openChapterFlashcards(topicId: string, deckId: string): void {
    const topic = this.store.topicById(topicId);
    const deck = topic?.flashcards?.find((d) => d.id === deckId);
    if (!topic || !deck) return;
    if (textTool.editing) textTool.commitPending(this.context());
    this.quizWindow.close();
    this.flashcardWindow.open({
      chapterId: topic.id,
      chapterName: topic.name,
      deck,
      onRate: (cid, did, cardIndex, rating) => {
        this.history.pushNotebook('Rate Flashcard');
        this.store.rateTopicFlashcard(cid, did, cardIndex, rating);
      },
      onClose: () => this.pagesPanel.render(),
    });
    this.pagesPanel.render();
  }

  private findQuizQuestionInChapter(topicId: string, question: QuizQuestion, answered: boolean): void {
    const chapterPageIndices = this.store.topicPages(topicId);
    for (const src of question.sourceNodeIds ?? []) {
      const [pageKey, layerStr] = src.split(':');
      const pageIdx = this.store.pages.findIndex((p, i) => (p.pageId ?? `idx${i}`) === pageKey && p.topicId === topicId);
      if (pageIdx >= 0) {
        const lid = layerStr !== undefined ? Number(layerStr) : NaN;
        if (Number.isInteger(lid) && this.store.pages[pageIdx]!.layers.some((l) => l.id === lid)) {
          this.goToFindMatch({ pageIndex: pageIdx, layerId: lid, start: 0, end: 0, matchText: '' });
          return;
        }
        this.switchToPage(pageIdx, true);
        return;
      }
    }
    for (const tier of quizSearchTiers(question, answered)) {
      let best: FindMatch | null = null;
      let bestCount = Infinity;
      for (const term of tier) {
        const found = findInNotebook(this.store.notebook, term, { scope: 'topic', topicId });
        if (found.length > 0 && found.length < bestCount) {
          best = found[0]!;
          bestCount = found.length;
        }
      }
      if (best) {
        this.goToFindMatch(best);
        return;
      }
    }
    if (chapterPageIndices.length) {
      this.switchToPage(chapterPageIndices[0]!, true);
      this.status('Jumped to chapter start.');
    } else {
      this.status('No matching text found in this chapter.');
    }
  }

  private syncStudyWindowsAndMistakes(): void {
    const qk = this.quizWindow.activeKey;
    if (qk) {
      const q = this.store.topicById(qk.chapterId)?.quizzes?.find((x) => x.id === qk.quizId);
      if (q) this.quizWindow.updateQuiz(q);
      else this.quizWindow.close(false);
    }
    const fk = this.flashcardWindow.activeKey;
    if (fk) {
      const d = this.store.topicById(fk.chapterId)?.flashcards?.find((x) => x.id === fk.deckId);
      if (d) this.flashcardWindow.updateDeck(d);
      else this.flashcardWindow.close(false);
    }

    const doc = this.store.doc;
    const topic = this.store.topicById(doc.topicId);
    if (!topic?.showQuizMistakes) {
      this.viewport.setMistakeHighlights([]);
      return;
    }
    const targets = chapterMistakeTargets(this.store.notebook, topic);
    const activeIdx = this.store.activePageIndex;
    const pageKey = doc.pageId ?? `idx${activeIdx}`;
    const boxes: { x: number; y: number; width: number; height: number }[] = [];
    for (const l of doc.layers) {
      if (targets.layerKeys.has(`${pageKey}:${l.id}`)) {
        const ref = rasterRef(l);
        const box = boundsOf(placementOf(l), 0, 0, ref.width, ref.height);
        boxes.push({ x: box.x, y: box.y, width: box.w, height: box.h });
      }
    }
    this.viewport.setMistakeHighlights(boxes);
  }

  private openFind(): void {
    if (textTool.editing) textTool.commitPending(this.context());
    this.findBar.open();
  }

  private goToFindMatch(match: FindMatch | null): void {
    if (!match) {
      this.viewport.setFindHighlight(null);
      return;
    }
    if (textTool.editing) textTool.commitPending(this.context());
    this.switchToPage(match.pageIndex, false);
    const page = this.store.pages[match.pageIndex];
    const layer = page?.layers.find((l) => l.id === match.layerId);
    if (!layer) {
      this.viewport.setFindHighlight(null);
      return;
    }
    this.store.select(layer.id);
    this.store.emit('selection');
    const ref = rasterRef(layer);
    const box = boundsOf(placementOf(layer), 0, 0, ref.width, ref.height);
    this.viewport.centerOnDocumentPoint(match.pageIndex, box.x + box.w / 2, box.y + box.h / 2);
    this.viewport.setFindHighlight({ x: box.x, y: box.y, width: box.w, height: box.h });
  }

  private pasteTextOnCanvas(data: DataTransfer): void {
    const runs = clipboardRuns(data);
    const content = runsToPlain(runs);
    if (!content.trim()) return;
    const doc = this.store.doc;
    const base = textTool.defaultStyle(this.context());
    const formatted = runsFormatted(runs);
    const hasStruct = runs.some((r) => Boolean(r.listIndent || r.paraGap));
    const boxWidth = !content.includes('\n') && content.length <= 42 && !hasStruct
      ? null
      : Math.max(240, Math.min(540, Math.round(doc.width * 0.52)));
    const next: TextData = { ...base, content, boxWidth, ...(formatted ? { runs } : {}) };
    const pad = textPadding(next.size);
    const maxH = Math.max(Math.ceil(next.size * next.lineHeight) + pad * 2, doc.height - 24);
    const rendered = renderTextToCanvas(next, 1, null, 1, maxH);

    const vr = this.viewport.viewRect().rect;
    const cx = vr.w > 4 ? vr.x + vr.w / 2 : doc.width / 2;
    const cy = vr.h > 4 ? vr.y + vr.h / 2 : doc.height / 2;
    const maxX = Math.max(16, doc.width - rendered.canvas.width - 16);
    const maxY = Math.max(16, doc.height - rendered.canvas.height - 16);
    const x = Math.max(16, Math.min(maxX, Math.round(cx - rendered.canvas.width / 2)));
    const y = Math.max(16, Math.min(maxY, Math.round(cy - rendered.canvas.height / 2)));

    this.history.push('Paste Text');
    const layer = this.store.makeLayer(rendered.canvas, textLayerName(content), 'image');
    layer.text = next;
    layer.x = x;
    layer.y = y;
    this.store.placeNew(layer);
    this.store.doc.activeId = layer.id;
    this.store.emit();
    this.refresh(false);
    this.status('Pasted text. Double-click to edit.');
  }

  private maxTextHeightForLayer(page: DocState, layer: Layer, next: TextData): number | undefined {
    const oldPad = layer.text ? textPadding(layer.text.size) : textPadding(next.size);
    const place = placementOf(layer);
    const anchor = layerToDoc(place, oldPad, oldPad);
    if (anchor.y >= page.height) return undefined;
    const pad = textPadding(next.size);
    const sy = Math.max(0.01, Math.abs(place.scaleY));
    const minLineH = Math.ceil(next.size * next.lineHeight);
    const availH = Math.max(minLineH, Math.floor((page.height - anchor.y) / sy - pad));
    return availH + pad * 2;
  }

  private replaceFindMatch(match: FindMatch, replacement: string): boolean {
    const page = this.store.pages[match.pageIndex];
    const layer = page?.layers.find((l) => l.id === match.layerId);
    if (!page || !layer?.text) return false;
    if (textTool.editing) textTool.commitPending(this.context());
    this.switchToPage(match.pageIndex, false);
    this.history.push('Replace Text');
    const next = replaceMatchInTextData(layer.text, match.start, match.end, replacement);
    rerenderTextLayer(this.store, layer, next, undefined, this.maxTextHeightForLayer(page, layer, next));
    this.store.select(layer.id);
    this.store.emit();
    this.refresh(false);
    return true;
  }

  private replaceAllFindMatches(matches: readonly FindMatch[], replacement: string): number {
    if (!matches.length) return 0;
    if (textTool.editing) textTool.commitPending(this.context());
    const byLayer = new Map<string, { pageIndex: number; layerId: number; list: FindMatch[] }>();
    for (const m of matches) {
      const key = `${m.pageIndex}:${m.layerId}`;
      let entry = byLayer.get(key);
      if (!entry) { entry = { pageIndex: m.pageIndex, layerId: m.layerId, list: [] }; byLayer.set(key, entry); }
      entry.list.push(m);
    }
    this.history.pushNotebook('Replace All');
    let count = 0;
    for (const entry of byLayer.values()) {
      const page = this.store.pages[entry.pageIndex];
      const layer = page?.layers.find((l) => l.id === entry.layerId);
      if (!page || !layer?.text) continue;
      const sorted = [...entry.list].sort((a, b) => b.start - a.start);
      let next = layer.text;
      for (const m of sorted) {
        next = replaceMatchInTextData(next, m.start, m.end, replacement);
        count++;
      }
      rerenderTextLayer(this.store, layer, next, undefined, this.maxTextHeightForLayer(page, layer, next));
    }
    this.store.emit();
    this.viewport.invalidatePagePreviews();
    this.refresh(false);
    this.status(`Replaced ${count} match${count === 1 ? '' : 'es'}.`);
    return count;
  }

  private async buildPdfForIndices(indices: readonly number[], quality: number): Promise<Blob> {
    const pdfPages: PdfPageInput[] = [];
    const bookmarks: PdfBookmarkInput[] = [];
    let lastTopicId: string | null = null;
    const pdfCompositor = new Compositor(() => this.store.pixelsVersion, () => this.store.untargetedVersion);
    const { hotDocs, keepHotTiles } = this.collectHotDocs();

    for (let k = 0; k < indices.length; k++) {
      const pageIdx = indices[k]!;
      const page = this.store.pages[pageIdx];
      if (!page) continue;
      this.status(`Exporting PDF… page ${k + 1} of ${indices.length}`);
      await prepareLayers(page.layers);
      const blob = await this.renderCleanPageBlob(page, { mime: 'image/jpeg', quality }, pdfCompositor);
      const jpeg = new Uint8Array(await blob.arrayBuffer());
      pdfPages.push({ widthPx: page.width, heightPx: page.height, jpeg });
      const tid = page.topicId ?? null;
      if (tid && tid !== lastTopicId) {
        const topic = this.store.topicById(tid);
        if (topic) bookmarks.push({ title: topic.name, pageIndex: pdfPages.length - 1 });
      }
      lastTopicId = tid;
      if (this.store.pageCount() > 8 && !hotDocs.has(page)) {
        await evictPageTiles([page], keepHotTiles);
      }
      if (k < indices.length - 1) await new Promise((r) => setTimeout(r, 0));
    }

    return buildPdf(pdfPages, bookmarks);
  }

  private async exportPdf(initialTopicId?: string): Promise<void> {
    if (textTool.editing) textTool.commitPending(this.context());
    const count = this.store.pageCount();
    const topicPageCounts = new Map<string, number>();
    for (const t of this.store.topics) topicPageCounts.set(t.id, 0);
    for (const p of this.store.pages) {
      if (p.topicId) topicPageCounts.set(p.topicId, (topicPageCounts.get(p.topicId) ?? 0) + 1);
    }
    const choice = await choosePdfExport(count, this.store.topics, this.store.doc.topicId, initialTopicId, topicPageCounts);
    if (!choice) return;

    let indices: number[];
    if (choice.scope === 'topic' && choice.topicId) {
      indices = this.store.topicPages(choice.topicId);
    } else if (choice.scope === 'range' && choice.range) {
      indices = parsePageRange(choice.range, count) ?? [];
    } else {
      indices = Array.from({ length: count }, (_, i) => i);
    }
    if (!indices.length) {
      this.status('No pages matched that export scope.');
      return;
    }

    try {
      const pdfBlob = await this.buildPdfForIndices(indices, choice.quality);
      const outcome = await saveFile(pdfBlob, `${this.docName}.pdf`);
      this.status(
        outcome === 'saved' ? `Saved PDF (${indices.length} page${indices.length === 1 ? '' : 's'}, ${formatBytes(pdfBlob.size)}).`
          : outcome === 'downloaded' ? `PDF download started (${formatBytes(pdfBlob.size)}).`
            : outcome === 'declined' ? 'PDF export cancelled.'
              : 'Saving is not available here.',
      );
    } catch (e) {
      console.error(e);
      this.status(`PDF export failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Name the file after the method and whatever its leading control is. */
  private exportName(mime: string): string {
    const s = this.crunchSettings;
    const codec = getCodec(s.codecId);
    const ext = mime === 'image/webp' ? 'webp' : mime === 'image/png' ? 'png' : 'jpg';
    const bits = [codec?.id ?? 'lossy'];
    if (codec) {
      const values = paramsFor(s, codec);
      const lead = codec.params.find((p) => p.kind === 'range');
      if (lead) bits.push(`${lead.key}${String(values[lead.key] ?? '')}`);
    }
    if (s.passes > 1) bits.push(`x${s.passes}`);
    return `${bits.join('_')}.${ext}`;
  }

  private saving = false;

  /**
   * Save (Ctrl+S) writes to the document's file when it has one and acts as
   * Save As otherwise; Save As (Ctrl+Shift+S) always asks. Where the browser
   * gives no file access (the Artifact host, Firefox), both download a copy.
   * True only after verified file access or a confirmed host save; a download
   * request alone leaves the document dirty.
   */
  private async saveProject(as: boolean): Promise<boolean> {
    if (this.saving) return false;
    if (transformTool.pending) transformTool.commitPending(this.context());
    if (textTool.editing) textTool.commitPending(this.context());
    cancelFilterDialog();
    this.saving = true;
    const notebook = this.store.notebook;
    const doc = this.store.doc;
    const version = this.history.version;
    const progress = new SaveProgress();
    const saveLoader = this.beginLoading('Saving project…');
    const release = pinLayers(doc.layers);
    const btn = this.saveBtn;
    const label = btn?.textContent ?? 'Save project';
    let handle: FileSystemFileHandle | null = as ? null : this.fileHandle;
    let initiallyEmpty = false;
    let wrote = false;
    let preserved = false;
    let initialFile: { size: number; lastModified: number } | null = null;
    try {
      // Existing-file permissions need the original gesture. A new destination
      // gets its own explicit click after the complete project has passed validation.
      if (handle && !await canWrite(handle)) handle = null;
      if (handle) initialFile = await fileInfo(handle);
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      this.status('Preparing project…');
      doc.crunch = normalizeCrunch(this.crunchSettings);
      const crunchSaved = crunchFingerprint(this.crunchSettings);
      const pack = await writeNotebookBytes(notebook, {
        deferCommit: true,
        incremental: !!handle && handle === this.fileHandle && !as,
        thumbnail: flag('bandCompose') ? await this.compositor.projectPicture(doc, previewSide(doc)) : this.composite(),
        thumbnailSide: previewSide(doc),
        onProgress: (f) => {
          const pct = `Preparing… ${Math.round(f * 50)}%`;
          if (btn) btn.textContent = pct;
          progress.update(f * .5, 'Preparing project');
          saveLoader.update(f * .5, 'Saving project…');
        },
      });
      await validateProject(pack, f => { progress.update(.5 + f * .15, 'Checking project integrity'); saveLoader.update(.5 + f * .15, 'Checking…'); }, projectAppendOffset(pack) ?? 0);
      let download = false;
      if (!handle) {
        progress.update(.65, 'Project checked; choose a destination');
        const picked = await progress.choose(() => pickSave(`${this.docName}.${PROJECT_EXTENSION}`));
        if (picked === null) { this.status('Save cancelled. Your document is still open.'); return false; }
        if (picked === 'unsupported') download = true;
        else handle = picked;
      }
      let name = this.docName;
      if (handle) {
        const current = await fileInfo(handle);
        initiallyEmpty = current.size === 0;
        if (initialFile && (current.size !== initialFile.size || current.lastModified !== initialFile.lastModified)) {
          throw new Error('The destination changed while preparing the save. Use Save As to protect the other version.');
        }
        await preserveProjectSource(notebook);
        preserved = true;
        const file = await writeTo(handle, pack, projectAppendOffset(pack), (f, phase) => progress.update(.65 + f * .35, phase));
        wrote = true;
        commitProject(notebook, pack, file);
        name = handle.name.replace(/\.lossy$/i, '');
      } else if (download) {
        const blob = await wholeAsBlob(pack);
        const outcome = await saveFile(blob, `${this.docName}.${PROJECT_EXTENSION}`);
        if (outcome === 'downloaded') {
          this.status('Checked project download started. Verify it in your browser downloads; the document remains marked unsaved.');
          return false;
        }
        if (outcome !== 'saved') {
          this.status(outcome === 'declined' ? 'Save cancelled.' : 'Saving is not available here.');
          return false;
        }
        commitProject(notebook, pack, blob);
      }
      if (this.store.notebook !== notebook && !this.store.pages.includes(doc)) return false;
      // Edits made while it was writing are not in the file, so they stay unsaved.
      this.docName = name;
      this.fileHandle = handle;
      if (handle) void recordRecentFile(name, handle);
      this.savedVersion = version;
      this.savedCrunch = crunchSaved;
      void clearRecoverySnapshot();
      this.dismissRecoveryBanner();
      this.updateDocTitle();
      this.status(handle
        ? `Saved ${handle.name}, ${formatBytes(pack.size)}.`
        : `Project downloaded as ${this.docName}.${PROJECT_EXTENSION}, ${formatBytes(pack.size)}.`);
      return true;
    } catch (e) {
      console.error(e);
      if (preserved) forgetProjectSource(notebook);
      // A picker may create an empty destination before an I/O error. Remove
      // only an empty file, where the browser supports handle.remove().
      if (handle && initiallyEmpty && !wrote) {
        try {
          const info = await fileInfo(handle);
          const removable = handle as FileSystemFileHandle & { remove?: () => Promise<void> };
          if (info.size === 0) await removable.remove?.();
        } catch { /* The error below still tells the user that nothing was saved. */ }
      }
      this.status(`Save failed: ${e instanceof Error ? e.message : String(e)} Your document remains open and unsaved.`);
      return false;
    } finally {
      release();
      progress.close();
      saveLoader.done();
      if (btn) btn.textContent = label;
      this.saving = false;
    }
  }


  private dismissRecoveryBanner(): void {
    this.recoveryBanner?.remove();
    this.recoveryBanner = null;
  }

  private showRecoveryBanner(
    text: string,
    acceptLabel: string,
    dismissLabel: string,
    onAccept: () => Promise<void>,
    onDismiss?: () => void,
  ): void {
    this.dismissRecoveryBanner();
    const banner = el('div', 'recovery-banner');
    banner.setAttribute('role', 'status');
    const msg = el('span', '', text);
    const acceptBtn = button(acceptLabel, () => {
      acceptBtn.disabled = true;
      void onAccept().finally(() => this.dismissRecoveryBanner());
    }, 'btn primary');
    const dismissBtn = button(dismissLabel, () => {
      onDismiss?.();
      this.dismissRecoveryBanner();
    }, 'btn ghost');
    banner.append(msg, acceptBtn, dismissBtn);
    this.mount.appendChild(banner);
    this.recoveryBanner = banner;
  }

  private installRecoveredNotebook(notebook: Notebook, name: string, statusMessage: string): void {
    if (transformTool.pending) transformTool.commitPending(this.context());
    if (textTool.editing) textTool.commitPending(this.context());
    this.history.clear();
    this.store.loadNotebook(notebook);
    this.adoptDocument(name, null);
    this.savedVersion = -1;
    this.buildToolOptions();
    this.refresh(false);
    this.viewport.setZoom('fit');
    this.updateDocTitle();
    this.status(statusMessage);
  }

  private async offerFileRecovery(file: InputFile): Promise<void> {
    const at = await findRecoverableOffset(file.bytes);
    if (at === null || !this.mount.isConnected) return;
    this.showRecoveryBanner(
      `This .lossy file is damaged, but an earlier saved snapshot was found.`,
      'Recover previous version',
      'Dismiss',
      async () => {
        const recovered = await recoverNotebook(file.bytes);
        if (!recovered) {
          this.status('Previous snapshot could not be recovered.');
          return;
        }
        this.installRecoveredNotebook(
          recovered.notebook,
          `${projectName(file)} (recovered)`,
          `Recovered earlier snapshot (${recovered.notebook.pages.length} page${recovered.notebook.pages.length === 1 ? '' : 's'}). Use Save As to write a new copy.`,
        );
      },
    );
  }

  private showStartScreen(): void {
    this.startScreen?.close();
    this.startScreen = openStartScreen({
      onOpenFile: () => { void this.openFiles(); },
      onCreateDocument: (choice) => {
        if (choice.kind === 'vector') {
          this.enterVector(blankDoc(choice.width, choice.height, choice.fill), `Untitled-${++this.untitledCount}`, null);
          this.status(`New vector document, ${choice.width} × ${choice.height}.`);
          return;
        }
        this.exitVector();
        this.store.newDocument(choice.width, choice.height, choice.matte, choice.fill);
        this.history.clear();
        this.adoptDocument(`Untitled-${++this.untitledCount}`, null);
        this.buildToolOptions();
        this.crunchPanel.render();
        this.refresh(false);
        this.status(`New document, ${choice.width} × ${choice.height}.`);
      },
      onOpenRecent: async (file, handle) => {
        await this.handleFiles([{ name: file.name, type: file.type, size: file.size, bytes: file }], [handle], true);
      },
      onDismiss: () => { this.startScreen = null; },
    });
  }

  /** Open (Ctrl+O): the browser's picker where it gives file handles, the file input elsewhere. */
  private async openFiles(): Promise<void> {
    // The picker is a native dialog on the desktop and blocks until answered:
    // this span is what the person actually waits for before anything is read.
    const end = tracer.begin('open dialog', 'io');
    let picked: Awaited<ReturnType<typeof pickOpen>>;
    try { picked = await pickOpen(); } finally { end(); }
    if (picked === 'unsupported') { this.fileInput?.click(); return; }
    if (!picked.length) return;
    await this.handleFiles(picked.map((p) => p.file), picked.map((p) => p.handle), true);
  }

  // -------------------------------------------------------------------- shell

  /**
   * The Photopea-style shell: menu bar, options bar, then the tool strip,
   * the document, and the right-hand dock.
   *
   * Buttons that used to sit in a header (New, Undo, Redo, Save, Export) are
   * still built and still run, because the menus and shortcuts reach them
   * through `click()`. Only Export stays on screen, in the status line.
   */
  private build(): void {
    // --- menu bar; the application name sits at its right end
    const menuBar = new MenuBar(() => this.commandContext(), (c) => this.runCommand(c), (c) => {
      if (!this.vector?.active) return undefined;
      return VectorWorkspace.COMMANDS.has(c.id) ? true : 'Not available in a vector document';
    });
    this.menuBar = menuBar;
    menuBar.root.appendChild(el('span', 'app-name', 'Lossy'));

    const fileInput = el('input');
    this.fileInput = fileInput;
    fileInput.type = 'file';
    fileInput.accept = `${IMAGE_TYPES},image/svg+xml,.svg,.lossy,application/json,.json,.js,.mjs`;
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.addEventListener('change', () => {
      void this.handleFiles(toInputFiles(Array.from(fileInput.files ?? [])), [], true).then(() => { fileInput.value = ''; });
    });

    const newBtn = this.barButton('New', () => {
      void this.settleCurrent().then((go) => go && openNewDocument((choice) => {
        if (choice.kind === 'vector') {
          this.enterVector(blankDoc(choice.width, choice.height, choice.fill), `Untitled-${++this.untitledCount}`, null);
          this.status(`New vector document, ${choice.width} × ${choice.height}.`);
          return;
        }
        this.exitVector();
        this.store.newDocument(choice.width, choice.height, choice.matte, choice.fill);
        this.history.clear();
        this.adoptDocument(`Untitled-${++this.untitledCount}`, null);
        void clearRecoverySnapshot();
        this.buildToolOptions();
        this.crunchPanel.render();
        this.refresh(false);
        this.viewport.setZoom('fit');
        this.status(`New document, ${choice.width} × ${choice.height}.`);
      }));
    }, 'btn');
    this.newBtn = newBtn;

    this.historyButtons['undo'] = this.barButton('Undo', () => this.runCommandId('edit.undo'), 'btn ghost');
    this.historyButtons['redo'] = this.barButton('Redo', () => this.runCommandId('edit.redo'), 'btn ghost');

    const saveBtn = this.barButton('Save project', () => { void this.saveProject(false); }, 'btn');
    // Off, the button exports the clean picture: there is no crunch to save.
    const exportBtn = this.barButton(this.exportLabel(), () => { if (this.crunchSettings.enabled) void this.exportJpeg(exportBtn); else void this.exportClean(); }, 'btn primary');
    this.cpuProfileBtn = this.barButton('● CPU profile', () => this.toggleCpuProfile(), 'btn ghost cpu-profile-btn');
    this.syncCpuProfileButton();
    this.markBtn = this.barButton('📍 Mark', () => this.markTrace(), 'btn ghost trace-btn');
    this.markBtn.title = 'Mark this moment in the trace, with a screenshot of the view (Ctrl+Alt+Shift+M)';
    this.traceBtn = this.barButton('● Record trace', () => this.toggleTrace(), 'btn ghost trace-btn');
    this.syncTraceButton();
    this.saveBtn = saveBtn;
    this.exportBtn = exportBtn;

    // --- options bar: the active tool's name, its controls, and the settings popover
    const optionsBar = el('div', 'optionsbar');
    const optMore = el('button', 'btn opt-more', 'Settings ▾');
    optMore.type = 'button';
    optMore.hidden = true;
    optMore.addEventListener('click', () => {
      if (popupAnchor() === optMore) {
        closePopups();
        return;
      }
      openPopup(optMore, this.optPop, 'below');
    });
    this.optMore = optMore;
    this.optPop.appendChild(this.popHost);
    optionsBar.append(this.optLabel, this.optBar, optMore);

    // --- tool strip: one button per group, flyouts for the groups with more than one tool
    this.strip = new ToolStrip(this.stripEntries());
    const strip = el('aside', 'panel toolstrip');
    strip.setAttribute('aria-label', 'Tools');
    strip.appendChild(this.strip.root);

    // Photoshop's two colours, where it keeps them: the foreground is the
    // brush's colour, and the background is the document's matte — the colour
    // the eraser's matte mode paints, and the one transparency falls through to
    // when the document is flattened.
    let backgroundEditVersion: number | null = null;
    this.swatches = swatchPair({
      foreground: () => this.brushSettings.color,
      background: () => this.store.doc.matte,
      setForeground: (v) => {
        this.brushSettings.color = v;
        this.buildToolOptions();
      },
      setBackground: (v) => {
        this.store.doc.matte = v;
        this.buildToolOptions();
        this.refresh(true);
      },
      beginBackgroundEdit: () => {
        backgroundEditVersion = this.history.version;
        this.history.push('Background Colour');
      },
      endBackgroundEdit: (commit) => {
        if (commit) this.history.abandonIfUnchanged();
        else if (backgroundEditVersion !== null) this.history.abandonCancelledPush(backgroundEditVersion);
        backgroundEditVersion = null;
      },
    });
    strip.appendChild(this.swatches.root);
    strip.appendChild(this.buildPaintModeButton());

    // --- stage: the document tab, the canvases, and the status line
    const stage = el('section', 'stage');
    const docbar = el('div', 'docbar');
    this.notebookBtn = this.barButton('Notebook', () => this.toggleNotebookMode(), 'btn ghost notebook-toggle');
    this.notebookBtn.title = 'Toggle stacked notebook view';
    this.notebookBtn.setAttribute('aria-pressed', 'false');

    const pageIndicator = el('div', 'page-indicator');
    pageIndicator.hidden = true;
    this.pagePrevBtn = this.barButton('‹', () => { void this.runCommandId('page.prev'); }, 'btn ghost');
    this.pagePrevBtn.title = 'Previous page';
    this.pageIndicatorText = el('span', 'page-indicator-text mono', 'Page 1 / 1');
    this.pageNextBtn = this.barButton('›', () => { void this.runCommandId('page.next'); }, 'btn ghost');
    this.pageNextBtn.title = 'Next page';
    const pageAddBtn = this.barButton('+', () => { void this.runCommandId('page.add'); }, 'btn ghost');
    pageAddBtn.title = 'Add page';
    pageIndicator.append(this.pagePrevBtn, this.pageIndicatorText, this.pageNextBtn, pageAddBtn);
    this.pageIndicatorEl = pageIndicator;

    docbar.append(
      this.docTab,
      el('div', 'grow'),
      pageIndicator,
      this.notebookBtn,
      this.segmented<ViewMode>(
        [
          { label: 'Clean', value: 'clean' },
          { label: 'Compressed', value: 'compressed' },
        ],
        'clean',
        (v) => this.viewport.setMode(v),
      ),
      this.segmented<Zoom>(
        [
          { label: 'Fit', value: 'fit' },
          { label: '50%', value: 0.5 },
          { label: '100%', value: 1 },
          { label: '200%', value: 2 },
        ],
        'fit',
        (v) => this.viewport.setZoom(v),
      ),
    );

    const readout = el('div', 'readout');
    for (const [key, label] of [
      ['size', 'Encoded'], ['method', 'Method'], ['passes', 'Passes'],
      ['layers', 'Layers'], ['time', 'Encode time'],
    ] as const) {
      const stat = el('div', key === 'size' ? 'stat hero' : 'stat');
      const value = el('span', 'stat-value mono', '—');
      stat.append(el('span', 'sign', label), value);
      this.stats[key] = value;
      readout.appendChild(stat);
    }

    const statusbar = el('div', 'statusbar');
    this.statusbar = statusbar;
    const loadingBar = el('div', 'status-loading');
    loadingBar.hidden = true;
    const loadingLabel = el('span', 'status-loading-label');
    const loadingTrack = el('span', 'status-loading-track');
    const loadingFill = el('span', 'status-loading-fill indeterminate');
    loadingTrack.appendChild(loadingFill);
    loadingBar.append(loadingLabel, loadingTrack);
    this.loadingBar = loadingBar;
    this.loadingLabel = loadingLabel;
    this.loadingFill = loadingFill;
    statusbar.append(this.zoomTag, this.docSizeTag, this.routeTag, readout, this.viewport.note, this.statusEl, loadingBar, exportBtn);
    queueMicrotask(() => this.syncCompression());

    stage.append(docbar, this.viewport.root, statusbar);

    // --- right-hand dock: an icon column, then two tab groups
    const side = el('aside', 'panel side');
    const icons = el('div', 'side-icons');
    icons.setAttribute('role', 'toolbar');
    icons.setAttribute('aria-label', 'Panels');

    const propsBody = el('div', 'stack');
    propsBody.append(this.layerPanel.propsRoot);
    this.topTabs = new TabGroup(
      [
        { id: 'props', label: 'Properties', body: propsBody },
      ],
      'props',
      () => this.syncSideIcons(),
    );
    this.bottomTabs = new TabGroup(
      [
        { id: 'layers', label: 'Layers', body: this.layerPanel.root, fill: true },
        { id: 'pages', label: 'Pages', body: this.pagesPanel.root, fill: true },
        { id: 'crunch', label: 'Compression', body: this.crunchPanel.root },
        { id: 'generate', label: 'Generate', body: this.generatePanel.root },
      ],
      'layers',
      () => {
        this.syncSideIcons();
        if (this.bottomTabs?.active === 'generate') this.generatePanel.opened();
        if (this.bottomTabs?.active === 'pages') this.pagesPanel.render();
      },
    );
    this.topTabs.root.classList.add('top');
    this.bottomTabs.root.classList.add('bottom');
    const panels = el('div', 'side-panels');
    panels.append(this.topTabs.root, this.bottomTabs.root);

    for (const s of SIDE_TABS) {
      const b = el('button', 'side-icon');
      b.type = 'button';
      b.title = s.label;
      b.setAttribute('aria-label', s.label);
      b.innerHTML = svgIcon(s.icon, 16);
      b.addEventListener('click', () => this.showTab(s.id));
      this.sideIcons.set(s.id, b);
      icons.appendChild(b);
    }
    this.syncSideIcons();
    side.append(icons, panels);

    const grid = el('main', 'grid');
    grid.append(strip, stage, side);

    const app = el('div', 'app');
    app.append(menuBar.root, optionsBar, grid, fileInput);
    this.appEl = app;
    this.mount.appendChild(app);

    this.installGlobalEvents();
    this.syncHistoryButtons();
    this.syncDevButtons();
  }

  /**
   * One entry per tool of the strip's layout, in Photoshop's order, plus a
   * greyed entry for every tool Photoshop has and the app does not. The
   * layout owns the grouping; a tool it does not mention (a plugin's) brings
   * its own.
   */
  private stripEntries(): StripEntry[] {
    const out: StripEntry[] = [];
    for (const slot of toolSlots()) {
      for (const entry of slot.entries) {
        const t = entry.tool ? getTool(entry.tool) : null;
        out.push({
          key: entry.tool ?? `${slot.group}:${entry.label}`,
          group: slot.group,
          label: t?.label ?? entry.label,
          shortcut: t?.shortcut ?? entry.shortcut,
          icon: t?.icon ?? entry.icon,
          missing: !t,
          reason: t ? undefined : (entry.reason ?? slot.reason ?? NOT_YET),
          isActive: () => t !== null && this.tool === t,
          pick: () => { if (t) this.selectTool(t); },
        });
      }
    }
    return out;
  }

  /** Bring a panel tab to the front, in whichever of the two groups it lives. */
  private showTab(id: TabId): void {
    if (this.topTabs?.has(id)) this.topTabs.activate(id);
    if (this.bottomTabs?.has(id)) this.bottomTabs.activate(id);
    this.syncSideIcons();
  }

  /** An icon is pressed while its tab is the one showing in its group. */
  private syncSideIcons(): void {
    for (const [id, b] of this.sideIcons) {
      const on = this.topTabs?.active === id || this.bottomTabs?.active === id;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  private barButton(label: string, onClick: () => void, className: string): HTMLButtonElement {
    const b = el('button', className, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  private segmented<T>(
    items: readonly { label: string; value: T }[],
    initial: T,
    onPick: (v: T) => void,
  ): HTMLElement {
    const seg = el('div', 'seg');
    const buttons: HTMLButtonElement[] = [];
    for (const item of items) {
      const b = el('button', undefined, item.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', item.value === initial ? 'true' : 'false');
      b.addEventListener('click', () => {
        for (const other of buttons) other.setAttribute('aria-pressed', 'false');
        b.setAttribute('aria-pressed', 'true');
        onPick(item.value);
      });
      buttons.push(b);
      seg.appendChild(b);
    }
    return seg;
  }

  private syncHistoryButtons(): void {
    this.historyButtons['undo']!.disabled = !this.history.canUndo;
    this.historyButtons['redo']!.disabled = !this.history.canRedo;
  }

  private installGlobalEvents(): void {
    window.addEventListener('wheel', (ev) => {
      // The vector editor zooms its own canvas; this one is hidden.
      if (this.vector?.active) { if (ev.ctrlKey || ev.metaKey) ev.preventDefault(); return; }
      this.viewport.handleZoomWheel(ev);
    }, { passive: false });
    const commitTransformFromPanel = (ev: Event): void => {
      // A pending transform (Transform tool, or the Move tool's box) is
      // applied by anything done in the panels, as picking another layer
      // applies it in PhotoCraft.
      if (transformTool.pending && ev.target instanceof Element && ev.target.closest('.side')) {
        transformTool.commitPending(this.context());
      }
    };
    this.mount.addEventListener('pointerdown', commitTransformFromPanel, true);
    this.mount.addEventListener('keydown', commitTransformFromPanel, true);
    let overlay: HTMLElement | null = null;
    const showOverlay = (): void => {
      if (overlay) return;
      overlay = el('div', 'dropzone');
      overlay.appendChild(el('p', undefined, 'Drop images or a project'));
      document.body.appendChild(overlay);
    };
    const hideOverlay = (): void => {
      overlay?.remove();
      overlay = null;
    };

    for (const type of ['dragenter', 'dragover'] as const) {
      document.addEventListener(type, (e) => { e.preventDefault(); showOverlay(); });
    }
    document.addEventListener('dragleave', (e) => {
      e.preventDefault();
      if (!e.relatedTarget) hideOverlay();
    });
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      hideOverlay();
      const files = toInputFiles(Array.from(e.dataTransfer?.files ?? []));
      // Handles must be asked for inside the event; a dropped .lossy then saves back to itself.
      void dropHandles(e.dataTransfer).then((hs) =>
        this.handleFiles(files, files.map((f, i) => (hs[i]?.name === f.name ? hs[i]! : null))));
    });
    document.addEventListener('paste', (e) => {
      const t = e.target;
      if (t instanceof Element && t.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
      if (document.querySelector('.modal-overlay, [aria-modal="true"]')) return;
      const inPlace = this.pasteInPlace;
      this.pasteInPlace = false;
      if (this.vector?.active) { void this.vector.onPaste(e, inPlace); return; }
      // A project file is opened, as dropping it would.
      const files = toInputFiles(Array.from(e.clipboardData?.files ?? []));
      if (files.some((f) => !f.type.startsWith('image/'))) {
        e.preventDefault();
        void this.handleFiles(files);
        return;
      }
      const got = this.clipboard.fromPasteEvent(e);
      if (!got) return;
      e.preventDefault();
      if (transformTool.pending) transformTool.commitPending(this.context());
      if (textTool.editing) textTool.commitPending(this.context());
      this.revertPreviews();
      const ctx = this.commandContext();
      if (got.kind === 'ours') pasteResolved(ctx, got, inPlace);
      else if (got.kind === 'text') this.pasteTextOnCanvas(got.data);
      else void pasteFile(ctx, got.file).catch((err: unknown) => this.status(String(err)));
    });

    document.addEventListener('input', (e) => { this.typingIn = e.target; }, true);
    for (const type of ['change', 'focusin'] as const) document.addEventListener(type, () => { this.typingIn = null; }, true);

    document.addEventListener('keydown', (e) => {
      // A vector document has keys of its own; the app's shortcuts reach it
      // only as commands (files, undo, clipboard, select).
      if (this.vector?.active) {
        const t = e.target;
        if (document.querySelector('.modal-overlay')) return;
        if (t instanceof Element && t.closest('input, select, textarea, [contenteditable]:not([contenteditable="false"])')) return;
        if (this.vector.onKey(e)) { e.preventDefault(); return; }
        const cmd = commandForKey(e);
        if (!cmd) return;
        // Paste is left to the browser's paste event, as for pixels.
        if (cmd.id === 'edit.paste' || cmd.id === 'edit.pasteSpecial.pasteInPlace') {
          this.pasteInPlace = cmd.id !== 'edit.paste';
          return;
        }
        e.preventDefault();
        void this.runCommand(cmd);
        return;
      }
      // Not every keydown target is an element: with nothing focused it is
      // the document, which has no `matches`.
      if (document.querySelector('.modal-overlay, [aria-modal="true"]')) return;
      const k = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && k === 'f') {
        e.preventDefault();
        this.openFind();
        return;
      }
      const t = e.target;
      if (t instanceof Element) {
        const field = t.closest('input, select, textarea, [contenteditable]:not([contenteditable="false"])');
        if (field && this.fieldKeeps(field, e)) return;
      }
      // A dialog shows a preview over the document it was opened on: undoing
      // underneath it would change that document behind its back.
      if (mod && (k === 'z' || k === 'y') && document.querySelector('.modal-overlay, [aria-modal="true"]')) return;
      if (this.viewport.handlePanKey(e)) { e.preventDefault(); return; }

      // Ctrl+Alt+Shift+P (P for profile): start a trace, or stop one and save
      // it. Ctrl+Alt+T is Free Transform, as in Photoshop.
      if (mod && e.altKey && e.shiftKey && e.code === 'KeyP') {
        e.preventDefault();
        this.toggleTrace();
        return;
      }
      if (mod && e.altKey && e.shiftKey && e.code === 'KeyM') {
        e.preventDefault();
        this.markTrace();
        return;
      }

      // A tool that has keys of its own gets first refusal: the selection tool
      // wants the bracket keys the brush uses for its size, and only while it
      // has candidates to cycle. (It came after the brush-size keys before, so
      // it never got them.)
      if (!mod && this.tool.onKey?.(e, this.context())) {
        e.preventDefault();
        // Escape cancels a gesture after its push: take the empty step back (B7).
        // Only Escape: a bracket or a nudge key is not a cancel.
        if (e.key === 'Escape') this.history.abandonIfUnchanged();
        return;
      }

      if (!mod && !e.altKey && (e.key === 'F2' || (e.key === 'Enter' && !(t instanceof Element && t.closest('button, a, [role="menuitem"]'))))
        && !textTool.editing && !transformTool.pending
        && (this.tool === moveTool || this.tool === transformTool || this.tool === textTool)) {
        const targets = this.store.layerTargets();
        const active = targets.length === 1 ? targets[0]! : null;
        if (active?.text && isShown(this.store.doc, active) && !isLocked(this.store.doc, active, 'pixels') && !isLocked(this.store.doc, active, 'all')) {
          e.preventDefault();
          this.textAt({ x: active.x, y: active.y }, active);
          return;
        }
      }

      if (!mod && !e.altKey && e.key === 'Escape' && this.selectedArrowId) {
        e.preventDefault();
        this.selectedArrowId = null;
        this.viewport.requestSelectionDraw();
        return;
      }

      if (!mod && !e.altKey && (e.key === 'Delete' || e.key === 'Backspace') && this.selectedArrowId && this.store.selection.empty) {
        e.preventDefault();
        const deadId = this.selectedArrowId;
        this.history.push('Delete Arrow');
        this.store.removeArrow(deadId);
        this.selectedArrowId = null;
        this.refresh(false);
        this.viewport.requestSelectionDraw();
        return;
      }

      // Delete/Backspace with no pixel selection deletes the selected layers
      // (draw.io, Figma); with a selection it clears the pixels (Photoshop).
      if (!mod && !e.altKey && (e.key === 'Delete' || e.key === 'Backspace') && this.store.selection.empty && this.store.layerTargets().length) {
        e.preventDefault();
        const locked = this.store.layerTargets().find((l) => isLocked(this.store.doc, l, 'all'));
        if (locked) { this.status(`"${locked.name}" is locked: unlock it to delete it.`); return; }
        void this.runCommandId('layer.delete');
        return;
      }

      const cmd = commandForKey(e);
      if (cmd) {
        if (cmd.id === 'edit.paste' || cmd.id === 'edit.pasteSpecial.pasteInPlace') {
          // Left to the browser, which follows with a paste event carrying
          // the clipboard's contents; reading them any other way needs a
          // permission prompt.
          this.pasteInPlace = cmd.id !== 'edit.paste';
          return;
        }
        e.preventDefault();
        this.runCommand(cmd);
        return;
      }
      if (mod) return;

      if (e.key === '[' || e.key === ']') {
        const d = e.key === '[' ? -4 : 4;
        this.brushSettings.size = Math.max(1, Math.min(400, this.brushSettings.size + d));
        this.buildToolOptions();
        return;
      }

      // Photoshop's letters: the letter brings back the group's last-used tool,
      // and Shift+letter steps to the next tool of the group.
      if (e.altKey) return;
      const group = allTools().filter((t) => t.shortcut?.toLowerCase() === k);
      if (!group.length) return;
      const current = group.indexOf(this.tool);
      let pick: Tool;
      if (e.shiftKey && group.length > 1) pick = group[(Math.max(0, current) + 1) % group.length]!;
      else if (current >= 0) pick = this.tool;
      else pick = this.lastOfGroup.get(group[0]!.group ?? group[0]!.id) ?? toolForShortcut(k) ?? group[0]!;
      if (pick !== this.tool) this.selectTool(pick);
    });
  }

  /**
   * The strip's foreground swatch is the brush's colour, whoever changes it: a
   * tool's own colour field, the eyedropper, the picker in the swatch. Watching
   * the one property keeps the two from drifting apart.
   */
  private watchBrushColour(): void {
    const settings = this.brushSettings;
    let colour = settings.color;
    Object.defineProperty(settings, 'color', {
      configurable: true,
      enumerable: true,
      get: () => colour,
      set: (next: string) => {
        if (next === colour) return;
        colour = next;
        this.swatches?.refresh();
      },
    });
  }

  /** Nothing is open yet: a good moment to build the GPU engine's shaders. */
  warmEngine(): void { this.compositor.warmEngine(); }
  /** Exposed so the console and future tests can drive the app. */
  debug(): Record<string, unknown> {
    return {
      store: this.store,
      /** The vector editor (null until one is opened), and a way to open a blank one or an SVG's text. */
      vector: () => this.vector,
      openVector: (svgOrSize: string | { width: number; height: number }) => this.enterVector(
        typeof svgOrSize === 'string' ? fromSvg(svgOrSize) : blankDoc(svgOrSize.width, svgOrSize.height, '#ffffff'), 'Test', null),
      compositor: this.compositor,
      history: this.history,
      tools: allTools(),
      getTool,
      filters: allFilters(),
      crunchSettings: this.crunchSettings,
      codecs: allCodecs(),
      /** The object finder, loadable and callable from the console. */
      segmenter: this.segmenter,
      selection: this.store.selection,
      objectSelect,
      /** Flatten the document and hand it to the finder, for a scripted check. */
      findObjectAt: async (x: number, y: number): Promise<unknown> => {
        const result = await this.segmenter.segment(this.composite(), this.store.revision(), {
          points: [{ x, y, label: 1 }], box: null, restrict: null,
        });
        return { best: result.best, scores: result.scores, masks: result.masks.map((m) => `${m.width}x${m.height}`) };
      },
      /** Outline of the current selection, in document coordinates. */
      selectionOutline: (): number[][] => this.selectionChrome()?.contours?.map((c) => [...c]) ?? [],
      serialize: () => serialize(this.store.doc),
      /** The document as a `.lossy` file, the way Save writes it. */
      saveProjectFile: async () => {
        this.store.doc.crunch = normalizeCrunch(this.crunchSettings);
        return writeNotebook(this.store.notebook, { thumbnail: flag('bandCompose') ? await this.compositor.projectPicture(this.store.doc, previewSide(this.store.doc)) : this.composite(), thumbnailSide: previewSide(this.store.doc) });
      },
      /** Opens a legacy JSON project (a string) or a `.lossy` file (a Blob). */
      openProject: async (source: string | Blob): Promise<void> => {
        if (typeof source === 'string') this.store.load(await deserialize(source));
        else this.store.loadNotebook(await readNotebook(source));
        this.history.clear();
        // Not tied to any file, so Save cannot overwrite the one opened before.
        this.adoptDocument(`Untitled-${++this.untitledCount}`, null);
        this.buildToolOptions();
        this.refresh(false);
      },
      textTool,
      findBar: this.findBar,
      exportPageText: (idx = this.store.activePageIndex) => exportPageText(this.store.notebook, idx),
      exportTopicText: (tid: string) => exportTopicText(this.store.notebook, tid),
      exportNotebookText: () => exportNotebookText(this.store.notebook),
      findInNotebook: (q: string, opts?: { scope: 'all' | 'topic'; topicId?: string | null; caseSensitive?: boolean }) => findInNotebook(this.store.notebook, q, opts),
      buildPdfForIndices: (indices: readonly number[], quality = 92) => this.buildPdfForIndices(indices, quality),
      buildPdf,
      parsePageRange,
      insertQuickShape: (kind: QuickShape, p: Point) => this.insertQuickShape(kind, p),
      chapterStudyOutline: (tid: string) => chapterStudyOutline(this.store.notebook, tid),
      pasteChapterStudy: (tid: string, kind: 'quiz' | 'flashcards', raw: string) => this.pasteChapterStudy(tid, kind, raw),
      openChapterQuiz: (tid: string, qid: string) => this.openChapterQuiz(tid, qid),
      openChapterFlashcards: (tid: string, did: string) => this.openChapterFlashcards(tid, did),
      openCanvasContextMenu: (p: Point, x: number, y: number) => this.layerMenu(p, x, y),
      selectedArrowId: () => this.selectedArrowId,
      selectArrow: (id: string | null) => {
        this.selectedArrowId = id;
        this.viewport.requestSelectionDraw();
      },
      insertArrow: (p: Point) => this.insertStandaloneArrow(p),
      openArrowLabelEditor: (id: string) => {
        const a = this.store.arrowById(id);
        if (a) this.openArrowLabelEditor(a);
      },
      connectHandles: () => {
        const l = this.connectTargetLayer();
        return l ? connectHandles(layerArrowBox(l), Math.max(0.1, this.viewport.docScale())) : [];
      },
      transformTool,
      quizWindow: this.quizWindow,
      flashcardWindow: this.flashcardWindow,
      evictFarPages: () => this.evictFarPagesNow(),
      switchToPage: (index: number, reveal = true) => this.switchToPage(index, reveal),
      setNotebookMode: (on: boolean) => { this.notebookMode = on; this.syncViewportPages(); },
      /** The plugin manager: install(source), list(), setEnabled(id, on), remove(id), prompt(). */
      plugins: {
        install: (source: string) => this.plugins.install(source),
        list: () => this.plugins.list(),
        setEnabled: (id: string, on: boolean) => this.plugins.setEnabled(id, on),
        reload: (id: string) => this.plugins.reload(id),
        remove: (id: string) => this.plugins.remove(id),
        prompt: () => aiPrompt(),
      },
      selectTool: (id: string): boolean => {
        const t = getTool(id);
        if (t) this.selectTool(t);
        return Boolean(t);
      },
      refresh: (fast = false): void => {
        this.refresh(fast);
        this.flushFrame();
      },
      /**
       * The tracer: start(), stop(), download(), dump() for the JSON,
       * summary() for per-span totals, clear().
       */
      trace: {
        start: (): string => tracer.start(),
        stop: (): string => tracer.stop(),
        clear: (): void => tracer.clear(),
        download: (): Promise<void> => this.saveTrace(),
        dump: (): unknown => tracer.toJSON(),
        summary: (): unknown => tracer.summary(),
        /** Keep a value in the saved trace, under `metadata.diagnostics`. */
        attach: (key: string, value: unknown): void => tracer.attach(key, value),
        /** Milliseconds since the trace started, for bracketing a scripted run. */
        get elapsedMs(): number { return tracer.elapsedMs; },
        get size(): number { return tracer.size; },
        get enabled(): boolean { return tracer.enabled; },
      },

      /**
       * Draw a stroke through the path the viewport drives, and sample both
       * panes before, during and after it.
       *
       * The failure this catches is invisible in a screenshot. Both panes come
       * off one reusable canvas, so an extra composite between painting the
       * clean pane and starting the encode shows up only as a compressed pane a
       * frame behind — which is to say, a stroke you cannot see while you are
       * drawing it. It draws on the active layer, so run it on a document you
       * do not mind marking.
       *
       * `mods` is how the gestures that need a key are reached from here, since
       * a scripted pointer event carries no modifier state of its own: the
       * object finder's Shift and Alt clicks are the ones that need it.
       */
      stroke: async (opts?: {
        x0?: number; y0?: number; x1?: number; y1?: number; settleMs?: number;
        mods?: Partial<PointerMods>;
      }) => {
        const doc = this.store.doc;
        const x0 = opts?.x0 ?? doc.width * 0.25;
        const y0 = opts?.y0 ?? doc.height * 0.5;
        const x1 = opts?.x1 ?? doc.width * 0.75;
        const y1 = opts?.y1 ?? doc.height * 0.5;
        const settle = opts?.settleMs ?? 250;
        const midX = (x0 + x1) / 2;
        const midY = (y0 + y1) / 2;
        // Sampled through each canvas's own geometry: a crunch that resizes has
        // a different document size than the clean view does.
        const at = (cv: HTMLCanvasElement): string => {
          const x = Math.max(0, Math.min(cv.width - 1, Math.round((midX / doc.width) * cv.width)));
          const y = Math.max(0, Math.min(cv.height - 1, Math.round((midY / doc.height) * cv.height)));
          const d = ctx2d(cv).getImageData(x, y, 1, 1).data;
          return `${d[0]},${d[1]},${d[2]},${d[3]}`;
        };
        const settleFrame = (): Promise<void> => new Promise((res) => setTimeout(res, settle));
        const mods: PointerMods = { shift: false, alt: false, meta: false, ...opts?.mods };
        const before = { clean: at(this.viewport.clean), compressed: at(this.viewport.compressed) };

        this.dispatch('down', { x: x0, y: y0, pressure: 0.5 }, mods);
        this.dispatch('move', { x: x1, y: y1, pressure: 0.5 }, mods);
        await settleFrame();
        const during = { clean: at(this.viewport.clean), compressed: at(this.viewport.compressed) };

        this.dispatch('up', { x: x1, y: y1, pressure: 0.5 }, mods);
        await settleFrame();
        const after = { clean: at(this.viewport.clean), compressed: at(this.viewport.compressed) };

        return {
          tool: this.tool.id,
          pixel: { x: Math.round(midX), y: Math.round(midY) },
          before,
          during,
          after,
          /** Both panes have to move while the pointer is still down. */
          liveInBothPanes: during.clean !== before.clean && during.compressed !== before.compressed,
        };
      },

      /**
       * Time the two halves of a frame against a document built for the job.
       *
       * Not a micro-benchmark: it composites the way the app composites and runs
       * the same crunch over the result, so the numbers can be compared with
       * what a pointer move pays. It allocates `side² × 4 × layers` bytes of
       * layer pixels, so ask for a size you can afford — twenty layers at 3000
       * square is 720 MB before the composites.
       */
      bench: async (opts?: { side?: number; layers?: number; iterations?: number }) => {
        const side = Math.max(32, Math.round(opts?.side ?? 3000));
        const count = Math.max(1, Math.round(opts?.layers ?? 5));
        const iterations = Math.max(1, Math.round(opts?.iterations ?? 7));
        const noise = (): HTMLCanvasElement => {
          const c = newCanvas(side, side);
          const g = ctx2d(c);
          g.fillStyle = `hsl(${Math.round(Math.random() * 360)} 60% 50%)`;
          g.fillRect(0, 0, side, side);
          return c;
        };
        const benchDoc: DocState = {
          width: side,
          height: side,
          matte: '#101010',
          activeId: 1,
          layers: Array.from({ length: count }, (_, i) => ({
            id: i + 1,
            name: `bench ${i}`,
            canvas: noise(),
            mask: null,
            maskEnabled: true,
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            visible: true,
            opacity: 0.9,
            blend: 'source-over' as const,
            kind: 'paint' as const,
          })),
        };

        const compositeMs: number[] = [];
        const crunchMs: number[] = [];
        for (let i = 0; i < iterations; i++) {
          let t = performance.now();
          const frame = this.compositor.composite(benchDoc, null);
          // A canvas command is queued for the GPU, not performed, so timing
          // the composite alone measures how long it took to describe the work.
          // One pixel read back is what forces the queued work to have happened
          // — and it is what the encoder pays anyway, which is why a composite
          // looks free while the encode right after it looks expensive.
          ctx2d(frame).getImageData(0, 0, 1, 1);
          compositeMs.push(performance.now() - t);
          t = performance.now();
          await crunch(frame, this.crunchSettings, this.crunchSettings.passes);
          crunchMs.push(performance.now() - t);
        }
        const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
        return {
          side,
          layers: count,
          iterations,
          megapixels: +((side * side) / 1e6).toFixed(2),
          layerBytes: side * side * 4 * count,
          compositeMs: +median(compositeMs).toFixed(2),
          crunchMs: +median(crunchMs).toFixed(2),
          method: this.crunchSettings.codecId,
          passes: this.crunchSettings.passes,
        };
      },
    };
  }
}
