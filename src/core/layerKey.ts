import type { Layer } from './types';

/** How one site names a layer's pixels, mask and styles in its own cache. */
export interface LayerIds {
  pixels(l: Layer): unknown;
  mask(l: Layer): unknown;
  styles(l: Layer): unknown;
}

/**
 * The 18 fields that decide what a layer contributes to a picture, written into
 * `key` from `at`, returning the position after them.
 *
 * They were copied into seven places, each with its own variants: a field added
 * to one copy left the others caching a picture that had changed, which is a
 * class of bug no test sees and every user hits as a stale frame. Each site
 * names pixels, mask and styles its own way through `ids`, and appends after
 * these what only it needs.
 *
 * Written by index into a caller's array: the compositor's signature is rebuilt
 * on every interactive frame and is sized once at its exact length.
 */
export function layerKeyAt(key: unknown[], at: number, l: Layer, ids: LayerIds): number {
  key[at++] = l.id;
  key[at++] = ids.pixels(l);
  key[at++] = ids.mask(l);
  key[at++] = l.maskEnabled;
  key[at++] = l.visible;
  key[at++] = l.opacity;
  key[at++] = l.blend;
  key[at++] = l.x;
  key[at++] = l.y;
  key[at++] = l.scaleX;
  key[at++] = l.scaleY;
  key[at++] = l.rotation;
  key[at++] = ids.styles(l);
  key[at++] = l.kind;
  key[at++] = l.parent ?? null;
  key[at++] = l.clip === true;
  key[at++] = l.passThrough !== false;
  key[at++] = l.adjustment ? JSON.stringify(l.adjustment) : null;
  return at;
}

/** The same fields, appended to `key`, whose length may grow. */
export function layerKey(key: unknown[], l: Layer, ids: LayerIds): unknown[] {
  layerKeyAt(key, key.length, l, ids);
  return key;
}
