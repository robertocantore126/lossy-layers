// A Lossy Layers plugin. Load it from Plugins → Manage Plugins.
// Written to the contract in src/plugins/guide.md.
export default {
  id: 'example.halftone',
  name: 'Halftone',
  version: '1.0.0',
  description: 'A dot screen, sized by brightness.',
  activate(lossy) {
    lossy.registerFilter({
      id: 'halftone',
      label: 'Halftone',
      group: 'Stylize',
      params: [
        { kind: 'range', key: 'cell', label: 'Cell', min: 3, max: 40, unit: ' px', default: 8 },
        { kind: 'color', key: 'ink', label: 'Ink', default: '#111111' },
      ],
      apply(src, v) {
        const w = src.width, h = src.height, cell = v.cell;
        const px = lossy.canvas.read(src).data;
        const out = lossy.canvas.create(w, h);
        const c = lossy.canvas.context(out);
        c.fillStyle = v.ink;
        for (let y = 0; y < h; y += cell) {
          for (let x = 0; x < w; x += cell) {
            const i = (Math.min(h - 1, y + (cell >> 1)) * w + Math.min(w - 1, x + (cell >> 1))) * 4;
            const alpha = px[i + 3] / 255;
            const dark = 1 - (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) / 255;
            const r = (cell / 2) * Math.sqrt(dark) * alpha;
            if (r < 0.3) continue;
            c.beginPath();
            c.arc(x + cell / 2, y + cell / 2, r, 0, Math.PI * 2);
            c.fill();
          }
        }
        return out;
      },
    });
  },
};
