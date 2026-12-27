import { persistSoon, recall, remember } from '../core/brush-memory';

/**
 * cpaint's way of drawing, laid over the brushes: the left button draws with a
 * black pencil (or the current colour, with the coloured pencil on), the right
 * button fills in the current colour, and the last colours used come up under
 * the pointer so the fill can be swapped for one of them in one click.
 *
 * Only state lives here. The app owns the right button and the popup; the
 * brushes read `pencilColour`.
 */
interface PaintModeState {
  on: boolean;
  /** The pencil draws in the current colour instead of black. */
  coloured: boolean;
  /** Most recent first, at most `RECENT` of them. */
  recent: string[];
  /** cpaint's gap fill: a line that does not quite close still holds the fill. */
  gapFill: boolean;
  /** The widest gap closed, in pixels. */
  gapSize: number;
  /** The fill reads the active layer's whole group, not the layer alone. */
  groupReference: boolean;
  /** What the mode picks up when it is switched on. */
  pen: PaintModePen;
}

export type PaintModePen = 'pixel' | 'ink' | 'sai';

const RECENT = 3;

const stored = recall<PaintModeState>('paint-mode', { on: false, coloured: false, recent: [], gapFill: false, gapSize: 4, groupReference: true, pen: 'pixel' });
export const paintMode: PaintModeState = {
  on: stored.on,
  pen: stored.pen === 'ink' || stored.pen === 'sai' ? stored.pen : 'pixel',
  coloured: stored.coloured,
  gapFill: stored.gapFill,
  gapSize: Math.max(1, Math.min(20, Math.round(stored.gapSize))),
  groupReference: stored.groupReference,
  recent: Array.isArray(stored.recent) ? stored.recent.filter((c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)).slice(0, RECENT + 1) : [],
};
remember('paint-mode', () => paintMode);

/** The tools the mode's right-button fill works under; the brushes among them draw as cpaint's pencil. */
export const PAINT_MODE_BRUSHES: ReadonlySet<string> = new Set(['pixel-brush', 'ink-pen', 'sai-pen', 'spline-brush', 'brush', 'feather-brush', 'cel-shadow', 'cel-highlight']);

/** The pencil's colour while the mode is on: black, or the colour mixed. */
export function pencilColour(current: string): string {
  return paintMode.coloured ? current : '#000000';
}

/** A colour was just put down: it goes to the front of the recent ones. */
export function noteColour(colour: string): void {
  const c = colour.toLowerCase();
  paintMode.recent = [c, ...paintMode.recent.filter((r) => r !== c)].slice(0, RECENT + 1);
  persistSoon();
}

/** The colours to offer after a fill in `used`: the others used last. */
export function offeredColours(used: string): string[] {
  const c = used.toLowerCase();
  return paintMode.recent.filter((r) => r !== c).slice(0, RECENT);
}

export function setPaintMode(next: Partial<Omit<PaintModeState, 'recent'>>): void {
  Object.assign(paintMode, next);
  persistSoon();
}
