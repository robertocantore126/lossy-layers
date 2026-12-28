#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

//! Stage 0.2 prototype: the same Rust Gaussian blur (`region::gaussian_rgba`),
//! SIMD brush dab (`dab::dab_disc_cell`), and LZ4 tile pack/unpack (`codec`)
//! compiled for both `wasm32-unknown-unknown` and `wasm64-unknown-unknown` with
//! `simd128` enabled and plain `extern "C"` exports (no wasm-bindgen).

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use core::arch::wasm32::*;
#[cfg(all(target_arch = "wasm64", target_feature = "simd128"))]
use core::arch::wasm64::*;

use std::alloc::{alloc, dealloc, Layout};
use std::slice;

const TILE_BYTES: usize = 256 * 256 * 4;
const PLANE_BYTES: usize = 256 * 256;
const CELL_PX: usize = 32;
const CELL_BYTES: usize = CELL_PX * CELL_PX * 4;
const MAX_RADIUS: f64 = 60.0;
const MAX_REGION_SIDE: usize = 256 + 2 * 181;

/// Report pointer width in bytes (`4` for wasm32, `8` for wasm64).
#[unsafe(no_mangle)]
pub extern "C" fn bench_ptr_size() -> u32 {
	core::mem::size_of::<usize>() as u32
}

/// Allocate `len` bytes with 16-byte alignment (safe for v128 SIMD loads/stores).
#[unsafe(no_mangle)]
pub extern "C" fn bench_alloc(len: usize) -> *mut u8 {
	if len == 0 {
		return core::ptr::null_mut();
	}
	let Ok(layout) = Layout::from_size_align(len, 16) else {
		return core::ptr::null_mut();
	};
	unsafe { alloc(layout) }
}

/// Free a buffer previously returned by `bench_alloc`.
#[unsafe(no_mangle)]
pub extern "C" fn bench_free(ptr: *mut u8, len: usize) {
	if ptr.is_null() || len == 0 {
		return;
	}
	if let Ok(layout) = Layout::from_size_align(len, 16) {
		unsafe { dealloc(ptr, layout) };
	}
}

/// Separable premultiplied f64 Gaussian blur (same algorithm as `fx-tiles/src/region.rs`).
#[unsafe(no_mangle)]
pub extern "C" fn bench_blur(
	src_ptr: *const u8,
	dst_ptr: *mut u8,
	width: usize,
	height: usize,
	radius: f64,
) -> i32 {
	if src_ptr.is_null() || dst_ptr.is_null() || !radius.is_finite() || !(0.0..=MAX_RADIUS).contains(&radius) {
		return -1;
	}
	if width == 0 || height == 0 || width > MAX_REGION_SIDE || height > MAX_REGION_SIDE {
		return -2;
	}
	let length = width * height * 4;
	let src = unsafe { slice::from_raw_parts(src_ptr, length) };
	let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, length) };
	if radius == 0.0 {
		dst.copy_from_slice(src);
		return 0;
	}
	let halo = (3.0 * radius + 1.0).ceil() as usize;
	let mut weights: Vec<f64> = (0..=2 * halo)
		.map(|i| {
			let d = i as f64 - halo as f64;
			(-d * d / (2.0 * radius * radius)).exp()
		})
		.collect();
	let total: f64 = weights.iter().sum();
	for w in &mut weights {
		*w /= total;
	}
	let mut horizontal = vec![0.0f64; length];
	for y in 0..height {
		for x in 0..width {
			let out = (y * width + x) * 4;
			for (k, weight) in weights.iter().enumerate() {
				let sx = (x as isize + k as isize - halo as isize).clamp(0, width as isize - 1) as usize;
				let i = (y * width + sx) * 4;
				let alpha = src[i + 3] as f64;
				for c in 0..3 {
					horizontal[out + c] += src[i + c] as f64 * alpha / 255.0 * weight;
				}
				horizontal[out + 3] += alpha * weight;
			}
		}
	}
	for y in 0..height {
		for x in 0..width {
			let out = (y * width + x) * 4;
			let mut pixel = [0.0f64; 4];
			for (k, weight) in weights.iter().enumerate() {
				let sy = (y as isize + k as isize - halo as isize).clamp(0, height as isize - 1) as usize;
				let i = (sy * width + x) * 4;
				for c in 0..4 {
					pixel[c] += horizontal[i + c] * weight;
				}
			}
			let alpha = pixel[3].round().clamp(0.0, 255.0) as u8;
			dst[out + 3] = alpha;
			for c in 0..3 {
				dst[out + c] = if alpha == 0 {
					0
				} else {
					(pixel[c] * 255.0 / pixel[3]).round().clamp(0.0, 255.0) as u8
				};
			}
		}
	}
	0
}

/// SIMD-accelerated disc dab accumulation into a 64x64 f32 coverage cell
/// (same algorithm as `fx-tiles/src/dab.rs`, enabled on both wasm32 and wasm64).
#[unsafe(no_mangle)]
pub extern "C" fn bench_dab(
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
	let inner = r * hard;
	let inv_span = 1.0 / (r - inner).max(1e-4);
	let mut touched = 0i32;

	for y in y0..y1 {
		let dy = (cell_y + y as i32) as f32 + 0.5 - cy;
		let dy2 = dy * dy;
		let row = y * 64;
		let mut x = x0;

		#[cfg(all(any(target_arch = "wasm32", target_arch = "wasm64"), target_feature = "simd128"))]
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
				let v_t = f32x4_mul(f32x4_sub(v_r, v_dist), v_inv);
				let v_clamped = f32x4_min(v_one, f32x4_max(v_zero, v_t));
				let v_s = f32x4_mul(
					f32x4_mul(v_clamped, v_clamped),
					f32x4_sub(f32x4_splat(3.0), f32x4_mul(f32x4_splat(2.0), v_clamped)),
				);
				let v_alpha = f32x4_mul(v_s, v_flow);

				let ptr = cov.as_mut_ptr().wrapping_add(row + x) as *mut v128;
				let v_cur = unsafe { v128_load(ptr) };
				let v_next = if mode == 0 {
					f32x4_max(v_cur, v_alpha)
				} else {
					f32x4_add(v_cur, f32x4_mul(f32x4_sub(v_one, v_cur), v_alpha))
				};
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

/// Planar / sparse LZ4 tile packer (same algorithm as `fx-tiles/src/codec.rs`).
#[unsafe(no_mangle)]
pub extern "C" fn bench_lz4_pack(src_ptr: *const u8, out_ptr: *mut u8, out_cap: usize) -> i32 {
	if src_ptr.is_null() || out_ptr.is_null() || out_cap < TILE_BYTES + 1 {
		return -1;
	}
	let src = unsafe { slice::from_raw_parts(src_ptr, TILE_BYTES) };
	let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_cap) };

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
				if (mask & (1u64 << (cy * 8 + cx))) == 0 {
					continue;
				}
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
		out[0] = 0;
		out[1..1 + TILE_BYTES].copy_from_slice(src);
		return (1 + TILE_BYTES) as i32;
	}
	out[0] = 2;
	out[1..1 + compressed.len()].copy_from_slice(&compressed);
	(1 + compressed.len()) as i32
}

/// Planar / sparse LZ4 tile unpacker (same algorithm as `fx-tiles/src/codec.rs`).
#[unsafe(no_mangle)]
pub extern "C" fn bench_lz4_unpack(packed_ptr: *const u8, packed_len: usize, out_ptr: *mut u8) -> i32 {
	if packed_ptr.is_null() || out_ptr.is_null() || packed_len == 0 {
		return -1;
	}
	let packed = unsafe { slice::from_raw_parts(packed_ptr, packed_len) };
	let out = unsafe { slice::from_raw_parts_mut(out_ptr, TILE_BYTES) };
	match packed[0] {
		0 => {
			if packed.len() != 1 + TILE_BYTES {
				return -1;
			}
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
			let Ok(sparse) = lz4_flex::block::decompress_size_prepended(&packed[1..])
				.or_else(|_| lz4_flex::block::decompress(&packed[1..], 8 + 16 * CELL_BYTES))
			else {
				return -1;
			};
			if sparse.len() < 8 {
				return -1;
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
						return -1;
					}
					for y in 0..CELL_PX {
						let row = ((cy * CELL_PX + y) * 256 + cx * CELL_PX) * 4;
						out[row..row + CELL_PX * 4].copy_from_slice(&sparse[off..off + CELL_PX * 4]);
						off += CELL_PX * 4;
					}
				}
			}
			TILE_BYTES as i32
		}
		_ => -1,
	}
}
