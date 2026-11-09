import { renderWarp, type WarpParams, type WarpSource } from './warp';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

interface Job { id: number; params: WarpParams; src?: WarpSource; key?: number }

/** The source of the preview in progress, so a drag sends its pixels only once. */
let kept: { key: number; src: WarpSource } | null = null;

globalThis.onmessage = (event: MessageEvent<Job>) => {
  const job = event.data;
  try {
    if (job.src && job.key !== undefined) kept = { key: job.key, src: job.src };
    const src = job.src ?? (kept && kept.key === job.key ? kept.src : null);
    if (!src) throw new Error('Warp source is not in this worker');
    const image = renderWarp(src, job.params);
    postMessage({ id: job.id, pixels: image.data, width: image.width, height: image.height }, [image.data.buffer]);
  } catch (error) { postMessage({ id: job.id, error: String(error) }); }
};
