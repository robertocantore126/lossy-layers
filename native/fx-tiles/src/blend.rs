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
	// Only the mask pixels that can land inside the tile are visited.
	let x0 = (-ox).max(0) as usize;
	let y0 = (-oy).max(0) as usize;
	let x1 = mask_w.min((tile_w as i64 - ox).max(0) as usize);
	let y1 = mask_h.min((tile_h as i64 - oy).max(0) as usize);
	for my in y0..y1 {
		let ty = my as i64 + oy;
		for mx in x0..x1 {
			let m = u32::from(mask[my * mask_w + mx]);
			if m == 0 {
				continue;
			}
			let sa = (m * u32::from(alpha) + 127) / 255;
			if sa == 0 {
				continue;
			}
			let tx = mx as i64 + ox;
			if let Some([cx0, cy0, cx1, cy1]) = clip {
				if tx < cx0 || tx >= cx1 || ty < cy0 || ty >= cy1 {
					continue;
				}
			}
			let (tx, ty) = (tx as usize, ty as usize);
			let i = (ty * tile_w + tx) * 4;
			let da = u32::from(dst[i + 3]);
			let inv = 255 - sa;
			if mode == MODE_ERASE {
				// Destination-out on straight alpha: the colour channels stay
				// (un-premultiplying by the new alpha cancels the factor), and the
				// alpha keeps its remaining share. Fully erased pixels go to zero
				// on all four channels, which is what a canvas readback gives.
				let left = (da * inv + 127) / 255;
				if left == 0 {
					dst[i] = 0;
					dst[i + 1] = 0;
					dst[i + 2] = 0;
				}
				dst[i + 3] = left as u8;
				touched += 1;
				continue;
			}
			// Exact reductions of the general straight-alpha expression. Opaque
			// photo tiles dominate painting; division by constant 255 lets WASM
			// avoid three dynamic integer divisions per covered pixel.
			if sa == 255 || da == 0 {
				dst[i..i + 3].copy_from_slice(&color[..3]);
				dst[i + 3] = if sa == 255 { 255 } else { sa as u8 };
				touched += 1;
				continue;
			}
			if da == 255 {
				for c in 0..3 {
					let num = u32::from(color[c]) * sa + u32::from(dst[i + c]) * inv;
					dst[i + c] = ((num + 127) / 255) as u8;
				}
				dst[i + 3] = 255;
				touched += 1;
				continue;
			}
			let out_a = sa + (da * inv + 127) / 255;
			if out_a == 0 {
				dst[i] = 0;
				dst[i + 1] = 0;
				dst[i + 2] = 0;
				dst[i + 3] = 0;
				touched += 1;
				continue;
			}
			let den = out_a * 255;
			let half = den / 2;
			for c in 0..3 {
				let num = u32::from(color[c]) * sa * 255 + u32::from(dst[i + c]) * da * inv;
				dst[i + c] = ((num + half) / den).min(255) as u8;
			}
			dst[i + 3] = out_a.min(255) as u8;
			touched += 1;
		}
	}
	touched
}

#[cfg(test)]
mod tests {
	use super::blend_mask;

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
