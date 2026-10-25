import { defaultBrush, featherBrush, type BrushSettings } from './brush';

/**
 * The four folders a brush panel is normally sorted into.
 *
 * The same four photocraft ships, which are in turn Photoshop's default brush
 * folders. Keeping the names means "Soft Round" and "Airbrush Soft" mean here
 * what they mean everywhere else, instead of being this app's own dialect.
 */
export type BrushGroup = 'General' | 'Dry Media' | 'Wet Media' | 'Special Effects' | 'Feather';

export const BRUSH_GROUPS: readonly BrushGroup[] = [
  'General',
  'Dry Media',
  'Wet Media',
  'Special Effects',
  'Feather',
];

/**
 * A named brush, as plain settings.
 *
 * A preset is data rather than a class, so it can be written down, compared and
 * copied the way any other settings object can. What it does *not* carry is the
 * colour: picking a brush in the middle of a painting job must not repaint the
 * palette, so a preset is applied over the defaults and the colour is kept from
 * whatever was there.
 *
 * Every preset is a whole brush rather than a patch. Switching from a scattered
 * spray to a hard round has to leave the scatter behind, and a preset that only
 * set the fields it cared about would carry it over.
 *
 * The names and the numbers in them are photocraft's, which are Photoshop's
 * default folders: Caligraphy Flat, Wax Crayon, Watercolor Wash and the rest
 * are meant to be the brush somebody already knows. Where photocraft's version
 * leans on something this engine does not draw — a sampled chalk or sponge tip,
 * a paper texture, a fade over 600 steps — the preset keeps the name and says
 * here what stands in for it, so the difference is written down rather than
 * being something to discover while painting.
 */
export interface BrushPreset {
  readonly name: string;
  readonly group: BrushGroup;
  readonly settings: Partial<BrushSettings>;
}

/** A preset's settings, over the defaults everything shares. */
function preset(over: Partial<BrushSettings>): Partial<BrushSettings> {
  return { ...defaultBrush(), ...over };
}

export const BRUSH_PRESETS: readonly BrushPreset[] = [
  // ------------------------------------------------------------------ general
  {
    name: 'Hard Round',
    group: 'General',
    settings: preset({ size: 30, hardness: 1, spacing: 0.1, smoothing: 0.25, pressureSize: false }),
  },
  {
    name: 'Soft Round',
    group: 'General',
    settings: preset({ size: 45, hardness: 0, spacing: 0.1, smoothing: 0.25, pressureSize: false }),
  },
  {
    name: 'Hard Round Pressure Size',
    group: 'General',
    settings: preset({ size: 30, hardness: 1, spacing: 0.1, pressureSize: true }),
  },
  {
    name: 'Soft Round Pressure Opacity',
    group: 'General',
    settings: preset({ size: 45, hardness: 0, spacing: 0.12, pressureOpacity: true, pressureSize: false }),
  },

  {
    // Photocraft's own flat nib, numbers and all: a 45° tip a fifth as wide as
    // it is long. The angle is fixed rather than following the stroke, which is
    // the whole point of a calligraphy nib — a drag across the flat side is a
    // hairline, a drag along it is a band, and the nib does not turn to even
    // that out.
    name: 'Calligraphy Flat',
    group: 'General',
    settings: preset({ size: 28, hardness: 1, roundness: 0.2, angle: 45, spacing: 0.05 }),
  },

  // ---------------------------------------------------------------- dry media
  {
    name: 'Hard Pencil',
    group: 'Dry Media',
    settings: preset({ size: 3, hardness: 1, aliased: true, spacing: 0.1, smoothing: 0.1 }),
  },
  {
    name: 'Soft Pencil',
    group: 'Dry Media',
    settings: preset({
      size: 7, hardness: 0.55, spacing: 0.08, scatter: 0.1,
      pressureSize: true, pressureOpacity: true,
    }),
  },
  {
    // Photocraft's Charcoal holds a sampled chalk stick whose angle follows the
    // stroke and whose size follows the press. There is no sampled tip here, so
    // the stand-in is a round tip flattened to 0.75 and jittered: the same
    // behaviour, drawn with the shapes this engine has.
    name: 'Charcoal',
    group: 'Dry Media',
    settings: preset({
      size: 26, hardness: 0.3, opacity: 0.8, flow: 0.5, spacing: 0.12,
      roundness: 0.75, angleFollowsStroke: true, sizeJitter: 0.15,
      scatter: 0.45, pressureSize: true, smoothing: 0.2,
    }),
  },
  {
    // Wax Crayon: 0.7 roundness and a stroke-following angle, minus the grain
    // photocraft stipples into every tip.
    name: 'Wax Crayon',
    group: 'Dry Media',
    settings: preset({
      size: 22, hardness: 0.85, roundness: 0.7, spacing: 0.08,
      angleFollowsStroke: true, pressureSize: false, smoothing: 0.2,
    }),
  },

  // ---------------------------------------------------------------- wet media
  {
    name: 'Airbrush Soft',
    group: 'Wet Media',
    settings: preset({
      size: 80, hardness: 0, flow: 0.08, spacing: 0.1, buildUp: true, buildUpRate: 24,
      pressureSize: false, smoothing: 0.3,
    }),
  },
  {
    name: 'Airbrush Pressure Flow',
    group: 'Wet Media',
    settings: preset({
      size: 120, hardness: 0, flow: 0.15, spacing: 0.1, buildUp: true, buildUpRate: 30,
      pressureFlow: true, pressureSize: false,
    }),
  },
  {
    name: 'Marker',
    group: 'Wet Media',
    settings: preset({ size: 18, hardness: 0.85, opacity: 0.85, flow: 1, spacing: 0.06, pressureSize: false }),
  },
  {
    // Watercolour pooling at its own edge. Photocraft adds a paper texture on
    // top; the pooling is the part that can be carried over exactly.
    name: 'Watercolor Wet Edges',
    group: 'Wet Media',
    settings: preset({ size: 60, hardness: 0.3, spacing: 0.12, wetEdges: true, smoothing: 0.3 }),
  },
  {
    // The wash: a huge, soft, partly transparent brush whose flow builds up, so
    // a pass darkens where it overlaps itself and the rim pools as it dries.
    name: 'Watercolor Wash',
    group: 'Wet Media',
    settings: preset({
      size: 140, hardness: 0, flow: 0.35, spacing: 0.12, wetEdges: true,
      pressureSize: true, pressureFlow: true,
    }),
  },
  {
    // Photocraft's Ink Wash Sponge is a sampled sponge. A round tip turned to
    // the same angle every dab cannot say "sponge", so this is the flattened
    // jittered tip that can, with the wet edges it also has.
    name: 'Ink Wash Sponge',
    group: 'Wet Media',
    settings: preset({
      size: 70, hardness: 1, flow: 0.6, spacing: 0.3, wetEdges: true,
      roundness: 0.6, angleJitter: 1, sizeJitter: 0.2, pressureSize: false,
    }),
  },
  {
    // Gouache Flat: photocraft's 0.35 roundness with its Direction control, so
    // the tip lies along whatever way it is pulled. Which of the two flat
    // brushes a stroke wants is a real question — this one evens the mark out
    // as it turns, the calligraphy nib refuses to.
    name: 'Gouache Flat',
    group: 'Wet Media',
    settings: preset({
      size: 40, hardness: 0.9, roundness: 0.35, spacing: 0.05,
      angleFollowsStroke: true, pressureSize: false,
    }),
  },
  {
    // A nib: hard, thin, and relying on the pen for its width.
    name: 'Ink Pen',
    group: 'Wet Media',
    settings: preset({ size: 8, hardness: 1, spacing: 0.05, pressureSize: true, smoothing: 0.35 }),
  },

  // ---------------------------------------------------------- special effects
  {
    name: 'Spray',
    group: 'Special Effects',
    settings: preset({
      size: 60, hardness: 0.5, opacity: 0.9, flow: 0.3, spacing: 0.05,
      scatter: 0.85, scatterBothAxes: true, buildUp: true, buildUpRate: 40, pressureSize: false,
    }),
  },
  {
    name: 'Stipple',
    group: 'Special Effects',
    settings: preset({
      size: 12, hardness: 1, aliased: true, flow: 0.6, opacity: 0.9,
      spacing: 0.5, scatter: 1, scatterBothAxes: true,
    }),
  },

  // ------------------------------------------------------------------ feather
  // Fotox's Feather Eraser tip, as a brush: Size is the solid core, Feather how
  // far the fade runs on each side, and the stroke takes the strongest touch
  // instead of building up, so scrubbing never blotches.
  { name: 'Feather', group: 'Feather', settings: { ...featherBrush() } },
  { name: 'Feather Narrow Core', group: 'Feather', settings: { ...featherBrush(), size: 20, feather: 120 } },
  { name: 'Feather Breakup', group: 'Feather', settings: { ...featherBrush(), breakup: 0.5 } },
];

export function findPreset(name: string): BrushPreset | null {
  const want = name.toLowerCase();
  return BRUSH_PRESETS.find((p) => p.name.toLowerCase() === want) ?? null;
}

/** Presets in folder order, which is the order the panel shows them in. */
export function presetsOf(group: BrushGroup): readonly BrushPreset[] {
  return BRUSH_PRESETS.filter((p) => p.group === group);
}

/**
 * The brush a preset describes, keeping the colour that was already loaded.
 *
 * The colour is the one field a preset never owns: it lives on the shared brush
 * settings the whole toolbar reads, and a preset that reset it would make
 * choosing a brush a way to lose the colour you had mixed.
 */
export function applyPreset(current: BrushSettings, p: BrushPreset): BrushSettings {
  return { ...defaultBrush(), ...p.settings, color: current.color };
}
