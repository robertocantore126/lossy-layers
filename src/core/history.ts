import { documentCanvases, registerMemorySource } from './memory';
import type { DocAnnotation, DocState, Layer } from './types';
import type { GlobalLight } from '../effects/style';
import type { Store } from './store';

interface Snapshot {
  annotations: DocAnnotation[];
  width: number;
  height: number;
  matte: string;
  activeId: number | null;
  layers: Layer[];
  /** The selection mask, shared by reference under the same rule as layers. */
  selection: HTMLCanvasElement | null;
  globalLight: GlobalLight | undefined;
  /** Which document state this is, see `History.version`. */
  version: number;
}

const LIMIT = 30;

/**
 * Undo by snapshotting the layer array with pixels shared by reference.
 *
 * A snapshot therefore costs an array, not a stack of canvases. The
 * arrangement only holds because `Store.detach` gives a layer fresh pixels
 * before anything writes to it, so a snapshot taken earlier keeps pointing at
 * the pixels it captured. Call `push` *before* mutating, always.
 *
 * The selection rides along under exactly the same rule — `Selection` writes
 * through a fresh canvas for its part — which is what makes an accidental
 * clobbering of a carefully drawn selection undoable rather than a reason to
 * start over.
 */
export class History {
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private listeners = new Set<() => void>();
  private current = 0;
  private nextVersion = 1;

  constructor(private store: Store) {
    registerMemorySource(() => ({ current: documentCanvases(store.doc, store.selection.mask),
      history: new Set([...this.undoStack, ...this.redoStack].flatMap(s => [...documentCanvases(s, s.selection)])) }));
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /**
   * Names the document state: every edit makes a new one, and undo or redo
   * returns to the one that was there. So a save records this, and the
   * document is unsaved exactly when it differs, including after undoing back
   * past the save or redoing forward to it.
   */
  get version(): number {
    return this.current;
  }

  /** Latest pre-edit layer state for History Brush. Returned canvases are shared and must never be modified. */
  previousLayer(id: number): Readonly<Layer> | null {
    const snapshot = this.undoStack[this.undoStack.length - 1];
    const layer = snapshot?.layers.find(candidate => candidate.id === id);
    return layer ? { ...layer } : null;
  }

  private capture(): Snapshot {
    const d = this.store.doc;
    return {
      annotations: (d.annotations ?? []).map(a => ({ ...a })),
      width: d.width,
      height: d.height,
      matte: d.matte,
      activeId: d.activeId,
      layers: d.layers.map((l) => ({ ...l })),
      selection: this.store.selection.mask,
      globalLight: d.globalLight,
      version: this.current,
    };
  }

  push(): void {
    this.undoStack.push(this.capture());
    if (this.undoStack.length > LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
    this.current = this.nextVersion++;
    this.emit();
  }

  private apply(s: Snapshot): void {
    const doc: DocState = {
      annotations: s.annotations.map(a => ({ ...a })),
      width: s.width,
      height: s.height,
      matte: s.matte,
      activeId: s.activeId,
      layers: s.layers.map((l) => ({ ...l })),
      ...(s.globalLight ? { globalLight: s.globalLight } : {}),
    };
    this.store.doc = doc;
    this.store.selection.restore(s.selection);
    this.current = s.version;
    this.store.emit();
  }

  undo(): void {
    const s = this.undoStack.pop();
    if (!s) return;
    this.redoStack.push(this.capture());
    this.apply(s);
    this.emit();
  }

  redo(): void {
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(this.capture());
    this.apply(s);
    this.emit();
  }

  /** Forget every step: a new or loaded document starts a new state. */
  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.current = this.nextVersion++;
    this.emit();
  }
}
