//! Bounded region kernels. Inputs include their halo; callers crop the centre.
//!
//! Gaussian operates on premultiplied RGBA in f64 and rounds only the final
//! straight RGBA8 result. This is an explicit reference algorithm, not a claim
//! of byte parity with a browser's implementation of Canvas `filter: blur()`.

pub const MAX_RADIUS: f64 = 60.0;
pub const MAX_REGION_SIDE: usize = 256 + 2 * 181;

/// The finite Gaussian support, matching the legacy runner's halo extent.
pub fn gaussian_halo(radius: f64) -> Result<usize, &'static str> {
    if !radius.is_finite() || !(0.0..=MAX_RADIUS).contains(&radius) {
        return Err("Gaussian radius must be finite and between 0 and 60");
    }
    Ok(if radius == 0.0 { 0 } else { (3.0 * radius + 1.0).ceil() as usize })
}

/// Filter one bounded block, clamping at its edges. A caller filtering part
/// of a larger image must supply the halo, so those clamps do not affect the
/// cropped output. Transparent colour cannot bleed into an opaque neighbour.
pub fn gaussian_rgba(src: &[u8], width: usize, height: usize, radius: f64, dst: &mut [u8]) -> Result<(), &'static str> {
    let halo = gaussian_halo(radius)?;
    if width == 0 || height == 0 || width > MAX_REGION_SIDE || height > MAX_REGION_SIDE {
        return Err("Gaussian region exceeds the bounded block dimensions");
    }
    let length = width * height * 4;
    if src.len() != length || dst.len() != length {
        return Err("Gaussian RGBA length does not match dimensions");
    }
    if radius == 0.0 {
        dst.copy_from_slice(src);
        return Ok(());
    }
    let mut weights: Vec<f64> = (0..=2 * halo)
        .map(|i| {
            let distance = i as f64 - halo as f64;
            (-distance * distance / (2.0 * radius * radius)).exp()
        }).collect();
    let total: f64 = weights.iter().sum();
    for weight in &mut weights { *weight /= total; }
    // One block-shaped allocation, independent of document dimensions.
    let mut horizontal = vec![0.0f64; length];
    for y in 0..height {
        for x in 0..width {
            let out = (y * width + x) * 4;
            for (k, weight) in weights.iter().enumerate() {
                let sx = (x as isize + k as isize - halo as isize).clamp(0, width as isize - 1) as usize;
                let i = (y * width + sx) * 4;
                let alpha = src[i + 3] as f64;
                for c in 0..3 { horizontal[out + c] += src[i + c] as f64 * alpha / 255.0 * weight; }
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
                for c in 0..4 { pixel[c] += horizontal[i + c] * weight; }
            }
            let alpha = pixel[3].round().clamp(0.0, 255.0) as u8;
            dst[out + 3] = alpha;
            for c in 0..3 {
                dst[out + c] = if alpha == 0 { 0 } else { (pixel[c] * 255.0 / pixel[3]).round().clamp(0.0, 255.0) as u8 };
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_retains_all_bytes() {
        let src = [87, 61, 99, 0, 2, 3, 4, 255];
        let mut dst = [0; 8];
        gaussian_rgba(&src, 2, 1, 0.0, &mut dst).unwrap();
        assert_eq!(src, dst);
    }

    #[test]
    fn constant_colour_and_alpha_survive_edges() {
        let src = [19, 81, 207, 143].repeat(7 * 9);
        let mut dst = vec![0; src.len()];
        gaussian_rgba(&src, 7, 9, 2.5, &mut dst).unwrap();
        assert_eq!(src, dst);
    }

    #[test]
    fn transparent_red_does_not_bleed_into_blue() {
        let src = [255, 0, 0, 0, 0, 0, 255, 255, 255, 0, 0, 0];
        let mut dst = [0; 12];
        gaussian_rgba(&src, 3, 1, 1.0, &mut dst).unwrap();
        for pixel in dst.chunks_exact(4) {
            assert_eq!(&pixel[..3], &[0, 0, 255]);
            assert!(pixel[3] > 0 && pixel[3] < 255);
        }
    }

    #[test]
    fn rejects_unbounded_and_malformed_inputs() {
        assert!(gaussian_halo(f64::NAN).is_err());
        assert!(gaussian_halo(-1.0).is_err());
        assert!(gaussian_halo(60.5).is_err());
        assert!(gaussian_rgba(&[], 0, 1, 1.0, &mut []).is_err());
        assert!(gaussian_rgba(&[], MAX_REGION_SIDE + 1, 1, 1.0, &mut []).is_err());
        assert!(gaussian_rgba(&[0; 4], 2, 1, 1.0, &mut [0; 4]).is_err());
    }

    #[test]
    fn halo_crop_matches_whole_image_across_partition() {
        let (w, h) = (31, 23);
        let src: Vec<u8> = (0..w * h * 4).map(|i| ((i * 73 + i / 13) % 256) as u8).collect();
        let mut whole = vec![0; src.len()];
        let radius = 1.5;
        let halo = gaussian_halo(radius).unwrap();
        gaussian_rgba(&src, w, h, radius, &mut whole).unwrap();
        for (x0, y0, bw, bh) in [(0, 0, 13, 11), (13, 11, 18, 12)] {
            let (pw, ph) = (bw + 2 * halo, bh + 2 * halo);
            let mut padded = vec![0; pw * ph * 4];
            for y in 0..ph { for x in 0..pw {
                let sx = (x0 as isize + x as isize - halo as isize).clamp(0, w as isize - 1) as usize;
                let sy = (y0 as isize + y as isize - halo as isize).clamp(0, h as isize - 1) as usize;
                padded[(y * pw + x) * 4..(y * pw + x + 1) * 4].copy_from_slice(&src[(sy * w + sx) * 4..(sy * w + sx + 1) * 4]);
            }}
            let mut filtered = vec![0; padded.len()];
            gaussian_rgba(&padded, pw, ph, radius, &mut filtered).unwrap();
            for y in 0..bh { for x in 0..bw {
                assert_eq!(&whole[((y0 + y) * w + x0 + x) * 4..((y0 + y) * w + x0 + x + 1) * 4],
                    &filtered[((y + halo) * pw + x + halo) * 4..((y + halo) * pw + x + halo + 1) * 4]);
            }}
        }
    }
}
