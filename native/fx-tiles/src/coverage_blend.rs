//! Quantize sparse brush coverage and blend it immediately into one store tile.
//!
//! Each disjoint 64-square coverage tile uses the same stack scratch. No
//! layer-sized mask or intermediate row copies cross back through JavaScript.

use crate::blend::blend_mask;
use crate::coverage::{coverage_alpha, COVERAGE_PIXELS, COVERAGE_SIDE};

pub struct CoverageTile<'a> {
    /// Absolute layer pixel origin, not a coverage tile index.
    pub x: i32,
    pub y: i32,
    pub cov: &'a [f32],
    pub depth: Option<&'a [f32]>,
}

/// Blend disjoint 64-square coverage tiles into a padded 256-square RGBA tile.
///
/// `tile_x/y` and coverage origins are absolute layer pixels. `clip` is in
/// destination tile coordinates, as with `blend_mask`. Color and coverage
/// remain untouched; only `dst` changes. The caller groups each coverage tile
/// with its owning store tile so it is quantized once per stroke.
#[allow(clippy::too_many_arguments)]
pub fn blend_coverage(
    dst: &mut [u8],
    tile_x: i32,
    tile_y: i32,
    coverage: &[CoverageTile<'_>],
    color: [u8; 4],
    alpha: u8,
    mode: u8,
    clip: Option<[i64; 4]>,
    amount: f64,
    cell: f64,
) -> u64 {
    assert!(dst.len() >= 256 * 256 * 4);
    if alpha == 0 {
        return 0;
    }
    let mut mask = [0u8; COVERAGE_PIXELS];
    let mut touched = 0;
    for tile in coverage {
        assert_eq!(tile.cov.len(), COVERAGE_PIXELS);
        let ox = i64::from(tile.x) - i64::from(tile_x);
        let oy = i64::from(tile.y) - i64::from(tile_y);
        if ox >= 256
            || oy >= 256
            || ox + COVERAGE_SIDE as i64 <= 0
            || oy + COVERAGE_SIDE as i64 <= 0
        {
            continue;
        }
        coverage_alpha(
            tile.cov, tile.depth, tile.x, tile.y, amount, cell, &mut mask,
        );
        touched += blend_mask(
            dst,
            256,
            256,
            &mask,
            COVERAGE_SIDE,
            COVERAGE_SIDE,
            ox,
            oy,
            color,
            alpha,
            mode,
            clip,
        );
    }
    touched
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::blend::{MODE_ERASE, MODE_SOURCE_OVER};

    fn photo() -> Vec<u8> {
        (0..256 * 256)
            .flat_map(|i| {
                [
                    ((i * 29 + 13) % 256) as u8,
                    ((i * 73 + 7) % 256) as u8,
                    ((i * 43 + 19) % 256) as u8,
                    ((i * 13) % 256) as u8,
                ]
            })
            .collect()
    }

    /// The previous path: compose quantized coverage into a full tile-sized
    /// mask first, then make one blend call. All reference work is test-only.
    fn reference(
        dst: &mut [u8],
        x: i32,
        y: i32,
        tiles: &[CoverageTile<'_>],
        color: [u8; 4],
        alpha: u8,
        mode: u8,
        clip: Option<[i64; 4]>,
        amount: f64,
        cell: f64,
    ) -> u64 {
        let mut full = vec![0u8; 256 * 256];
        for tile in tiles {
            let mut mask = [0u8; COVERAGE_PIXELS];
            coverage_alpha(
                tile.cov, tile.depth, tile.x, tile.y, amount, cell, &mut mask,
            );
            for my in 0..COVERAGE_SIDE {
                for mx in 0..COVERAGE_SIDE {
                    let px = i64::from(tile.x) - i64::from(x) + mx as i64;
                    let py = i64::from(tile.y) - i64::from(y) + my as i64;
                    if (0..256).contains(&px) && (0..256).contains(&py) {
                        full[py as usize * 256 + px as usize] = mask[my * COVERAGE_SIDE + mx];
                    }
                }
            }
        }
        blend_mask(
            dst, 256, 256, &full, 256, 256, 0, 0, color, alpha, mode, clip,
        )
    }

    fn compare(wet: bool, amount: f64, alpha: u8, mode: u8, clip: Option<[i64; 4]>) {
        let cov: Vec<Vec<f32>> = (0..16)
            .map(|t| {
                (0..COVERAGE_PIXELS)
                    .map(|i| (((i * 73 + 19 + t * 37) % 1009) as f64 / 1008.0) as f32)
                    .collect()
            })
            .collect();
        let depth: Vec<Vec<f32>> = (0..16)
            .map(|t| {
                (0..COVERAGE_PIXELS)
                    .map(|i| (((i * 41 + 3 + t * 17) % 503) as f64 / 502.0) as f32)
                    .collect()
            })
            .collect();
        let originals = cov.clone();
        let tiles: Vec<CoverageTile<'_>> = (0..16)
            .map(|t| CoverageTile {
                x: 768 + (t % 4) as i32 * 64,
                y: 512 + (t / 4) as i32 * 64,
                cov: &cov[t],
                depth: wet.then_some(depth[t].as_slice()),
            })
            .collect();
        let mut actual = photo();
        let mut expected = actual.clone();
        let color = [23, 171, 67, 255];
        let touched = blend_coverage(
            &mut actual,
            768,
            512,
            &tiles,
            color,
            alpha,
            mode,
            clip,
            amount,
            18.5,
        );
        let expected_touched = reference(
            &mut expected,
            768,
            512,
            &tiles,
            color,
            alpha,
            mode,
            clip,
            amount,
            18.5,
        );
        assert_eq!(actual, expected);
        assert_eq!(touched, expected_touched);
        assert_eq!(cov, originals);
        assert!(alpha == 0 || touched > 0);
    }

    #[test]
    fn sixteen_coverage_tiles_match_full_mask_source_over() {
        compare(false, 0.0, 255, MODE_SOURCE_OVER, None);
    }

    #[test]
    fn wet_breakup_and_fractional_alpha_match_full_mask() {
        compare(true, 0.63, 127, MODE_SOURCE_OVER, None);
    }

    #[test]
    fn clipped_wet_erase_matches_full_mask() {
        compare(true, 0.7, 193, MODE_ERASE, Some([23, 41, 217, 243]));
    }

    #[test]
    fn zero_alpha_and_empty_coverage_leave_destination_unchanged() {
        compare(false, 0.0, 0, MODE_SOURCE_OVER, None);
        let mut dst = photo();
        let original = dst.clone();
        assert_eq!(
            blend_coverage(
                &mut dst,
                0,
                0,
                &[],
                [255; 4],
                255,
                MODE_SOURCE_OVER,
                None,
                0.0,
                1.0
            ),
            0
        );
        assert_eq!(dst, original);
    }

    #[test]
    fn overhanging_coverage_and_partial_edge_clip_match_full_mask() {
        let cov = vec![0.37f32; COVERAGE_PIXELS];
        let depth = vec![0.41f32; COVERAGE_PIXELS];
        let tiles = [
            CoverageTile {
                x: -32,
                y: -19,
                cov: &cov,
                depth: Some(&depth),
            },
            CoverageTile {
                x: 201,
                y: 211,
                cov: &cov,
                depth: Some(&depth),
            },
            CoverageTile {
                x: 400,
                y: 400,
                cov: &cov,
                depth: Some(&depth),
            },
        ];
        for mode in [MODE_SOURCE_OVER, MODE_ERASE] {
            let mut actual = photo();
            let mut expected = actual.clone();
            let clip = Some([0, 0, 239, 227]);
            let touched = blend_coverage(
                &mut actual,
                0,
                0,
                &tiles,
                [123, 45, 67, 255],
                173,
                mode,
                clip,
                0.4,
                13.7,
            );
            let expected_touched = reference(
                &mut expected,
                0,
                0,
                &tiles,
                [123, 45, 67, 255],
                173,
                mode,
                clip,
                0.4,
                13.7,
            );
            assert_eq!(actual, expected);
            assert_eq!(touched, expected_touched);
        }
    }
}
