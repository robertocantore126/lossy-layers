import { ViewWorkerClient, viewWorkerAvailable } from '../core/viewWorker';
import { ctx2d, newCanvas, newReadableCanvas } from '../core/canvas';
import { rect, type Rect } from '../core/rect';
import type { Compositor } from '../core/compositor';
import type { DocState } from '../core/types';

/**
 * Pictures of the notebook pages that are not the active one.
 *
 * The active page goes through the GPU engine; every other page is shown from
 * pictures made here, in three sizes:
 *
 * - a thumbnail (longest side `THUMB_SIDE`): the Pages panel, and the stacked
 *   view when zoomed far out, where many pages are on screen and a sharper
 *   picture would cost a composition per page for nothing;
 * - a base picture of the whole page, at the screen's scale rounded up to a
 *   power of two, at most `BASE_SIDE` on its longest side;
 * - tiles (`PAGE_TILE` px) of only the part on screen, when the view needs
 *   more pixels than the base has: they make an inactive page as sharp as the
 *   active one, and scrolling renders only the strips that come into view.
 *
 * All of them are composed in view workers (the same exact composition as the
 * CPU path), never on the main thread while scrolling: a 512 px tile cost the
 * main thread 4-19 ms even on a simple page. Anything not ready yet shows the
 * next smaller picture that is.
 */
export const THUMB_SIDE = 160;
export const BASE_SIDE = 1024;
export const PAGE_TILE = 512;
const TILE_BUDGET = 160 * 1024 * 1024;
const MAX_BASES = 8;
const MAX_THUMBS = 80;
const LANES = 2;

export function thumbScaleOf(doc: { width: number; height: number }): number {
  return Math.min(1, THUMB_SIDE / Math.max(1, doc.width, doc.height));
}

export function baseCapOf(doc: { width: number; height: number }): number {
  return Math.min(1, BASE_SIDE / Math.max(1, doc.width, doc.height));
}

/** The screen's pixels per document pixel, rounded up to a power of two, at most 1. */
export function levelFor(needed: number): number {
  return Math.min(1, 2 ** Math.ceil(Math.log2(Math.max(1e-4, needed))));
}

/** The tile level a page needs at `needed` screen pixels per document pixel, or 0 when its base is enough. */
export function tileLevelFor(doc: { width: number; height: number }, needed: number): number {
  const level = levelFor(needed);
  return level > baseCapOf(doc) * 1.001 ? level : 0;
}

/** The document rectangle tile (col, row) covers at `level`. */
export function pageTileRect(doc: { width: number; height: number }, level: number, col: number, row: number): Rect {
  const span = PAGE_TILE / level;
  const x = col * span, y = row * span;
  return rect(x, y, Math.max(0, Math.min(span, doc.width - x)), Math.max(0, Math.min(span, doc.height - y)));
}

export interface PageTileWant { index: number; level: number; col: number; row: number }

export interface PagePreviewHost {
  pages(): readonly DocState[];
  activeIndex(): number;
  revision(doc: DocState): string;
  cold(doc: DocState): boolean;
  prepare(doc: DocState): Promise<unknown>;
  /** Main-thread composition, used only when no view worker is available. */
  compositor: Compositor;
  /** A base picture or tile is ready: repaint the stacked view. */
  shown(): void;
  /** A page's thumbnail changed. */
  thumbShown(doc: DocState): void;
}

interface Picture { rev: string; scale: number; canvas: HTMLCanvasElement }
interface TileEntry { rev: string; tiles: Map<string, HTMLCanvasElement> }
type Job =
  | { kind: 'base'; doc: DocState; scale: number }
  | { kind: 'thumb'; doc: DocState }
  | { kind: 'tile'; doc: DocState; level: number; col: number; row: number; key: string };
interface Lane { client: ViewWorkerClient | null; busy: boolean; doc: DocState | null }

const tileKey = (level: number, col: number, row: number): string => `${level}:${col}:${row}`;

function zero(canvas: HTMLCanvasElement): void {
  canvas.remove();
  canvas.width = 0;
  canvas.height = 0;
}

export class PagePreviews {
  private bases = new Map<DocState, Picture>();
  private thumbs = new Map<DocState, Picture>();
  private tileEntries = new Map<DocState, TileEntry>();
  /** Every cached tile, least recently used first, with its byte size. */
  private tileLru = new Map<HTMLCanvasElement, { doc: DocState; key: string; bytes: number }>();
  private tileBytes = 0;

  private baseWants = new Map<DocState, number>();
  private thumbWants = new Set<DocState>();
  private tileWants: PageTileWant[] = [];
  /** Jobs running, by what they make, so the same picture is not asked twice. */
  private running = new Set<string>();
  private lanes: Lane[] = [];
  private visible = { first: 0, last: 0, center: 0 };
  private epoch = 0;

  constructor(private host: PagePreviewHost) {
    for (let i = 0; i < LANES; i++) this.lanes.push({ client: null, busy: false, doc: null });
  }

  // ------------------------------------------------------------ for the view

  setVisible(range: { first: number; last: number; center: number }): void {
    this.visible = range;
    this.pump();
  }

  /**
   * The whole-page picture for the stacked view at `displayScale` CSS px per
   * document px. Never composes here: a picture not ready yet is asked for,
   * and the sharpest one already made stands in.
   */
  base(doc: DocState, displayScale: number): { canvas: HTMLCanvasElement; key: string; ready: boolean } {
    const rev = this.host.revision(doc);
    const dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
    const thumbScale = thumbScaleOf(doc);
    const want = Math.min(baseCapOf(doc), Math.max(thumbScale, levelFor(displayScale * dpr)));
    // Zoomed far out: the thumbnail is the picture (the simplified view).
    if (want <= thumbScale * 1.001) {
      const thumb = this.thumb(doc);
      const t = this.thumbs.get(doc);
      const ready = !!t && t.rev === rev && t.canvas === thumb;
      return { canvas: thumb, key: `${rev}@thumb:${ready ? 1 : 0}`, ready };
    }
    const kept = this.bases.get(doc);
    if (kept && kept.rev === rev) this.touch(this.bases, doc, kept);
    if (kept && kept.rev === rev && kept.scale >= want * 0.999) return { canvas: kept.canvas, key: `${rev}@${kept.scale}`, ready: true };
    this.baseWants.set(doc, want);
    this.pump();
    if (kept && kept.rev === rev) return { canvas: kept.canvas, key: `${rev}@${kept.scale}`, ready: false };
    const thumb = this.thumb(doc);
    return { canvas: thumb, key: `${rev}@stand-in:${thumb.width}:${this.thumbs.get(doc)?.rev === rev ? 1 : 0}`, ready: false };
  }

  /** A cached tile of the current picture, or null. */
  tile(doc: DocState, level: number, col: number, row: number): HTMLCanvasElement | null {
    const entry = this.tileEntries.get(doc);
    if (!entry) return null;
    if (entry.rev !== this.host.revision(doc)) { this.dropTiles(doc); return null; }
    const canvas = entry.tiles.get(tileKey(level, col, row));
    if (!canvas) return null;
    const lru = this.tileLru.get(canvas);
    if (lru) { this.tileLru.delete(canvas); this.tileLru.set(canvas, lru); }
    return canvas;
  }

  /** The tiles the view is missing, most wanted first. Replaces the previous list. */
  wantTiles(list: PageTileWant[]): void {
    this.tileWants = list;
    if (list.length) this.pump();
  }

  // ------------------------------------------------------------ for the Pages panel

  /** The page's thumbnail, or a flat stand-in while it is being made. */
  thumb(doc: DocState): HTMLCanvasElement {
    const rev = this.host.revision(doc);
    const kept = this.thumbs.get(doc);
    if (kept && kept.rev === rev) { this.touch(this.thumbs, doc, kept); return kept.canvas; }
    // A base of the current revision makes the thumbnail on the spot.
    const base = this.bases.get(doc);
    if (base && base.rev === rev) {
      const thumb = this.thumbFrom(doc, base.canvas);
      this.keep(this.thumbs, doc, { rev, scale: thumbScaleOf(doc), canvas: thumb }, MAX_THUMBS);
      return thumb;
    }
    this.thumbWants.add(doc);
    this.pump();
    // An older thumbnail is closer to the page than a flat sheet. The sheet
    // is kept as that older thumbnail, so it is drawn once, not per frame.
    if (kept) return kept.canvas;
    const sheet = this.placeholder(doc);
    this.keep(this.thumbs, doc, { rev: 'placeholder', scale: 0, canvas: sheet }, MAX_THUMBS);
    return sheet;
  }

  // ------------------------------------------------------------ bookkeeping

  /** Cached whole-page picture already rendered for `doc` (base preferred, else thumb), without starting new work. */
  cachedPicture(doc: DocState): HTMLCanvasElement | null {
    const rev = this.host.revision(doc);
    const base = this.bases.get(doc);
    if (base && base.rev === rev) return base.canvas;
    const thumb = this.thumbs.get(doc);
    if (thumb && thumb.rev === rev) return thumb.canvas;
    return base?.canvas ?? thumb?.canvas ?? null;
  }

  /**
   * The picture of the page being left, made now so the view never shows a
   * stand-in for the page that was just on screen (one composition, at a
   * page switch, not while scrolling).
   */
  snapshot(doc: DocState, displayScale: number): void {
    const rev = this.host.revision(doc);
    const dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
    const scale = Math.min(baseCapOf(doc), Math.max(thumbScaleOf(doc), levelFor(displayScale * dpr)));
    const kept = this.bases.get(doc);
    if (kept && kept.rev === rev && kept.scale >= scale * 0.999) return;
    const target = newCanvas(Math.max(1, Math.round(doc.width * scale)), Math.max(1, Math.round(doc.height * scale)));
    this.host.compositor.compositeView(doc, null, { rect: rect(0, 0, doc.width, doc.height), scale }, target, false);
    this.keep(this.bases, doc, { rev, scale, canvas: target }, MAX_BASES);
    this.keep(this.thumbs, doc, { rev, scale: thumbScaleOf(doc), canvas: this.thumbFrom(doc, target) }, MAX_THUMBS);
  }

  /** Drop the base pictures and tiles of pages outside `keep` (thumbnails stay: they are small). */
  evict(keep: ReadonlySet<DocState>): void {
    for (const [doc, picture] of this.bases) if (!keep.has(doc)) { zero(picture.canvas); this.bases.delete(doc); }
    for (const doc of [...this.tileEntries.keys()]) if (!keep.has(doc)) this.dropTiles(doc);
  }

  clear(): void {
    this.epoch++;
    for (const p of this.bases.values()) zero(p.canvas);
    for (const p of this.thumbs.values()) zero(p.canvas);
    this.bases.clear(); this.thumbs.clear();
    for (const doc of [...this.tileEntries.keys()]) this.dropTiles(doc);
    this.baseWants.clear(); this.thumbWants.clear(); this.tileWants = [];
    for (const lane of this.lanes) { lane.client?.purge(); lane.client = null; lane.doc = null; }
  }

  stats(): Record<string, number> {
    return { bases: this.bases.size, thumbs: this.thumbs.size, tiles: this.tileLru.size, tileMB: Math.round(this.tileBytes / 1048576), running: this.running.size };
  }

  // ------------------------------------------------------------ scheduling

  private near(doc: DocState): boolean {
    const i = this.host.pages().indexOf(doc);
    return i >= 0 && i >= this.visible.first - 1 && i <= this.visible.last + 1;
  }

  /** The next job: whole-page pictures first (something to show), then tiles, then thumbnails. */
  private next(): Job | null {
    const active = this.host.pages()[this.host.activeIndex()];
    const pages = this.host.pages();
    const bases = [...this.baseWants].filter(([doc]) => {
      if (doc === active || !this.near(doc)) { this.baseWants.delete(doc); return false; }
      return !this.running.has(`base:${pages.indexOf(doc)}`);
    }).sort(([a], [b]) => Math.abs(pages.indexOf(a) - this.visible.center) - Math.abs(pages.indexOf(b) - this.visible.center));
    if (bases.length) {
      const [doc, scale] = bases[0]!;
      this.baseWants.delete(doc);
      const rev = this.host.revision(doc), kept = this.bases.get(doc);
      if (!(kept && kept.rev === rev && kept.scale >= scale * 0.999)) return { kind: 'base', doc, scale };
      return this.next();
    }
    while (this.tileWants.length) {
      const w = this.tileWants.shift()!;
      const doc = pages[w.index];
      if (!doc || doc === active) continue;
      const key = tileKey(w.level, w.col, w.row);
      if (this.running.has(`tile:${w.index}:${key}`) || this.tile(doc, w.level, w.col, w.row)) continue;
      return { kind: 'tile', doc, level: w.level, col: w.col, row: w.row, key };
    }
    for (const doc of this.thumbWants) {
      this.thumbWants.delete(doc);
      if (!pages.includes(doc)) continue;
      const kept = this.thumbs.get(doc);
      if (kept && kept.rev === this.host.revision(doc)) continue;
      if (this.running.has(`thumb:${pages.indexOf(doc)}`)) continue;
      return { kind: 'thumb', doc };
    }
    return null;
  }

  private pump(): void {
    for (;;) {
      const lane = this.lanes.find((l) => !l.busy);
      if (!lane) return;
      const job = this.next();
      if (!job) return;
      // A lane keeps the scene of the last page it composed: prefer the one that has this page.
      const better = this.lanes.find((l) => !l.busy && l.doc === job.doc) ?? lane;
      void this.run(better, job);
    }
  }

  private async run(lane: Lane, job: Job): Promise<void> {
    const pages = this.host.pages();
    const id = job.kind === 'tile' ? `tile:${pages.indexOf(job.doc)}:${job.key}` : `${job.kind}:${pages.indexOf(job.doc)}`;
    const epoch = this.epoch;
    lane.busy = true;
    this.running.add(id);
    try {
      const { doc } = job;
      if (this.host.cold(doc)) await this.host.prepare(doc);
      const rev = this.host.revision(doc);
      let view: { rect: Rect; scale: number };
      if (job.kind === 'tile') view = { rect: pageTileRect(doc, job.level, job.col, job.row), scale: job.level };
      else view = { rect: rect(0, 0, doc.width, doc.height), scale: job.kind === 'thumb' ? thumbScaleOf(doc) : job.scale };
      if (view.rect.w <= 0 || view.rect.h <= 0) return;
      const canvas = await this.compose(lane, doc, rev, view);
      // Edited meanwhile, or the notebook was replaced: the picture is of nothing current.
      if (!canvas || epoch !== this.epoch || this.host.revision(doc) !== rev || !this.host.pages().includes(doc)) {
        if (canvas) zero(canvas);
        return;
      }
      if (job.kind === 'tile') {
        this.storeTile(doc, rev, job.key, canvas);
        this.host.shown();
      } else if (job.kind === 'base') {
        this.keep(this.bases, doc, { rev, scale: job.scale, canvas }, MAX_BASES);
        this.keep(this.thumbs, doc, { rev, scale: thumbScaleOf(doc), canvas: this.thumbFrom(doc, canvas) }, MAX_THUMBS);
        this.host.shown();
        this.host.thumbShown(doc);
      } else {
        this.keep(this.thumbs, doc, { rev, scale: thumbScaleOf(doc), canvas }, MAX_THUMBS);
        this.host.shown();
        this.host.thumbShown(doc);
      }
    } catch (e) {
      console.warn('Page preview failed', e);
    } finally {
      this.running.delete(id);
      lane.busy = false;
      this.pump();
    }
  }

  private async compose(lane: Lane, doc: DocState, rev: string, view: { rect: Rect; scale: number }): Promise<HTMLCanvasElement | null> {
    const target = newReadableCanvas(1, 1);
    if (viewWorkerAvailable()) {
      const client = lane.client ??= new ViewWorkerClient(() => {}, false, true);
      if (client.available) {
        try {
          lane.doc = doc;
          await client.readTile(doc, [rev], view, target);
          return target;
        } catch (e) {
          if (!client.available) lane.client = null;
          if ((e as Error)?.message?.includes('cancelled')) { zero(target); return null; }
        }
      }
    }
    this.host.compositor.compositeView(doc, null, view, target, false);
    return target;
  }

  // ------------------------------------------------------------ caches

  private keep(map: Map<DocState, Picture>, doc: DocState, picture: Picture, max: number): void {
    const prev = map.get(doc);
    if (prev && prev.canvas !== picture.canvas) zero(prev.canvas);
    map.delete(doc);
    map.set(doc, picture);
    while (map.size > max) {
      const [oldDoc, old] = map.entries().next().value!;
      map.delete(oldDoc);
      zero(old.canvas);
    }
  }

  private touch(map: Map<DocState, Picture>, doc: DocState, picture: Picture): void {
    map.delete(doc);
    map.set(doc, picture);
  }

  private storeTile(doc: DocState, rev: string, key: string, canvas: HTMLCanvasElement): void {
    let entry = this.tileEntries.get(doc);
    if (entry && entry.rev !== rev) { this.dropTiles(doc); entry = undefined; }
    if (!entry) { entry = { rev, tiles: new Map() }; this.tileEntries.set(doc, entry); }
    const prev = entry.tiles.get(key);
    if (prev) this.forgetTile(prev);
    entry.tiles.set(key, canvas);
    canvas.className = 'page-tile';
    const bytes = canvas.width * canvas.height * 4;
    this.tileLru.set(canvas, { doc, key, bytes });
    this.tileBytes += bytes;
    while (this.tileBytes > TILE_BUDGET && this.tileLru.size > 1) {
      const [oldest, info] = this.tileLru.entries().next().value!;
      this.tileEntries.get(info.doc)?.tiles.delete(info.key);
      this.forgetTile(oldest);
    }
  }

  private forgetTile(canvas: HTMLCanvasElement): void {
    const info = this.tileLru.get(canvas);
    if (info) { this.tileBytes -= info.bytes; this.tileLru.delete(canvas); }
    zero(canvas);
  }

  private dropTiles(doc: DocState): void {
    const entry = this.tileEntries.get(doc);
    if (!entry) return;
    for (const canvas of entry.tiles.values()) this.forgetTile(canvas);
    this.tileEntries.delete(doc);
  }

  private thumbFrom(doc: DocState, source: HTMLCanvasElement): HTMLCanvasElement {
    const scale = thumbScaleOf(doc);
    const thumb = newCanvas(Math.max(1, Math.round(doc.width * scale)), Math.max(1, Math.round(doc.height * scale)));
    const c = ctx2d(thumb);
    c.imageSmoothingQuality = 'high';
    c.drawImage(source, 0, 0, thumb.width, thumb.height);
    return thumb;
  }

  /** The sheet and its solid layers, without decoding anything. */
  private placeholder(doc: DocState): HTMLCanvasElement {
    const scale = thumbScaleOf(doc);
    const thumb = newCanvas(Math.max(1, Math.round(doc.width * scale)), Math.max(1, Math.round(doc.height * scale)));
    const c = ctx2d(thumb);
    c.fillStyle = doc.matte || '#ffffff';
    c.fillRect(0, 0, thumb.width, thumb.height);
    for (const l of doc.layers) {
      if (!l.visible || l.opacity <= 0) continue;
      const fill = l.surface?.fill;
      if (fill) {
        const a = (fill >>> 24) & 255;
        if (a > 0) {
          c.fillStyle = `rgba(${fill & 255},${(fill >>> 8) & 255},${(fill >>> 16) & 255},${(a / 255) * l.opacity})`;
          c.fillRect(0, 0, thumb.width, thumb.height);
        }
      } else if (l.solidFill) {
        c.save();
        c.globalAlpha = l.opacity;
        c.fillStyle = l.solidFill;
        c.fillRect(0, 0, thumb.width, thumb.height);
        c.restore();
      }
    }
    return thumb;
  }
}
