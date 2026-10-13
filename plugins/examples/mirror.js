// A Lossy Layers plugin. Load it from Plugins → Manage Plugins.
// Written to the contract in src/plugins/guide.md.
export default {
  id: 'example.mirror',
  name: 'Mirror',
  version: '1.0.0',
  activate(lossy) {
    lossy.registerCommand({
      id: 'mirror',
      label: 'Mirror Layer Left to Right',
      run(app) {
        app.editPixels((canvas) => {
          const out = lossy.canvas.create(canvas.width, canvas.height);
          const c = lossy.canvas.context(out);
          c.translate(canvas.width, 0);
          c.scale(-1, 1);
          c.drawImage(canvas, 0, 0);
          return out;
        });
      },
    });
  },
};
