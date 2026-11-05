// PERF-TODO: tile-native pixel algorithms; this tool uses the materialize/commit compatibility bridge.
import type { StrokeSample } from '../core/brush';
import { ctx2d, newCanvas } from '../core/canvas';
import { colorField, el, hint, selectField, sign, slider } from '../ui/controls';
import type { Tool, ToolContext } from './types';

class TextTool implements Tool {
  readonly id = 'text'; readonly label = 'Text'; readonly group = 'text'; readonly shortcut = 't';
  readonly icon = '<path d="M4 4h16M12 4v17M8 21h8M4 4v4M20 4v4"/>';
  readonly hint = 'Enter text in the options, then click to create a raster text layer. Move and Transform position it; Undo removes it.';
  private text = 'Text'; private size = 48; private family = 'sans-serif'; private weight = 'normal';
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    const field = el('div', 'field'), input = el('textarea'); input.value = this.text; input.setAttribute('aria-label', 'Text'); input.rows = 3;
    input.addEventListener('input', () => { this.text = input.value; }); field.append(sign('Text'), input);
    host.append(sign(this.label), field, slider({ label: 'Font size', min: 6, max: 400, value: this.size, unit: ' px', onInput: n => { this.size = n; } }),
      selectField('Font', [{ value: 'sans-serif', label: 'Sans serif' }, { value: 'serif', label: 'Serif' }, { value: 'monospace', label: 'Monospace' }], this.family, v => { this.family = v; }),
      selectField('Weight', [{ value: 'normal', label: 'Regular' }, { value: 'bold', label: 'Bold' }], this.weight, v => { this.weight = v; }),
      colorField('Colour', ctx.brushSettings.color, v => { ctx.brushSettings.color = v; }), hint(this.hint), hint('Up to 512 lines and an 8 megapixel text layer. Longer text is clipped.'));
  }
  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    if (!this.text.trim()) return;
    const lines = this.text.slice(0, 10000).split('\n').slice(0, 512), measure = ctx2d(newCanvas(1, 1)); measure.font = `${this.weight} ${this.size}px ${this.family}`;
    const all = this.text.split('\n');
    const padding = Math.ceil(this.size * 0.3), wanted = Math.max(1, Math.ceil(Math.max(...lines.map(line => measure.measureText(line).width)) + padding * 2));
    const width = Math.min(16384, wanted);
    const height = Math.min(16384, Math.floor(8 * 1024 * 1024 / width), Math.ceil(lines.length * this.size * 1.2 + padding * 2));
    // Painting stops at the cap, so a layer that hits it has to say so: the hint
    // under the options does not explain a lost paragraph (B9).
    if (all.length > 512 || this.text.length > 10000 || width < wanted || height < Math.ceil(lines.length * this.size * 1.2 + padding * 2)) {
      ctx.status?.('The text layer was clipped to its limit: 512 lines, 8 megapixels and 16384 px a side.');
    }
    const canvas = newCanvas(width, height), c = ctx2d(canvas);
    c.font = measure.font; c.fillStyle = ctx.brushSettings.color; c.textBaseline = 'top';
    lines.forEach((line, i) => c.fillText(line, padding, padding + i * this.size * 1.2));
    ctx.history.push(); const layer = ctx.store.makeLayer(canvas, this.text.slice(0, 30), 'image');
    layer.x = p.x - padding; layer.y = p.y - padding; ctx.store.doc.layers.push(layer); ctx.store.doc.activeId = layer.id;
    ctx.store.emit(); ctx.requestRender(false);
  }
  onPointerMove(): void {}
  onPointerUp(): void {}
}
export const textTool = new TextTool();
