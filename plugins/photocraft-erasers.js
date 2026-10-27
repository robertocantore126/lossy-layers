// PhotoCraft Erasers — two erasers ported from PhotoCraft's plugin erasers.
//
// Written to the contract in src/plugins/guide.md. Load it from
// Plugins → Manage Plugins, then pick either tool from the toolbar.
//
//   Plain Eraser   — the soft round eraser (plugins/plain-eraser): alpha down
//                    by the stroke's build-up, with a Hardness control.
//   Feather Eraser — the feathered transition (plugins/feather-eraser): Size is
//                    the solid core, Feather is how far the fade runs on each
//                    side, and Breakup roughens only the fade band with
//                    position-stable cloud noise.
//
// PhotoCraft's third eraser, the Blend Eraser, erases each pixel by that
// pixel's own luminance. Lossy Layers' registerBrush only hands a dab its own
// transparent buffer, never the layer's pixels, so a tone-driven eraser cannot
// be a brush here and is not included.
export default {
  id: 'photocraft.erasers',
  name: 'PhotoCraft Erasers',
  version: '1.0.0',
  description: 'Plain and Feather erasers, ported from PhotoCraft.',
  activate(lossy) {
    // The Feather tip reaches Size/2 + Feather from the centre; a dab is clipped
    // to reach × size, so 2.5 lets Feather run to twice Size, as in PhotoCraft.
    const REACH = 2.5;

    // Smooth 1 → 0 falloff, used for both tips.
    const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
    // The quintic ease the value-noise interpolation uses.
    const ease = (t) => t * t * t * (t * (t * 6 - 15) + 10);

    // A soft round tip: opaque out to `inner`, fading to nothing at `r`.
    function softDisc(ctx, x, y, r, alpha) {
      if (r <= 0 || alpha <= 0) return;
      const inner = Math.min(r * 0.98, r);
      const g = ctx.createRadialGradient(x, y, inner, x, y, r);
      const steps = 12;
      for (let i = 0; i <= steps; i++) {
        const fall = 1 - smooth(i / steps);
        g.addColorStop(i / steps, `rgba(0,0,0,${(alpha * fall).toFixed(4)})`);
      }
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // A feather tip: solid to `rCore`, then a smooth fade out to `R`. `breakup`
    // comes back in only through the band, below.
    function featherTip(ctx, x, y, rCore, R, alpha) {
      if (R <= rCore) { softDisc(ctx, x, y, Math.max(rCore, 0.5), alpha); return; }
      const g = ctx.createRadialGradient(x, y, Math.max(rCore, 0.01), x, y, R);
      const steps = 16;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        g.addColorStop(u, `rgba(0,0,0,${(alpha * (1 - smooth(u))).toFixed(4)})`);
      }
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, R, 0, Math.PI * 2);
      ctx.fill();
    }

    // A deterministic hash → [0,1). The same pixel gets the same noise in every
    // dab that covers it, so the grain is position-stable, as in PhotoCraft.
    function hash(x, y, seed) {
      let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1274126177);
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      h ^= h >>> 16;
      return (h >>> 0) / 4294967296;
    }

    // Smooth value noise in [0,1] with cells of `cell` pixels.
    function valueNoise(x, y, cell, seed) {
      const fx = x / cell, fy = y / cell;
      const ix = Math.floor(fx), iy = Math.floor(fy);
      const sx = ease(fx - ix), sy = ease(fy - iy);
      const a = hash(ix, iy, seed), b = hash(ix + 1, iy, seed);
      const c = hash(ix, iy + 1, seed), d = hash(ix + 1, iy + 1, seed);
      const top = a + (b - a) * sx;
      const bottom = c + (d - c) * sx;
      return top + (bottom - top) * sy;
    }

    // One scratch canvas, grown as needed, for the per-pixel Breakup path.
    let scratch = null;
    function scratchOf(w, h) {
      if (!scratch) scratch = lossy.canvas.create(w, h);
      else if (scratch.width < w || scratch.height < h) scratch = lossy.canvas.create(w, h);
      return scratch;
    }

    // Draw a feather dab. Without Breakup it is one gradient fill (fast); with
    // Breakup it is a per-pixel pass over the fade band, composited with
    // source-over so it stacks onto the stroke the engine is building.
    function featherDab(ctx, d, rCore, feather, breakup) {
      const R = rCore + feather;
      if (breakup <= 0) { featherTip(ctx, d.x, d.y, rCore, R, 1); return; }

      // Stay inside the square the engine clips this dab to.
      const half = d.size * REACH + 2;
      const x0 = Math.floor(Math.max(d.x - R, d.x - half));
      const y0 = Math.floor(Math.max(d.y - R, d.y - half));
      const x1 = Math.ceil(Math.min(d.x + R, d.x + half));
      const y1 = Math.ceil(Math.min(d.y + R, d.y + half));
      const w = x1 - x0, h = y1 - y0;
      if (w <= 0 || h <= 0) return;

      const cell = Math.max(8, feather / 2);
      const sc = scratchOf(w, h);
      const sctx = lossy.canvas.context(sc);
      const img = sctx.createImageData(w, h);
      const data = img.data;
      for (let j = 0; j < h; j++) {
        const wy = y0 + j;
        for (let i = 0; i < w; i++) {
          const wx = x0 + i;
          const dist = Math.hypot(wx + 0.5 - d.x, wy + 0.5 - d.y);
          if (dist >= R) continue;
          let a = dist <= rCore ? 1 : 1 - smooth((dist - rCore) / feather);
          if (a > 0 && a < 1) {
            // Two octaves of cloud noise, centred on 0, only in the band:
            // a·(1−a) is 0 where nothing or everything goes.
            const n = 0.65 * valueNoise(wx, wy, cell, 3) + 0.35 * valueNoise(wx, wy, cell * 0.37, 4) - 0.5;
            a = a + breakup * 8 * n * a * (1 - a);
            a = a < 0 ? 0 : a > 1 ? 1 : a;
            // ±½ of an 8-bit step of position-stable dither, so long fades do
            // not band on 8-bit layers.
            a = a + (hash(wx, wy, 2) - 0.5) / 255;
            a = a < 0 ? 0 : a > 1 ? 1 : a;
          }
          data[(j * w + i) * 4 + 3] = Math.round(a * 255);
        }
      }
      sctx.putImageData(img, 0, 0);
      ctx.drawImage(sc, 0, 0, w, h, x0, y0, w, h);
    }

    lossy.registerBrush({
      id: 'plain-eraser',
      label: 'Plain Eraser',
      icon: '<path d="M9 20l-4-4 9-9 4 4-9 9z"/><path d="M4 20h16"/>',
      hint: "A soft round eraser, as PhotoCraft's plain eraser.",
      erase: true,
      spacing: 0.15,
      params: [
        { kind: 'range', key: 'hardness', label: 'Hardness', min: 0, max: 100, unit: '%', default: 50 },
        { kind: 'toggle', key: 'pressOpacity', label: 'Pressure for opacity', default: false },
      ],
      dab(ctx, d) {
        const r = d.size / 2;
        // Hardness 100 is a crisp disc, 0 a fully soft one.
        const inner = r * (d.values.hardness / 100);
        const alpha = d.values.pressOpacity ? 0.1 + 0.9 * d.pressure : 1;
        if (r <= 0 || alpha <= 0) return;
        const g = ctx.createRadialGradient(d.x, d.y, Math.min(inner, r * 0.98), d.x, d.y, r);
        const steps = 12;
        for (let i = 0; i <= steps; i++) {
          g.addColorStop(i / steps, `rgba(0,0,0,${(alpha * (1 - smooth(i / steps))).toFixed(4)})`);
        }
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(d.x, d.y, r, 0, Math.PI * 2);
        ctx.fill();
      },
    });

    lossy.registerBrush({
      id: 'feather-eraser',
      label: 'Feather Eraser',
      icon: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/>',
      hint: 'Size is the solid core, Feather the fade each side. Breakup roughens the band.',
      erase: true,
      spacing: 0.2,
      reach: REACH,
      params: [
        { kind: 'range', key: 'feather', label: 'Feather', min: 0, max: 300, unit: ' px', default: 24 },
        { kind: 'range', key: 'breakup', label: 'Breakup', min: 0, max: 100, unit: '%', default: 0 },
      ],
      dab(ctx, d) {
        const rCore = d.size / 2;
        // The whole tip has to fit in the reach square, so cap the fade there.
        const maxFeather = Math.max(0, REACH * d.size - rCore - 2);
        const feather = Math.max(0, Math.min(d.values.feather, maxFeather));
        featherDab(ctx, d, rCore, feather, d.values.breakup / 100);
      },
    });
  },
};
