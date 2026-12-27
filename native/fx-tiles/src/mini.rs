//! Tile miniature generation (`m4` 1/4 and `m16` 1/16) plus single-pass
//! solid-colour and alpha-box inspection.
//!
//! Averages are premultiplied (matching `mip.rs`), with straight RGBA8 input
//! and output so both CPU previews / rough-mini kernels and GPU uploads can
//! consume them without format ambiguity.

#[inline(always)]
fn div_round(num: u32, den: u32) -> u8 {
	((2 * num + den) / (2 * den)) as u8
}

/// Metadata computed in the same pass as `mini4`.
#[derive(Clone, Copy, Debug)]
pub struct MiniMeta {
	/// `Some(0xAABBGGRR)` when every pixel in `0..w, 0..h` has the same colour
	/// (all transparent pixels compare equal to `0`).
	pub solid: Option<u32>,
	/// Bounding box `[x0, y0, x1, y1]` (exclusive max) of non-zero alpha pixels,
	/// or `None` when completely transparent.
	pub alpha_box: Option<[i32; 4]>,
}

/// Downsample straight RGBA8 `(w x h)` with row stride `stride_px` pixels into
/// `m4` (`ceil(w/4) x ceil(h/4)` tightly packed straight RGBA8), while finding
/// `solid` and `alpha_box` in the same pass.
pub fn mini4(src: &[u8], stride_px: usize, w: usize, h: usize, out: &mut [u8]) -> MiniMeta {
	let mw = w.div_ceil(4);
	let mh = h.div_ceil(4);
	debug_assert!(out.len() >= mw * mh * 4);

	let mut x0 = i32::MAX;
	let mut y0 = i32::MAX;
	let mut x1 = 0i32;
	let mut y1 = 0i32;
	let mut first_word: u32 = 0;
	let mut have_first = false;
	let mut all_same = true;

	for by in 0..mh {
		let sy0 = by * 4;
		let sy1 = (sy0 + 4).min(h);
		for bx in 0..mw {
			let sx0 = bx * 4;
			let sx1 = (sx0 + 4).min(w);
			let count = ((sy1 - sy0) * (sx1 - sx0)) as u32;
			let mut sum_a: u32 = 0;
			let mut sum_r: u32 = 0;
			let mut sum_g: u32 = 0;
			let mut sum_b: u32 = 0;

			for y in sy0..sy1 {
				let row = y * stride_px * 4;
				for x in sx0..sx1 {
					let i = row + x * 4;
					let r = src[i];
					let g = src[i + 1];
					let b = src[i + 2];
					let a = src[i + 3];

					let word = if a == 0 {
						0u32
					} else {
						let xi = x as i32;
						let yi = y as i32;
						if xi < x0 { x0 = xi; }
						if xi + 1 > x1 { x1 = xi + 1; }
						if yi < y0 { y0 = yi; }
						if yi + 1 > y1 { y1 = yi + 1; }
						(r as u32) | ((g as u32) << 8) | ((b as u32) << 16) | ((a as u32) << 24)
					};

					if !have_first {
						first_word = word;
						have_first = true;
					} else if all_same && word != first_word {
						all_same = false;
					}

					if a != 0 {
						let au = a as u32;
						sum_a += au;
						sum_r += (r as u32) * au;
						sum_g += (g as u32) * au;
						sum_b += (b as u32) * au;
					}
				}
			}

			let oi = (by * mw + bx) * 4;
			if sum_a == 0 {
				out[oi] = 0;
				out[oi + 1] = 0;
				out[oi + 2] = 0;
				out[oi + 3] = 0;
			} else {
				out[oi] = div_round(sum_r, sum_a);
				out[oi + 1] = div_round(sum_g, sum_a);
				out[oi + 2] = div_round(sum_b, sum_a);
				out[oi + 3] = div_round(sum_a, count);
			}
		}
	}

	let alpha_box = if x0 < x1 && y0 < y1 { Some([x0, y0, x1, y1]) } else { None };
	let solid = if have_first && all_same { Some(first_word) } else if !have_first { Some(0) } else { None };
	MiniMeta { solid, alpha_box }
}

/// Downsample `m4` (`mw x mh` tightly packed straight RGBA8) into `m16`
/// (`ceil(mw/4) x ceil(mh/4)` tightly packed straight RGBA8).
pub fn mini16(m4: &[u8], mw: usize, mh: usize, out: &mut [u8]) {
	let nw = mw.div_ceil(4);
	let nh = mh.div_ceil(4);
	debug_assert!(out.len() >= nw * nh * 4);

	for by in 0..nh {
		let sy0 = by * 4;
		let sy1 = (sy0 + 4).min(mh);
		for bx in 0..nw {
			let sx0 = bx * 4;
			let sx1 = (sx0 + 4).min(mw);
			let count = ((sy1 - sy0) * (sx1 - sx0)) as u32;
			let mut sum_a: u32 = 0;
			let mut sum_r: u32 = 0;
			let mut sum_g: u32 = 0;
			let mut sum_b: u32 = 0;

			for y in sy0..sy1 {
				let row = y * mw * 4;
				for x in sx0..sx1 {
					let i = row + x * 4;
					let a = m4[i + 3] as u32;
					if a != 0 {
						sum_a += a;
						sum_r += (m4[i] as u32) * a;
						sum_g += (m4[i + 1] as u32) * a;
						sum_b += (m4[i + 2] as u32) * a;
					}
				}
			}

			let oi = (by * nw + bx) * 4;
			if sum_a == 0 {
				out[oi] = 0;
				out[oi + 1] = 0;
				out[oi + 2] = 0;
				out[oi + 3] = 0;
			} else {
				out[oi] = div_round(sum_r, sum_a);
				out[oi + 1] = div_round(sum_g, sum_a);
				out[oi + 2] = div_round(sum_b, sum_a);
				out[oi + 3] = div_round(sum_a, count);
			}
		}
	}
}
