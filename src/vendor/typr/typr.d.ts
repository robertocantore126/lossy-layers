/** Typings for the parts of Typr.js Lossy uses. */
export interface TyprPath { cmds: string[]; crds: number[] }
export interface TyprShapeItem { g: number; cl: number; ax: number; ay: number; dx: number; dy: number }
export interface TyprFont {
  head: { unitsPerEm: number };
  hhea: { ascender: number; descender: number; lineGap: number };
  'OS/2'?: { sTypoAscender: number; sTypoDescender: number; sTypoLineGap: number; usWinAscent: number; usWinDescent: number; sxHeight?: number; sCapHeight?: number };
  name?: { fontFamily?: string; fontSubfamily?: string; postScriptName?: string; fullName?: string };
  [table: string]: unknown;
}
declare const Typr: {
  parse(buffer: ArrayBuffer): TyprFont[];
  U: {
    shape(font: TyprFont, str: string, prm?: { ltr?: boolean; fts?: Record<string, number>; axs?: number[] } | boolean): TyprShapeItem[];
    shapeToPath(font: TyprFont, shape: TyprShapeItem[], prm?: unknown): TyprPath;
    glyphToPath(font: TyprFont, gid: number, ignoreColor?: boolean, axs?: number[]): TyprPath;
    codeToGlyph(font: TyprFont, code: number): number;
    pathToContext(path: TyprPath, ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): void;
  };
};
export default Typr;
