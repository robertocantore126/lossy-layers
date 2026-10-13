import { ctx2d, newCanvas } from '../core/canvas';
import type { History } from '../core/history';
import { maskToLayerSpace } from '../core/selection';
import type { Store } from '../core/store';
import { defaultsOf, type Layer, type ParamSpec, type ParamValues } from '../core/types';
import { filterGroups, getFilter } from '../filters/registry';
import type { Filter } from '../filters/types';
import { adjustmentFilters } from '../core/adjustments';
import { button, checkbox, colorField, el, hint, selectField, sign, slider } from './controls';

/** Pixels shown in place of a layer's own, without being part of the document. */
export interface PixelPreview {
  layerId: number;
  canvas: HTMLCanvasElement;
}

/**
 * Applies a filter to the selected layer.
 *
 * The preview is live and non-destructive, and it never enters the document:
 * the filtered pixels are handed to the compositor as a stand-in for the
 * layer's own, so nothing that reads the document — history, duplicate, merge,
 * save, the object finder — can pick up a half-chosen filter. Only Apply
 * writes, as one history step.
 *
 * With a selection the filter lands inside it only, feathering included,
 * which is how Photoshop applies a filter.
 */
export class FilterPanel {
  readonly root: HTMLElement;
  private body: HTMLElement;
  private current: Filter | null = null;
  private values: ParamValues = {};
  /** The layer and pixels the showing preview was made from. */
 /** The Effect select, rebuilt when plugins add or remove filters. */
  private picker: HTMLElement;

  private buildPicker(): HTMLElement {
    const options = [{ value: '', label: 'No filter' }];
    for (const g of filterGroups()) {
      for (const f of g.items) options.push({ value: f.id, label: `${adjustmentFilters().includes(f) ? 'New adjustment layer' : g.group} · ${f.label}` });
    }
    const current = this.current && getFilter(this.current.id) ? this.current.id : '';
    return selectField('Effect', options, current, (id) => this.choose(id));
  }

  /**
   * List the filters again. A filter that has gone (its plugin switched off)
   * is dropped from the panel, preview and all.
   */
  rebuildPicker(): void {
    if (this.current && !getFilter(this.current.id)) this.choose('');
    const next = this.buildPicker();
    this.picker.replaceWith(next);
    this.picker = next;
  }

  private shown: { layerId: number; source: HTMLCanvasElement; result: HTMLCanvasElement } | null = null;
  /** One preview per frame however fast the sliders move. */
  private frame: number | null = null;
  private timing: HTMLElement = hint('');

  constructor(
    private store: Store,
    private history: History,
    private onChange: () => void,
    private setPreview: (p: PixelPreview | null) => void,
    private showAdjustment: () => void = () => {},
  ) {
    this.root = el('div', 'block');
    this.body = el('div', 'stack');

    this.picker = this.buildPicker();
    this.root.append(sign('Filters'), this.picker, this.body);

    // A preview belongs to one layer as it was. Selecting another drops it;
    // the same layer changing under it (undo, a crop) gets a fresh one.
    this.store.subscribe(() => {
      if (!this.shown) return;
      const l = this.store.activeLayer();
      if (!l || l.id !== this.shown.layerId) {
        this.revert();
        this.build(false);
      } else if (l.canvas !== this.shown.source) {
        this.preview();
      }
    });
  }

  /** Drop any live preview. Safe to call at any time; the document is untouched either way. */
  revert(): void {
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    if (this.shown) {
      this.shown = null;
      this.setPreview(null);
    }
  }

  /** Pick a filter from outside the panel (the Filter menu) and bring the panel into view. */
  open(id: string): void {
    const sel = this.root.querySelector('select');
    if (sel) sel.value = id;
    this.choose(id);
    if (this.current) this.root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  private choose(id: string): void {
    this.revert();
    this.current = id ? getFilter(id) : null;
    if (this.current && adjustmentFilters().includes(this.current)) {
      this.history.push();
      this.store.addAdjustmentLayer(this.current.id);
      this.current = null;
      this.root.querySelector('select')!.value = '';
      this.body.textContent = '';
      this.showAdjustment();
      this.onChange();
      return;
    }
    this.values = this.current ? defaultsOf(this.current.params) : {};
    this.build();
    this.onChange();
  }

  /** `autoPreview` is off right after Apply, or the panel would show the filter applied twice. */
  private build(autoPreview = true): void {
    this.body.textContent = '';
    const f = this.current;
    if (!f) return;

    const layer = this.store.activeLayer();
    if (!layer) {
      this.body.appendChild(hint('Select a layer to filter.'));
      return;
    }

    if (layer.kind === 'adjustment') {
      this.body.appendChild(hint('This is a non-destructive adjustment layer. Edit its parameters above, or select a pixel layer to apply a raster filter.'));
      return;
    }

    for (const spec of f.params) this.body.appendChild(this.control(spec));

    this.body.appendChild(
      el('div', 'chips'),
    );
    const actions = this.body.lastElementChild as HTMLElement;
    actions.append(
      button('Apply', () => this.commit(), 'chip accent'),
      button('Reset', () => {
        this.values = defaultsOf(f.params);
        this.build();
        this.preview();
      }),
      button('Cancel', () => {
        this.revert();
        this.onChange();
      }),
    );
    this.body.appendChild(hint(
      this.store.selection.mask
        ? 'The preview is live and only inside the selection. Nothing changes the layer until you press Apply.'
        : 'The preview is live. Nothing changes the layer until you press Apply.',
    ));
    this.body.appendChild(this.timing);
    if (autoPreview) this.preview();
  }

  private control(spec: ParamSpec): HTMLElement {
    switch (spec.kind) {
      case 'range':
        return slider({
          label: spec.label,
          min: spec.min,
          max: spec.max,
          step: spec.step ?? 1,
          value: Number(this.values[spec.key] ?? spec.default),
          unit: spec.unit ?? '',
          onInput: (n) => {
            this.values[spec.key] = n;
            this.preview();
          },
        });
      case 'toggle':
        return checkbox(spec.label, Boolean(this.values[spec.key] ?? spec.default), (v) => {
          this.values[spec.key] = v;
          this.preview();
        });
      case 'color':
        return colorField(spec.label, String(this.values[spec.key] ?? spec.default), (v) => {
          this.values[spec.key] = v;
          this.preview();
        });
      case 'choice':
        return selectField(
          spec.label,
          spec.options,
          String(this.values[spec.key] ?? spec.default),
          (v) => {
            this.values[spec.key] = v;
            this.preview();
          },
        );
    }
  }

  /** Ask for a preview on the next frame; a burst of slider input costs one filter run. */
  private preview(): void {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (this.render()) this.onChange();
    });
  }

  /** The filter applied to the layer as it is now, limited to the selection if there is one. */
  private run(f: Filter, layer: Layer): HTMLCanvasElement {
    const source = layer.canvas;
    const result = f.apply(source, this.values);
    const sel = this.store.selection.mask;
    if (!sel) return result;
    // source × (1 − m) + result × m, in premultiplied terms: two cut-outs added.
    const m = maskToLayerSpace(sel, layer, this.store.doc);
    const out = newCanvas(source.width, source.height);
    const o = ctx2d(out);
    o.drawImage(source, 0, 0);
    o.globalCompositeOperation = 'destination-out';
    o.drawImage(m, 0, 0);
    const inside = ctx2d(result);
    inside.globalCompositeOperation = 'destination-in';
    inside.drawImage(m, 0, 0);
    inside.globalCompositeOperation = 'source-over';
    o.globalCompositeOperation = 'lighter';
    o.drawImage(result, 0, 0);
    return out;
  }

  /** Recompute the preview now. False when there is nothing to show. */
  private render(): boolean {
    const f = this.current;
    const layer = this.store.activeLayer();
    if (!f || !layer) return false;
    const why = this.store.lockReason(layer, 'pixels');
    if (why) { this.revert(); this.timing.textContent = why; return false; }
    // A layer that has never been drawn on is one pixel until it is used.
    this.store.materialize(layer);
    const t = performance.now();
    const result = this.run(f, layer);
    const ms = performance.now() - t;
    this.timing.textContent = ms >= 50 ? `Preview took ${Math.round(ms)} ms.` : '';
    this.shown = { layerId: layer.id, source: layer.canvas, result };
    this.setPreview({ layerId: layer.id, canvas: result });
    return true;
  }

  private commit(): void {
    const layer = this.store.activeLayer();
    if (!this.current || !layer) return;
    const why = this.store.lockReason(layer, 'pixels');
    if (why) { this.timing.textContent = why; return; }
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    // Reuse the preview only if it was made from exactly these pixels.
    const fresh = this.shown && this.shown.layerId === layer.id && this.shown.source === layer.canvas;
    const result = fresh ? this.shown!.result : (this.store.materialize(layer), this.run(this.current, layer));
    this.shown = null;
    this.setPreview(null);

    // The result is a canvas nothing else holds, so it can become the layer's
    // pixels outright: copy-on-write without the copy.
    this.history.push();
    const before = layer.canvas;
    layer.canvas = result;
    this.store.preserveAlpha(layer, before);
    this.store.settle(layer);

    this.store.emit();
    this.build(false);
    this.onChange();
  }
}
