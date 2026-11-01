// Run in the page over CDP. Samples, every 4 ms, how far the clean canvas is
// from the exact picture inside the active layer's box, with the lift state,
// and returns where to click (the box's middle, in client pixels).
// Read the result with: window.__lr (frames: [ms, % far, lift]).
(async () => {
  const L = window.lossy, doc = L.store.doc, active = L.store.activeLayer();
  const { Compositor } = await import('/src/core/compositor.ts');
  const cv = document.querySelector('#clean-canvas'), rr = cv.getBoundingClientRect();
  const b = active.surface ? active.surface.bounds() : { x: 0, y: 0, w: active.canvas.width, h: active.canvas.height };
  const view = L.compositor.workerView?.stats().wanted ?? { rect: { x: 0, y: 0, w: doc.width, h: doc.height }, scale: cv.width / doc.width };
  const k = cv.width / view.rect.w;
  const box = { x: Math.max(0, Math.floor((active.x + b.x - view.rect.x) * k)), y: Math.max(0, Math.floor((active.y + b.y - view.rect.y) * k)), w: Math.ceil(b.w * k), h: Math.ceil(b.h * k) };
  box.w = Math.min(box.w, cv.width - box.x); box.h = Math.min(box.h, cv.height - box.y);
  const ref = document.createElement('canvas'); new Compositor(() => 0).compositeView(doc, null, { rect: view.rect, scale: view.scale }, ref, false);
  const R = ref.getContext('2d').getImageData(box.x, box.y, box.w, box.h).data;
  if (window.__lr?.id) clearInterval(window.__lr.id);
  const lr = window.__lr = { frames: [], t0: performance.now(), down: null };
  lr.id = setInterval(() => {
    const A = cv.getContext('2d').getImageData(box.x, box.y, box.w, box.h).data; let far = 0;
    for (let i = 0; i < A.length; i += 4) if (Math.max(Math.abs(A[i] - R[i]), Math.abs(A[i + 1] - R[i + 1]), Math.abs(A[i + 2] - R[i + 2])) > 60) far++;
    const lift = L.compositor.lift, w = L.compositor.workerView;
    lr.frames.push([Math.round(performance.now() - lr.t0), +(far / (A.length / 4) * 100).toFixed(1), (lift ? (lift.active ? 'A' : 'a') + (lift.ready ? 'R' : 'r') : '-') + ' w' + (w?.current ? 'C' : 'c')]);
  }, 4);
  addEventListener('pointerdown', () => { lr.down = Math.round(performance.now() - lr.t0); }, { once: true, capture: true });
  return { active: active.name, box, click: [Math.round(rr.x + (box.x + box.w * .5) / cv.width * rr.width), Math.round(rr.y + (box.y + box.h * .5) / cv.height * rr.height)] };
})()
