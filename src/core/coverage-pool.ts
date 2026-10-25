/**
 * One recycled buffer for stroke coverage snapshots. A snapshot is transferred
 * to the store worker, which sends the buffer back with its reply; the next
 * stroke reuses it instead of allocating megabytes at pointer-up. A buffer that
 * is still away (two commits in flight) just means a fresh one.
 */
let spare: ArrayBuffer | null = null;

export function takeCoverageBuffer(bytes: number): ArrayBuffer {
  const buffer = spare;
  if (buffer && buffer.byteLength >= bytes) {
    spare = null;
    return buffer;
  }
  // Round up so a slightly larger next stroke still fits.
  return new ArrayBuffer(Math.max(bytes, Math.ceil(bytes * 1.25 / 65536) * 65536));
}

export function returnCoverageBuffer(buffer: ArrayBuffer): void {
  if (buffer.byteLength && (!spare || buffer.byteLength > spare.byteLength)) spare = buffer;
}
