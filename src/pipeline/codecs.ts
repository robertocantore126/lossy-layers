import type { ParamSpec, ParamValues } from '../core/types';
import { registryChanged } from '../core/registryEvents';

/** One round trip through a compression method. */
export interface CodecPass {
  /** A real, saveable file holding the result. */
  blob: Blob;
  /** The image as it comes back out. */
  canvas: HTMLCanvasElement;
  /**
   * The format's true payload size, when it differs from the saveable file.
   *
   * Indexed colour needs this: the canvas PNG encoder always writes
   * truecolour, so its file size describes the wrapper rather than the
   * method, and would overstate an indexed image several times over.
   */
  reportedBytes?: number;
}

/** Where in the chain a pass sits, for methods that vary as they repeat. */
export interface PassContext {
  destination?: HTMLCanvasElement;
  /** 0-based index of this pass. */
  index: number;
  /** How many passes are being run in total. */
  total: number;
  /**
   * True when this run produces the file the user saves, not the live
   * preview. A method whose saved file costs more than its preview may spend
   * that work only here, so dragging a slider never pays for it.
   */
  forExport?: boolean;
  /**
   * The source is already at the size `Codec.reduced` gave, composed there by
   * the caller: the codec skips its own shrink and returns the small decoded
   * picture rather than one blown back up to document size.
   */
  reduced?: boolean;
}

/**
 * A compression method.
 *
 * `run` is one pass: degrade the pixels the way this method does, and report
 * the byte count honestly. Feeding its own output back in is what produces
 * generation loss, so a codec must be able to consume what it produces.
 *
 * Most codecs ignore `pass` and behave identically every time. A method that
 * models something happening repeatedly over time, rather than one encoder
 * applied again, uses it to change what each round does.
 */
export interface Codec {
  readonly id: string;
  readonly label: string;
  /** One line on what the damage looks like. Shown under the picker. */
  readonly character: string;
  readonly params: readonly ParamSpec[];
  /**
   * Set when the method works in independent, grid-aligned blocks of this
   * many pixels, so a change only reaches about one block further per pass
   * (JPEG: 16, one 4:2:0 macroblock). The live preview then re-encodes just
   * the blocks around what changed instead of the whole image. The pipeline
   * verifies the claim against the browser's real encoder before relying on
   * it, so a wrong value costs speed, never correctness.
   */
  readonly block?: number;
  /**
   * For a codec whose first step shrinks the whole picture: the size it
   * shrinks a `width` × `height` picture to, or null when it does not. A live
   * preview then composes the document straight at that size, instead of
   * composing it whole only for the codec to throw most of it away.
   */
  reduced?(values: ParamValues, width: number, height: number): { width: number; height: number } | null;
  runPixels?(px: Uint8ClampedArray<ArrayBuffer>, w: number, h: number, values: ParamValues, pass: PassContext): Promise<import('./wasmCodec').PixelResult>;
  /**
   * Must read `source` before its first `await` and never write to it. The
   * first pass is handed the live composite without a defensive copy, and
   * that canvas is redrawn as soon as the pipeline yields.
   */
  run(source: HTMLCanvasElement, values: ParamValues, pass: PassContext): Promise<CodecPass>;
}

const codecs: Codec[] = [];

export function registerCodec(c: Codec): void {
  if (codecs.some((x) => x.id === c.id)) throw new Error(`duplicate codec id: ${c.id}`);
  codecs.push(c);
  registryChanged();
}

/** Take a codec out again (a plugin switched off or removed). */
export function unregisterCodec(id: string): void {
  const i = codecs.findIndex((c) => c.id === id);
  if (i < 0) return;
  codecs.splice(i, 1);
  registryChanged();
}

export function canWasm(id: string): boolean { return !!getCodec(id)?.runPixels; }

export function allCodecs(): readonly Codec[] {
  return codecs;
}

export function getCodec(id: string): Codec | null {
  return codecs.find((c) => c.id === id) ?? null;
}

/**
 * Decode a data URL into the bytes it stands for.
 *
 * Every codec encodes through `toDataURL` rather than `toBlob`, because the
 * callback-based APIs are throttled to roughly one call per second in some
 * embedders while the synchronous encoder does the same work in a couple of
 * milliseconds. See the note in the README.
 */
export function dataUrlToBlob(url: string): Blob {
  const comma = url.indexOf(',');
  if (comma < 0) throw new Error('malformed data URL from the canvas encoder');
  const mime = /:(.*?);/.exec(url.slice(0, comma))?.[1] ?? 'application/octet-stream';
  const binary = atob(url.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/**
 * Encode, and refuse to lie about the format.
 *
 * A canvas asked for a type it cannot encode quietly hands back a PNG, which
 * would show up as a codec that mysteriously never damages anything. Checking
 * the returned MIME is the only way to tell.
 */
export function encodeAs(canvas: HTMLCanvasElement, mime: string, quality: number): Blob | null {
  const url = canvas.toDataURL(mime, quality);
  if (!url.startsWith(`data:${mime}`)) return null;
  return dataUrlToBlob(url);
}

/** Whether this browser can really encode a format, tested once. */
const supportCache = new Map<string, boolean>();

export function canEncode(mime: string): boolean {
  const cached = supportCache.get(mime);
  if (cached !== undefined) return cached;
  const probe = document.createElement('canvas');
  probe.width = 4;
  probe.height = 4;
  const ok = probe.toDataURL(mime, 0.5).startsWith(`data:${mime}`);
  supportCache.set(mime, ok);
  return ok;
}
