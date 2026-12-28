import type { History } from '../core/history';
import type { Store } from '../core/store';
import { BLEND_LABELS, BLEND_MODES, type BlendMode, type Layer } from '../core/types';
import { globalLightOf, setGlobalLight } from '../effects/ops';
import {
  addItem, CONTOURS, defaultEffect, EFFECT_KINDS, EFFECT_LABELS, GRADIENT_PRESETS, GRADIENT_STYLES, itemLabel,
  MAX_INSTANCES, MULTI_KINDS, PATTERNS, patchItem, removeItem, sampleGradient, STYLE_PRESETS, styleIsActive,
  type Effect, type EffectKind, type FxPaint, type GlobalLight, type GradientDef, type LayerStyle,
} from '../effects/style';
import { button, checkbox, el } from './controls';

/**
 * The Layer Style dialog, laid out as Photoshop's (and PhotoCraft's): the
 * list of effects on the left, each with its checkbox and, for the kinds that
 * stack, a "+" that adds another instance; the selected effect's settings on
 * the right. Changes preview live on the canvas; OK records them as one
 * history step, Cancel puts everything back.
 *
 * The global light is edited from any effect set to Use Global Light, as in
 * Photoshop, and moves every such effect in the document.
 */

export interface LayerStyleDeps {
  store: Store;
  history: History;
  /** Redraw: `true` for a fast frame while something is being dragged. */
  refresh(fast: boolean): void;
  status(text: string): void;
}

/** What to show when the dialog opens. */
export type StyleFocus = { kind: EffectKind; index?: number } | 'blending' | 'styles';

type Sel = { at: 'styles' } | { at: 'blending' } | { at: 'item'; index: number };

const BLEND_OPTIONS = BLEND_MODES.map((b) => ({ value: b, label: BLEND_LABELS[b] }));
const CONTOUR_OPTIONS = CONTOURS.map((c) => ({ value: c.id, label: c.label }));

let openDialog: { close(): void } | null = null;

export function openLayerStyle(deps: LayerStyleDeps, layer: Layer, focus: StyleFocus = 'blending'): void {
  openDialog?.close();
  if (layer.kind === 'adjustment') { deps.status('Adjustment layers have no layer style.'); return; }
  const { store, history } = deps;
  const doc = store.doc;

  const original = { styles: layer.styles ?? null, opacity: layer.opacity, blend: layer.blend, light: globalLightOf(doc) };
  let work: LayerStyle = layer.styles ?? { fillOpacity: 1, effectsVisible: true, items: [] };
  let opacity = layer.opacity;
  let blend: BlendMode = layer.blend;
  let light: GlobalLight = original.light;
  let preview = true;
  let sel: Sel = { at: 'blending' };

  if (focus === 'styles') sel = { at: 'styles' };
  else if (focus !== 'blending') {
    const at = focus.index ?? work.items.findIndex((e) => e.kind === focus.kind);
    if (at >= 0 && work.items[at]?.kind === focus.kind) {
      // Opening on an effect switches it on, as picking it from the fx menu does.
      if (!work.items[at]!.enabled) work = patchItem(work, at, { enabled: true });
      sel = { at: 'item', index: at };
    } else {
      const added = addItem(work, focus.kind);
      if (added) { work = added.style; sel = { at: 'item', index: added.index }; }
    }
  }

  // ------------------------------------------------------------- preview

  let settle: number | null = null;
  const show = (fast = true): void => {
    const on = preview;
    layer.styles = on ? (work.items.length || work.fillOpacity < 1 ? work : null) : original.styles;
    layer.opacity = on ? opacity : original.opacity;
    layer.blend = on ? blend : original.blend;
    setGlobalLight(doc, on ? light : original.light);
    deps.refresh(fast);
    if (settle !== null) clearTimeout(settle);
    settle = window.setTimeout(() => { settle = null; deps.refresh(false); }, 180);
  };
  const restore = (): void => {
    layer.styles = original.styles;
    layer.opacity = original.opacity;
    layer.blend = original.blend;
    setGlobalLight(doc, original.light);
  };

  const update = (next: LayerStyle, rebuild = false): void => {
    work = next;
    show();
    if (rebuild) render(); else renderList();
  };

  // ---------------------------------------------------------------- DOM

  const overlay = el('div', 'ls-overlay');
  const card = el('div', 'ls-dialog');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', 'Layer Style');
  const title = el('div', 'ls-title', `Layer Style — ${layer.name}`);
  const listEl = el('div', 'ls-list');
  const pane = el('div', 'ls-pane');
  const side = el('div', 'ls-side');
  const body = el('div', 'ls-body');
  body.append(listEl, pane, side);
  card.append(title, body);
  overlay.appendChild(card);

  const ok = button('OK', () => finish(true), 'chip accent');
  const cancel = button('Cancel', () => finish(false), 'chip');
  const previewBox = checkbox('Preview', true, (v) => { preview = v; show(false); });
  side.append(ok, cancel, previewBox);

  // Dragged by the title, so it can be moved off what it is styling.
  title.addEventListener('pointerdown', (ev) => {
    const r = card.getBoundingClientRect();
    const dx = ev.clientX - r.left, dy = ev.clientY - r.top;
    title.setPointerCapture(ev.pointerId);
    const move = (e: PointerEvent): void => {
      card.style.left = `${Math.max(0, e.clientX - dx)}px`;
      card.style.top = `${Math.max(0, e.clientY - dy)}px`;
      card.style.transform = 'none';
    };
    const up = (): void => { title.removeEventListener('pointermove', move); title.removeEventListener('pointerup', up); };
    title.addEventListener('pointermove', move);
    title.addEventListener('pointerup', up);
  });

  function renderList(): void {
    listEl.textContent = '';
    const entry = (label: string, s: Sel, active: boolean, extra?: HTMLElement[]): HTMLElement => {
      const r = el('div', 'ls-row');
      if (active) r.classList.add('on');
      const name = el('span', 'ls-name', label);
      r.appendChild(name);
      if (extra) r.prepend(...extra);
      r.addEventListener('click', (ev) => {
        if ((ev.target as HTMLElement).closest('input, button')) return;
        sel = s;
        render();
      });
      return r;
    };
    listEl.appendChild(entry('Styles', { at: 'styles' }, sel.at === 'styles'));
    listEl.appendChild(entry('Blending Options', { at: 'blending' }, sel.at === 'blending'));
    for (const kind of EFFECT_KINDS) {
      const indices = work.items.map((e, i) => (e.kind === kind ? i : -1)).filter((i) => i >= 0);
      const rows = indices.length ? indices : [-1];
      for (const i of rows) {
        const box = el('input');
        box.type = 'checkbox';
        box.checked = i >= 0 && work.items[i]!.enabled;
        box.setAttribute('aria-label', `${EFFECT_LABELS[kind]} on`);
        box.addEventListener('change', () => {
          if (i < 0) {
            const added = addItem(work, kind);
            if (!added) return;
            sel = { at: 'item', index: added.index };
            update(added.style, true);
          } else {
            sel = { at: 'item', index: i };
            update(patchItem(work, i, { enabled: box.checked }), true);
          }
        });
        const label = i >= 0 ? itemLabel(work, i) : EFFECT_LABELS[kind];
        const parts: HTMLElement[] = [box];
        const r = entry(label, i >= 0 ? { at: 'item', index: i } : { at: 'item', index: -1 }, sel.at === 'item' && sel.index === i && i >= 0, parts);
        if (i < 0) {
          r.classList.add('absent');
          r.addEventListener('click', (ev) => {
            if ((ev.target as HTMLElement).closest('input, button')) return;
            const added = addItem(work, kind);
            if (!added) return;
            sel = { at: 'item', index: added.index };
            update(added.style, true);
          });
        }
        if (MULTI_KINDS.has(kind) && i >= 0) {
          const plus = button('+', () => {
            const added = addItem(work, kind, i, { ...work.items[i]! });
            if (!added) { deps.status(`At most ${MAX_INSTANCES} of each effect.`); return; }
            sel = { at: 'item', index: added.index };
            update(added.style, true);
          }, 'ls-plus', `Add another ${EFFECT_LABELS[kind]}`);
          r.appendChild(plus);
        }
        listEl.appendChild(r);
      }
    }
  }

  function render(): void {
    renderList();
    pane.textContent = '';
    if (sel.at === 'styles') return renderStyles();
    if (sel.at === 'blending') return renderBlending();
    const e = work.items[sel.index];
    if (!e) { sel = { at: 'blending' }; return renderBlending(); }
    renderEffect(sel.index, e);
  }

  // ------------------------------------------------------------ panes

  function renderStyles(): void {
    pane.appendChild(el('h3', 'ls-head', 'Styles'));
    const grid = el('div', 'ls-presets');
    for (const p of STYLE_PRESETS) {
      grid.appendChild(button(p.label, () => {
        const made = p.make();
        update({ ...made, fillOpacity: work.fillOpacity }, true);
      }, 'chip', `Replace the effects with ${p.label}`));
    }
    grid.appendChild(button('No effects', () => update({ ...work, items: [] }, true), 'chip', 'Remove every effect'));
    pane.appendChild(grid);
  }

  function renderBlending(): void {
    pane.appendChild(el('h3', 'ls-head', 'Blending Options'));
    pane.appendChild(el('div', 'ls-sub', 'General Blending'));
    pane.appendChild(choice('Blend Mode', BLEND_OPTIONS, blend, (v) => { blend = v as BlendMode; show(); }));
    pane.appendChild(range('Opacity', Math.round(opacity * 100), 0, 100, 1, '%', (n) => { opacity = n / 100; show(); }));
    pane.appendChild(el('div', 'ls-sub', 'Advanced Blending'));
    pane.appendChild(range('Fill Opacity', Math.round(work.fillOpacity * 100), 0, 100, 1, '%', (n) => {
      work = { ...work, fillOpacity: n / 100 };
      show();
    }));
    pane.appendChild(el('p', 'hint', 'Fill opacity fades the layer\'s own pixels and leaves its effects as they are.'));
    pane.appendChild(el('div', 'ls-sub', 'Global Light'));
    lightFields(pane, true, true);
  }

  function renderEffect(index: number, e: Effect): void {
    const head = el('div', 'ls-headrow');
    head.appendChild(el('h3', 'ls-head', itemLabel(work, index)));
    const same = work.items.map((x, i) => (x.kind === e.kind ? i : -1)).filter((i) => i >= 0);
    const pos = same.indexOf(index);
    const tools = el('div', 'ls-tools');
    if (same.length > 1) {
      const up = button('↑', () => swap(index, same[pos - 1]), 'chip', 'Move this effect up');
      const down = button('↓', () => swap(index, same[pos + 1]), 'chip', 'Move this effect down');
      up.disabled = pos === 0;
      down.disabled = pos === same.length - 1;
      tools.append(up, down);
    }
    tools.appendChild(button('Reset', () => {
      update(patchItem(work, index, { ...defaultEffect(e.kind) }), true);
    }, 'chip', 'Photoshop\'s default settings for this effect'));
    tools.appendChild(button('Delete', () => {
      update(removeItem(work, index), false);
      sel = { at: 'blending' };
      render();
    }, 'chip', 'Remove this effect'));
    head.appendChild(tools);
    pane.appendChild(head);

    const set = (patch: Partial<Effect>, rebuild = false): void => update(patchItem(work, index, patch), rebuild);
    const f = (key: string): unknown => (e as unknown as Record<string, unknown>)[key];
    const blendField = (key = 'blend', label = 'Blend Mode'): HTMLElement =>
      choice(label, BLEND_OPTIONS, String(f(key)), (v) => set({ [key]: v } as Partial<Effect>));
    const opacityField = (key = 'opacity', label = 'Opacity'): HTMLElement =>
      range(label, Math.round(Number(f(key)) * 100), 0, 100, 1, '%', (n) => set({ [key]: n / 100 } as Partial<Effect>));
    const colorF = (key = 'color', label = 'Color'): HTMLElement => colorInput(label, String(f(key)), (v) => set({ [key]: v } as Partial<Effect>));
    const num = (key: string, label: string, min: number, max: number, unit = ' px', step = 1): HTMLElement =>
      range(label, Number(f(key)), min, max, step, unit, (n) => set({ [key]: n } as Partial<Effect>));
    const contour = (key = 'contour', label = 'Contour'): HTMLElement =>
      choice(label, CONTOUR_OPTIONS, String(f(key)), (v) => set({ [key]: v } as Partial<Effect>));
    const sub = (t: string): HTMLElement => el('div', 'ls-sub', t);

    switch (e.kind) {
      case 'dropShadow':
      case 'innerShadow': {
        pane.append(sub('Structure'), blendField(), colorF(), opacityField());
        effectLight(e, set);
        pane.append(
          num('distance', 'Distance', 0, 300),
          num(e.kind === 'dropShadow' ? 'spread' : 'choke', e.kind === 'dropShadow' ? 'Spread' : 'Choke', 0, 100, '%'),
          num('size', 'Size', 0, 250),
          sub('Quality'), contour(),
        );
        if (e.kind === 'dropShadow') pane.append(checkbox('Layer Knocks Out Drop Shadow', e.knockout, (v) => set({ knockout: v })));
        break;
      }
      case 'outerGlow':
      case 'innerGlow': {
        pane.append(sub('Structure'), blendField(), opacityField());
        pane.append(choice('Fill', [{ value: 'color', label: 'Color' }, { value: 'gradient', label: 'Gradient' }], e.fill, (v) => set({ fill: v as 'color' | 'gradient' }, true)));
        if (e.fill === 'color') pane.append(colorF());
        else pane.append(gradientEditor('Gradient', e.gradient, (g) => set({ gradient: g })));
        pane.append(sub('Elements'), choice('Technique', [{ value: 'softer', label: 'Softer' }, { value: 'precise', label: 'Precise' }], e.technique, (v) => set({ technique: v as 'softer' | 'precise' })));
        if (e.kind === 'innerGlow') pane.append(choice('Source', [{ value: 'center', label: 'Center' }, { value: 'edge', label: 'Edge' }], e.source, (v) => set({ source: v as 'center' | 'edge' })));
        pane.append(
          num(e.kind === 'outerGlow' ? 'spread' : 'choke', e.kind === 'outerGlow' ? 'Spread' : 'Choke', 0, 100, '%'),
          num('size', 'Size', 0, 250),
          sub('Quality'), contour(),
        );
        break;
      }
      case 'satin':
        pane.append(
          sub('Structure'), blendField(), colorF(), opacityField(),
          range('Angle', e.angle, -180, 180, 1, '°', (n) => set({ angle: n })),
          num('distance', 'Distance', 0, 250), num('size', 'Size', 0, 250),
          contour(), checkbox('Invert', e.invert, (v) => set({ invert: v })),
        );
        break;
      case 'bevelEmboss':
        pane.append(
          sub('Structure'),
          choice('Style', [
            { value: 'inner', label: 'Inner Bevel' }, { value: 'outer', label: 'Outer Bevel' },
            { value: 'emboss', label: 'Emboss' }, { value: 'pillow', label: 'Pillow Emboss' },
          ], e.style, (v) => set({ style: v as typeof e.style })),
          choice('Technique', [
            { value: 'smooth', label: 'Smooth' }, { value: 'chiselHard', label: 'Chisel Hard' }, { value: 'chiselSoft', label: 'Chisel Soft' },
          ], e.technique, (v) => set({ technique: v as typeof e.technique })),
          num('depth', 'Depth', 1, 1000, '%'),
          choice('Direction', [{ value: 'up', label: 'Up' }, { value: 'down', label: 'Down' }], e.direction, (v) => set({ direction: v as 'up' | 'down' })),
          num('size', 'Size', 0, 250), num('soften', 'Soften', 0, 16),
          contour('contour', 'Contour'), sub('Shading'),
        );
        effectLight(e, set, true);
        pane.append(
          contour('gloss', 'Gloss Contour'),
          blendField('highlightBlend', 'Highlight Mode'), colorF('highlightColor', 'Highlight Color'), opacityField('highlightOpacity', 'Highlight Opacity'),
          blendField('shadowBlend', 'Shadow Mode'), colorF('shadowColor', 'Shadow Color'), opacityField('shadowOpacity', 'Shadow Opacity'),
        );
        break;
      case 'stroke':
        pane.append(
          sub('Structure'), num('size', 'Size', 1, 250),
          choice('Position', [{ value: 'outside', label: 'Outside' }, { value: 'inside', label: 'Inside' }, { value: 'center', label: 'Center' }],
            e.position, (v) => set({ position: v as typeof e.position })),
          blendField(), opacityField(),
          sub('Fill'), paintEditor(e.paint, (p, rebuild) => set({ paint: p }, rebuild)),
        );
        break;
      case 'colorOverlay':
        pane.append(sub('Color'), blendField(), colorF(), opacityField());
        break;
      case 'gradientOverlay':
        pane.append(
          sub('Gradient'), blendField(), opacityField(),
          gradientEditor('Gradient', e.gradient, (g) => set({ gradient: g })),
          checkbox('Reverse', e.reverse, (v) => set({ reverse: v })),
          choice('Style', GRADIENT_STYLES, e.style, (v) => set({ style: v as typeof e.style })),
          range('Angle', e.angle, -180, 180, 1, '°', (n) => set({ angle: n })),
          num('scale', 'Scale', 10, 150, '%'),
        );
        break;
      case 'patternOverlay':
        pane.append(
          sub('Pattern'), blendField(), opacityField(),
          choice('Pattern', PATTERNS.map((p) => ({ value: p.id, label: p.label })), e.pattern, (v) => set({ pattern: v })),
          num('scale', 'Scale', 1, 1000, '%'),
        );
        break;
    }
  }

  /** Angle (and altitude) of an effect, or of the global light when it uses it. */
  function effectLight(e: Effect, set: (p: Partial<Effect>, rebuild?: boolean) => void, altitude = false): void {
    const usesGlobal = 'useGlobalLight' in e && e.useGlobalLight;
    if (usesGlobal) lightFields(pane, altitude, false);
    else {
      pane.append(range('Angle', Number((e as { angle: number }).angle), -180, 180, 1, '°', (n) => set({ angle: n } as Partial<Effect>)));
      if (altitude) pane.append(range('Altitude', Number((e as { altitude: number }).altitude), 0, 90, 1, '°', (n) => set({ altitude: n } as Partial<Effect>)));
    }
    if ('useGlobalLight' in e) {
      pane.append(checkbox('Use Global Light', usesGlobal, (v) => {
        // Switching to the global light keeps the look by adopting this angle as it.
        if (!v) set({ useGlobalLight: false, angle: light.angle, ...(altitude ? { altitude: light.altitude } : {}) } as Partial<Effect>, true);
        else set({ useGlobalLight: true } as Partial<Effect>, true);
      }));
    }
  }

  function lightFields(host: HTMLElement, altitude: boolean, header: boolean): void {
    if (header) host.appendChild(el('p', 'hint', 'Shared by every effect set to Use Global Light, in every layer.'));
    host.appendChild(range('Angle', light.angle, -180, 180, 1, '°', (n) => { light = { ...light, angle: n }; show(); }));
    if (altitude) host.appendChild(range('Altitude', light.altitude, 0, 90, 1, '°', (n) => { light = { ...light, altitude: n }; show(); }));
  }

  function swap(a: number, b: number | undefined): void {
    if (b === undefined) return;
    const items = [...work.items];
    [items[a], items[b]] = [items[b]!, items[a]!];
    work = { ...work, items };
    sel = { at: 'item', index: b };
    show();
    render();
  }

  // ------------------------------------------------------------ fields

  function range(label: string, value: number, min: number, max: number, step: number, unit: string, onInput: (n: number) => void): HTMLElement {
    const r = el('label', 'ls-field');
    r.appendChild(el('span', 'ls-label', label));
    const slider = el('input');
    slider.type = 'range';
    slider.min = String(min); slider.max = String(max); slider.step = String(step);
    slider.value = String(value);
    slider.setAttribute('aria-label', label);
    const box = el('input');
    box.type = 'number';
    box.className = 'ls-num';
    box.min = String(min); box.max = String(max); box.step = String(step);
    box.value = String(value);
    box.setAttribute('aria-label', `${label} value`);
    slider.addEventListener('input', () => { box.value = slider.value; onInput(Number(slider.value)); });
    box.addEventListener('input', () => {
      const n = Number(box.value);
      if (!Number.isFinite(n)) return;
      const c = Math.min(max, Math.max(min, n));
      slider.value = String(c);
      onInput(c);
    });
    r.append(slider, box, el('span', 'ls-unit', unit.trim()));
    return r;
  }

  function choice(label: string, options: readonly { value: string; label: string }[], value: string, onChange: (v: string) => void): HTMLElement {
    const r = el('label', 'ls-field');
    r.appendChild(el('span', 'ls-label', label));
    const s = el('select');
    for (const o of options) {
      const opt = el('option');
      opt.value = o.value;
      opt.textContent = o.label;
      s.appendChild(opt);
    }
    s.value = value;
    s.setAttribute('aria-label', label);
    s.addEventListener('change', () => onChange(s.value));
    r.appendChild(s);
    return r;
  }

  function colorInput(label: string, value: string, onInput: (v: string) => void): HTMLElement {
    const r = el('label', 'ls-field');
    r.appendChild(el('span', 'ls-label', label));
    const c = el('input');
    c.type = 'color';
    c.className = 'colorpick';
    c.value = value;
    c.setAttribute('aria-label', label);
    c.addEventListener('input', () => onInput(c.value));
    r.appendChild(c);
    return r;
  }

  /** A gradient: a preset to start from, then each stop's colour, over a preview strip. */
  function gradientEditor(label: string, g: GradientDef, onChange: (g: GradientDef) => void): HTMLElement {
    const wrap = el('div', 'ls-gradient');
    const strip = el('canvas', 'ls-strip');
    strip.width = 200; strip.height = 14;
    const paintStrip = (def: GradientDef): void => {
      const x = strip.getContext('2d')!;
      const img = x.createImageData(200, 14);
      for (let i = 0; i < 200; i++) {
        const [r, gg, b, a] = sampleGradient(def, i / 199);
        for (let y = 0; y < 14; y++) {
          const checker = ((i >> 3) + (y >> 3)) % 2 ? 200 : 255;
          const o = (y * 200 + i) * 4, k = a / 255;
          img.data[o] = r * k + checker * (1 - k); img.data[o + 1] = gg * k + checker * (1 - k); img.data[o + 2] = b * k + checker * (1 - k); img.data[o + 3] = 255;
        }
      }
      x.putImageData(img, 0, 0);
    };
    let cur = g;
    paintStrip(cur);
    wrap.appendChild(choice(label, [{ value: '', label: 'Preset…' }, ...GRADIENT_PRESETS.map((p) => ({ value: p.id, label: p.label }))], '', (v) => {
      const p = GRADIENT_PRESETS.find((x) => x.id === v);
      if (!p) return;
      cur = p.make();
      onChange(cur);
      render();
    }));
    wrap.appendChild(strip);
    const stops = el('div', 'ls-stops');
    cur.stops.forEach((s, i) => {
      const c = el('input');
      c.type = 'color';
      c.className = 'colorpick';
      c.value = s.color;
      c.title = `Stop ${i + 1} at ${Math.round(s.at * 100)}%`;
      c.setAttribute('aria-label', c.title);
      c.addEventListener('input', () => {
        cur = { stops: cur.stops.map((x, j) => (j === i ? { ...x, color: c.value } : x)) };
        paintStrip(cur);
        onChange(cur);
      });
      stops.appendChild(c);
    });
    wrap.appendChild(stops);
    return wrap;
  }

  function paintEditor(p: FxPaint, onChange: (p: FxPaint, rebuild: boolean) => void): HTMLElement {
    let cur = p;
    const update = (next: FxPaint, rebuild: boolean): void => { cur = next; onChange(next, rebuild); };
    const wrap = el('div', 'ls-paint');
    wrap.appendChild(choice('Fill Type', [{ value: 'color', label: 'Color' }, { value: 'gradient', label: 'Gradient' }, { value: 'pattern', label: 'Pattern' }], cur.type, (v) => {
      const next: FxPaint = v === 'gradient'
        ? { type: 'gradient', gradient: GRADIENT_PRESETS[0]!.make(), style: 'linear', angle: 90, scale: 100, reverse: false }
        : v === 'pattern' ? { type: 'pattern', pattern: 'checker', scale: 100 } : { type: 'color', color: '#000000' };
      update(next, true);
    }));
    if (cur.type === 'color') wrap.appendChild(colorInput('Color', cur.color, (v) => { if (cur.type === 'color') update({ ...cur, color: v }, false); }));
    else if (cur.type === 'gradient') {
      wrap.append(
        gradientEditor('Gradient', cur.gradient, (g) => { if (cur.type === 'gradient') update({ ...cur, gradient: g }, false); }),
        checkbox('Reverse', cur.reverse, (v) => { if (cur.type === 'gradient') update({ ...cur, reverse: v }, false); }),
        choice('Style', GRADIENT_STYLES, cur.style, (v) => { if (cur.type === 'gradient') update({ ...cur, style: v as typeof cur.style }, false); }),
        range('Angle', cur.angle, -180, 180, 1, '°', (n) => { if (cur.type === 'gradient') update({ ...cur, angle: n }, false); }),
        range('Scale', cur.scale, 10, 150, 1, '%', (n) => { if (cur.type === 'gradient') update({ ...cur, scale: n }, false); }),
      );
    } else {
      wrap.append(
        choice('Pattern', PATTERNS.map((x) => ({ value: x.id, label: x.label })), cur.pattern, (v) => { if (cur.type === 'pattern') update({ ...cur, pattern: v }, false); }),
        range('Scale', cur.scale, 1, 1000, 1, '%', (n) => { if (cur.type === 'pattern') update({ ...cur, scale: n }, false); }),
      );
    }
    return wrap;
  }

  // ------------------------------------------------------------ closing

  const onKey = (ev: KeyboardEvent): void => {
    // Captured first, so the app's own shortcuts never see keys meant for the dialog.
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); return; }
    if (ev.key === 'Enter' && !(ev.target instanceof HTMLSelectElement)) { ev.preventDefault(); ev.stopPropagation(); finish(true); return; }
    const t = ev.target;
    if (t instanceof HTMLElement && card.contains(t)) ev.stopPropagation();
  };

  function finish(apply: boolean): void {
    if (settle !== null) clearTimeout(settle);
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    openDialog = null;
    const finalStyle = work.items.length || work.fillOpacity < 1 ? work : null;
    restore();
    const changed = finalStyle !== original.styles || opacity !== original.opacity || blend !== original.blend
      || light.angle !== original.light.angle || light.altitude !== original.light.altitude;
    if (apply && changed && store.doc.layers.includes(layer)) {
      history.push('Layer Style');
      layer.styles = finalStyle;
      layer.opacity = opacity;
      layer.blend = blend;
      setGlobalLight(store.doc, light);
      store.emit();
      deps.status(styleIsActive(finalStyle) ? 'Layer style applied.' : 'Layer style removed.');
    }
    deps.refresh(false);
  }

  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(overlay);
  openDialog = { close: () => finish(false) };
  render();
  show(false);
}
