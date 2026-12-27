//! Planar RGBA LZ4 and sparse 32×32 cell tile packing (Part 10.5 & 10.6).
//!
//! Block tag byte:
//! - `0`: raw 256×256 RGBA (when compression gains < 10%)
//! - `1`: legacy flat LZ4
//! - `2`: 4-plane RGBA (R, G, B, A planes) + LZ4
//! - `3`: sparse 32×32 cells (`u64` occupancy mask + occupied 32×32 cells, LZ4-compressed)

const TILE_BYTES: usize = 256 * 256 * 4;
const PLANE_BYTES: usize = 256 * 256;
const CELL_PX: usize = 32;
const CELL_BYTES: usize = CELL_PX * CELL_PX * 4;

/// Pack a 256×256 RGBA8 tile into a newly sized `Vec<u8>` (no 256 KiB staging allocation for small outputs).
pub fn pack_tile_vec(src: &[u8]) -> Vec<u8> {
	if src.len() != TILE_BYTES {
		return lz4_flex::block::compress(src);
	}
	let mut mask: u64 = 0;
	let mut occupied: usize = 0;
	for cy in 0..8 {
		for cx in 0..8 {
			let mut has_alpha = false;
			'cell: for y in 0..CELL_PX {
				let row = ((cy * CELL_PX + y) * 256 + cx * CELL_PX) * 4;
				for x in 0..CELL_PX {
					if src[row + x * 4 + 3] != 0 {
						has_alpha = true;
						break 'cell;
					}
				}
			}
			if has_alpha {
				mask |= 1u64 << (cy * 8 + cx);
				occupied += 1;
			}
		}
	}
	if occupied <= 16 {
		let mut sparse = Vec::with_capacity(8 + occupied * CELL_BYTES);
		sparse.extend_from_slice(&mask.to_le_bytes());
		for cy in 0..8 {
			for cx in 0..8 {
				if (mask & (1u64 << (cy * 8 + cx))) == 0 { continue; }
				for y in 0..CELL_PX {
					let row = ((cy * CELL_PX + y) * 256 + cx * CELL_PX) * 4;
					sparse.extend_from_slice(&src[row..row + CELL_PX * 4]);
				}
			}
		}
		let compressed = lz4_flex::block::compress(&sparse);
		let mut out = Vec::with_capacity(1 + compressed.len());
		out.push(3);
		out.extend_from_slice(&compressed);
		return out;
	}
	let mut planar = vec![0u8; TILE_BYTES];
	for i in 0..PLANE_BYTES {
		let s = i * 4;
		planar[i] = src[s];
		planar[PLANE_BYTES + i] = src[s + 1];
		planar[PLANE_BYTES * 2 + i] = src[s + 2];
		planar[PLANE_BYTES * 3 + i] = src[s + 3];
	}
	let compressed = lz4_flex::block::compress(&planar);
	if compressed.len() * 10 >= TILE_BYTES * 9 {
		let mut out = Vec::with_capacity(1 + TILE_BYTES);
		out.push(0);
		out.extend_from_slice(src);
		return out;
	}
	let mut out = Vec::with_capacity(1 + compressed.len());
	out.push(2);
	out.extend_from_slice(&compressed);
	out
}

/// Pack a 256×256 RGBA8 tile into `out`, returning bytes written or `-1` if `out` is too small.
pub fn pack_tile(src: &[u8], out: &mut [u8]) -> i32 {
	if src.len() != TILE_BYTES || out.len() < TILE_BYTES + 1 {
		return -1;
	}

	// 1. Check 32×32 cell sparsity (64 cells in an 8×8 grid).
	let mut mask: u64 = 0;
	let mut occupied: usize = 0;
	for cy in 0..8 {
		for cx in 0..8 {
			let mut has_alpha = false;
			'cell: for y in 0..CELL_PX {
				let row = ((cy * CELL_PX + y) * 256 + cx * CELL_PX) * 4;
				for x in 0..CELL_PX {
					if src[row + x * 4 + 3] != 0 {
						has_alpha = true;
						break 'cell;
					}
				}
			}
			if has_alpha {
				mask |= 1u64 << (cy * 8 + cx);
				occupied += 1;
			}
		}
	}

	// Sparse tag (3) when at most 1/4 of the 64 cells contain pixels.
	if occupied <= 16 {
		let mut sparse = Vec::with_capacity(8 + occupied * CELL_BYTES);
		sparse.extend_from_slice(&mask.to_le_bytes());
		for cy in 0..8 {
			for cx in 0..8 {
				if (mask & (1u64 << (cy * 8 + cx))) == 0 { continue; }
				for y in 0..CELL_PX {
					let row = ((cy * CELL_PX + y) * 256 + cx * CELL_PX) * 4;
					sparse.extend_from_slice(&src[row..row + CELL_PX * 4]);
				}
			}
		}
		let compressed = lz4_flex::block::compress(&sparse);
		if compressed.len() + 1 <= out.len() {
			out[0] = 3;
			out[1..1 + compressed.len()].copy_from_slice(&compressed);
			return (1 + compressed.len()) as i32;
		}
	}

	// 2. Planar RGBA reordering + LZ4 (tag 2).
	let mut planar = vec![0u8; TILE_BYTES];
	for i in 0..PLANE_BYTES {
		let s = i * 4;
		planar[i] = src[s];
		planar[PLANE_BYTES + i] = src[s + 1];
		planar[PLANE_BYTES * 2 + i] = src[s + 2];
		planar[PLANE_BYTES * 3 + i] = src[s + 3];
	}
	let compressed = lz4_flex::block::compress(&planar);
	// Store raw (tag 0) when compression saves less than ~10%.
	if compressed.len() * 10 >= TILE_BYTES * 9 {
		out[0] = 0;
		out[1..1 + TILE_BYTES].copy_from_slice(src);
		return (1 + TILE_BYTES) as i32;
	}
	out[0] = 2;
	out[1..1 + compressed.len()].copy_from_slice(&compressed);
	(1 + compressed.len()) as i32
}

/// Unpack a tagged tile block (`0`, `1`, `2`, `3`) into a 256×256 RGBA8 buffer.
pub fn unpack_tile(packed: &[u8], out: &mut [u8]) -> i32 {
	if packed.is_empty() || out.len() != TILE_BYTES {
		return -1;
	}
	match packed[0] {
		0 => {
			if packed.len() != 1 + TILE_BYTES { return -1; }
			out.copy_from_slice(&packed[1..]);
			TILE_BYTES as i32
		}
		1 => match lz4_flex::block::decompress_into(&packed[1..], out) {
			Ok(n) if n == TILE_BYTES => TILE_BYTES as i32,
			_ => -1,
		},
		2 => {
			let mut planar = vec![0u8; TILE_BYTES];
			if lz4_flex::block::decompress_into(&packed[1..], &mut planar).ok() != Some(TILE_BYTES) {
				return -1;
			}
			for i in 0..PLANE_BYTES {
				let d = i * 4;
				out[d] = planar[i];
				out[d + 1] = planar[PLANE_BYTES + i];
				out[d + 2] = planar[PLANE_BYTES * 2 + i];
				out[d + 3] = planar[PLANE_BYTES * 3 + i];
			}
			TILE_BYTES as i32
		}
		3 => {
			let Ok(sparse) = lz4_flex::block::decompress(&packed[1..], 8 + 16 * CELL_BYTES) else {
				return -1;
			};
			if sparse.len() < 8 { return -1; }
			let mask = u64::from_le_bytes(sparse[0..8].try_into().unwrap());
			let occupied = mask.count_ones() as usize;
			if occupied > 16 || sparse.len() != 8 + occupied * CELL_BYTES { return -1; }
			out.fill(0);
			let mut offset = 8usize;
			for cy in 0..8 {
				for cx in 0..8 {
					if (mask & (1u64 << (cy * 8 + cx))) == 0 { continue; }
					if offset + CELL_BYTES > sparse.len() { return -1; }
					for y in 0..CELL_PX {
						let dst_row = ((cy * CELL_PX + y) * 256 + cx * CELL_PX) * 4;
						let src_row = offset + y * CELL_PX * 4;
						out[dst_row..dst_row + CELL_PX * 4].copy_from_slice(&sparse[src_row..src_row + CELL_PX * 4]);
					}
					offset += CELL_BYTES;
				}
			}
			TILE_BYTES as i32
		}
		_ => -1,
	}
}
