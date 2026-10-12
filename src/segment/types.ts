/**
 * The vocabulary shared between the main thread and the segmenter worker.
 *
 * Nothing here knows about the editor: a prompt goes in, masks come out. That
 * separation is what lets the backend be swapped, or the model changed, without
 * the tool noticing and without this file reaching into the UI.
 */

/** Where the model is in its lifecycle, in the order the panel shows it. */
export type SegmentStatus = 'idle' | 'loading' | 'encoding' | 'ready' | 'error';

/** A point prompt. Label 1 keeps what sits under it, label 0 rejects it. */
export interface SegmentPoint {
  x: number;
  y: number;
  label: 0 | 1;
}

export interface SegmentPrompt {
  /** Document-space points. */
  points: SegmentPoint[];
  /**
   * Document-space box, `[x1, y1, x2, y2]`.
   *
   * There is no box prompt in this model, so the worker reads this as the shape
   * someone drew and asks about its middle; `restrict` is what makes the box
   * mean anything to the answer.
   */
  box: [number, number, number, number] | null;
  /**
   * Keep only what falls inside this document-space mask.
   *
   * This is what carries a drawn shape through to the model, because a box
   * prompt is not available: the shape's middle is the point the model is asked
   * about, and this is where it is allowed to answer. A lasso and a rectangle
   * are therefore the same two things — a point and a boundary — which is why
   * neither needs its own path through the decoder.
   */
  restrict: HTMLCanvasElement | null;
}

/** One of the masks SAM offers for a prompt. */
export interface SegmentMask {
  /** Alpha coverage at model resolution, opaque where the object is. */
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
}

export interface SegmentResult {
  /**
   * All of SAM's candidates, best first is *not* guaranteed: the order is the
   * model's own, and it is the same three roles every time — subpart, part,
   * whole. `best` is only a starting point.
   *
   * The canvases are pooled and rewritten by the next decode, so this result is
   * valid only until another one is asked for.
   */
  masks: SegmentMask[];
  scores: number[];
  /** Index of the highest-scoring candidate. */
  best: number;
  /**
   * Counts up once per decode.
   *
   * The pool means a mask canvas is the *same object* after being rewritten, so
   * anything caching what it drew has to key off this rather than the canvas,
   * or it will keep showing the previous hover's highlight.
   */
  revision: number;
}

// --------------------------------------------------------------- worker wire

export interface EncodeRequest {
  id: number;
  type: 'encode';
  width: number;
  height: number;
  /** RGBA, at most 1024 on the long side. Transferred, not copied. */
  pixels: ArrayBuffer;
}

export interface DecodeRequest {
  id: number;
  type: 'decode';
  /** Document pixels to the pixels we actually sent. */
  scale: number;
  points: SegmentPoint[];
  box: [number, number, number, number] | null;
}

export type WorkerRequest =
  | { id: number; type: 'load' }
  | EncodeRequest
  | DecodeRequest;

export type WorkerResponse =
  | { id: number; type: 'loaded'; device: string; dtype: string }
  | { id: number; type: 'encoded' }
  | { id: number; type: 'masks'; width: number; height: number; scores: number[]; data: ArrayBuffer[] }
  | { id: number; type: 'error'; message: string }
  | { type: 'progress'; loaded: number; total: number; file: string };
