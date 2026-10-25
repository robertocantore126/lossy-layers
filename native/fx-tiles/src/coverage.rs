//! Quantize one sparse 64x64 brush coverage tile using the preview's alpha.
//!
//! Float32 coverage/depth samples are promoted to f64, matching JavaScript's
//! arithmetic. Position-stable dither, wet edges and feather breakup reproduce
//! `src/core/brush-coverage.ts`; no relaxed float operations or FMA are used.

pub const COVERAGE_SIDE: usize = 64;
pub const COVERAGE_PIXELS: usize = COVERAGE_SIDE * COVERAGE_SIDE;

/// Write `cov.len()` alpha bytes and return the nonzero count.
///
/// Rows have stride 64. Origins are absolute layer pixels, not tile indexes.
/// A nonpositive breakup amount disables breakup. Enabled breakup needs a
/// positive finite cell size; inputs are finite brush coverage in [0, 1].
#[allow(clippy::too_many_arguments)]
pub fn coverage_alpha(
	cov: &[f32],
	depth: Option<&[f32]>,
	origin_x: i32,
	origin_y: i32,
	breakup_amount: f64,
	breakup_cell: f64,
	out: &mut [u8],
) -> usize {
	assert!(cov.len() <= COVERAGE_PIXELS && out.len() >= cov.len());
	assert!(depth.is_none_or(|values| values.len() >= cov.len()));
	assert!(breakup_amount <= 0.0 || (breakup_cell.is_finite() && breakup_cell > 0.0));
	// Common round/pixel brushes do not use either modulation. Keep this loop
	// separate so the per-pixel path carries no wet/noise branches. A promoted
	// f32 times 255 plus a 32-bit dyadic hash is exact at f64 precision for all
	// alpha-relevant values: floor(c*255 + hash) equals the preview's dither and
	// half-up rounding, including the zero/full endpoints.
	if depth.is_none() && breakup_amount <= 0.0 {
		let mut nonzero = 0;
		for (i, (&sample, dst)) in cov.iter().zip(out.iter_mut()).enumerate() {
			let alpha = if sample <= 0.0 { 0 } else if sample >= 1.0 { 255 } else {
				let x = origin_x + (i % COVERAGE_SIDE) as i32;
				let y = origin_y + (i / COVERAGE_SIDE) as i32;
				(f64::from(sample) * 255.0 + hash(x, y, 0)) as u8
			};
			*dst = alpha; nonzero += usize::from(alpha != 0);
		}
		return nonzero;
	}
	let mut coarse = NoiseOctave::new(breakup_cell, 3);
	let mut fine = NoiseOctave::new(breakup_cell * 0.37, 4);
	let mut nonzero = 0;
	for (i, &sample) in cov.iter().enumerate() {
		let mut c = f64::from(sample);
		if c <= 0.0 {
			out[i] = 0;
			continue;
		}
		let x = origin_x + (i % COVERAGE_SIDE) as i32;
		let y = origin_y + (i / COVERAGE_SIDE) as i32;
		if let Some(depth) = depth {
			let s = ((1.0 - f64::from(depth[i]) - 0.5) / 0.5).clamp(0.0, 1.0);
			c *= 0.5 + 0.5 * s * s * (3.0 - 2.0 * s);
		}
		if breakup_amount > 0.0 && c > 0.0 && c < 1.0 {
			let n = 0.65 * coarse.at(x, y) + 0.35 * fine.at(x, y) - 0.5;
			c = (c + breakup_amount * 8.0 * n * c * (1.0 - c)).clamp(0.0, 1.0);
		}
		let mut a = c * 255.0;
		if a < 255.0 {
			a += hash(x, y, 0) - 0.5;
		}
		let alpha = if a <= 0.0 { 0 } else if a >= 255.0 { 255 } else { (a + 0.5) as u8 };
		out[i] = alpha;
		nonzero += usize::from(alpha != 0);
	}
	nonzero
}

/// JavaScript Math.imul and unsigned shifts, including signed coordinates.
fn hash(x: i32, y: i32, seed: u32) -> f64 {
	let mut h = (x as u32).wrapping_mul(0x27d4eb2d)
		^ (y as u32).wrapping_mul(0x165667b1)
		^ seed.wrapping_add(1).wrapping_mul(0x9e3779b9);
	h = (h ^ (h >> 15)).wrapping_mul(0x85ebca6b);
	h = (h ^ (h >> 13)).wrapping_mul(0xc2b2ae35);
	f64::from(h ^ (h >> 16)) / 4294967296.0
}

struct NoiseOctave {
	cell: f64,
	seed: u32,
	ix: i32,
	iy: i32,
	valid: bool,
	corners: [f64; 4],
}

impl NoiseOctave {
	fn new(cell: f64, seed: u32) -> Self {
		Self { cell, seed, ix: 0, iy: 0, valid: false, corners: [0.0; 4] }
	}

	fn at(&mut self, x: i32, y: i32) -> f64 {
		let fx = f64::from(x) / self.cell;
		let fy = f64::from(y) / self.cell;
		let ix = fx.floor() as i32;
		let iy = fy.floor() as i32;
		if !self.valid || ix != self.ix || iy != self.iy {
			self.ix = ix;
			self.iy = iy;
			self.valid = true;
			self.corners = [hash(ix, iy, self.seed), hash(ix + 1, iy, self.seed), hash(ix, iy + 1, self.seed), hash(ix + 1, iy + 1, self.seed)];
		}
		let tx = fx - f64::from(ix);
		let ty = fy - f64::from(iy);
		let sx = tx * tx * tx * (tx * (tx * 6.0 - 15.0) + 10.0);
		let sy = ty * ty * ty * (ty * (ty * 6.0 - 15.0) + 10.0);
		let [a, b, c, d] = self.corners;
		let top = a + (b - a) * sx;
		top + (c + (d - c) * sx - top) * sy
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn hash_matches_javascript_unsigned_integer_arithmetic() {
		for (x, y, seed, expected) in [
			(0, 0, 0, 0.9497471370268613),
			(1, 1, 0, 0.4991032029502094),
			(-3, 5, 4, 0.9648556485772133),
			(32768, 65535, 3, 0.5685804821550846),
		] {
			assert_eq!(hash(x, y, seed), expected);
		}
	}

	// Frozen JavaScript reference fixtures: Float32 samples followed by the exact
	// preview quantization, folded as FNV-1a over all 4096 output alpha bytes.
	fn fixture(x: i32, y: i32, wet: bool, amount: f64, cell: f64, expected_hash: u32, expected_nonzero: usize) {
		let cov: Vec<f32> = (0..COVERAGE_PIXELS).map(|i| (((i * 73 + 19) % 1009) as f64 / 1008.0) as f32).collect();
		let depth: Vec<f32> = (0..COVERAGE_PIXELS).map(|i| (((i * 41 + 3) % 503) as f64 / 502.0) as f32).collect();
		let mut out = vec![0; COVERAGE_PIXELS];
		let count = coverage_alpha(&cov, wet.then_some(depth.as_slice()), x, y, amount, cell, &mut out);
		let checksum = out.iter().fold(2166136261u32, |hash, &a| (hash ^ u32::from(a)).wrapping_mul(16777619));
		assert_eq!(checksum, expected_hash);
		assert_eq!(count, expected_nonzero);
	}

	#[test]
	fn coverage_and_dither_match_js_fixture() {
		fixture(0, 0, false, 0.0, 1.0, 3286705761, 4087);
	}

	#[test]
	fn wet_edges_match_js_fixture() {
		fixture(128, 256, true, 0.0, 1.0, 2507278751, 4080);
	}

	#[test]
	fn wet_edges_and_breakup_match_js_fixture() {
		fixture(192, 64, true, 0.63, 18.5, 2733541157, 3956);
	}

	#[test]
	fn breakup_at_large_coordinates_matches_js_fixture() {
		fixture(16320, 32640, false, 0.9, 37.5, 1775409304, 3636);
	}

	#[test]
	fn empty_and_full_coverage_remain_exact_and_output_is_overwritten() {
		let mut out = vec![99; COVERAGE_PIXELS];
		assert_eq!(coverage_alpha(&[0.0; COVERAGE_PIXELS], None, 0, 0, 0.8, 31.0, &mut out), 0);
		assert!(out.iter().all(|&a| a == 0));
		assert_eq!(coverage_alpha(&[1.0; COVERAGE_PIXELS], None, 0, 0, 0.8, 31.0, &mut out), COVERAGE_PIXELS);
		assert!(out.iter().all(|&a| a == 255));
	}
}
