/** Fallback list when `queryLocalFonts()` is unavailable or declined. */
export const FALLBACK_FONTS: readonly string[] = [
  'DejaVu Sans',
  'sans-serif',
  'serif',
  'monospace',
  'Arial',
  'Helvetica',
  'Georgia',
  'Times New Roman',
  'Verdana',
  'Trebuchet MS',
  'Courier New',
  'Segoe UI',
  'Roboto',
  'Inter',
  'Palatino Linotype',
  'Garamond',
  'Impact',
  'Comic Sans MS',
];

const GENERICS = ['DejaVu Sans', 'sans-serif', 'serif', 'monospace'];
let cachedFonts: string[] | null = null;
let pendingLoad: Promise<string[]> | null = null;

/** Current best list of font families (generic + fallback, or system fonts once loaded). */
export function getAvailableFonts(): string[] {
  return cachedFonts ?? [...FALLBACK_FONTS];
}

export function systemFontsSupported(): boolean {
  return typeof (window as { queryLocalFonts?: unknown }).queryLocalFonts === 'function';
}

export function systemFontsLoaded(): boolean {
  return cachedFonts !== null;
}

/**
 * Query installed local fonts via the Local Font Access API (`queryLocalFonts`)
 * when available, falling back cleanly to `FALLBACK_FONTS`.
 */
export async function loadSystemFonts(): Promise<string[]> {
  if (cachedFonts) return cachedFonts;
  if (pendingLoad) return pendingLoad;
  const query = (window as { queryLocalFonts?: () => Promise<Array<{ family: string }>> }).queryLocalFonts;
  if (typeof query !== 'function') return [...FALLBACK_FONTS];
  pendingLoad = query()
    .then((entries) => {
      const families = new Set<string>();
      for (const entry of entries) {
        if (entry?.family) families.add(entry.family);
      }
      if (!families.size) return [...FALLBACK_FONTS];
      const sorted = [...families]
        .filter((f) => !GENERICS.includes(f))
        .sort((a, b) => a.localeCompare(b));
      cachedFonts = [...GENERICS, ...sorted];
      return cachedFonts;
    })
    .catch(() => [...FALLBACK_FONTS])
    .finally(() => { pendingLoad = null; });
  return pendingLoad;
}
