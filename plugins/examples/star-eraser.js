// A Lossy Layers plugin. Load it from Plugins → Manage Plugins.
// Written to the contract in src/plugins/guide.md.
export default {
  id: 'example.star-eraser',
  name: 'Star Eraser',
  version: '1.0.0',
  activate(lossy) {
    lossy.registerBrush({
      id: 'star-eraser',
      label: 'Star Eraser',
      erase: true,
      spacing: 0.35,
      params: [
        { kind: 'range', key: 'points', label: 'Points', min: 3, max: 12, default: 5 },
        { kind: 'toggle', key: 'spin', label: 'Random spin', default: true },
      ],
      dab(ctx, d) {
        const n = d.values.points, outer = d.size / 2, inner = outer * 0.45;
        const turn = d.values.spin ? d.random() * Math.PI * 2 : d.angle;
        ctx.beginPath();
        for (let k = 0; k < n * 2; k++) {
          const r = k % 2 ? inner : outer, a = turn + (k * Math.PI) / n;
          ctx.lineTo(d.x + Math.cos(a) * r, d.y + Math.sin(a) * r);
        }
        ctx.closePath();
        ctx.fillStyle = `rgba(0, 0, 0, ${d.pressure < 0.5 ? 0.5 + d.pressure : 1})`;
        ctx.fill();
      },
    });
  },
};
