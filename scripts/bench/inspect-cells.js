// Run in the page (scripts/bench/cdp-eval.mjs "$(cat scripts/bench/inspect-cells.js)").
// Every pyramid cell the view worker holds as valid is compared with the exact
// CPU composite of the scene the worker was given. For each stale cell the
// worker's own GPU compositor (with its caches) and a fresh one render it
// again: which of the three agrees with the CPU says where the stale pixels live.
(async () => {
  const { Compositor } = await import('/src/core/compositor.ts');
  const { GPUCompositor } = await import('/src/gpu/compositor.ts');
  const C = window.lossy.compositor, vw = C.workerView, P = vw?.pyramid;
  if (!P) return 'no pyramid (route ' + C.route + ')';
  const scene = C.workerScene;
  const farPct = (bitmapOrCanvas, ref) => {
    const c = document.createElement('canvas'); c.width = ref.width; c.height = ref.height;
    c.getContext('2d').drawImage(bitmapOrCanvas, 0, 0);
    const A = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, B = ref.getContext('2d').getImageData(0, 0, ref.width, ref.height).data;
    let far = 0; for (let k = 0; k < A.length; k += 4) if (Math.max(Math.abs(A[k] - B[k]), Math.abs(A[k + 1] - B[k + 1]), Math.abs(A[k + 2] - B[k + 2])) > 60) far++;
    return +(far / (A.length / 4) * 100).toFixed(1);
  };
  const stale = []; let checked = 0;
  for (const [id, t] of P.tiles) {
    if (!t.bitmap || !t.valid) continue; checked++;
    const view = { rect: t.area, scale: Math.pow(Math.SQRT2, -t.level) };
    const ref = document.createElement('canvas'); new Compositor(() => 0).compositeView(scene, null, view, ref, false);
    const shown = farPct(t.bitmap, ref);
    if (shown > 3) stale.push({ id, shown, view });
  }
  const fresh = new GPUCompositor(); await fresh.initialize();
  for (const s of stale.slice(0, 6)) {
    const ref = document.createElement('canvas'); new Compositor(() => 0).compositeView(scene, null, s.view, ref, false);
    const own = vw.tileGpu ? await vw.tileGpu.renderTile(scene, s.view) : null;
    const clean = await fresh.renderTile(scene, s.view);
    s.workerGpuNow = own ? farPct(own, ref) : 'busy/none';
    s.freshGpu = clean ? farPct(clean, ref) : 'none';
    own?.close(); clean?.close(); delete s.view;
  }
  fresh.dispose();
  return { route: C.route, checked, stale: stale.length, cells: stale.slice(0, 6), pyramidRevision: P.revision, wanted: P.wanted?.level };
})()
