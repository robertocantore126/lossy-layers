/** Messages between the project code and its codec workers. */

/** Tile edge in pixels. Bands and tile tables are counted in these. */
export const TILE = 256;

export interface EncodedTile {
  /** Tile column and row in the surface. */
  col: number;
  row: number;
  type: number;
  codec: number;
  payload: Uint8Array;
  crc: number;
}

export type CodecRequest =
  | { id: number; op: 'encode'; bitmap: ImageBitmap; x0: number; y0: number }
  | {
    id: number;
    op: 'decode';
    file: Blob;
    /** The whole surface's size, for the tiles at its right and bottom edges. */
    width: number;
    height: number;
    /** The band: its top in surface pixels and its height. */
    y0: number;
    bandHeight: number;
    /** [col, row, chunk offset] triples, all inside the band. */
    tiles: number[];
  };

export type CodecResponse =
  | { id: number; tiles: EncodedTile[] }
  | { id: number; bitmap: ImageBitmap }
  | { id: number; error: string };
