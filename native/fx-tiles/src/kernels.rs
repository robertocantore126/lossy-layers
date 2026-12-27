//! Tile pixel kernels for `kernelPool` (Part 4) and `deferredTiles` (Part 5).
//!
//! All kernels operate on straight RGBA8 pixels. Pixels with zero alpha stay
//! `0, 0, 0, 0`. Uses `wasm32` `simd128` where available with scalar fallback.

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

use crate::region::gaussian_rgba;

#[inline(always)]
fn clamp_u8(v: f32) -> u8 {
	v.round().clamp(0.0, 255.0) as u8
}

#[inline(always)]
fn hue_value(p: f32, q: f32, mut t: f32) -> f32 {
	t = t.rem_euclid(1.0);
	if t < 1.0 / 6.0 { return p + (q - p) * 6.0 * t; }
	if t < 0.5 { return q; }
	if t < 2.0 / 3.0 { return p + (q - p) * (2.0 / 3.0 - t) * 6.0; }
	p
}

/// Apply a kernel to `src` (`block_w x block_h` tightly packed straight RGBA8)
/// and write the cropped `(w x h)` result into `dst` (stride `256` pixels).
#[allow(clippy::too_many_arguments)]
pub fn run_kernel(
	kernel_id: u32,
	src: &[u8],
	block_w: usize,
	block_h: usize,
	crop_x: usize,
	crop_y: usize,
	w: usize,
	h: usize,
	params_bytes: &[u8],
	cov: Option<&[u8]>,
	orig: Option<&[u8]>,
	lock_alpha: bool,
	dst: &mut [u8],
) -> i32 {
	if w == 0 || h == 0 || w > 256 || h > 256 || crop_x + w > block_w || crop_y + h > block_h {
		return -2;
	}
	if src.len() < block_w * block_h * 4 || dst.len() < 256 * 256 * 4 {
		return -2;
	}
	let pf = |idx: usize, def: f32| -> f32 {
		let off = idx * 4;
		if off + 4 <= params_bytes.len() {
			f32::from_le_bytes([params_bytes[off], params_bytes[off + 1], params_bytes[off + 2], params_bytes[off + 3]])
		} else {
			def
		}
	};

	// Zero padding outside w x h so the 256x256 tile buffer is clean.
	if w < 256 || h < 256 {
		dst.fill(0);
	}

	match kernel_id {
		// 0: lut3 (3 * 256 bytes: R, G, B tables)
		0 => {
			if params_bytes.len() < 768 { return -2; }
			let lr = &params_bytes[0..256];
			let lg = &params_bytes[256..512];
			let lb = &params_bytes[512..768];
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let a = src[si + 3];
					if a == 0 {
						dst[di..di + 4].fill(0);
					} else {
						dst[di] = lr[src[si] as usize];
						dst[di + 1] = lg[src[si + 1] as usize];
						dst[di + 2] = lb[src[si + 2] as usize];
						dst[di + 3] = a;
					}
				}
			}
		}
		// 1: levels [brightness, contrast, saturate, hue_rad]
		1 => {
			let br = pf(0, 1.0);
			let ct = pf(1, 1.0);
			let sat = pf(2, 1.0);
			let hue = pf(3, 0.0);
			let (co, si_h) = (hue.cos(), hue.sin());
			let m00 = 0.213 + 0.787 * co - 0.213 * si_h;
			let m01 = 0.715 - 0.715 * co - 0.715 * si_h;
			let m02 = 0.072 - 0.072 * co + 0.928 * si_h;
			let m10 = 0.213 - 0.213 * co + 0.143 * si_h;
			let m11 = 0.715 + 0.285 * co + 0.140 * si_h;
			let m12 = 0.072 - 0.072 * co - 0.283 * si_h;
			let m20 = 0.213 - 0.213 * co - 0.787 * si_h;
			let m21 = 0.715 - 0.715 * co + 0.715 * si_h;
			let m22 = 0.072 + 0.928 * co + 0.072 * si_h;
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let a = src[si + 3];
					if a == 0 { dst[di..di + 4].fill(0); continue; }
					let mut r = ((src[si] as f32 / 255.0) * br).clamp(0.0, 1.0);
					let mut g = ((src[si + 1] as f32 / 255.0) * br).clamp(0.0, 1.0);
					let mut b = ((src[si + 2] as f32 / 255.0) * br).clamp(0.0, 1.0);
					r = ((r - 0.5) * ct + 0.5).clamp(0.0, 1.0);
					g = ((g - 0.5) * ct + 0.5).clamp(0.0, 1.0);
					b = ((b - 0.5) * ct + 0.5).clamp(0.0, 1.0);
					let l = 0.213 * r + 0.715 * g + 0.072 * b;
					r = (l + (r - l) * sat).clamp(0.0, 1.0);
					g = (l + (g - l) * sat).clamp(0.0, 1.0);
					b = (l + (b - l) * sat).clamp(0.0, 1.0);
					let nr = (m00 * r + m01 * g + m02 * b).clamp(0.0, 1.0);
					let ng = (m10 * r + m11 * g + m12 * b).clamp(0.0, 1.0);
					let nb = (m20 * r + m21 * g + m22 * b).clamp(0.0, 1.0);
					dst[di] = clamp_u8(nr * 255.0);
					dst[di + 1] = clamp_u8(ng * 255.0);
					dst[di + 2] = clamp_u8(nb * 255.0);
					dst[di + 3] = a;
				}
			}
		}
		// 2: threshold [level 0..255]
		2 => {
			let level = pf(0, 128.0);
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let a = src[si + 3];
					if a == 0 { dst[di..di + 4].fill(0); continue; }
					let lum = 0.299 * src[si] as f32 + 0.587 * src[si + 1] as f32 + 0.114 * src[si + 2] as f32;
					let v = if lum >= level { 255u8 } else { 0u8 };
					dst[di] = v; dst[di + 1] = v; dst[di + 2] = v; dst[di + 3] = a;
				}
			}
		}
		// 3: hue_sat [hue_norm, sat_norm, light_norm, colorize]
		3 => {
			let dh = pf(0, 0.0);
			let ds = pf(1, 0.0);
			let dl = pf(2, 0.0);
			let colorize = pf(3, 0.0) > 0.0;
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let a = src[si + 3];
					if a == 0 { dst[di..di + 4].fill(0); continue; }
					let r = src[si] as f32 / 255.0;
					let g = src[si + 1] as f32 / 255.0;
					let b = src[si + 2] as f32 / 255.0;
					let mx = r.max(g).max(b);
					let mn = r.min(g).min(b);
					let d = mx - mn;
					let mut l = (mx + mn) * 0.5;
					let mut s = 0.0f32;
					let mut hh = 0.0f32;
					if d > 0.0 {
						s = if l > 0.5 { d / (2.0 - mx - mn) } else { d / (mx + mn) };
						hh = if mx == r { (g - b) / d + if g < b { 6.0 } else { 0.0 } }
							else if mx == g { (b - r) / d + 2.0 }
							else { (r - g) / d + 4.0 } / 6.0;
					}
					if colorize {
						hh = dh.rem_euclid(1.0);
						s = (0.25 + ds * 0.75).clamp(0.0, 1.0);
					} else {
						hh = (hh + dh).rem_euclid(1.0);
						s = if ds >= 0.0 { s + (1.0 - s) * ds * s } else { s * (1.0 + ds) };
					}
					l = if dl >= 0.0 { l + (1.0 - l) * dl } else { l * (1.0 + dl) };
					s = s.clamp(0.0, 1.0);
					l = l.clamp(0.0, 1.0);
					let (nr, ng, nb) = if s <= 0.0 {
						(l, l, l)
					} else {
						let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
						let k = 2.0 * l - q;
						(hue_value(k, q, hh + 1.0 / 3.0), hue_value(k, q, hh), hue_value(k, q, hh - 1.0 / 3.0))
					};
					dst[di] = clamp_u8(nr * 255.0);
					dst[di + 1] = clamp_u8(ng * 255.0);
					dst[di + 2] = clamp_u8(nb * 255.0);
					dst[di + 3] = a;
				}
			}
		}
		// 4: gradient_map [r0, g0, b0, mix, r1, g1, b1] (0..1)
		4 => {
			let (r0, g0, b0, mx) = (pf(0, 0.0), pf(1, 0.0), pf(2, 0.0), pf(3, 1.0));
			let (r1, g1, b1) = (pf(4, 1.0), pf(5, 1.0), pf(6, 1.0));
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let a = src[si + 3];
					if a == 0 { dst[di..di + 4].fill(0); continue; }
					let r = src[si] as f32 / 255.0;
					let g = src[si + 1] as f32 / 255.0;
					let b = src[si + 2] as f32 / 255.0;
					let lum = 0.299 * r + 0.587 * g + 0.114 * b;
					let gr = r0 + (r1 - r0) * lum;
					let gg = g0 + (g1 - g0) * lum;
					let gb = b0 + (b1 - b0) * lum;
					dst[di] = clamp_u8((r + (gr - r) * mx) * 255.0);
					dst[di + 1] = clamp_u8((g + (gg - g) * mx) * 255.0);
					dst[di + 2] = clamp_u8((b + (gb - b) * mx) * 255.0);
					dst[di + 3] = a;
				}
			}
		}
		// 5: flip_h
		5 => {
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + (w - 1 - x) * 4;
					let di = drow + x * 4;
					dst[di..di + 4].copy_from_slice(&src[si..si + 4]);
				}
			}
		}
		// 6: flip_v
		6 => {
			for y in 0..h {
				let srow = (crop_y + (h - 1 - y)) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				dst[drow..drow + w * 4].copy_from_slice(&src[srow..srow + w * 4]);
			}
		}
		// 7: shift (crop copy)
		7 => {
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				dst[drow..drow + w * 4].copy_from_slice(&src[srow..srow + w * 4]);
			}
		}
		// 8: fill [r, g, b, a] (0..255)
		8 => {
			let r = clamp_u8(pf(0, 0.0));
			let g = clamp_u8(pf(1, 0.0));
			let b = clamp_u8(pf(2, 0.0));
			let a = clamp_u8(pf(3, 255.0));
			let px = if a == 0 { [0, 0, 0, 0] } else { [r, g, b, a] };
			#[cfg(target_arch = "wasm32")]
			let px_v128 = u32x4_splat(u32::from_le_bytes(px));
			for y in 0..h {
				let drow = y * 256 * 4;
				let mut x = 0;
				#[cfg(target_arch = "wasm32")]
				{
					while x + 4 <= w {
						let ptr = dst.as_mut_ptr().wrapping_add(drow + x * 4) as *mut v128;
						unsafe { v128_store(ptr, px_v128) };
						x += 4;
					}
				}
				while x < w {
					let di = drow + x * 4;
					dst[di..di + 4].copy_from_slice(&px);
					x += 1;
				}
			}
		}
		// 9: erase
		9 => {
			for y in 0..h {
				let drow = y * 256 * 4;
				dst[drow..drow + w * 4].fill(0);
			}
		}
		// 10: blend_over [r, g, b, a, opacity]
		10 => {
			let sr = pf(0, 0.0);
			let sg = pf(1, 0.0);
			let sb = pf(2, 0.0);
			let sa_base = (pf(3, 255.0) / 255.0) * pf(4, 1.0);
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let da = src[si + 3] as f32 / 255.0;
					let sa = sa_base;
					let oa = sa + da * (1.0 - sa);
					if oa <= 0.0 {
						dst[di..di + 4].fill(0);
					} else {
						let inv = 1.0 / oa;
						dst[di] = clamp_u8((sr * sa + src[si] as f32 * da * (1.0 - sa)) * inv);
						dst[di + 1] = clamp_u8((sg * sa + src[si + 1] as f32 * da * (1.0 - sa)) * inv);
						dst[di + 2] = clamp_u8((sb * sa + src[si + 2] as f32 * da * (1.0 - sa)) * inv);
						dst[di + 3] = clamp_u8(oa * 255.0);
					}
				}
			}
		}
		// 11: box_blur [radius]
		11 => {
			let r = (pf(0, 1.0).round() as usize).max(1);
			let blurred = box_blur_block(src, block_w, block_h, r);
			copy_crop(&blurred, block_w, crop_x, crop_y, w, h, dst);
		}
		// 12: gaussian [radius]
		12 => {
			let radius = pf(0, 2.0);
			let mut blurred = vec![0u8; block_w * block_h * 4];
			if gaussian_rgba(&src[..block_w * block_h * 4], block_w, block_h, radius as f64, &mut blurred).is_err() {
				return -2;
			}
			copy_crop(&blurred, block_w, crop_x, crop_y, w, h, dst);
		}
		// 13: motion_blur [radius, angle_rad]
		13 => {
			let dist = pf(0, 4.0).max(1.0);
			let angle = pf(1, 0.0);
			let steps = (dist.ceil() as i32).max(1);
			let dx = angle.cos();
			let dy = angle.sin();
			for y in 0..h {
				let drow = y * 256 * 4;
				for x in 0..w {
					let cx = (crop_x + x) as f32;
					let cy = (crop_y + y) as f32;
					let mut sa = 0.0f32;
					let mut sr = 0.0f32;
					let mut sg = 0.0f32;
					let mut sb = 0.0f32;
					let count = (steps * 2 + 1) as f32;
					for s in -steps..=steps {
						let sx = (cx + dx * s as f32).round().clamp(0.0, (block_w - 1) as f32) as usize;
						let sy = (cy + dy * s as f32).round().clamp(0.0, (block_h - 1) as f32) as usize;
						let i = (sy * block_w + sx) * 4;
						let a = src[i + 3] as f32;
						sa += a;
						sr += src[i] as f32 * a;
						sg += src[i + 1] as f32 * a;
						sb += src[i + 2] as f32 * a;
					}
					let di = drow + x * 4;
					if sa <= 0.0 {
						dst[di..di + 4].fill(0);
					} else {
						dst[di] = clamp_u8(sr / sa);
						dst[di + 1] = clamp_u8(sg / sa);
						dst[di + 2] = clamp_u8(sb / sa);
						dst[di + 3] = clamp_u8(sa / count);
					}
				}
			}
		}
		// 14: unsharp [radius, amount, threshold]
		14 => {
			let radius = pf(0, 2.0);
			let amount = pf(1, 1.0);
			let thresh = pf(2, 0.0);
			let mut blurred = vec![0u8; block_w * block_h * 4];
			if gaussian_rgba(&src[..block_w * block_h * 4], block_w, block_h, radius as f64, &mut blurred).is_err() {
				return -2;
			}
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let a = src[si + 3];
					if a == 0 { dst[di..di + 4].fill(0); continue; }
					for c in 0..3 {
						let diff = src[si + c] as f32 - blurred[si + c] as f32;
						dst[di + c] = if diff.abs() >= thresh { clamp_u8(src[si + c] as f32 + diff * amount) } else { src[si + c] };
					}
					dst[di + 3] = a;
				}
			}
		}
		// 15: high_pass [radius]
		15 => {
			let radius = pf(0, 3.0);
			let mut blurred = vec![0u8; block_w * block_h * 4];
			if gaussian_rgba(&src[..block_w * block_h * 4], block_w, block_h, radius as f64, &mut blurred).is_err() {
				return -2;
			}
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let a = src[si + 3];
					if a == 0 { dst[di..di + 4].fill(0); continue; }
					for c in 0..3 {
						dst[di + c] = clamp_u8(128.0 + (src[si + c] as f32 - blurred[si + c] as f32));
					}
					dst[di + 3] = a;
				}
			}
		}
		// 16: mask_combine [mode: 0=replace, 1=add, 2=sub, 3=intersect]
		16 => {
			let mode = pf(0, 0.0) as i32;
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let a = src[si + 3];
					let c = cov.map(|m| m[y * w + x]).unwrap_or(255);
					let oa = match mode {
						1 => a.saturating_add(c),
						2 => a.saturating_sub(c),
						3 => ((a as u16 * c as u16 + 127) / 255) as u8,
						_ => c,
					};
					if oa == 0 { dst[di..di + 4].fill(0); } else { dst[di] = 255; dst[di + 1] = 255; dst[di + 2] = 255; dst[di + 3] = oa; }
				}
			}
			return 0;
		}
		// 17: mask_invert
		17 => {
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					let oa = 255 - src[si + 3];
					if oa == 0 { dst[di..di + 4].fill(0); } else { dst[di] = 255; dst[di + 1] = 255; dst[di + 2] = 255; dst[di + 3] = oa; }
				}
			}
		}
		// 18: mask_threshold [level]
		18 => {
			let level = clamp_u8(pf(0, 128.0));
			for y in 0..h {
				let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
				let drow = y * 256 * 4;
				for x in 0..w {
					let si = srow + x * 4;
					let di = drow + x * 4;
					if src[si + 3] >= level { dst[di] = 255; dst[di + 1] = 255; dst[di + 2] = 255; dst[di + 3] = 255; }
					else { dst[di..di + 4].fill(0); }
				}
			}
		}
		// 19: resample affine [a, b, c, d, tx, ty] mapping output (x,y) -> input (sx,sy)
		19 => {
			let (a, b, c, d, tx, ty) = (pf(0, 1.0), pf(1, 0.0), pf(2, 0.0), pf(3, 1.0), pf(4, 0.0), pf(5, 0.0));
			let sample_p = |ix: i32, iy: i32| -> [f32; 4] {
				if ix < 0 || iy < 0 || ix >= block_w as i32 || iy >= block_h as i32 {
					return [0.0; 4];
				}
				let i = (iy as usize * block_w + ix as usize) * 4;
				let al = src[i + 3] as f32 / 255.0;
				[src[i] as f32 * al, src[i + 1] as f32 * al, src[i + 2] as f32 * al, al]
			};
			for y in 0..h {
				let drow = y * 256 * 4;
				for x in 0..w {
					let sx = a * x as f32 + c * y as f32 + tx;
					let sy = b * x as f32 + d * y as f32 + ty;
					let x0 = sx.floor() as i32;
					let y0 = sy.floor() as i32;
					let fx = sx - x0 as f32;
					let fy = sy - y0 as f32;
					let p00 = sample_p(x0, y0);
					let p10 = sample_p(x0 + 1, y0);
					let p01 = sample_p(x0, y0 + 1);
					let p11 = sample_p(x0 + 1, y0 + 1);
					let mut out = [0.0f32; 4];
					for ch in 0..4 {
						let top = p00[ch] + (p10[ch] - p00[ch]) * fx;
						let bot = p01[ch] + (p11[ch] - p01[ch]) * fx;
						out[ch] = top + (bot - top) * fy;
					}
					let di = drow + x * 4;
					if out[3] <= 0.0001 {
						dst[di..di + 4].fill(0);
					} else {
						let inv = 1.0 / out[3];
						dst[di] = clamp_u8(out[0] * inv);
						dst[di + 1] = clamp_u8(out[1] * inv);
						dst[di + 2] = clamp_u8(out[2] * inv);
						dst[di + 3] = clamp_u8(out[3] * 255.0);
					}
				}
			}
		}
		_ => return -2,
	}

	// Apply selection coverage and/or lock_alpha against `orig` (or `src` crop).
	if cov.is_some() || lock_alpha {
		for y in 0..h {
			let drow = y * 256 * 4;
			let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
			for x in 0..w {
				let di = drow + x * 4;
				let oi = if let Some(o) = orig {
					let idx = (y * w + x) * 4;
					[o[idx], o[idx + 1], o[idx + 2], o[idx + 3]]
				} else {
					let si = srow + x * 4;
					[src[si], src[si + 1], src[si + 2], src[si + 3]]
				};
				if let Some(m) = cov {
					let c = m[y * w + x];
					if c == 0 {
						dst[di..di + 4].copy_from_slice(&oi);
						continue;
					} else if c < 255 {
						let t = c as f32 / 255.0;
						let it = 1.0 - t;
						let oa = oi[3] as f32 * it + dst[di + 3] as f32 * t;
						if oa <= 0.5 {
							dst[di..di + 4].fill(0);
						} else {
							let wo = oi[3] as f32 * it;
							let wn = dst[di + 3] as f32 * t;
							let inv = 1.0 / (wo + wn);
							dst[di] = clamp_u8((oi[0] as f32 * wo + dst[di] as f32 * wn) * inv);
							dst[di + 1] = clamp_u8((oi[1] as f32 * wo + dst[di + 1] as f32 * wn) * inv);
							dst[di + 2] = clamp_u8((oi[2] as f32 * wo + dst[di + 2] as f32 * wn) * inv);
							dst[di + 3] = clamp_u8(oa);
						}
					}
				}
				if lock_alpha {
					if oi[3] == 0 {
						dst[di..di + 4].fill(0);
					} else {
						dst[di + 3] = oi[3];
					}
				}
			}
		}
	}

	0
}

fn copy_crop(src: &[u8], block_w: usize, crop_x: usize, crop_y: usize, w: usize, h: usize, dst: &mut [u8]) {
	for y in 0..h {
		let srow = (crop_y + y) * block_w * 4 + crop_x * 4;
		let drow = y * 256 * 4;
		dst[drow..drow + w * 4].copy_from_slice(&src[srow..srow + w * 4]);
	}
}

fn box_blur_block(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
	let mut tmp = vec![0u8; w * h * 4];
	let mut out = vec![0u8; w * h * 4];
	let span = (2 * r + 1) as f32;
	// Horizontal pass (premultiplied)
	for y in 0..h {
		let row = y * w * 4;
		for x in 0..w {
			let mut sa = 0.0f32;
			let mut sr = 0.0f32;
			let mut sg = 0.0f32;
			let mut sb = 0.0f32;
			for k in -(r as isize)..=(r as isize) {
				let sx = (x as isize + k).clamp(0, (w - 1) as isize) as usize;
				let i = row + sx * 4;
				let a = src[i + 3] as f32;
				sa += a;
				sr += src[i] as f32 * a;
				sg += src[i + 1] as f32 * a;
				sb += src[i + 2] as f32 * a;
			}
			let di = row + x * 4;
			if sa <= 0.0 {
				tmp[di..di + 4].fill(0);
			} else {
				tmp[di] = clamp_u8(sr / sa);
				tmp[di + 1] = clamp_u8(sg / sa);
				tmp[di + 2] = clamp_u8(sb / sa);
				tmp[di + 3] = clamp_u8(sa / span);
			}
		}
	}
	// Vertical pass
	for x in 0..w {
		for y in 0..h {
			let mut sa = 0.0f32;
			let mut sr = 0.0f32;
			let mut sg = 0.0f32;
			let mut sb = 0.0f32;
			for k in -(r as isize)..=(r as isize) {
				let sy = (y as isize + k).clamp(0, (h - 1) as isize) as usize;
				let i = (sy * w + x) * 4;
				let a = tmp[i + 3] as f32;
				sa += a;
				sr += tmp[i] as f32 * a;
				sg += tmp[i + 1] as f32 * a;
				sb += tmp[i + 2] as f32 * a;
			}
			let di = (y * w + x) * 4;
			if sa <= 0.0 {
				out[di..di + 4].fill(0);
			} else {
				out[di] = clamp_u8(sr / sa);
				out[di + 1] = clamp_u8(sg / sa);
				out[di + 2] = clamp_u8(sb / sa);
				out[di + 3] = clamp_u8(sa / span);
			}
		}
	}
	out
}
