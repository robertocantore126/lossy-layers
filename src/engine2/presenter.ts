import { flag } from '../core/flags';
import type { Rect } from '../core/rect';
import type { Engine2Client } from './client';
import type { Engine2WorkerReply } from './engine2.worker';
import type { EngineTransformBox } from '../gpu/transformOverlay';

export interface Engine2PresentTarget {
  showEngineFrame(bitmap: ImageBitmap | null, view: { rect: Rect; scale: number } | null, size?: { w: number; h: number }): void;
  acquireDirectEngineCanvas?(): OffscreenCanvas | null;
}

/**
 * Presentation bridge for Engine 2 (Stage 2.6).
 *
 * Presents frames as `ImageBitmap`s by default (matching the reliable zero-copy
 * `ImageBitmapRenderingContext.transferFromImageBitmap` path). Direct
 * `OffscreenCanvas` transfer is strictly opt-in behind `flag('engine2DirectCanvas')`.
 */
export class Engine2Presenter {
  private initialized = false;
  private inFlight = false;

  constructor(
    private readonly client: Engine2Client,
    private readonly target: Engine2PresentTarget,
  ) {}

  async ensureStarted(): Promise<void> {
    if (this.initialized) return;
    const direct = flag('engine2DirectCanvas') ? this.target.acquireDirectEngineCanvas?.() ?? undefined : undefined;
    await this.client.initialize(direct);
    this.initialized = true;
  }

  async present(
    view: { rect: Rect; scale: number },
    transformBox: EngineTransformBox | null = null,
  ): Promise<Engine2WorkerReply | null> {
    if (this.inFlight) return null;
    this.inFlight = true;
    try {
      await this.ensureStarted();
      const reply = await this.client.render(
        { x: view.rect.x, y: view.rect.y, w: view.rect.w, h: view.rect.h, scale: view.scale },
        transformBox,
      );
      if (!reply.ok) return reply;
      if (reply.bitmap) {
        this.target.showEngineFrame(reply.bitmap, view);
      } else if (reply.direct && reply.width && reply.height) {
        this.target.showEngineFrame(null, view, { w: reply.width, h: reply.height });
      }
      return reply;
    } finally {
      this.inFlight = false;
    }
  }
}
