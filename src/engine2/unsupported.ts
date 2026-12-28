import { BLEND_MODES, type DocState, type Layer } from '../core/types';
import { liveEffects, styleIsActive } from '../effects/style';
import { extractInlineAdjustment, MAX_INLINE_GROUP_DEPTH } from './groupAdjustShader';
import { checkEngine2Support } from './support';

export interface Engine2Unsupported {
  reason: string;
  layerId?: number;
  layerName?: string;
}

/**
 * Inspect the entire document before routing to Engine 2 (Stage 3.4).
 *
 * Returns `null` only when Engine 2 can render the WHOLE document cleanly.
 * If anything is unsupported, returns a clear human-readable reason so the
 * entire document stays on the existing engine (never mixing two engines in
 * one picture) and the status bar explains why.
 */
export function engine2UnsupportedReason(doc: DocState): Engine2Unsupported | null {
  const env = checkEngine2Support();
  if (!env.supported) {
    return { reason: env.reason ?? 'Engine 2 unsupported in this browser' };
  }

  const byId = new Map<number, Layer>();
  for (const l of doc.layers) byId.set(l.id, l);

  for (const l of doc.layers) {
    if (!l.visible || l.opacity <= 0) continue;

    if (BLEND_MODES.indexOf(l.blend) < 0) {
      return { reason: `unsupported blend mode "${l.blend}"`, layerId: l.id, layerName: l.name };
    }

    // Check group nesting depth against inline register stack limit.
    let depth = 0;
    for (let p = l.parent; p != null; p = byId.get(p)?.parent) {
      depth++;
      if (depth > MAX_INLINE_GROUP_DEPTH) {
        return {
          reason: `group nesting exceeds ${MAX_INLINE_GROUP_DEPTH} levels`,
          layerId: l.id,
          layerName: l.name,
        };
      }
    }

    if (l.kind === 'adjustment') {
      if (!extractInlineAdjustment(l)) {
        const fid = l.adjustment?.filterId ?? 'unknown';
        return { reason: `adjustment "${fid}" not yet supported in Engine 2`, layerId: l.id, layerName: l.name };
      }
    }

    if (styleIsActive(l.styles)) {
      for (const fx of liveEffects(l.styles)) {
        if (fx.kind === 'bevelEmboss' || fx.kind === 'patternOverlay' || fx.kind === 'satin') {
          return {
            reason: `layer effect "${fx.kind}" not yet supported in Engine 2`,
            layerId: l.id,
            layerName: l.name,
          };
        }
      }
    }
  }

  return null;
}

/** Format a concise status-bar message when Engine 2 falls back to the current engine. */
export function formatEngine2FallbackMessage(refusal: Engine2Unsupported): string {
  const who = refusal.layerName ? ` (${refusal.layerName})` : '';
  return `Engine 2 fallback to current engine: ${refusal.reason}${who}.`;
}
