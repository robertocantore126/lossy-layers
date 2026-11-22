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
  /** What the client calls this picture; decodes name the picture they ask about. */
  key: string;
  width: number;
  height: number;
  /** RGBA, at most 1024 on the long side. Transferred, not copied. */
  pixels: ArrayBuffer;
}

export interface DecodeRequest {
  id: number;
  type: 'decode';
  /** The `EncodeRequest.key` of the picture asked about. */
  key: string;
  /** Document pixels to the pixels we actually sent. */
  scale: number;
  points: SegmentPoint[];
  box: [number, number, number, number] | null;
}

/**
 * The two models on offer.
 *
 * SlimSAM-77 is SAM pruned to a twentieth of its size: quick to fetch and to
 * run, but it often has no candidate for a whole object, only its parts (a
 * face rather than the photo it is on). SAM ViT-B is the full base model, nine
 * times the download and far better at whole objects. SAM 2.1 (Hiera
 * base-plus) is Meta's successor: tighter at small parts and at edges, and it
 * takes a box as a box, where SAM 1 in this export has to be asked with points.
 */
export type SegmentModel = 'cphoto' | 'fast' | 'accurate' | 'precise';

export const SEGMENT_MODELS: Record<SegmentModel, { id: string; label: string; size: string }> = {
  cphoto: { id: 'efficientsam-vitt', label: 'cphoto', size: '40 MB' },
  fast: { id: 'Xenova/slimsam-77-uniform', label: 'Fast', size: '20 MB' },
  accurate: { id: 'Xenova/sam-vit-base', label: 'Accurate', size: '180 MB' },
  precise: { id: 'onnx-community/sam2.1-hiera-base-plus-ONNX', label: 'SAM 2.1', size: '164 MB' },
};

/**
 * Depth: how near each pixel is, from Depth Anything V2 small.
 *
 * Neither PhotoCraft nor Photoshop has a depth stage; this is Lossy Layers'
 * own. It exists because a saliency or instance model answers "what is this"
 * and cannot answer "what is in front": on a statue held against a man's
 * chest every model returned the two together, and depth is the one signal
 * here that separates them, because the statue is nearer than the shirt
 * behind it. The answer is normalised to the picture it was asked about, so a
 * value compares with other values from the same request and with nothing
 * else.
 */
export const DEPTH_MODEL = { id: 'onnx-community/depth-anything-v2-small', size: '50 MB' };

export interface DepthRequest {
  id: number;
  type: 'depth';
  width: number;
  height: number;
  /** RGBA, transferred. */
  pixels: ArrayBuffer;
}

/**
 * What stands out in a picture: RMBG-1.4, a background-removal model, run on
 * the pixels sent (a crop around a box, or the whole document for Select
 * Subject). PhotoCraft does the same with BiRefNet: a saliency model finds a
 * whole object where SAM, asked about a box, tends to find one of its parts.
 */
export interface SalientRequest {
  id: number;
  type: 'salient';
  /** Explicit backend model for compatibility probes; absent keeps the normal fallback ladder. */
  model?: 'birefnet' | 'rmbg';
  width: number;
  height: number;
  /** RGBA, transferred. */
  pixels: ArrayBuffer;
}

/**
 * A mask corrected against the picture by CascadePSP: the region's pixels and
 * a rough mask of something in it, both at the region's size.
 */
export interface RefineRequest {
  id: number;
  type: 'refine';
  width: number;
  height: number;
  /** RGBA, transferred. */
  pixels: ArrayBuffer;
  /** Coverage, one byte per pixel, transferred. */
  mask: ArrayBuffer;
  /** Skip the local step when the region fits one tile (CascadePSP's `fast`). */
  fast?: boolean;
}

export type WorkerRequest =
  /**
   * `warm` runs the model once on a blank picture after loading it, so WebGPU
   * compiles its shaders before the first real request rather than during it.
   */
  | { id: number; type: 'load'; model: string; warm?: boolean }
  /** `subject` is whichever subject model this backend runs best (see `loadSalient`). */
  | { id: number; type: 'loadAux'; model: 'birefnet'|'rmbg'|'subject'|'depth'|'cascadepsp'; warm?: boolean }
  | EncodeRequest
  | DecodeRequest
  | SalientRequest
  | DepthRequest
  | RefineRequest
  /** Sent once, first: the desktop app's tensor endpoint, when it takes the models. */
  | { id: number; type: 'config'; native: NativeEndpoint | null }
  /** The answer to a worker's `native` message. */
  | { id: number; type: 'nativeResult'; nid: number; ok: boolean; value?: unknown; error?: string };

/**
 * What a worker asks the desktop app for through the main thread (a worker
 * cannot reach Tauri itself): the rare, small calls. Tensors and model files
 * go straight to the endpoint. See src-tauri/src/ort_service.rs.
 */
export type NativeOp =
  | { op: 'fetch'; dir: string; name: string; url: string }
  | { op: 'load'; dir: string; key: string; main: string; fuse: boolean };

/** The desktop app's loopback endpoint for tensors, and the token it wants. */
export interface NativeEndpoint {
  url: string;
  token: string;
}

export type WorkerResponse =
  | { id: number; type: 'loaded'; device: string; dtype: string }
  | { id: number; type: 'encoded' }
  /** Coverage, one byte per pixel of the request. */
  | { id: number; type: 'salient'; width: number; height: number; data: ArrayBuffer }
  /** Nearness, one byte per pixel of the request: 255 is nearest in the picture sent. */
  | { id: number; type: 'depth'; width: number; height: number; data: ArrayBuffer }
  /** Coverage, one byte per pixel of the request. */
  | { id: number; type: 'refined'; width: number; height: number; data: ArrayBuffer }
  | {
    id: number;
    type: 'masks';
    width: number;
    height: number;
    scores: number[];
    data: ArrayBuffer[];
    /** The candidate the worker judged best, when it had more to go on than the scores (a box). */
    best?: number;
  }
  | { id: number; type: 'error'; message: string }
  | { type: 'progress'; loaded: number; total: number; file: string }
  | { type: 'native'; nid: number; op: NativeOp };
