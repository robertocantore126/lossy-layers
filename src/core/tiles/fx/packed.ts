/**
 * Tiles on their way from a codec worker to the store, already packed and
 * reduced: `bytes` holds, tile after tile, the packed block, its 1/4 mini and
 * its 1/16 mini, then the tile itself if it was asked for (`full`); `meta` holds PACKED_META ints for each: where it starts in
 * `bytes`, the block's length, whether it is one colour, that colour, and the
 * box of its pixels (`x0` is -1 when it has none), and where the tile itself
 * starts (-1: not here).
 */
export interface PackedTiles { bytes: ArrayBuffer; meta: ArrayBuffer }
export const PACKED_META = 9;
