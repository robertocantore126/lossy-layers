const MIB = 1024 * 1024;
const INITIAL_GPU_BYTES = 256 * MIB;
const MIN_GPU_BYTES = 128 * MIB;
const MAX_GPU_BYTES = 2048 * MIB;
const GROWTH_STEP_BYTES = 64 * MIB;
const FRAMES_BEFORE_GROW = 30;
const REVIVE_BACKOFF_MS = 1500;

/**
 * Adaptive GPU memory budget and device-loss recovery controller (Stage 2.3).
 *
 * Because browsers do not report free VRAM, Engine 2 starts at a safe budget
 * (256 MiB), grows gradually when allocations succeed cleanly, steps back by
 * 25% (and caps the ceiling) if an allocation fails with out-of-memory, and
 * rate-limits WebGPU device recovery after `device.lost`.
 */
export class Engine2GpuBudget {
  private budgetBytes = INITIAL_GPU_BYTES;
  private ceilingBytes = MAX_GPU_BYTES;
  private cleanFrames = 0;
  private oomCount = 0;
  private lostCount = 0;
  private nextReviveAt = 0;

  get bytes(): number {
    return this.budgetBytes;
  }

  get ceiling(): number {
    return this.ceilingBytes;
  }

  get stats(): { budgetBytes: number; ceilingBytes: number; oomCount: number; lostCount: number } {
    return {
      budgetBytes: this.budgetBytes,
      ceilingBytes: this.ceilingBytes,
      oomCount: this.oomCount,
      lostCount: this.lostCount,
    };
  }

  /** Called after a frame succeeds with zero OOM/validation errors; grows budget slowly if under pressure. */
  noteFrameSucceeded(currentlyUsedBytes: number): boolean {
    this.cleanFrames++;
    if (this.cleanFrames < FRAMES_BEFORE_GROW) return false;
    this.cleanFrames = 0;
    if (currentlyUsedBytes >= this.budgetBytes * 0.8 && this.budgetBytes < this.ceilingBytes) {
      this.budgetBytes = Math.min(this.ceilingBytes, this.budgetBytes + GROWTH_STEP_BYTES);
      return true;
    }
    return false;
  }

  /** Called when WebGPU reports an `out-of-memory` error scope or allocation failure. */
  noteAllocationFailed(): number {
    this.oomCount++;
    this.cleanFrames = 0;
    this.budgetBytes = Math.max(MIN_GPU_BYTES, Math.floor(this.budgetBytes * 0.75));
    this.ceilingBytes = Math.max(MIN_GPU_BYTES, Math.min(this.ceilingBytes, this.budgetBytes));
    return this.budgetBytes;
  }

  /** Called when `device.lost` fires; enforces a cooldown before requesting a new adapter/device. */
  noteDeviceLost(): void {
    this.lostCount++;
    this.cleanFrames = 0;
    this.nextReviveAt = performance.now() + REVIVE_BACKOFF_MS;
  }

  canReviveNow(): boolean {
    return performance.now() >= this.nextReviveAt;
  }
}
