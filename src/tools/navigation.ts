import type { StrokeSample } from '../core/brush';
import type { PointerMods } from '../core/types';
import { button, hint, row, sign, selectField } from '../ui/controls';
import type { Tool, ToolContext } from './types';

function wheelOptions(host: HTMLElement, ctx: ToolContext): void {
  host.appendChild(selectField('Mouse wheel', [{ value: 'pan', label: 'Pan the view' }, { value: 'zoom', label: 'Zoom at pointer' }], ctx.navigation?.wheelMode ?? 'pan',
    (mode) => { ctx.navigation?.setWheelMode?.(mode); ctx.refreshOptions(); }));
  host.appendChild(hint('Ctrl + wheel always zooms. Shift + wheel pans horizontally. Space + arrows pans without moving layers. Touch drags pan; two fingers pinch to zoom.'));
}

class HandTool implements Tool {
  readonly id = 'hand';
  readonly label = 'Hand';
  readonly shortcut = 'h';
  readonly group = 'navigation';
  readonly icon = '<path d="M7 12V6a1 1 0 0 1 2 0v5-7a1 1 0 0 1 2 0v7-8a1 1 0 0 1 2 0v8-6a1 1 0 0 1 2 0v8l2-2c2-2 4 0 2 2l-4 6H9l-5-6c-2-3 0-4 2-2l1 1z"/>';
  readonly hint = 'Drag to pan. Space + drag or middle mouse pans with any tool. Ctrl + wheel zooms the canvas.';
  private anchor: StrokeSample | null = null;
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label), hint(this.hint), button('Fit on Screen', () => ctx.navigation?.fit()));
    wheelOptions(host, ctx);
  }
  onPointerDown(p: StrokeSample): void { this.anchor = p; }
  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    if (this.anchor) ctx.navigation?.panBy(p.x - this.anchor.x, p.y - this.anchor.y);
  }
  onPointerUp(): void { this.anchor = null; }
  onCancel(): void { this.anchor = null; }
}

class ZoomTool implements Tool {
  readonly id = 'zoom';
  readonly label = 'Zoom';
  readonly shortcut = 'z';
  readonly group = 'navigation';
  readonly icon = '<circle cx="10" cy="10" r="6"/><path d="m15 15 6 6M7 10h6M10 7v6"/>';
  readonly hint = 'Click to zoom in at the pointer. Alt + click zooms out. Ctrl + wheel works with any tool.';
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label), hint(this.hint), row(
      button('Zoom In', () => ctx.navigation?.zoomBy(1.25)),
      button('Zoom Out', () => ctx.navigation?.zoomBy(0.8)),
      button('Fit on Screen', () => ctx.navigation?.fit()),
    ));
    wheelOptions(host, ctx);
  }
  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void { ctx.navigation?.zoomBy(mods?.alt ? 0.5 : 2, p.x, p.y); }
  onPointerMove(): void {}
  onPointerUp(): void {}
}

export const handTool = new HandTool();
export const zoomTool = new ZoomTool();
