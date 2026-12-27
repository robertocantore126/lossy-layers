import { intersect, rect, type Rect } from '../core/rect';

export type CellState = 'current' | 'dirty' | 'waiting';

export const SCREEN_CELL = 256;

/**
 * 256 px screen-space cell grid for Part 3 (`tileReadiness`).
 *
 * Each cell tracks whether `shown.texture` holds an up-to-date picture
 * (`current`), needs redrawing (`dirty`), or is keeping its previous picture
 * while missing tiles load (`waiting`).
 */
export class ScreenCellGrid {
  width = 0;
  height = 0;
  cols = 0;
  rows = 0;
  private states: CellState[] = [];
  private pictured: Uint8Array = new Uint8Array(0);

  reset(width: number, height: number, hasPicture: boolean): void {
    this.width = width;
    this.height = height;
    this.cols = Math.max(1, Math.ceil(width / SCREEN_CELL));
    this.rows = Math.max(1, Math.ceil(height / SCREEN_CELL));
    const n = this.cols * this.rows;
    this.states = new Array<CellState>(n).fill('dirty');
    this.pictured = new Uint8Array(n);
    if (hasPicture) this.pictured.fill(1);
  }

  /** The whole view was drawn some other way: every cell holds its picture. */
  settle(width: number, height: number): void {
    if (this.width !== width || this.height !== height) this.reset(width, height, true);
    this.states.fill('current');
    this.pictured.fill(1);
  }

  markDirty(area: Rect | 'all'): void {
    if (area === 'all') {
      this.states.fill('dirty');
      return;
    }
    const c0 = Math.max(0, Math.floor(area.x / SCREEN_CELL));
    const r0 = Math.max(0, Math.floor(area.y / SCREEN_CELL));
    const c1 = Math.min(this.cols, Math.ceil((area.x + area.w) / SCREEN_CELL));
    const r1 = Math.min(this.rows, Math.ceil((area.y + area.h) / SCREEN_CELL));
    for (let r = r0; r < r1; r++) {
      for (let c = c0; c < c1; c++) {
        this.states[r * this.cols + c] = 'dirty';
      }
    }
  }

  /** Re-dirty all waiting cells so they are retried once new tiles arrive. */
  retryWaiting(): void {
    for (let i = 0; i < this.states.length; i++) {
      if (this.states[i] === 'waiting') this.states[i] = 'dirty';
    }
  }

  stateAt(c: number, r: number): CellState {
    return this.states[r * this.cols + c] ?? 'dirty';
  }

  hasPictureAt(c: number, r: number): boolean {
    return (this.pictured[r * this.cols + c] ?? 0) === 1;
  }

  markWaiting(c: number, r: number): void {
    const i = r * this.cols + c;
    if (i >= 0 && i < this.states.length) this.states[i] = 'waiting';
  }

  markCurrent(c: number, r: number): void {
    const i = r * this.cols + c;
    if (i >= 0 && i < this.states.length) {
      this.states[i] = 'current';
      this.pictured[i] = 1;
    }
  }

  cellRect(c: number, r: number): Rect {
    const x = c * SCREEN_CELL;
    const y = r * SCREEN_CELL;
    return rect(x, y, Math.min(SCREEN_CELL, this.width - x), Math.min(SCREEN_CELL, this.height - y));
  }

  waitingCount(): number {
    let n = 0;
    for (let i = 0; i < this.states.length; i++) if (this.states[i] === 'waiting') n++;
    return n;
  }

  /**
   * Collect pixel rects of dirty cells that are ready to draw, clipped to `clip`.
   * Adjacent ready cells in a row are merged into horizontal runs to minimize passes.
   */
  readyRuns(isReady: (c: number, r: number) => boolean, clip?: Rect | null): Rect[] {
    const runs: Rect[] = [];
    for (let r = 0; r < this.rows; r++) {
      let runStart = -1;
      for (let c = 0; c <= this.cols; c++) {
        const ok = c < this.cols && this.states[r * this.cols + c] === 'dirty' && isReady(c, r);
        if (ok) {
          if (runStart < 0) runStart = c;
        } else if (runStart >= 0) {
          const x = runStart * SCREEN_CELL;
          const y = r * SCREEN_CELL;
          const w = Math.min(this.width, c * SCREEN_CELL) - x;
          const h = Math.min(SCREEN_CELL, this.height - y);
          const box = clip ? intersect(rect(x, y, w, h), clip) : rect(x, y, w, h);
          if (box && box.w > 0 && box.h > 0) runs.push(box);
          runStart = -1;
        }
      }
    }
    return runs;
  }
}
