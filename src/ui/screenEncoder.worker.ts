/**
 * The JPEG for one trace thumbnail, off the main thread.
 *
 * `convertToBlob` is async and does the encoding off this thread too, so the
 * page only pays for the draw and the transfer. The reply is a data URL
 * because that is what the trace stores.
 */

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

addEventListener('message', (ev: MessageEvent<{ id: number; bitmap: ImageBitmap }>) => {
  const { id, bitmap } = ev.data;
  void encode(id, bitmap);
});

async function encode(id: number, bitmap: ImageBitmap): Promise<void> {
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const g = canvas.getContext('2d');
    if (!g) throw new Error('2D context unavailable in the trace encoder');
    g.drawImage(bitmap, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    postMessage({ id, image: await dataUrl(blob) });
  } catch {
    // No picture for this sample: the event still says what the screen held.
    postMessage({ id, image: '' });
  } finally {
    bitmap.close();
  }
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
