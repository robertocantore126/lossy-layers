/**
 * Slab-allocated miniature cache (`m4` 1/4 and `m16` 1/16) in ordinary JS
 * ArrayBuffers (outside WASM linear memory so it never competes with the 4 GB
 * wasm32 cap).
 *
 * `m4` entries have their own LRU budget (dropped oldest-first); `m16` stays
 * alive as long as the tile lives.
 */

const SLAB_BYTES = 1024 * 1024; // 1 MB slabs

class SlabPool {
  private current: ArrayBuffer | null = null;
  private offset = 0;

  alloc(bytes: number): Uint8Array<ArrayBuffer> {
    const aligned = (bytes + 3) & ~3;
    if (aligned > SLAB_BYTES) return new Uint8Array(new ArrayBuffer(bytes));
    if (!this.current || this.offset + aligned > SLAB_BYTES) {
      this.current = new ArrayBuffer(SLAB_BYTES);
      this.offset = 0;
    }
    const view = new Uint8Array(this.current, this.offset, bytes);
    this.offset += aligned;
    return view;
  }

  clear(): void {
    this.current = null;
    this.offset = 0;
  }
}

export interface MiniEntry {
  w: number;
  h: number;
  m4?: Uint8Array<ArrayBuffer>;
  m16: Uint8Array<ArrayBuffer>;
  /** Store handles that name this entry: its buffers count until the last one goes. */
  refs: number;
  used: number;
}

export class TileMinis {
  /** Several handles can name one entry: a retained handle shares its buffers. */
  private entries = new Map<number, MiniEntry>();
  private m4Pool = new SlabPool();
  private m16Pool = new SlabPool();
  private m4Bytes = 0;
  private m16Bytes = 0;
  private clock = 0;
  m4BudgetBytes: number;

  constructor(m4BudgetMb = 128) {
    this.m4BudgetBytes = Math.max(8, m4BudgetMb) * 1024 * 1024;
  }

  get bytes(): number {
    return this.m4Bytes + this.m16Bytes;
  }

  get m4TotalBytes(): number {
    return this.m4Bytes;
  }

  get count(): number {
    return this.entries.size;
  }

  put(storeId: number, w: number, h: number, m4Src: Uint8Array, m16Src: Uint8Array): MiniEntry {
    this.delete(storeId);
    const m4 = this.m4Pool.alloc(m4Src.byteLength);
    m4.set(m4Src);
    const m16 = this.m16Pool.alloc(m16Src.byteLength);
    m16.set(m16Src);
    const entry: MiniEntry = { w, h, m4, m16, refs: 1, used: ++this.clock };
    this.entries.set(storeId, entry);
    this.m4Bytes += m4.byteLength;
    this.m16Bytes += m16.byteLength;
    this.trimM4();
    return entry;
  }

  /** Share the same mini entry when a handle is retained under a new id. */
  alias(fromId: number, toId: number): void {
    const entry = this.entries.get(fromId);
    if (!entry || this.entries.get(toId) === entry) return;
    this.delete(toId);
    entry.refs++;
    this.entries.set(toId, entry);
  }

  get(storeId: number): MiniEntry | undefined {
    const e = this.entries.get(storeId);
    if (e) e.used = ++this.clock;
    return e;
  }

  /** Drop a handle when the store evicts it; the buffers go with the last one. */
  delete(storeId: number): void {
    const e = this.entries.get(storeId);
    if (!e) return;
    this.entries.delete(storeId);
    if (--e.refs > 0) return;
    if (e.m4) this.m4Bytes -= e.m4.byteLength;
    this.m16Bytes -= e.m16.byteLength;
  }

  /**
   * Drop oldest `m4` buffers once above budget; keep `m16` alive. It goes a
   * tenth below, or every later put would sort all the entries for one tile.
   */
  trimM4(targetBytes = this.m4BudgetBytes): number {
    if (this.m4Bytes <= targetBytes) return 0;
    const goal = targetBytes * 0.9;
    const victims = [...new Set(this.entries.values())].filter((e) => e.m4).sort((a, b) => a.used - b.used);
    let freed = 0;
    for (const e of victims) {
      if (this.m4Bytes <= goal) break;
      if (e.m4) {
        const n = e.m4.byteLength;
        e.m4 = undefined;
        this.m4Bytes -= n;
        freed += n;
      }
    }
    return freed;
  }

  clear(): void {
    this.entries.clear();
    this.m4Pool.clear();
    this.m16Pool.clear();
    this.m4Bytes = 0;
    this.m16Bytes = 0;
  }
}
