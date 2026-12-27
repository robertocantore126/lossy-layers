//! SIMD-accelerated brush dab accumulation kernel for 64×64 coverage cells (Part 8.4).
//!
//! Accumulates disc dabs into a `64x64` `f32` coverage cell (and optional depth
//! cell), supporting both `max` (mode 0) and `over` (mode 1) accumulation.

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

/// Accumulate a single disc dab `(cx, cy, radius, hardness, flow, mode)` into a
/// 64×64 float coverage cell whose top-left is `(cell_x, cell_y)`.
#[allow(clippy::too_many_arguments)]
pub fn dab_disc_cell(
	cov: &mut [f32],
	cell_x: i32,
	cell_y: i32,
	cx: f32,
	cy: f32,
	radius: f32,
	hardness: f32,
	flow: f32,
	mode: u32,
) -> i32 {
	if cov.len() < 4096 || radius <= 0.0 || flow <= 0.0 {
		return 0;
	}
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

		#[cfg(target_arch = "wasm32")]
		{
			let v_r = f32x4_splat(r);
			let v_inner = f32x4_splat(inner);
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
				// smoothstep: t * t * (3 - 2 * t)
				let v_s = f32x4_mul(f32x4_mul(v_clamped, v_clamped), f32x4_sub(f32x4_splat(3.0), f32x4_mul(f32x4_splat(2.0), v_clamped)));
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
