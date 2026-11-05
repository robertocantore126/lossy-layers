import type { StrokeSample } from '../core/brush';
import { clamp } from '../core/canvas';
import type { Store } from '../core/store';
import type { DocAnnotation, PointerMods } from '../core/types';
import { button, el, hint, row, sign } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext } from './types';

/** Notes and numbered count markers are document metadata, not painted pixels. */
export class AnnotationTool implements Tool {
  /** In the eyedropper's flyout, where Photoshop keeps the note and count tools. */
  readonly group = 'eyedropper';
  readonly shortcut = 'n';
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  readonly hint: string;
  private store: Store | null = null;
  private selected: number | null = null;

  constructor(private kind: DocAnnotation['kind']) {
    this.id = kind === 'note' ? 'note' : 'count';
    this.label = kind === 'note' ? 'Note' : 'Count';
    this.icon = kind === 'note' ? '<path d="M5 3h10l5 5v13H5zM15 3v5h5M8 12h9M8 16h6"/>' : '<circle cx="12" cy="12" r="9"/><path d="m10 8 2-1v10m-3 0h6"/>';
    this.hint = kind === 'note' ? 'Click to place a note. Click a marker to read or edit it. Alt-click a marker to delete.' : 'Click to add a numbered count marker. Alt-click a marker to delete. Counts are saved with the project.';
  }

  onActivate(ctx: ToolContext): void { this.store = ctx.store; }

  private marks(ctx: ToolContext): DocAnnotation[] { return (ctx.store.doc.annotations ?? []).filter(a => a.kind === this.kind); }

  private update(ctx: ToolContext, annotations: DocAnnotation[]): void {
    ctx.history.push();
    ctx.store.doc.annotations = annotations;
    ctx.refreshOptions(); ctx.requestOverlay();
  }

  private remove(ctx: ToolContext, id: number): void {
    if (!ctx.store.doc.annotations?.some(a => a.id === id)) return;
    this.selected = null;
    this.update(ctx, ctx.store.doc.annotations.filter(a => a.id !== id));
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.store = ctx.store;
    const marks = this.marks(ctx);
    if (!marks.some(a => a.id === this.selected)) this.selected = marks[0]?.id ?? null;
    host.append(sign(this.label), hint(this.hint));
    const list = el('select'); list.setAttribute('aria-label', `${this.label} list`);
    list.style.maxWidth = '220px';
    for (const [i, a] of marks.entries()) {
      const option = el('option', '', this.kind === 'count' ? `Count ${i + 1} (${Math.round(a.x)}, ${Math.round(a.y)})` : `${i + 1}. ${a.text.slice(0, 45) || 'Empty note'}`);
      option.value = String(a.id); list.append(option);
    }
    list.value = String(this.selected ?? ''); list.disabled = !marks.length;
    list.addEventListener('change', () => { this.selected = Number(list.value); ctx.refreshOptions(); ctx.requestOverlay(); });
    host.append(list);
    const active = marks.find(a => a.id === this.selected);
    if (this.kind === 'note' && active) {
      const text = el('textarea'); text.rows = 2; text.value = active.text; text.maxLength = 10000;
      text.setAttribute('aria-label', 'Note text'); text.style.width = '220px';
      const save = (): void => {
        const a = ctx.store.doc.annotations?.find(m => m.id === active.id);
        if (!a || a.text === text.value) return;
        this.update(ctx, ctx.store.doc.annotations!.map(m => m.id === a.id ? { ...m, text: text.value } : m));
      };
      text.addEventListener('change', save);
      host.append(text, button('Save note', save));
    }
    if (this.kind === 'count') host.append(sign(`Total: ${marks.length}`));
    const actions = row();
    const remove = button('Delete selected', () => { if (this.selected !== null) this.remove(ctx, this.selected); });
    remove.disabled = !active;
    const clear = button(this.kind === 'count' ? 'Reset count' : 'Delete all notes', () => {
      if (!this.marks(ctx).length) return;
      this.selected = null;
      this.update(ctx, (ctx.store.doc.annotations ?? []).filter(a => a.kind !== this.kind));
    });
    clear.disabled = !marks.length;
    actions.append(remove, clear); host.append(actions);
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    this.store = ctx.store;
    const nearby = this.marks(ctx).find(a => Math.hypot(a.x - p.x, a.y - p.y) * ctx.docScale() <= 11);
    if (nearby) {
      if (mods?.alt) this.remove(ctx, nearby.id);
      else { this.selected = nearby.id; ctx.refreshOptions(); ctx.requestOverlay(); }
      return;
    }
    const all = ctx.store.doc.annotations ?? [];
    let id = all.reduce((max, a) => Math.max(max, a.id), 0) + 1;
    if (!Number.isSafeInteger(id)) {
      const used = new Set(all.map(a => a.id)); id = 1;
      while (used.has(id)) id++;
    }
    this.selected = id;
    this.update(ctx, [...all, { id, kind: this.kind, x: clamp(p.x, 0, ctx.store.doc.width), y: clamp(p.y, 0, ctx.store.doc.height), text: this.kind === 'note' ? 'New note' : '' }]);
  }
  onPointerMove(): void {}
  onPointerUp(): void {}

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (!['Backspace', 'Delete'].includes(e.key) || this.selected === null) return false;
    this.remove(ctx, this.selected); return true;
  }

  guide(): SelectionGuide | null {
    const annotations = this.store?.doc.annotations;
    return annotations?.length ? { shape: null, preview: null, annotations } : null;
  }
}

export const noteTool = new AnnotationTool('note');
export const countTool = new AnnotationTool('count');
