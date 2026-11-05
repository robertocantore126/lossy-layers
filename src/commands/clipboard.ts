import { copyCanvas, loadImage, newCanvas, ctx2d } from '../core/canvas';
import type { DocState } from '../core/types';
import type { LayerStyle } from '../effects/style';

/** Pixels on the clipboard, and where in the document they came from. */
export interface Clip {
  canvas: HTMLCanvasElement;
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

  set(canvas: HTMLCanvasElement, x: number, y: number, styles: LayerStyle | null = null, doc?: DocState): Clip {
    const clip: Clip = { canvas: copyCanvas(canvas), x, y, token: `${Date.now()}-${++this.seq}`, styles, doc: doc ? new WeakRef(doc) : undefined };
    this.clip = clip;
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
      const png = await new Promise<Blob | null>((res) => clip.canvas.toBlob(res, 'image/png'));
      if (!png) return;
      await nav.write([
        new ClipboardItem({
          'image/png': png,
          'text/plain': new Blob([MARK + clip.token], { type: 'text/plain' }),
        }),
      ]);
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
  fromPasteEvent(e: ClipboardEvent): { kind: 'ours'; clip: Clip } | { kind: 'image'; file: File } | null {
    const data = e.clipboardData;
    const text = data?.getData('text/plain') ?? '';
    // Ours, an older copy of ours (the system write is behind or failed), or a
    // write that has not landed yet: the internal clip is the freshest copy.
    if (this.clip && (text === MARK + this.clip.token || this.staleMarker(text) || this.pending)) return { kind: 'ours', clip: this.clip };
    const file = Array.from(data?.files ?? []).find((f) => f.type.startsWith('image/'));
    if (file) return { kind: 'image', file };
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
