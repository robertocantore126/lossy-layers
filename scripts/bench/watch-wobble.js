// Run in the page over CDP. Every 4 ms: the mean channel difference inside the
// active layer's box against the frame shown before the click, skipping a disc
// around the click (where the eraser legitimately changes pixels). A wobble is
// a rise that falls back; a dab alone stays flat at zero outside the disc.
// Read the samples from window.__wb.frames: [ms, mean difference, lift state].
(async () => {
  const L = window.lossy, active = L.store.activeLayer();
  const cv = document.querySelector('#clean-canvas'), rr = cv.getBoundingClientRect();
  const b = active.surface ? active.surface.bounds() : { x: 0, y: 0, w: active.canvas.width, h: active.canvas.height };
  const view = L.compositor.workerView?.stats().wanted ?? { rect: { x: 0, y: 0, w: L.store.doc.width, h: L.store.doc.height } };
  const k = cv.width / view.rect.w;
  const box = { x: Math.max(0, Math.floor((active.x + b.x - view.rect.x) * k)), y: Math.max(0, Math.floor((active.y + b.y - view.rect.y) * k)), w: Math.ceil(b.w * k), h: Math.ceil(b.h * k) };
  box.w = Math.min(box.w, cv.width - box.x); box.h = Math.min(box.h, cv.height - box.y);
  const g = cv.getContext('2d'), base = g.getImageData(box.x, box.y, box.w, box.h).data;
  const cx = box.w / 2, cy = box.h / 2, radius = (L.store.brushSettings?.size ?? 60) * k + 4;
  if (window.__wb?.id) clearInterval(window.__wb.id);
  const wb = window.__wb = { frames: [], t0: performance.now(), down: null };
  wb.id = setInterval(() => {
    const A = g.getImageData(box.x, box.y, box.w, box.h).data; let sum = 0, n = 0;
    for (let y = 0; y < box.h; y++) for (let x = 0; x < box.w; x++) {
      if (Math.hypot(x - cx, y - cy) < radius) continue;
      const i = (y * box.w + x) * 4; sum += Math.abs(A[i] - base[i]) + Math.abs(A[i + 1] - base[i + 1]) + Math.abs(A[i + 2] - base[i + 2]); n += 3;
    }
    const lift = L.compositor.lift;
    const value = +(sum / n).toFixed(2), prev = wb.frames.at(-1);
    wb.frames.push([Math.round(performance.now() - wb.t0), value, lift ? (lift.active ? 'A' : 'a') : '-']);
    // A picture of each step, for looking at what moved.
    if ((!prev || Math.abs(prev[1] - value) > .2) && (wb.shots ??= []).length < 8) wb.shots.push({ t: Math.round(performance.now() - wb.t0), value, px: new ImageData(new Uint8ClampedArray(A), box.w, box.h) });
  }, 4);
  addEventListener('pointerdown', () => { wb.down = Math.round(performance.now() - wb.t0); }, { once: true, capture: true });
  return { box, click: [Math.round(rr.x + (box.x + cx) / cv.width * rr.width), Math.round(rr.y + (box.y + cy) / cv.height * rr.height)] };
})()
