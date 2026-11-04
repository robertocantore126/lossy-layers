/**
 * The JPEG for one trace thumbnail, off the main thread.
 *
 * `convertToBlob` is async and does the encoding off this thread too, so the
 * page only pays for the draw and the transfer. The reply is a data URL
 * because that is what the trace stores.
 *
 * It also reports what making the picture cost (`encodeMs`) and how it was
 * made (`method`), because `convertToBlob` is throttled on some embedders, and
 * a throttled call looks exactly like a slow frame in a trace. A `blob` reply
 * that takes hundreds of milliseconds is the measurement; `fallback` means the
 * encode failed outright.
 */

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

addEventListener('message', (ev: MessageEvent<{ id: number; bitmap: ImageBitmap }>) => {
  const { id, bitmap } = ev.data;
  void encode(id, bitmap);
});

async function encode(id: number, bitmap: ImageBitmap): Promise<void> {
  const started = performance.now();
  let image = '', method = 'blob';
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const g = canvas.getContext('2d');
    if (!g) throw new Error('2D context unavailable in the trace encoder');
    g.drawImage(bitmap, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    image = await dataUrl(blob);
  } catch {
    // No picture for this sample: the event still says what the screen held.
    image = '';
    method = 'failed';
  } finally {
    bitmap.close();
  }
  postMessage({ id, image, encodeMs: performance.now() - started, method });
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}