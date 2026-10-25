//! Blending a coverage mask into a tile's own bytes, in place.
//!
//! The painting path in Lossy Layers rasterizes a changed region into a canvas,
//! clips it, stamps it with `drawImage(mode, alpha)` and re-encodes the tile.
//! That is a canvas round trip per tile: `getImageData`-free only because the
//! tile is drawn through a bitmap. `blend_mask` does the same compositing on
//! the pixel buffer the store already has, which is what makes a stroke a
//! per-tile operation instead of a surface operation.
//!
//! The arithmetic is deliberately integer and written out in full, because the
//! JS reference in the regression page implements the *same* expressions and
//! the gate requires byte equality between the two. Premultiplied intermediates
//! (the way a canvas actually does it) would round differently.
//!
//! Source-over with straight alpha, on integers 0..255:
//!
//! ```text
//! sa    = round(mask * alpha / 255)          effective source alpha
//! inv   = 255 - sa
//! out_a = sa + round(dst_a * inv / 255)
//! out_c = round((src_c * sa * 255 + dst_c * dst_a * inv) / (out_a * 255))
//! ```
//!
//! `out_c` is the straight-alpha result: the numerator is premultiplied, the
//! division by `out_a` un-premultiplies it.
//!
//! Two composite modes, the two the brush actually uses (`brushTool.ts:226`):
//! **source-over** paints, and **destination-out** erases by scaling the
//! destination's alpha down and leaving its colour alone, which is what makes
//! an erase on a straight-alpha buffer un-premultiply cleanly.

/// `source-over`: the mask's colour replaces the destination in proportion.
pub const MODE_SOURCE_OVER: u8 = 0;
/// `destination-out`: the mask subtracts destination alpha, colour unchanged.
pub const MODE_ERASE: u8 = 1;

/// One 8-bit coverage byte per pixel, composited into `dst`.
///
/// `dst` is `tile_w * tile_h * 4` bytes of straight-alpha RGBA8. The mask is
/// placed with its top-left at (`ox`, `oy`) in tile space; the parts that fall
/// outside the tile are ignored, and so are mask pixels that would land on a
/// negative tile coordinate.
///
/// `clip` is `[x0, y0, x1, y1)` in tile space — a selection the stroke must
/// stay inside — or `None` for the whole tile.
///
/// Returns the number of tile pixels the mask actually touched (mask bytes
/// that were non-zero and fell inside the tile), for stats and for tests that
/// need to know a blend did something.
#[allow(clippy::too_many_arguments)]
pub fn blend_mask(
	dst: &mut [u8],
	tile_w: usize,
	tile_h: usize,
	mask: &[u8],
	mask_w: usize,
	mask_h: usize,
	ox: i64,
	oy: i64,
	color: [u8; 4],
	alpha: u8,
	mode: u8,
	clip: Option<[i64; 4]>,
) -> u64 {
	if tile_w == 0 || tile_h == 0 || mask_w == 0 || mask_h == 0 || alpha == 0 {
		return 0;
	}
	debug_assert!(dst.len() >= tile_w * tile_h * 4);
	let mut touched = 0u64;
	// Only the mask pixels that can land inside the tile are visited: the tile
	// bounds the mask rectangle, and a clip narrows that rectangle further, so
	// a clipped pixel pays no per-pixel test.
	let mut x0 = (-ox).max(0) as usize;
	let mut y0 = (-oy).max(0) as usize;
	let mut x1 = mask_w.min((tile_w as i64 - ox).max(0) as usize);
	let mut y1 = mask_h.min((tile_h as i64 - oy).max(0) as usize);
	if let Some([cx0, cy0, cx1, cy1]) = clip {
		x0 = x0.max((cx0 - ox).max(0) as usize);
		y0 = y0.max((cy0 - oy).max(0) as usize);
		x1 = x1.min((cx1 - ox).max(0) as usize);
		y1 = y1.min((cy1 - oy).max(0) as usize);
	}
	// A clip beside the mask (or a mask beside the tile) leaves an empty range
	// on one axis only; slicing a row with `x1 < x0` would panic.
	if x1 <= x0 || y1 <= y0 {
		return 0;
	}
	let solid = alpha == 255;
	// One row at a time, as four-byte pixels: the mask row and the destination
	// row are the same length, so every pixel is a `[u8; 4]` the compiler knows
	// the size of and no channel access needs a bounds test. `mode` and `solid`
	// are loop-invariant, and `blend_pixel` is inlined into a loop that can
	// hoist them out of the pixel loop.
	for my in y0..y1 {
		let ty = (my as i64 + oy) as usize;
		let mask_at = my * mask_w + x0;
		let mask_row = &mask[mask_at..mask_at + (x1 - x0)];
		let dx = (x0 as i64 + ox) as usize;
		let dst_at = (ty * tile_w + dx) * 4;
		let (row, rest) = dst[dst_at..dst_at + (x1 - x0) * 4].as_chunks_mut::<4>();
		debug_assert!(rest.is_empty());
		for (&m, pixel) in mask_row.iter().zip(row) {
			let m = u32::from(m);
			if m == 0 {
				continue;
			}
			touched += u64::from(blend_pixel(pixel, m, alpha, solid, color, mode));
		}
	}
	touched
}

/// One pixel of `blend_mask`'s arithmetic, on a four-byte pixel.
///
/// Returns whether the mask touched the pixel, which is what `blend_mask`
/// counts. A zero mask byte never reaches this function.
#[inline(always)]
fn blend_pixel(pixel: &mut [u8; 4], m: u32, alpha: u8, solid: bool, color: [u8; 4], mode: u8) -> bool {
	let sa = if solid { m } else { rounded_255(m * u32::from(alpha)) };
	if sa == 0 {
		return false;
	}
	let inv = 255 - sa;
	let da = u32::from(pixel[3]);
	if mode == MODE_ERASE {
		// Destination-out on straight alpha: the colour channels stay
		// (un-premultiplying by the new alpha cancels the factor), and the
		// alpha keeps its remaining share. Fully erased pixels go to zero
		// on all four channels, which is what a canvas readback gives.
		let left = rounded_255(da * inv);
		if left == 0 {
			pixel[0] = 0;
			pixel[1] = 0;
			pixel[2] = 0;
		}
		pixel[3] = left as u8;
		return true;
	}
	// Exact reductions of the general straight-alpha expression. Opaque
	// photo tiles dominate painting; division by constant 255 lets WASM
	// avoid three dynamic integer divisions per covered pixel.
	if sa == 255 || da == 0 {
		pixel[..3].copy_from_slice(&color[..3]);
		pixel[3] = if sa == 255 { 255 } else { sa as u8 };
		return true;
	}
	if da == 255 {
		// Opaque photo tiles dominate painting: this is the loop a wide stroke
		// spends its time in, three times per pixel over the whole brush.
		//
		// With an opaque destination the source-over sum telescopes:
		// `src * sa + dst * inv` is `dst * 255 + sa * (src - dst)`, a multiple of
		// 255 plus one product. Dividing by 255 is then `dst + floor(x / 255)`,
		// so a channel costs one multiply rather than two.
		for c in 0..3 {
			let d = i32::from(pixel[c]);
			let x = sa as i32 * (i32::from(color[c]) - d) + 127;
			pixel[c] = (d + floor_255(x)) as u8;
		}
		pixel[3] = 255;
		return true;
	}
	let out_a = sa + rounded_255(da * inv);
	if out_a == 0 {
		pixel.fill(0);
		return true;
	}
	let den = out_a * 255;
	let half = den / 2;
	for c in 0..3 {
		let num = u32::from(color[c]) * sa * 255 + u32::from(pixel[c]) * da * inv;
		pixel[c] = ((num + half) / den).min(255) as u8;
	}
	pixel[3] = out_a.min(255) as u8;
	true
}

/// `(num + 127) / 255` for `num <= 130050`, in 32-bit operations.
///
/// `num` is two 255-square products summed, so the compiler cannot bound it and
/// falls back to the 64-bit magic multiply it uses for a full-width `u32`
/// division by 255 (`imulq 0x80808081; shrq 39`), which wasm32 has to emulate.
/// Splitting off the high byte instead keeps every step 32-bit: `256a + b = t`
/// gives `floor(t/255) = a + floor((a + b)/255)`, and `a + b` stops at 763, so
/// the division that is left is two comparisons. `rounded_255` is checked
/// exhaustively against `/ 255` over the whole range in this module's tests.
#[inline(always)]
fn rounded_255(num: u32) -> u32 {
	let t = num + 127;
	let a = t >> 8;
	let s = a + (t & 255);
	a + u32::from(s >= 255) + u32::from(s >= 510)
}

/// `x.div_euclid(255)` for `-64898 <= x <= 65152`, in 32-bit operations.
///
/// The same byte split as `rounded_255`, on a signed input, so the opaque
/// source-over reduction can keep a single product per channel. `floor(x/256)`
/// is `x >> 8` for negative `x` too, and `x & 255` is the matching remainder,
/// so `a + (x & 255)` lands in `-254..=509` and the division left over is two
/// comparisons. Checked exhaustively over the whole range in this module's
/// tests, and against a real division for the reachable numerators.
#[inline(always)]
fn floor_255(x: i32) -> i32 {
	let a = x >> 8;
	let s = a + (x & 255);
	a + i32::from(s >= 255) - i32::from(s < 0)
}

#[cfg(test)]
mod tests {
	use super::{blend_mask, floor_255, rounded_255};

	/// A clip that overlaps the mask's rows but not its columns (a selection
	/// beside the dab) touches nothing; it used to slice a row with x1 < x0.
	#[test]
	fn clip_beside_the_mask_touches_nothing() {
		let mut dst = vec![200u8; 256 * 256 * 4];
		let mask = vec![255u8; 64 * 64];
		for clip in [[100, 0, 200, 64], [0, 100, 64, 200], [-50, -50, -10, 300]] {
			assert_eq!(blend_mask(&mut dst, 256, 256, &mask, 64, 64, 0, 0, [1, 2, 3, 255], 255, 0, Some(clip)), 0);
			assert_eq!(blend_mask(&mut dst, 256, 256, &mask, 64, 64, 0, 0, [1, 2, 3, 255], 255, 1, Some(clip)), 0);
		}
		assert!(dst.iter().all(|&v| v == 200));
	}

	#[test]
	fn rounded_255_matches_the_division_over_every_reachable_numerator() {
		// The whole domain: two 255-square products summed, plus the rounding.
		for num in 0..=130050u32 {
			assert_eq!(rounded_255(num), (num + 127) / 255, "num {num}");
		}
	}

	#[test]
	fn floor_255_matches_the_division_over_every_reachable_numerator() {
		// `sa * (src - dst) + 127` over every coverage byte, source and
		// destination channel: the whole domain the helper is called with.
		for m in 0..=255i32 {
			for src in 0..=255i32 {
				for dst in 0..=255i32 {
					let x = m * (src - dst) + 127;
					assert_eq!(floor_255(x), x.div_euclid(255), "{m} {src} {dst}");
				}
			}
		}
	}

	fn tile(pixels: [[u8; 4]; 4]) -> Vec<u8> {
		pixels.iter().flatten().copied().collect()
	}

	#[test]
	fn opaque_and_transparent_reductions_match_general_integer_reference() {
		for source in [0u8, 1, 127, 128, 254, 255] {
			for dest in 0u32..=255 {
				for sa in 1u32..=255 {
					for da in [0u32, 255] {
						let mut pixel = [dest as u8, dest as u8, dest as u8, da as u8];
						let inv = 255 - sa;
						let oa = sa + (da * inv + 127) / 255;
						let den = oa * 255;
						let expected = ((u32::from(source) * sa * 255 + dest * da * inv + den / 2) / den).min(255) as u8;
						blend_mask(&mut pixel, 1, 1, &[sa as u8], 1, 1, 0, 0, [source; 4], 255, 0, None);
						assert_eq!(pixel, [expected, expected, expected, oa as u8]);
					}
				}
			}
		}
	}

	#[test]
	fn opaque_source_on_empty_destination_is_the_colour() {
		let mut dst = tile([[0; 4]; 4]);
		let n = blend_mask(&mut dst, 2, 2, &[255, 255, 255, 255], 2, 2, 0, 0, [10, 20, 30, 255], 255, 0, None);
		assert_eq!(n, 4);
		for pixel in dst.chunks(4) {
			assert_eq!(pixel, [10, 20, 30, 255]);
		}
	}

	#[test]
	fn half_alpha_on_opaque_white_rounds_the_documented_way() {
		// sa = round(255*128/255) = 128, inv = 127.
		// out_a = 128 + round(255*127/255) = 255.
		// out_c = round((0*128*255 + 255*255*127) / (255*255)) = round(127) = 127.
		let mut dst = tile([[255; 4]; 4]);
		blend_mask(&mut dst, 2, 2, &[255, 255, 255, 255], 2, 2, 0, 0, [0, 0, 0, 255], 128, 0, None);
		assert_eq!(&dst[0..4], &[127, 127, 127, 255]);
	}

	#[test]
	fn mask_coverage_scales_the_source_alpha() {
		// m = 128, alpha = 255: sa = round(128*255/255) = 128, the same source
		// alpha as the previous test, so the same result.
		let mut dst = tile([[255; 4]; 4]);
		blend_mask(&mut dst, 2, 2, &[128, 128, 128, 128], 2, 2, 0, 0, [0, 0, 0, 255], 255, 0, None);
		assert_eq!(&dst[0..4], &[127, 127, 127, 255]);
	}

	#[test]
	fn zero_mask_leaves_every_byte_alone() {
		let original = tile([[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]]);
		let mut dst = original.clone();
		let n = blend_mask(&mut dst, 2, 2, &[0; 4], 2, 2, 0, 0, [200, 100, 50, 255], 255, 0, None);
		assert_eq!(n, 0);
		assert_eq!(dst, original);
	}

	#[test]
	fn offsets_clip_to_the_tile() {
		// A 2x2 mask placed at (1, 1) in a 2x2 tile: only its top-left pixel
		// lands, on tile pixel (1, 1).
		let mut dst = tile([[0; 4]; 4]);
		let n = blend_mask(&mut dst, 2, 2, &[255; 4], 2, 2, 1, 1, [1, 2, 3, 255], 255, 0, None);
		assert_eq!(n, 1);
		assert_eq!(&dst[0..4], &[0, 0, 0, 0]);
		assert_eq!(&dst[12..16], &[1, 2, 3, 255]);
		// Negative offsets clip the other way.
		let mut dst = tile([[0; 4]; 4]);
		let n = blend_mask(&mut dst, 2, 2, &[255; 4], 2, 2, -1, -1, [1, 2, 3, 255], 255, 0, None);
		assert_eq!(n, 1);
		assert_eq!(&dst[0..4], &[1, 2, 3, 255]);
	}

	#[test]
	fn source_over_fills_transparent_pixels_and_keeps_opaque_ones() {
		// Opaque red destination, opaque blue source at half coverage:
		// sa = 128, out_a = 128 + round(255*127/255) = 255.
		// red   = round(0*128*255 + 255*255*127 over 255*255) = round(127) = 127,
		// blue  = round(255*128*255 + 0 over 255*255)                     = 128.
		// The two channels round differently on purpose: the expression is
		// integer, so the JS reference reproduces it exactly.
		let mut dst = tile([[255, 0, 0, 255]; 4]);
		blend_mask(&mut dst, 2, 2, &[128; 4], 2, 2, 0, 0, [0, 0, 255, 255], 255, 0, None);
		assert_eq!(&dst[0..4], &[127, 0, 128, 255]);
	}

	#[test]
	fn alpha_zero_is_a_no_op() {
		let mut dst = tile([[7, 7, 7, 7]; 4]);
		let before = dst.clone();
		assert_eq!(blend_mask(&mut dst, 2, 2, &[255; 4], 2, 2, 0, 0, [0, 0, 0, 255], 0, 0, None), 0);
		assert_eq!(dst, before);
	}

	#[test]
	fn a_full_tile_blend_touches_every_pixel() {
		let mut dst = vec![0u8; 256 * 256 * 4];
		let mask = vec![200u8; 256 * 256];
		let n = blend_mask(&mut dst, 256, 256, &mask, 256, 256, 0, 0, [1, 2, 3, 255], 255, 0, None);
		assert_eq!(n, 256 * 256);
		assert_eq!(&dst[0..4], &[1, 2, 3, 200]);
	}

	#[test]
	fn erase_scales_alpha_and_leaves_the_colour() {
		// sa = 128; out_a = round(255*127/255) = 127; the colour survives.
		let mut dst = tile([[10, 20, 30, 255]; 4]);
		blend_mask(&mut dst, 2, 2, &[128; 4], 2, 2, 0, 0, [0, 0, 0, 255], 255, 1, None);
		assert_eq!(&dst[0..4], &[10, 20, 30, 127]);
	}

	#[test]
	fn a_full_erase_zeroes_all_four_channels() {
		let mut dst = tile([[10, 20, 30, 255]; 4]);
		blend_mask(&mut dst, 2, 2, &[255; 4], 2, 2, 0, 0, [0, 0, 0, 255], 255, 1, None);
		assert_eq!(&dst[0..4], &[0, 0, 0, 0]);
	}

	#[test]
	fn clip_keeps_the_blend_inside_the_rect() {
		// A full-tile mask, clipped to the right half: only the right column of a
		// 2x2 tile is painted.
		let mut dst = tile([[0; 4]; 4]);
		let n = blend_mask(&mut dst, 2, 2, &[255; 4], 2, 2, 0, 0, [9, 9, 9, 255], 255, 0, Some([1, 0, 2, 2]));
		assert_eq!(n, 2);
		assert_eq!(&dst[0..4], &[0, 0, 0, 0]);
		assert_eq!(&dst[4..8], &[9, 9, 9, 255]);
		assert_eq!(&dst[8..12], &[0, 0, 0, 0]);
		assert_eq!(&dst[12..16], &[9, 9, 9, 255]);
	}
}
