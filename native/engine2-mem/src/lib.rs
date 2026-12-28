#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

//! Engine 2 shared 64-bit WebAssembly tile memory.
//!
//! All pixels live in one shared 64-bit linear memory (`WebAssembly.Memory` with
//! `index: 'i64', shared: true`). Tiles are 256×256 straight-RGBA8, immutable,
//! reference-counted, and addressed externally only by a `u32` handle — never
//! by a raw memory address.

#[cfg(all(target_arch = "wasm64", target_feature = "simd128"))]
use core::arch::wasm64::*;

use std::alloc::{alloc, dealloc, Layout};
use std::collections::HashMap;
use std::slice;
use std::sync::Mutex;

const TILE_SIDE: usize = 256;
const TILE_BYTES: usize = TILE_SIDE * TILE_SIDE * 4;
const PLANE_BYTES: usize = TILE_SIDE * TILE_SIDE;
const CELL_PX: usize = 32;
const CELL_BYTES: usize = CELL_PX * CELL_PX * 4;

const TIER_EMPTY: u32 = 0;
const TIER_SOLID: u32 = 1;
const TIER_HOT: u32 = 2;
const TIER_WARM: u32 = 3;
const TIER_COLD: u32 = 4;

const FLAG_OPAQUE: u32 = 1;
const FLAG_SOLID: u32 = 2;

enum TilePayload {
	Empty,
	Solid(u32),
	Hot(Vec<u8>),
	Warm(Vec<u8>),
	Cold { offset: u64, len: u32 },
}

struct TileEntry {
	width: u16,
	height: u16,
	opaque: bool,
	refs: u32,
	last_used: u64,
	payload: TilePayload,
	/// 1/4 straight-RGBA8 miniature (up to 64×64).
	m4: Vec<u8>,
	m4_w: u16,
	m4_h: u16,
	/// 1/16 straight-RGBA8 miniature (up to 16×16).
	m16: Vec<u8>,
	m16_w: u16,
	m16_h: u16,
}

struct StoreState {
	next_id: u32,
	clock: u64,
	budget_bytes: u64,
	hot_bytes: u64,
	warm_bytes: u64,
	cold_bytes: u64,
	mini_bytes: u64,
	tiles: HashMap<u32, TileEntry>,
}

impl StoreState {
	fn new() -> Self {
		Self {
			next_id: 1,
			clock: 1,
			budget_bytes: 2 * 1024 * 1024 * 1024,
			hot_bytes: 0,
			warm_bytes: 0,
			cold_bytes: 0,
			mini_bytes: 0,
			tiles: HashMap::new(),
		}
	}

	fn tick(&mut self) -> u64 {
		self.clock = self.clock.wrapping_add(1);
		self.clock
	}
}

static STORE: Mutex<Option<StoreState>> = Mutex::new(None);

fn with_store<R>(f: impl FnOnce(&mut StoreState) -> R) -> R {
	let mut guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
	let state = guard.get_or_insert_with(StoreState::new);
	f(state)
}

/// Downsample straight RGBA8 by factor `f` (4 or 16) using alpha-weighted averaging.
fn build_mini(src: &[u8], w: usize, h: usize, f: usize) -> (Vec<u8>, u16, u16) {
	let mw = (w + f - 1) / f;
	let mh = (h + f - 1) / f;
	let mut out = vec![0u8; mw * mh * 4];
	for my in 0..mh {
		let y0 = my * f;
		let y1 = (y0 + f).min(h);
		for mx in 0..mw {
			let x0 = mx * f;
			let x1 = (x0 + f).min(w);
			let mut r = 0u64;
			let mut g = 0u64;
			let mut b = 0u64;
			let mut a = 0u64;
			let mut n = 0u64;
			for y in y0..y1 {
				let row = y * TILE_SIDE * 4;
				for x in x0..x1 {
					let i = row + x * 4;
					let al = src[i + 3] as u64;
					r += src[i] as u64 * al;
					g += src[i + 1] as u64 * al;
					b += src[i + 2] as u64 * al;
					a += al;
					n += 1;
				}
			}
			let o = (my * mw + mx) * 4;
			if a > 0 {
				out[o] = ((r + a / 2) / a).min(255) as u8;
				out[o + 1] = ((g + a / 2) / a).min(255) as u8;
				out[o + 2] = ((b + a / 2) / a).min(255) as u8;
				out[o + 3] = ((a + n / 2) / n).min(255) as u8;
			}
		}
	}
	(out, mw as u16, mh as u16)
}

/// Pack a 256×256 straight-RGBA8 tile using planar/sparse LZ4 (same format as fx-tiles).
fn pack_lz4(src: &[u8]) -> Vec<u8> {
	if src.len() != TILE_BYTES {
		return lz4_flex::block::compress(src);
	}
	let mut mask: u64 = 0;
	let mut occupied: usize = 0;
	for cy in 0..8 {
		for cx in 0..8 {
			let mut has_alpha = false;
			'cell: for y in 0..CELL_PX {
				let row = ((cy * CELL_PX + y) * TILE_SIDE + cx * CELL_PX) * 4;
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
				if (mask & (1u64 << (cy * 8 + cx))) == 0 {
					continue;
				}
				for y in 0..CELL_PX {
					let row = ((cy * CELL_PX + y) * TILE_SIDE + cx * CELL_PX) * 4;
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

fn unpack_lz4(packed: &[u8], out: &mut [u8]) -> bool {
	if packed.is_empty() || out.len() != TILE_BYTES {
		return false;
	}
	match packed[0] {
		0 => {
			if packed.len() != 1 + TILE_BYTES {
				return false;
			}
			out.copy_from_slice(&packed[1..]);
			true
		}
		1 => lz4_flex::block::decompress_into(&packed[1..], out).ok() == Some(TILE_BYTES),
		2 => {
			let mut planar = vec![0u8; TILE_BYTES];
			if lz4_flex::block::decompress_into(&packed[1..], &mut planar).ok() != Some(TILE_BYTES) {
				return false;
			}
			for i in 0..PLANE_BYTES {
				let d = i * 4;
				out[d] = planar[i];
				out[d + 1] = planar[PLANE_BYTES + i];
				out[d + 2] = planar[PLANE_BYTES * 2 + i];
				out[d + 3] = planar[PLANE_BYTES * 3 + i];
			}
			true
		}
		3 => {
			let Ok(sparse) = lz4_flex::block::decompress(&packed[1..], 8 + 16 * CELL_BYTES) else {
				return false;
			};
			if sparse.len() < 8 {
				return false;
			}
			let mask = u64::from_le_bytes(sparse[0..8].try_into().unwrap());
			out.fill(0);
			let mut off = 8usize;
			for cy in 0..8 {
				for cx in 0..8 {
					if (mask & (1u64 << (cy * 8 + cx))) == 0 {
						continue;
					}
					if off + CELL_BYTES > sparse.len() {
						return false;
					}
					for y in 0..CELL_PX {
						let row = ((cy * CELL_PX + y) * TILE_SIDE + cx * CELL_PX) * 4;
						out[row..row + CELL_PX * 4].copy_from_slice(&sparse[off..off + CELL_PX * 4]);
						off += CELL_PX * 4;
					}
				}
			}
			true
		}
		_ => false,
	}
}

fn premultiply_into(src: &[u8], dst: &mut [u8]) {
	let n = src.len().min(dst.len());
	let mut i = 0;
	while i + 4 <= n {
		let a = src[i + 3] as u32;
		if a == 255 {
			dst[i] = src[i];
			dst[i + 1] = src[i + 1];
			dst[i + 2] = src[i + 2];
			dst[i + 3] = 255;
		} else if a == 0 {
			dst[i] = 0;
			dst[i + 1] = 0;
			dst[i + 2] = 0;
			dst[i + 3] = 0;
		} else {
			dst[i] = ((src[i] as u32 * a + 127) / 255) as u8;
			dst[i + 1] = ((src[i + 1] as u32 * a + 127) / 255) as u8;
			dst[i + 2] = ((src[i + 2] as u32 * a + 127) / 255) as u8;
			dst[i + 3] = a as u8;
		}
		i += 4;
	}
}

/// Initialize the shared store and set its soft memory budget in bytes. Returns API version (1).
#[unsafe(no_mangle)]
pub extern "C" fn e2_init(budget_bytes: u64) -> u32 {
	with_store(|s| {
		if budget_bytes > 0 {
			s.budget_bytes = budget_bytes;
		}
	});
	1
}

/// Update the soft memory budget in bytes (e.g. after stepping back on OOM).
#[unsafe(no_mangle)]
pub extern "C" fn e2_set_budget(budget_bytes: u64) {
	with_store(|s| {
		s.budget_bytes = budget_bytes;
	});
}

/// Allocate 16-byte aligned scratch bytes in shared linear memory.
#[unsafe(no_mangle)]
pub extern "C" fn e2_alloc(len: usize) -> *mut u8 {
	if len == 0 {
		return core::ptr::null_mut();
	}
	let Ok(layout) = Layout::from_size_align(len, 16) else {
		return core::ptr::null_mut();
	};
	unsafe { alloc(layout) }
}

/// Free scratch bytes previously allocated with `e2_alloc`.
#[unsafe(no_mangle)]
pub extern "C" fn e2_free(ptr: *mut u8, len: usize) {
	if ptr.is_null() || len == 0 {
		return;
	}
	if let Ok(layout) = Layout::from_size_align(len, 16) {
		unsafe { dealloc(ptr, layout) };
	}
}

/// Create an immutable tile from a 256×256 straight-RGBA8 buffer in shared memory.
/// Detects empty/solid tiles and computes 1/4 and 1/16 miniatures in the same pass.
#[unsafe(no_mangle)]
pub extern "C" fn e2_tile_create(rgba_ptr: *const u8, w: u32, h: u32) -> u32 {
	if rgba_ptr.is_null() || w == 0 || h == 0 || w > TILE_SIDE as u32 || h > TILE_SIDE as u32 {
		return 0;
	}
	let wu = w as usize;
	let hu = h as usize;
	let src = unsafe { slice::from_raw_parts(rgba_ptr, TILE_BYTES) };

	// Single scan: detect solid/empty & opacity.
	let first = u32::from_le_bytes([src[0], src[1], src[2], src[3]]);
	let mut all_same = true;
	let mut opaque = (first >> 24) == 255;
	for y in 0..hu {
		let row = y * TILE_SIDE * 4;
		for x in 0..wu {
			let i = row + x * 4;
			let px = u32::from_le_bytes([src[i], src[i + 1], src[i + 2], src[i + 3]]);
			if px != first {
				all_same = false;
			}
			if (px >> 24) != 255 {
				opaque = false;
			}
			if !all_same && !opaque {
				break;
			}
		}
		if !all_same && !opaque {
			break;
		}
	}

	if all_same {
		return e2_tile_create_solid(first, w, h);
	}

	let (m4, m4_w, m4_h) = build_mini(src, wu, hu, 4);
	let (m16, m16_w, m16_h) = build_mini(src, wu, hu, 16);
	let mini_len = (m4.len() + m16.len()) as u64;
	let mut data = vec![0u8; TILE_BYTES];
	data.copy_from_slice(src);

	with_store(|s| {
		let id = s.next_id;
		s.next_id = s.next_id.wrapping_add(1).max(1);
		let now = s.tick();
		s.hot_bytes += TILE_BYTES as u64;
		s.mini_bytes += mini_len;
		s.tiles.insert(
			id,
			TileEntry {
				width: w as u16,
				height: h as u16,
				opaque,
				refs: 1,
				last_used: now,
				payload: TilePayload::Hot(data),
				m4,
				m4_w,
				m4_h,
				m16,
				m16_w,
				m16_h,
			},
		);
		id
	})
}

/// Create an immutable solid or empty tile handle (takes zero pixel storage).
#[unsafe(no_mangle)]
pub extern "C" fn e2_tile_create_solid(rgba32: u32, w: u32, h: u32) -> u32 {
	if w == 0 || h == 0 || w > TILE_SIDE as u32 || h > TILE_SIDE as u32 {
		return 0;
	}
	let alpha = (rgba32 >> 24) & 255;
	let payload = if alpha == 0 {
		TilePayload::Empty
	} else {
		TilePayload::Solid(rgba32)
	};
	with_store(|s| {
		let id = s.next_id;
		s.next_id = s.next_id.wrapping_add(1).max(1);
		let now = s.tick();
		s.tiles.insert(
			id,
			TileEntry {
				width: w as u16,
				height: h as u16,
				opaque: alpha == 255,
				refs: 1,
				last_used: now,
				payload,
				m4: Vec::new(),
				m4_w: ((w + 3) / 4) as u16,
				m4_h: ((h + 3) / 4) as u16,
				m16: Vec::new(),
				m16_w: ((w + 15) / 16) as u16,
				m16_h: ((h + 15) / 16) as u16,
			},
		);
		id
	})
}

#[unsafe(no_mangle)]
pub extern "C" fn e2_tile_retain(id: u32) -> i32 {
	with_store(|s| {
		if let Some(e) = s.tiles.get_mut(&id) {
			e.refs = e.refs.saturating_add(1);
			e.refs as i32
		} else {
			-1
		}
	})
}

#[unsafe(no_mangle)]
pub extern "C" fn e2_tile_release(id: u32) -> i32 {
	with_store(|s| {
		let drop_now = match s.tiles.get_mut(&id) {
			Some(e) => {
				e.refs = e.refs.saturating_sub(1);
				e.refs == 0
			}
			None => return -1,
		};
		if drop_now {
			if let Some(old) = s.tiles.remove(&id) {
				match old.payload {
					TilePayload::Hot(v) => s.hot_bytes = s.hot_bytes.saturating_sub(v.len() as u64),
					TilePayload::Warm(v) => s.warm_bytes = s.warm_bytes.saturating_sub(v.len() as u64),
					TilePayload::Cold { len, .. } => s.cold_bytes = s.cold_bytes.saturating_sub(len as u64),
					TilePayload::Empty | TilePayload::Solid(_) => {}
				}
				let mlen = (old.m4.len() + old.m16.len()) as u64;
				s.mini_bytes = s.mini_bytes.saturating_sub(mlen);
			}
			0
		} else {
			1
		}
	})
}

/// Write 8 u32s describing `id`: `[w, h, tier, flags, solid_rgba, m4_w, m4_h, m16_w]`.
#[unsafe(no_mangle)]
pub extern "C" fn e2_tile_info(id: u32, out_ptr: *mut u32) -> i32 {
	if out_ptr.is_null() {
		return -1;
	}
	let out = unsafe { slice::from_raw_parts_mut(out_ptr, 8) };
	with_store(|s| {
		let Some(e) = s.tiles.get(&id) else { return -1 };
		let (tier, solid) = match &e.payload {
			TilePayload::Empty => (TIER_EMPTY, 0u32),
			TilePayload::Solid(c) => (TIER_SOLID, *c),
			TilePayload::Hot(_) => (TIER_HOT, 0u32),
			TilePayload::Warm(_) => (TIER_WARM, 0u32),
			TilePayload::Cold { .. } => (TIER_COLD, 0u32),
		};
		let mut flags = 0u32;
		if e.opaque {
			flags |= FLAG_OPAQUE;
		}
		if tier == TIER_EMPTY || tier == TIER_SOLID {
			flags |= FLAG_SOLID;
		}
		out[0] = e.width as u32;
		out[1] = e.height as u32;
		out[2] = tier;
		out[3] = flags;
		out[4] = solid;
		out[5] = e.m4_w as u32;
		out[6] = e.m4_h as u32;
		out[7] = (e.m16_w as u32) | ((e.m16_h as u32) << 16);
		0
	})
}

/// Read premultiplied RGBA8 pixels for GPU upload at `level` (0 = full, 1 = m4, 2 = m16).
/// Returns byte count written, `0` if empty, `-2` if cold (must be restored from OPFS first), or `-1` on error.
#[unsafe(no_mangle)]
pub extern "C" fn e2_tile_read_premul(id: u32, dst_ptr: *mut u8, level: u32) -> i32 {
	if dst_ptr.is_null() {
		return -1;
	}
	with_store(|s| {
		let now = s.tick();
		let Some(e) = s.tiles.get_mut(&id) else { return -1 };
		e.last_used = now;
		let fill_solid = |c: u32, byte_len: usize| -> i32 {
			let b = c.to_le_bytes();
			let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, byte_len) };
			let a = b[3] as u32;
			let pr = ((b[0] as u32 * a + 127) / 255) as u8;
			let pg = ((b[1] as u32 * a + 127) / 255) as u8;
			let pb = ((b[2] as u32 * a + 127) / 255) as u8;
			for chunk in dst.chunks_exact_mut(4) {
				chunk[0] = pr;
				chunk[1] = pg;
				chunk[2] = pb;
				chunk[3] = b[3];
			}
			byte_len as i32
		};
		match level {
			1 => {
				if let TilePayload::Solid(c) = e.payload {
					return fill_solid(c, (e.m4_w as usize) * (e.m4_h as usize) * 4);
				}
				if e.m4.is_empty() {
					return 0;
				}
				let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, e.m4.len()) };
				premultiply_into(&e.m4, dst);
				e.m4.len() as i32
			}
			2 => {
				if let TilePayload::Solid(c) = e.payload {
					return fill_solid(c, (e.m16_w as usize) * (e.m16_h as usize) * 4);
				}
				if e.m16.is_empty() {
					return 0;
				}
				let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, e.m16.len()) };
				premultiply_into(&e.m16, dst);
				e.m16.len() as i32
			}
			_ => match &e.payload {
				TilePayload::Empty => 0,
				TilePayload::Solid(c) => fill_solid(*c, TILE_BYTES),
				TilePayload::Hot(v) => {
					let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, TILE_BYTES) };
					premultiply_into(v, dst);
					TILE_BYTES as i32
				}
				TilePayload::Warm(packed) => {
					let mut tmp = vec![0u8; TILE_BYTES];
					if !unpack_lz4(packed, &mut tmp) {
						return -1;
					}
					let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, TILE_BYTES) };
					premultiply_into(&tmp, dst);
					TILE_BYTES as i32
				}
				TilePayload::Cold { .. } => -2,
			},
		}
	})
}

/// Read straight RGBA8 pixels for export, filters, or `.lossy` saving.
#[unsafe(no_mangle)]
pub extern "C" fn e2_tile_read_straight(id: u32, dst_ptr: *mut u8) -> i32 {
	if dst_ptr.is_null() {
		return -1;
	}
	let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, TILE_BYTES) };
	with_store(|s| {
		let now = s.tick();
		let Some(e) = s.tiles.get_mut(&id) else { return -1 };
		e.last_used = now;
		match &e.payload {
			TilePayload::Empty => {
				dst.fill(0);
				TILE_BYTES as i32
			}
			TilePayload::Solid(c) => {
				let b = c.to_le_bytes();
				for chunk in dst.chunks_exact_mut(4) {
					chunk.copy_from_slice(&b);
				}
				TILE_BYTES as i32
			}
			TilePayload::Hot(v) => {
				dst.copy_from_slice(v);
				TILE_BYTES as i32
			}
			TilePayload::Warm(packed) => {
				if unpack_lz4(packed, dst) {
					TILE_BYTES as i32
				} else {
					-1
				}
			}
			TilePayload::Cold { .. } => -2,
		}
	})
}

/// Demote up to `max_tiles` LRU hot tiles into LZ4-compressed warm storage until hot+warm <= target_bytes.
#[unsafe(no_mangle)]
pub extern "C" fn e2_demote_to_warm(target_bytes: u64, max_tiles: u32) -> u32 {
	with_store(|s| {
		let limit = if target_bytes > 0 { target_bytes } else { s.budget_bytes };
		let mut moved = 0u32;
		while moved < max_tiles && s.hot_bytes + s.warm_bytes + s.mini_bytes > limit {
			let victim = s
				.tiles
				.iter()
				.filter(|(_, e)| matches!(e.payload, TilePayload::Hot(_)))
				.min_by_key(|(_, e)| e.last_used)
				.map(|(&id, _)| id);
			let Some(id) = victim else { break };
			let Some(e) = s.tiles.get_mut(&id) else { break };
			if let TilePayload::Hot(raw) = &e.payload {
				let packed = pack_lz4(raw);
				s.hot_bytes = s.hot_bytes.saturating_sub(raw.len() as u64);
				s.warm_bytes += packed.len() as u64;
				e.payload = TilePayload::Warm(packed);
				moved += 1;
			}
		}
		moved
	})
}

/// Copy the LRU warm tile's LZ4 bytes into `out_ptr` so JS can flush it to OPFS in the background.
/// Writes the tile ID to `out_id_ptr` and returns the packed byte length, or `0` if none.
#[unsafe(no_mangle)]
pub extern "C" fn e2_peek_cold_candidate(out_id_ptr: *mut u32, out_ptr: *mut u8, out_cap: usize) -> i32 {
	if out_id_ptr.is_null() || out_ptr.is_null() {
		return -1;
	}
	with_store(|s| {
		let victim = s
			.tiles
			.iter()
			.filter(|(_, e)| matches!(e.payload, TilePayload::Warm(_)))
			.min_by_key(|(_, e)| e.last_used)
			.map(|(&id, _)| id);
		let Some(id) = victim else { return 0 };
		let Some(e) = s.tiles.get(&id) else { return 0 };
		if let TilePayload::Warm(packed) = &e.payload {
			if packed.len() > out_cap {
				return -1;
			}
			let dst = unsafe { slice::from_raw_parts_mut(out_ptr, packed.len()) };
			dst.copy_from_slice(packed);
			unsafe { *out_id_ptr = id };
			packed.len() as i32
		} else {
			0
		}
	})
}

/// After JS writes a warm tile's LZ4 bytes to OPFS at `(offset, len)`, drop its RAM copy.
#[unsafe(no_mangle)]
pub extern "C" fn e2_mark_cold(id: u32, offset: u64, len: u32) -> i32 {
	with_store(|s| {
		let Some(e) = s.tiles.get_mut(&id) else { return -1 };
		if let TilePayload::Warm(packed) = &e.payload {
			s.warm_bytes = s.warm_bytes.saturating_sub(packed.len() as u64);
			s.cold_bytes += len as u64;
			e.payload = TilePayload::Cold { offset, len };
			0
		} else {
			1
		}
	})
}

/// Query a cold tile's OPFS `(offset, len)` into `[out_ptr[0], out_ptr[1]]`.
#[unsafe(no_mangle)]
pub extern "C" fn e2_cold_location(id: u32, out_ptr: *mut u64) -> i32 {
	if out_ptr.is_null() {
		return -1;
	}
	let out = unsafe { slice::from_raw_parts_mut(out_ptr, 2) };
	with_store(|s| {
		let Some(e) = s.tiles.get(&id) else { return -1 };
		if let TilePayload::Cold { offset, len } = e.payload {
			out[0] = offset;
			out[1] = len as u64;
			0
		} else {
			-2
		}
	})
}

/// Restore a cold tile from its OPFS LZ4 bytes back into Warm RAM storage.
#[unsafe(no_mangle)]
pub extern "C" fn e2_restore_cold(id: u32, packed_ptr: *const u8, packed_len: usize) -> i32 {
	if packed_ptr.is_null() || packed_len == 0 {
		return -1;
	}
	let data = unsafe { slice::from_raw_parts(packed_ptr, packed_len) }.to_vec();
	with_store(|s| {
		let now = s.tick();
		let Some(e) = s.tiles.get_mut(&id) else { return -1 };
		if let TilePayload::Cold { len, .. } = e.payload {
			s.cold_bytes = s.cold_bytes.saturating_sub(len as u64);
		} else if let TilePayload::Warm(old) = &e.payload {
			s.warm_bytes = s.warm_bytes.saturating_sub(old.len() as u64);
		} else if let TilePayload::Hot(old) = &e.payload {
			s.hot_bytes = s.hot_bytes.saturating_sub(old.len() as u64);
		}
		s.warm_bytes += data.len() as u64;
		e.payload = TilePayload::Warm(data);
		e.last_used = now;
		0
	})
}

/// Composite an 8-bit coverage mask into an existing tile, returning a NEW immutable tile handle.
/// `color_word`: `0xAABBGGRR`, `alpha`: 0..255, `erase`: 0 = source-over, 1 = destination-out.
#[unsafe(no_mangle)]
pub extern "C" fn e2_tile_blend_coverage(
	base_id: u32,
	cov_ptr: *const u8,
	w: u32,
	h: u32,
	color_word: u32,
	alpha: u32,
	erase: u32,
) -> u32 {
	if cov_ptr.is_null() || w == 0 || h == 0 || w > TILE_SIDE as u32 || h > TILE_SIDE as u32 {
		return 0;
	}
	let mut buf = vec![0u8; TILE_BYTES];
	if base_id != 0 && e2_tile_read_straight(base_id, buf.as_mut_ptr()) < 0 {
		return 0;
	}
	let cov = unsafe { slice::from_raw_parts(cov_ptr, (w * h) as usize) };
	let sr = (color_word & 255) as f32;
	let sg = ((color_word >> 8) & 255) as f32;
	let sb = ((color_word >> 16) & 255) as f32;
	let global_a = (alpha.min(255) as f32) / 255.0;

	for y in 0..h as usize {
		let row = y * TILE_SIDE * 4;
		let crow = y * w as usize;
		for x in 0..w as usize {
			let c = cov[crow + x];
			if c == 0 {
				continue;
			}
			let sa = (c as f32 / 255.0) * global_a;
			let i = row + x * 4;
			if erase != 0 {
				let da = buf[i + 3] as f32 / 255.0;
				let na = da * (1.0 - sa);
				buf[i + 3] = (na * 255.0).round().clamp(0.0, 255.0) as u8;
				if buf[i + 3] == 0 {
					buf[i] = 0;
					buf[i + 1] = 0;
					buf[i + 2] = 0;
				}
			} else {
				let da = buf[i + 3] as f32 / 255.0;
				let out_a = sa + da * (1.0 - sa);
				if out_a <= 1e-6 {
					buf[i..i + 4].fill(0);
				} else {
					let inv = 1.0 / out_a;
					let k = da * (1.0 - sa);
					buf[i] = ((sr * sa + buf[i] as f32 * k) * inv).round().clamp(0.0, 255.0) as u8;
					buf[i + 1] = ((sg * sa + buf[i + 1] as f32 * k) * inv).round().clamp(0.0, 255.0) as u8;
					buf[i + 2] = ((sb * sa + buf[i + 2] as f32 * k) * inv).round().clamp(0.0, 255.0) as u8;
					buf[i + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
				}
			}
		}
	}
	e2_tile_create(buf.as_ptr(), w, h)
}

/// SIMD brush dab accumulation into a 64×64 f32 coverage cell inside shared memory.
#[unsafe(no_mangle)]
pub extern "C" fn e2_dab_disc(
	cov_ptr: *mut f32,
	cell_x: i32,
	cell_y: i32,
	cx: f32,
	cy: f32,
	radius: f32,
	hardness: f32,
	flow: f32,
	mode: u32,
) -> i32 {
	if cov_ptr.is_null() || radius <= 0.0 || flow <= 0.0 {
		return 0;
	}
	let cov = unsafe { slice::from_raw_parts_mut(cov_ptr, 4096) };
	let r = radius;
	let x0 = ((cx - r - 1.0).floor() as i32 - cell_x).clamp(0, 64) as usize;
	let y0 = ((cy - r - 1.0).floor() as i32 - cell_y).clamp(0, 64) as usize;
	let x1 = ((cx + r + 1.0).ceil() as i32 - cell_x).clamp(0, 64) as usize;
	let y1 = ((cy + r + 1.0).ceil() as i32 - cell_y).clamp(0, 64) as usize;
	if x0 >= x1 || y0 >= y1 {
		return 0;
	}
	let hard = hardness.clamp(0.0, 0.999);
	let inv_span = 1.0 / (r - r * hard).max(1e-4);
	let mut touched = 0i32;

	for y in y0..y1 {
		let dy = (cell_y + y as i32) as f32 + 0.5 - cy;
		let dy2 = dy * dy;
		let row = y * 64;
		let mut x = x0;
		#[cfg(all(target_arch = "wasm64", target_feature = "simd128"))]
		{
			let v_r = f32x4_splat(r);
			let v_inv = f32x4_splat(inv_span);
			let v_flow = f32x4_splat(flow);
			let v_zero = f32x4_splat(0.0);
			let v_one = f32x4_splat(1.0);
			let v_dy2 = f32x4_splat(dy2);
			let v_offsets = f32x4(0.5, 1.5, 2.5, 3.5);
			while x + 4 <= x1 {
				let bx = (cell_x + x as i32) as f32 - cx;
				let v_dx = f32x4_add(f32x4_splat(bx), v_offsets);
				let v_dist = f32x4_sqrt(f32x4_add(f32x4_mul(v_dx, v_dx), v_dy2));
				let v_t = f32x4_min(v_one, f32x4_max(v_zero, f32x4_mul(f32x4_sub(v_r, v_dist), v_inv)));
				let v_s = f32x4_mul(f32x4_mul(v_t, v_t), f32x4_sub(f32x4_splat(3.0), f32x4_mul(f32x4_splat(2.0), v_t)));
				let v_a = f32x4_mul(v_s, v_flow);
				let ptr = cov.as_mut_ptr().wrapping_add(row + x) as *mut v128;
				let v_cur = unsafe { v128_load(ptr) };
				let v_next = if mode == 0 { f32x4_max(v_cur, v_a) } else { f32x4_add(v_cur, f32x4_mul(f32x4_sub(v_one, v_cur), v_a)) };
				unsafe { v128_store(ptr, v_next) };
				touched = 1;
				x += 4;
			}
		}
		while x < x1 {
			let dx = (cell_x + x as i32) as f32 + 0.5 - cx;
			let dist = (dx * dx + dy2).sqrt();
			if dist < r {
				let t = ((r - dist) * inv_span).clamp(0.0, 1.0);
				let a = t * t * (3.0 - 2.0 * t) * flow;
				let cur = cov[row + x];
				cov[row + x] = if mode == 0 { cur.max(a) } else { cur + (1.0 - cur) * a };
				touched = 1;
			}
			x += 1;
		}
	}
	touched
}

/// Write 6 u64 stats into `out_ptr`: `[tile_count, hot_bytes, warm_bytes, cold_bytes, mini_bytes, budget_bytes]`.
#[unsafe(no_mangle)]
pub extern "C" fn e2_stats(out_ptr: *mut u64) {
	if out_ptr.is_null() {
		return;
	}
	let out = unsafe { slice::from_raw_parts_mut(out_ptr, 6) };
	with_store(|s| {
		out[0] = s.tiles.len() as u64;
		out[1] = s.hot_bytes;
		out[2] = s.warm_bytes;
		out[3] = s.cold_bytes;
		out[4] = s.mini_bytes;
		out[5] = s.budget_bytes;
	});
}
