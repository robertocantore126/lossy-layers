import type { History } from '../core/history';
import type { Store } from '../core/store';
import { BLEND_LABELS, BLEND_MODES } from '../core/types';
import {
  defaultStyle,
  EFFECT_KEYS,
  EFFECT_LABELS,
  STYLE_PRESETS,
  styleIsActive,
  type EffectKey,
  type LayerStyle,
} from '../effects/style';
import { button, checkbox, colorField, el, hint, row, selectField, sign, slider } from './controls';

type Field =
  | { kind: 'range'; key: string; label: string; min: number; max: number; step?: number; unit?: string; percent?: boolean }
  | { kind: 'color'; key: string; label: string }
  | { kind: 'choice'; key: string; label: string; options: { value: string; label: string }[] }
  | { kind: 'blend'; key: string; label: string }
  | { kind: 'toggle'; key: string; label: string };

const opacity = (key = 'opacity', label = 'Opacity'): Field => ({ kind: 'range', key, label, min: 0, max: 100, unit: '%', percent: true });
const blend = (key = 'blend', label = 'Blend'): Field => ({ kind: 'blend', key, label });
const color = (key = 'color', label = 'Color'): Field => ({ kind: 'color', key, label });
const angle: Field = { kind: 'range', key: 'angle', label: 'Angle', min: -180, max: 180, unit: '°' };
const size = (max = 150): Field => ({ kind: 'range', key: 'size', label: 'Size', min: 0, max, unit: ' px' });

const SHADOW = (spreadLabel: string): Field[] => [
  blend(), color(), opacity(), angle,
  { kind: 'range', key: 'distance', label: 'Distance', min: 0, max: 200, unit: ' px' },
  { kind: 'range', key: 'spread', label: spreadLabel, min: 0, max: 100, unit: '%' },
  size(),
];

const FIELDS: Record<EffectKey, Field[]> = {
  bevel: [
    {
      kind: 'choice', key: 'style', label: 'Style', options: [
        { value: 'inner', label: 'Inner bevel' }, { value: 'outer', label: 'Outer bevel' },
        { value: 'emboss', label: 'Emboss' }, { value: 'pillow', label: 'Pillow emboss' },
      ],
    },
    {
      kind: 'choice', key: 'technique', label: 'Technique', options: [
        { value: 'smooth', label: 'Smooth' }, { value: 'chisel', label: 'Chisel hard' },
      ],
    },
    { kind: 'range', key: 'depth', label: 'Depth', min: 1, max: 1000, unit: '%' },
    { kind: 'choice', key: 'direction', label: 'Direction', options: [{ value: 'up', label: 'Up' }, { value: 'down', label: 'Down' }] },
    size(),
    { kind: 'range', key: 'soften', label: 'Soften', min: 0, max: 16, unit: ' px' },
    angle,
    { kind: 'range', key: 'altitude', label: 'Altitude', min: 0, max: 90, unit: '°' },
    blend('highlightBlend', 'Highlight mode'), color('highlightColor', 'Highlight'), opacity('highlightOpacity', 'Highlight opacity'),
    blend('shadowBlend', 'Shadow mode'), color('shadowColor', 'Shadow'), opacity('shadowOpacity', 'Shadow opacity'),
  ],
  stroke: [
    { kind: 'range', key: 'size', label: 'Size', min: 1, max: 100, unit: ' px' },
    {
      kind: 'choice', key: 'position', label: 'Position', options: [
        { value: 'outside', label: 'Outside' }, { value: 'inside', label: 'Inside' }, { value: 'center', label: 'Center' },
      ],
    },
    blend(), opacity(), color(),
  ],
  innerShadow: SHADOW('Choke'),
  innerGlow: [
    blend(), color(), opacity(),
    { kind: 'choice', key: 'source', label: 'Source', options: [{ value: 'edge', label: 'Edge' }, { value: 'center', label: 'Center' }] },
    { kind: 'range', key: 'spread', label: 'Choke', min: 0, max: 100, unit: '%' },
    size(),
  ],
  colorOverlay: [blend(), color(), opacity()],
  gradientOverlay: [
    blend(), opacity(), color('from', 'From'), color('to', 'To'),
    { kind: 'choice', key: 'style', label: 'Style', options: [{ value: 'linear', label: 'Linear' }, { value: 'radial', label: 'Radial' }] },
    angle,
    { kind: 'range', key: 'scale', label: 'Scale', min: 10, max: 150, unit: '%' },
    { kind: 'toggle', key: 'reverse', label: 'Reverse' },
  ],
  outerGlow: [
    blend(), color(), opacity(),
    { kind: 'range', key: 'spread', label: 'Spread', min: 0, max: 100, unit: '%' },
    size(),
  ],
  dropShadow: SHADOW('Spread'),
};

const BLEND_OPTIONS = BLEND_MODES.map((b) => ({ value: b, label: BLEND_LABELS[b] }));

/** How long a run of colour-picker or slider input is held before it becomes one history step. */
const COMMIT_IDLE_MS = 600;

/**
 * Layer style editor: the effects of the active layer, Photoshop's dialog as
 * a panel.
 *
 * Edits apply live and are recorded in history once per gesture, not once per
 * slider tick: the style the gesture started from is held, and on commit it is
 * put back just long enough for `History.push` to capture it.
 */
export class StylePanel {
  readonly root: HTMLElement;
  private body: HTMLElement;
  private open = new Set<EffectKey>();
  /** What the panel was last built for, so a store event it caused does not rebuild it mid-drag. */
  private shownLayer: number | null = null;
  private shownStyle: LayerStyle | null | undefined = undefined;
  private pending: { layerId: number; from: LayerStyle | null } | null = null;
  private timer: number | null = null;

  constructor(
    private store: Store,
    private history: History,
    private onChange: (fast: boolean) => void,
  ) {
    this.root = el('div', 'block');
    this.body = el('div', 'stack');
    this.root.append(sign('Layer style'), this.body);
    this.store.subscribe(() => {
      const l = this.store.activeLayer();
      if ((l?.id ?? null) !== this.shownLayer || l?.styles !== this.shownStyle) {
        // Something else changed the style (undo, a load, another layer):
        // whatever gesture was open no longer applies to it.
        this.drop();
        this.render();
      }
    });
    this.render();
  }

  render(): void {
    const l = this.store.activeLayer();
    this.shownLayer = l?.id ?? null;
    this.shownStyle = l?.styles;
    this.body.textContent = '';
    if (!l) {
      this.body.appendChild(hint('Select a layer to give it effects.'));
      return;
    }
    if (l.kind === 'adjustment') {
      this.body.appendChild(hint('Edit this adjustment and its mask in Properties. Layer effects apply to pixel layers and groups.'));
      return;
    }
    const style = l.styles ?? defaultStyle();

    const presets = el('div', 'chips');
    for (const p of STYLE_PRESETS) {
      presets.appendChild(button(p.label, () => this.edit(() => p.make(), true), 'chip', `Apply the ${p.label} style`));
    }
    presets.appendChild(button('Clear', () => this.edit(() => defaultStyle(), true), 'chip', 'Remove every effect'));
    this.body.appendChild(presets);

    this.body.appendChild(slider({
      label: 'Fill opacity', min: 0, max: 100, value: Math.round(style.fillOpacity * 100), unit: '%',
      onInput: (n) => this.edit((s) => ({ ...s, fillOpacity: n / 100 }), false),
      onCommit: () => this.commit(),
    }));

    for (const key of EFFECT_KEYS) this.body.appendChild(this.effectBlock(key, style));

      if (styleIsActive(l.styles) && l.kind !== 'group' && !this.store.lockReason(l, 'pixels') && !this.store.lockReason(l, 'position')) {
      this.body.appendChild(row(
        button('Rasterize style', () => {
          const cur = this.store.activeLayer();
          if (!cur || cur.kind === 'group' || this.store.lockReason(cur, 'pixels') || this.store.lockReason(cur, 'position')) return;
          this.commit();
          this.history.push();
          this.store.rasterizeStyle(cur);
          this.onChange(false);
        }, 'chip', 'Bake the effects into the pixels'),
      ));
    }
  }

  private effectBlock(key: EffectKey, style: LayerStyle): HTMLElement {
    const fx = style[key] as unknown as Record<string, unknown>;
    const wrap = el('div', 'fx-block');
    const head = el('div', 'fx-head');
    head.appendChild(checkbox(EFFECT_LABELS[key], Boolean(fx['enabled']), (v) => {
      if (v) this.open.add(key);
      this.edit((s) => ({ ...s, [key]: { ...s[key], enabled: v } }), true);
    }));
    const isOpen = this.open.has(key);
    const toggle = button(isOpen ? '−' : '+', () => {
      if (this.open.has(key)) this.open.delete(key); else this.open.add(key);
      this.render();
    }, 'chip fx-toggle', isOpen ? 'Hide settings' : 'Show settings');
    head.appendChild(toggle);
    wrap.appendChild(head);
    if (!isOpen) return wrap;

    const set = (field: string, v: unknown, final: boolean): void =>
      this.edit((s) => ({ ...s, [key]: { ...s[key], [field]: v, enabled: true } }), final);

    for (const f of FIELDS[key]) {
      const cur = fx[f.key];
      switch (f.kind) {
        case 'range': {
          const k = f.percent ? 100 : 1;
          wrap.appendChild(slider({
            label: f.label, min: f.min, max: f.max, step: f.step ?? 1, unit: f.unit ?? '',
            value: Math.round(Number(cur) * k * 100) / 100,
            onInput: (n) => set(f.key, n / k, false),
            onCommit: () => this.commit(),
          }));
          break;
        }
        case 'color':
          wrap.appendChild(colorField(f.label, String(cur), (v) => set(f.key, v, false)));
          break;
        case 'choice':
          wrap.appendChild(selectField(f.label, f.options, String(cur), (v) => set(f.key, v, true)));
          break;
        case 'blend':
          wrap.appendChild(selectField(f.label, BLEND_OPTIONS, String(cur) as (typeof BLEND_MODES)[number], (v) => set(f.key, v, true)));
          break;
        case 'toggle':
          wrap.appendChild(checkbox(f.label, Boolean(cur), (v) => set(f.key, v, true)));
          break;
      }
    }
    return wrap;
  }

  /**
   * Open one effect's settings, switching it on first if it is off. This is
   * what the fx menu does: the effect appears in the list, unfolded, ready to edit.
   */
  focusEffect(key: EffectKey): void {
    const l = this.store.activeLayer();
    if (!l) return;
    this.open.add(key);
    const style = l.styles ?? defaultStyle();
    if (style[key].enabled) {
      this.render();
      return;
    }
    this.edit((s) => ({ ...s, [key]: { ...s[key], enabled: true } }), true);
  }

  /**
   * Apply a change to the active layer's style. `final` records it now;
   * otherwise it joins the open gesture, recorded at its end or after a pause.
   */
  private edit(fn: (s: LayerStyle) => LayerStyle, final: boolean): void {
    const l = this.store.activeLayer();
    if (!l) return;
    if (this.pending && this.pending.layerId !== l.id) this.commit();
    if (!this.pending) this.pending = { layerId: l.id, from: l.styles ?? null };
    const next = fn(l.styles ?? defaultStyle());
    l.styles = styleIsActive(next) ? next : null;
    this.shownStyle = l.styles;
    if (final) {
      this.commit();
      // A toggle or a preset changes which controls exist.
      this.render();
      this.onChange(false);
      return;
    }
    this.onChange(true);
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.commit();
      this.onChange(false);
    }, COMMIT_IDLE_MS);
  }

  /** Record the open gesture as one history step. */
  commit(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const p = this.pending;
    this.pending = null;
    if (!p) return;
    const l = this.store.layerById(p.layerId);
    if (!l || l.styles === p.from) return;
    const after = l.styles;
    l.styles = p.from;
    this.history.push();
    l.styles = after;
    this.shownStyle = after;
    // The layer list shows an fx tag, and the object finder keys on revision.
    this.store.emit();
  }

  /** Forget the open gesture without recording it. */
  private drop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }
}
