import type { Affine } from './transform';
import type { Rect } from './rect';
import type { Layer } from './types';

export interface DragStartPlacement {
  layer: Layer;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
}

/**
 * Matrix-only multi-layer drag session (Part 8.5 `layerDrag`).
 *
 * While dragging, ONLY `matrix` changes — layer records are untouched,
 * `store.emit()` and `transformTool.sync()` are skipped, and on release one
 * history push + one loop writes every placement cleanly.
 */
export interface LayerDragSession {
  readonly serial: number;
  readonly ids: ReadonlySet<number>;
  readonly idList: readonly number[];
  readonly starts: readonly DragStartPlacement[];
  readonly startBox: Rect | null;
  matrix: Affine;
  dx: number;
  dy: number;
  /** Optional live opacity override (0..1) for O(1) SectionCache opacity scrubbing. */
  opacity?: number;
  dirty: boolean;
}

let nextSerial = 1;
let activeSession: LayerDragSession | null = null;

export function currentDragSession(): LayerDragSession | null {
  return activeSession;
}

export function startLayerDrag(layers: readonly Layer[], startBox: Rect | null = null, opacity?: number): LayerDragSession {
  const idList: number[] = [];
  const ids = new Set<number>();
  const starts: DragStartPlacement[] = [];
  for (const layer of layers) {
    if (ids.has(layer.id)) continue;
    ids.add(layer.id);
    idList.push(layer.id);
    starts.push({
      layer,
      x: layer.x,
      y: layer.y,
      scaleX: layer.scaleX ?? 1,
      scaleY: layer.scaleY ?? 1,
      rotation: layer.rotation ?? 0,
    });
  }
  activeSession = {
    serial: nextSerial++,
    ids,
    idList,
    starts,
    startBox,
    matrix: [1, 0, 0, 1, 0, 0],
    dx: 0,
    dy: 0,
    ...(opacity !== undefined ? { opacity } : {}),
    dirty: false,
  };
  return activeSession;
}

/** Update Move translation: round the shift ONCE so the moved set stays rigid. */
export function updateLayerDragShift(session: LayerDragSession, dx: number, dy: number): void {
  const rx = Math.round(dx);
  const ry = Math.round(dy);
  if (rx === session.dx && ry === session.dy) return;
  session.dx = rx;
  session.dy = ry;
  session.matrix = [1, 0, 0, 1, rx, ry];
  session.dirty = rx !== 0 || ry !== 0;
}

/** Update arbitrary 2D affine matrix (Free Transform scale/rotate/translate). */
export function updateLayerDragMatrix(session: LayerDragSession, matrix: Affine): void {
  session.matrix = matrix;
  session.dx = matrix[4];
  session.dy = matrix[5];
  session.dirty = true;
}

/** Update live opacity override for O(1) opacity slider scrubbing. */
export function updateLayerDragOpacity(session: LayerDragSession, opacity: number): void {
  session.opacity = opacity;
  session.dirty = true;
}

/** Commit all placements in one loop and clear the active session. */
export function commitLayerDrag(session: LayerDragSession): readonly number[] {
  if (activeSession === session) activeSession = null;
  if (!session.dirty) return [];
  const { dx, dy } = session;
  for (const s of session.starts) {
    s.layer.x = s.x + dx;
    s.layer.y = s.y + dy;
  }
  return session.idList;
}

/** Cancel the session: nothing was written to layer records, so nothing to restore. */
export function cancelLayerDrag(session: LayerDragSession | null): void {
  if (session && activeSession === session) activeSession = null;
}

/** Read a layer's live placement during an active drag (for Properties fields, etc.). */
export function liveLayerPosition(layer: Layer): { x: number; y: number } {
  if (activeSession && activeSession.ids.has(layer.id)) {
    const entry = activeSession.starts.find(s => s.layer === layer);
    if (entry) return { x: entry.x + activeSession.dx, y: entry.y + activeSession.dy };
  }
  return { x: layer.x, y: layer.y };
}
