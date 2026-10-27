import type { DocState, Layer } from '../core/types';
import { DEFAULT_LIGHT, styleIsActive, styleItems, type GlobalLight, type LayerStyle } from './style';

/**
 * Document-level style operations: the global light, the style clipboard,
 * hiding every effect. Pure edits of a `DocState`; callers record history.
 */

export function usesGlobalLight(s: LayerStyle | null | undefined): boolean {
  return !!s && styleItems(s).some((e) => 'useGlobalLight' in e && e.useGlobalLight);
}

export function globalLightOf(doc: DocState): GlobalLight {
  return doc.globalLight ?? DEFAULT_LIGHT;
}

/**
 * Set the global light. Every style that follows it gets a new identity, which
 * is what tells the compositor's caches and the history that it looks different.
 */
export function setGlobalLight(doc: DocState, light: GlobalLight): void {
  const cur = globalLightOf(doc);
  if (cur.angle === light.angle && cur.altitude === light.altitude) return;
  doc.globalLight = { angle: light.angle, altitude: light.altitude };
  for (const l of doc.layers) if (usesGlobalLight(l.styles)) l.styles = { ...l.styles! };
}

/** The layer style clipboard (Copy / Paste Layer Style), for this session. */
let copied: LayerStyle | null = null;

export function copyLayerStyle(l: Layer): boolean {
  if (!l.styles) return false;
  copied = l.styles;
  return true;
}

export function hasCopiedStyle(): boolean {
  return copied !== null;
}

/** Paste onto `l`: shared, not copied, since a style is never mutated in place. */
export function pasteLayerStyle(l: Layer): boolean {
  if (!copied || l.kind === 'adjustment') return false;
  l.styles = copied;
  return true;
}

/** Hide or show the effects of every layer at once (Layer › Layer Style › Hide All Effects). */
export function setAllEffectsVisible(doc: DocState, visible: boolean): boolean {
  let changed = false;
  for (const l of doc.layers) {
    if (!l.styles || !styleItems(l.styles).length || l.styles.effectsVisible === visible) continue;
    l.styles = { ...l.styles, effectsVisible: visible };
    changed = true;
  }
  return changed;
}

/** Whether any layer shows effects right now. */
export function anyEffectsShown(doc: DocState): boolean {
  return doc.layers.some((l) => styleIsActive(l.styles) && l.styles.effectsVisible && styleItems(l.styles).some((e) => e.enabled));
}
