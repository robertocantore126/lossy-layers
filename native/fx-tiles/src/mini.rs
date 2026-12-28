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

/// Four rows of four RGBA8 pixels.
struct Block([[u8; 16]; 4]);

impl Block {
	#[inline(always)]
	fn read(src: &[u8], at: usize, stride: usize) -> Self {
		let row = |y: usize| -> [u8; 16] { src[at + y * stride..at + y * stride + 16].try_into().unwrap() };
		Self([row(0), row(1), row(2), row(3)])
	}

	/// The word all sixteen pixels share, if they do.
	#[inline(always)]
	fn flat(&self) -> Option<u32> {
		let first = u128::from_le_bytes(self.0[0]);
		let word = first as u32;
		let same = first == u128::from(word) * 0x0000_0001_0000_0001_0000_0001_0000_0001
			&& self.0[1] == self.0[0]
			&& self.0[2] == self.0[0]
			&& self.0[3] == self.0[0];
		same.then_some(word)
	}

	/// Sums of colour times alpha, and of alpha.
	#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
	#[inline(always)]
	fn sums(&self) -> [u32; 4] {
		use core::arch::wasm32::*;
		let mut total = u32x4_splat(0);
		for row in &self.0 {
			// SAFETY: `row` is sixteen readable bytes; v128_load has no alignment requirement.
			let px = unsafe { v128_load(row.as_ptr() as *const v128) };
			// Alpha beside each colour, and 1 beside alpha itself.
			let alpha = v128_or(
				v128_and(u8x16_shuffle::<3, 3, 3, 3, 7, 7, 7, 7, 11, 11, 11, 11, 15, 15, 15, 15>(px, px), u32x4_splat(0x00ff_ffff)),
				u32x4_splat(0x0100_0000),
			);
			let lo = u16x8_extmul_low_u8x16(px, alpha);
			let hi = u16x8_extmul_high_u8x16(px, alpha);
			total = u32x4_add(total, u32x4_add(u32x4_extend_low_u16x8(lo), u32x4_extend_high_u16x8(lo)));
			total = u32x4_add(total, u32x4_add(u32x4_extend_low_u16x8(hi), u32x4_extend_high_u16x8(hi)));
		}
		[u32x4_extract_lane::<0>(total), u32x4_extract_lane::<1>(total), u32x4_extract_lane::<2>(total), u32x4_extract_lane::<3>(total)]
	}

	#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
	fn sums(&self) -> [u32; 4] {
		let mut total = [0u32; 4];
		for row in &self.0 {
			for p in row.chunks_exact(4) {
				let a = u32::from(p[3]);
				total[0] += u32::from(p[0]) * a;
				total[1] += u32::from(p[1]) * a;
				total[2] += u32::from(p[2]) * a;
				total[3] += a;
			}
		}
		total
	}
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
			// A whole block: sixteen pixels at once, the same integers as below.
			// Opening a large project runs this over every pixel of every layer.
			if sy1 - sy0 == 4 && sx1 - sx0 == 4 {
				let block = Block::read(src, (sy0 * stride_px + sx0) * 4, stride_px * 4);
				let oi = (by * mw + bx) * 4;
				if let Some(word) = block.flat() {
					let word = if word >> 24 == 0 { 0 } else { word };
					if word != 0 {
						x0 = x0.min(sx0 as i32);
						x1 = x1.max(sx1 as i32);
						y0 = y0.min(sy0 as i32);
						y1 = y1.max(sy1 as i32);
					}
					if !have_first {
						first_word = word;
						have_first = true;
					} else if word != first_word {
						all_same = false;
					}
					out[oi..oi + 4].copy_from_slice(&word.to_le_bytes());
					continue;
				}
				// Not one colour, so only a tile of clear pixels with different
				// hidden colours can still be the same all over: the slow path
				// answers that, as long as the question is open.
				if !all_same {
					let open = (sx0 as i32) < x0 || (sx1 as i32) > x1 || (sy0 as i32) < y0 || (sy1 as i32) > y1;
					if open {
						for y in sy0..sy1 {
							let row = y * stride_px * 4;
							for x in sx0..sx1 {
								if src[row + x * 4 + 3] != 0 {
									x0 = x0.min(x as i32);
									x1 = x1.max(x as i32 + 1);
									y0 = y0.min(y as i32);
									y1 = y1.max(y as i32 + 1);
								}
							}
						}
					}
					let [r, g, b, a] = block.sums();
					let pixel = if a == 0 { [0; 4] } else { [div_round(r, a), div_round(g, a), div_round(b, a), div_round(a, 16)] };
					out[oi..oi + 4].copy_from_slice(&pixel);
					continue;
				}
			}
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

#[cfg(test)]
mod tests {
	use super::*;

	/// The definition, one pixel at a time.
	fn plain(src: &[u8], stride: usize, w: usize, h: usize) -> (Vec<u8>, Option<u32>, Option<[i32; 4]>) {
		let word = |x: usize, y: usize| {
			let p = &src[(y * stride + x) * 4..][..4];
			if p[3] == 0 { 0 } else { u32::from_le_bytes(p.try_into().unwrap()) }
		};
		let (mw, mh) = (w.div_ceil(4), h.div_ceil(4));
		let mut out = Vec::new();
		for by in 0..mh {
			for bx in 0..mw {
				let (mut sum, mut n) = ([0u32; 4], 0);
				for y in by * 4..(by * 4 + 4).min(h) {
					for x in bx * 4..(bx * 4 + 4).min(w) {
						let p = word(x, y).to_le_bytes().map(u32::from);
						for c in 0..3 {
							sum[c] += p[c] * p[3];
						}
						sum[3] += p[3];
						n += 1;
					}
				}
				let a = sum[3];
				out.extend(if a == 0 { [0; 4] } else { [div_round(sum[0], a), div_round(sum[1], a), div_round(sum[2], a), div_round(a, n)] });
			}
		}
		let mut bounds: Option<[i32; 4]> = None;
		let mut same = true;
		for y in 0..h {
			for x in 0..w {
				same &= word(x, y) == word(0, 0);
				if word(x, y) != 0 {
					let (x, y) = (x as i32, y as i32);
					let b = bounds.get_or_insert([x, y, x + 1, y + 1]);
					*b = [b[0].min(x), b[1].min(y), b[2].max(x + 1), b[3].max(y + 1)];
				}
			}
		}
		(out, same.then(|| word(0, 0)), bounds)
	}

	#[test]
	fn whole_blocks_match_the_definition() {
		let mut seed = 7u32;
		let mut next = || {
			seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
			seed >> 8
		};
		for (w, h) in [(256, 256), (57, 76), (4, 4), (3, 200), (255, 5), (1, 1)] {
			for kind in 0..7 {
				let mut src = vec![0u8; 256 * h * 4];
				for y in 0..h {
					for x in 0..w {
						let noise = next();
						let word = match kind {
							0 => noise | next() << 24,
							1 => 0xff33_2211,
							2 => 0,
							// Clear, with colours left behind.
							3 => noise & 0x00ff_ffff,
							4 => if x > w / 3 && y > h / 3 && x < w - 1 { 0x8011_2233 } else { 0 },
							// One odd pixel, last.
							5 => if (x, y) == (w - 1, h - 1) { 0x0100_00ff } else { 0xff33_2211 },
							_ => if noise % 97 == 0 { 0xffff_ffff } else { 0 },
						};
						src[(y * 256 + x) * 4..][..4].copy_from_slice(&word.to_le_bytes());
					}
				}
				let mut out = vec![9u8; w.div_ceil(4) * h.div_ceil(4) * 4];
				let meta = mini4(&src, 256, w, h, &mut out);
				let (want, solid, bounds) = plain(&src, 256, w, h);
				assert_eq!(out, want, "pixels, {w}x{h} kind {kind}");
				assert_eq!(meta.solid, solid, "solid, {w}x{h} kind {kind}");
				assert_eq!(meta.alpha_box, bounds, "box, {w}x{h} kind {kind}");
			}
		}
	}
}
