import type { ParamValues } from '../core/types';
import type { ColourMap, Filter } from './types';

/**
 * A colour adjustment sampled on a 33 × 33 × 33 grid, for the GPU renderers:
 * one shader path draws every adjustment that maps a colour to a colour, so a
 * new one is written once, here on the CPU, and not again in two shader
 * languages. Between nodes the shaders interpolate over tetrahedra, which
 * follow the planes where two channels are equal: the creases of any formula
 * built on the largest and smallest channel stay sharp.
 */
export const CUBE = 33;
export const CUBE_NODES = CUBE * CUBE * CUBE;

const cubes = new Map<string, Float32Array<ArrayBuffer>>();
const mergedCubes = new Map<string, Float32Array<ArrayBuffer>>();

/** RGBA floats, red fastest, then green, then blue; null for a filter that is not a colour map. */
export function cubeOf(f: Filter, values: ParamValues): Float32Array<ArrayBuffer> | null {
  if (!f.colourMap) return null;
  const key = f.id + JSON.stringify(values), known = cubes.get(key);
  if (known) return known;
  const map: ColourMap = f.colourMap(values), out = [0, 0, 0] as [number, number, number], n = CUBE - 1;
  const cube = new Float32Array(CUBE_NODES * 4);
  let i = 0;
  for (let b = 0; b < CUBE; b++) for (let g = 0; g < CUBE; g++) for (let r = 0; r < CUBE; r++) {
    map(r / n, g / n, b / n, out);
    for (let k = 0; k < 3; k++) cube[i++] = Math.min(1, Math.max(0, out[k]!));
    cube[i++] = 1;
  }
  // A dragged slider makes one of these per step: keep the last few only.
  if (cubes.size >= 24) cubes.delete(cubes.keys().next().value!);
  cubes.set(key, cube);
  return cube;
}

/**
 * 7.4: Compose 2+ consecutive colour-map adjustments into a single 33x33x33 3D LUT
 * so the GPU compositor evaluates the entire chain in one pass instead of N passes.
 */
export function mergedCubeOf(
  steps: readonly { filter: Filter; values: ParamValues }[],
): Float32Array<ArrayBuffer> | null {
  if (steps.length < 2) return null;
  let key = '';
  const maps: ColourMap[] = [];
  for (let s = 0; s < steps.length; s++) {
    const st = steps[s]!;
    if (!st.filter.colourMap) return null;
    key += (s ? '|' : '') + st.filter.id + JSON.stringify(st.values);
  }
  const known = mergedCubes.get(key);
  if (known) return known;
  for (const st of steps) maps.push(st.filter.colourMap!(st.values));
  const out = [0, 0, 0] as [number, number, number], n = CUBE - 1;
  const cube = new Float32Array(CUBE_NODES * 4);
  let i = 0;
  for (let b = 0; b < CUBE; b++) for (let g = 0; g < CUBE; g++) for (let r = 0; r < CUBE; r++) {
    out[0] = r / n; out[1] = g / n; out[2] = b / n;
    for (let m = 0; m < maps.length; m++) {
      maps[m]!(out[0], out[1], out[2], out);
      out[0] = Math.min(1, Math.max(0, out[0]));
      out[1] = Math.min(1, Math.max(0, out[1]));
      out[2] = Math.min(1, Math.max(0, out[2]));
    }
    cube[i++] = out[0]; cube[i++] = out[1]; cube[i++] = out[2]; cube[i++] = 1;
  }
  if (mergedCubes.size >= 24) mergedCubes.delete(mergedCubes.keys().next().value!);
  mergedCubes.set(key, cube);
  return cube;
}

/** The same grid as 10 bits a channel, four nodes to a `vec4u`. */
export function packCube(cube: Float32Array, into: Uint32Array, at: number): void {
  let packed = packedCubes.get(cube);
  if (!packed) packedCubes.set(cube, packed = pack(cube));
  into.set(packed, at);
}
/** Cubes are made once and never written again, but every frame uploads the ones it draws with. */
const packedCubes = new WeakMap<Float32Array, Uint32Array>();
function pack(cube: Float32Array): Uint32Array {
  const into = new Uint32Array(CUBE_NODES);
  for (let i = 0; i < CUBE_NODES; i++) {
    into[i] = (Math.round(cube[i * 4]! * 1023) | Math.round(cube[i * 4 + 1]! * 1023) << 10 | Math.round(cube[i * 4 + 2]! * 1023) << 20) >>> 0;
  }
  return into;
}
