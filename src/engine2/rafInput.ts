/**
 * Leap 8: Low-latency `MessagePort` input channel + `getPredictedEvents()`
 * brush lookahead + worker `requestAnimationFrame` swapchain presenter.
 *
 * Submitting to a transferred `OffscreenCanvas` swapchain strictly inside the
 * worker's own `requestAnimationFrame` callback aligns with Chromium's Viz
 * compositor BeginFrame cycle so frames never blank or drop.
 */

export interface DirectPointerPacket {
  type: 'down' | 'move' | 'up';
  /** Coalesced real samples `[x, y, pressure, ...]` in document space. */
  samples: Float32Array;
  /** Predicted lookahead samples `[x, y, pressure, ...]` (drawn transiently, replaced on next real event). */
  predicted: Float32Array;
  timestamp: number;
}

/** Extract coalesced + predicted samples from a DOM PointerEvent into compact Float32Arrays. */
export function packPointerEvent(
  ev: PointerEvent,
  toDoc: (clientX: number, clientY: number) => { x: number; y: number },
): DirectPointerPacket {
  const type: 'down' | 'move' | 'up' =
    ev.type === 'pointerdown' ? 'down' : ev.type === 'pointerup' ? 'up' : 'move';

  const coalesced = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [ev];
  const srcList = coalesced.length > 0 ? coalesced : [ev];
  const samples = new Float32Array(srcList.length * 3);
  for (let i = 0; i < srcList.length; i++) {
    const e = srcList[i]!;
    const p = toDoc(e.clientX, e.clientY);
    samples[i * 3] = p.x;
    samples[i * 3 + 1] = p.y;
    samples[i * 3 + 2] = e.pointerType === 'mouse' ? 1 : e.pressure || 0.5;
  }

  const predList = type === 'move' && typeof ev.getPredictedEvents === 'function' ? ev.getPredictedEvents() : [];
  const predicted = new Float32Array(predList.length * 3);
  for (let i = 0; i < predList.length; i++) {
    const e = predList[i]!;
    const p = toDoc(e.clientX, e.clientY);
    predicted[i * 3] = p.x;
    predicted[i * 3 + 1] = p.y;
    predicted[i * 3 + 2] = e.pointerType === 'mouse' ? 1 : e.pressure || 0.5;
  }

  return { type, samples, predicted, timestamp: ev.timeStamp };
}

/** Main-thread sender pushing raw pointer packets straight to the engine worker via MessagePort. */
export class DirectInputSender {
  private readonly channel = new MessageChannel();

  /** Transfer `remotePort` once to the engine worker during init. */
  get remotePort(): MessagePort {
    return this.channel.port2;
  }

  send(packet: DirectPointerPacket): void {
    const transfer: Transferable[] = [packet.samples.buffer as ArrayBuffer];
    if (packet.predicted.byteLength > 0) transfer.push(packet.predicted.buffer as ArrayBuffer);
    this.channel.port1.postMessage(packet, transfer);
  }

  close(): void {
    this.channel.port1.close();
  }
}

/**
 * Worker-side `requestAnimationFrame` swapchain scheduler.
 *
 * Ensures WebGPU `getCurrentTexture()` + `queue.submit()` on a transferred
 * `OffscreenCanvas` always execute inside the worker's `requestAnimationFrame`
 * callback, avoiding Chromium's non-rAF swapchain blanking while maintaining
 * 1-frame presentation latency at 60–240 Hz.
 */
export class WorkerRafScheduler {
  private rafId = 0;
  private dirty = false;

  constructor(private readonly onFrame: () => void) {}

  requestFrame(): void {
    this.dirty = true;
    if (this.rafId !== 0) return;
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = 0;
        if (!this.dirty) return;
        this.dirty = false;
        this.onFrame();
      });
    } else {
      this.dirty = false;
      this.onFrame();
    }
  }

  cancel(): void {
    if (this.rafId !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.dirty = false;
  }
}
