import { copyCanvas, loadImage, newCanvas, ctx2d } from '../core/canvas';
import { flag } from '../core/flags';
import type { TiledSurface } from '../core/tiles/surface';
import type { DocState } from '../core/types';
import type { LayerStyle } from '../effects/style';

/** Above 100 megapixels, skip system PNG clipboard encoding (Part 11.2). */
const MAX_SYSTEM_CLIP_PIXELS = 100_000_000;

/** Pixels on the clipboard, and where in the document they came from. */
export interface Clip {
  canvas: HTMLCanvasElement;
  /** Shared immutable tiled surface when copied from a tiled layer (Part 11.2). */
  surface?: TiledSurface;
  /** Document position of the clip's top-left, for Paste in Place. */
  x: number;
  y: number;
  /** Ties the clip to what was written to the system clipboard. */
  token: string;
  /** Effects of the copied layer; shared by reference like Duplicate Layer (styles are immutable). */
  styles?: LayerStyle | null;
  /**
   * The document it was copied from: pasting back into it puts the pixels in
   * place. Weak, so a clip does not keep a closed document's layers alive.
   */
  doc?: WeakRef<DocState>;
}

/** Prefix of the text written beside the PNG, so a paste can tell it is ours. */
const MARK = 'lossy-layers-clip:';

/**
 * The clipboard, kept two ways.
 *
 * Internally it holds the exact pixels and their position, which is what Paste
 * in Place needs and what a PNG round trip through the system cannot carry.
 * It is also written to the system clipboard as a PNG, so Ctrl+C here and
 * Ctrl+V in Photoshop, SAI or a chat works, and the other way round.
 *
 * The two are told apart on paste by a text marker written in the same
 * clipboard item: while the marker is still on the system clipboard the copy
 * is ours and the internal clip is used; once anything else has been copied,
 * the system's image wins. That is what keeps a screenshot taken after a copy
 * here from being shadowed by the older internal clip.
 */
export class ClipStore {
  clip: Clip | null = null;
  private seq = 0;
  /**
   * The system write for the newest copy, while it is in flight. Reading the
   * clipboard can land before the write does (or after it failed), so the
   * marker on the system clipboard may still be the *previous* content: the
   * internal clip is the newest thing the user copied and wins until the
   * system has caught up.
   */
  private writing: Promise<void> | null = null;

  get pending(): boolean { return this.writing !== null; }

  /** Whether the newest clip reached the system clipboard (its marker can be read back). */
  private written = false;
  /**
   * When the user may last have copied something elsewhere: the window lost
   * focus (another app), or a copy/cut in a text field of this page. Without
   * a system write of ours to compare with, this is how a paste tells text
   * copied after the clip from text that was there before it.
   */
  private outsideAt = 0;
  private clipAt = 0;

  constructor() {
    if (typeof window === 'undefined') return;
    window.addEventListener('blur', () => { this.outsideAt = performance.now(); });
    const fromField = (e: Event) => {
      const t = e.target;
      if (t instanceof Element && t.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) this.outsideAt = performance.now();
    };
    document.addEventListener('copy', fromField, true);
    document.addEventListener('cut', fromField, true);
  }

  set(canvas: HTMLCanvasElement, x: number, y: number, styles: LayerStyle | null = null, doc?: DocState, surface?: TiledSurface): Clip {
    const clip: Clip = {
      canvas: surface && flag('backgroundIo') ? canvas : copyCanvas(canvas),
      ...(surface && flag('backgroundIo') ? { surface } : {}),
      x, y, token: `${Date.now()}-${++this.seq}`, styles, doc: doc ? new WeakRef(doc) : undefined,
    };
    this.clip = clip;
    this.clipAt = performance.now();
    this.written = false;
    const writing = this.writeSystem(clip);
    this.writing = writing;
    void writing.finally(() => { if (this.writing === writing) this.writing = null; });
    return clip;
  }

  /** Whether the system clipboard still names an older clip of ours. */
  private staleMarker(text: string): boolean {
    return text.startsWith(MARK) && !!this.clip && text !== MARK + this.clip.token;
  }

  private async writeSystem(clip: Clip): Promise<void> {
    try {
      const nav = navigator.clipboard as globalThis.Clipboard | undefined;
      if (!nav?.write || typeof ClipboardItem === 'undefined') return;
      const w = clip.surface?.width ?? clip.canvas.width;
      const h = clip.surface?.height ?? clip.canvas.height;
      if (flag('backgroundIo') && (w * h > MAX_SYSTEM_CLIP_PIXELS || Math.max(w, h) > 16384)) {
        // Above 100 MP, or past the largest canvas: write only our internal marker so Lossy-to-Lossy paste stays instant.
        await nav.write([new ClipboardItem({ 'text/plain': new Blob([MARK + clip.token], { type: 'text/plain' }) })]);
        if (this.clip === clip) this.written = true;
        return;
      }
      const makePng = async (): Promise<Blob> => {
        if (clip.surface) {
          await clip.surface.ready();
          const c = clip.surface.materialize();
          const b = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/png'));
          if (!b) throw new Error('PNG encode failed');
          return b;
        }
        const b = await new Promise<Blob | null>((res) => clip.canvas.toBlob(res, 'image/png'));
        if (!b) throw new Error('PNG encode failed');
        return b;
      };
      if (flag('backgroundIo')) {
        // Pass a Promise<Blob> to ClipboardItem so the system write returns without blocking copy.
        await nav.write([
          new ClipboardItem({
            'image/png': makePng(),
            'text/plain': new Blob([MARK + clip.token], { type: 'text/plain' }),
          }),
        ]);
      } else {
        const png = await makePng();
        await nav.write([
          new ClipboardItem({
            'image/png': png,
            'text/plain': new Blob([MARK + clip.token], { type: 'text/plain' }),
          }),
        ]);
      }
      if (this.clip === clip) this.written = true;
    } catch {
      // No permission, or the page lost focus: the internal clip still works.
    }
  }

  /**
   * What a paste event carries: our own clip, an outside image, or nothing.
   *
   * Synchronous on purpose — the event's data is only readable while it is
   * being dispatched.
   */
  fromPasteEvent(e: ClipboardEvent): { kind: 'ours'; clip: Clip } | { kind: 'image'; file: File } | { kind: 'text'; data: DataTransfer } | null {
    const data = e.clipboardData;
    const text = data?.getData('text/plain') ?? '';
    // Ours, an older copy of ours (the system write is behind or failed), or a
    // write that has not landed yet: the internal clip is the freshest copy.
    if (this.clip && (text === MARK + this.clip.token || this.staleMarker(text) || this.pending)) return { kind: 'ours', clip: this.clip };
    const file = Array.from(data?.files ?? []).find((f) => f.type.startsWith('image/'));
    if (file) return { kind: 'image', file };
    // Outside text pastes as a text layer when it is newer than the clip: our
    // marker was replaced on the system clipboard, or (the write never
    // landed: no permission, Firefox, the Artifact frame) the user has been
    // somewhere they could copy since. Otherwise it is the text that was on
    // the clipboard before the copy, and the clip is the newest thing.
    const hasText = !!data && (text.length > 0 || (data.getData('text/html') ?? '').length > 0);
    if (hasText && (!this.clip || this.written || this.outsideAt > this.clipAt)) return { kind: 'text', data: data! };
    // Text that is not our marker, or nothing at all: the internal clip is the
    // only image there is.
    if (this.clip && !file) return { kind: 'ours', clip: this.clip };
    return null;
  }

  /**
   * For Paste chosen from the menu, where there is no paste event: read the
   * system clipboard directly (the browser may ask for permission), falling
   * back to the internal clip.
   */
  async read(): Promise<{ kind: 'ours'; clip: Clip } | { kind: 'canvas'; canvas: HTMLCanvasElement } | null> {
    try {
      const nav = navigator.clipboard as globalThis.Clipboard | undefined;
      if (nav?.read) {
        const items = await nav.read();
        // A write still in flight: the system clipboard may hold the previous
        // clip, and the one the user just copied is the internal one.
        if (this.pending && this.clip) return { kind: 'ours', clip: this.clip };
        for (const item of items) {
          if (item.types.includes('text/plain')) {
            const text = await (await item.getType('text/plain')).text();
            if (this.clip && (text === MARK + this.clip.token || this.staleMarker(text))) return { kind: 'ours', clip: this.clip };
          }
          const type = item.types.find((t) => t.startsWith('image/'));
          if (type) {
            const blob = await item.getType(type);
            return { kind: 'canvas', canvas: await blobToCanvas(blob) };
          }
        }
      }
    } catch {
      /* permission refused: fall through to the internal clip */
    }
    return this.clip ? { kind: 'ours', clip: this.clip } : null;
  }
}

export async function blobToCanvas(blob: Blob): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const c = newCanvas(img.naturalWidth, img.naturalHeight);
    ctx2d(c).drawImage(img, 0, 0);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}
