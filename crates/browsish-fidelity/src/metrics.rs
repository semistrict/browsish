use std::fs::File;
use std::io::{BufWriter, Cursor};
use std::path::Path;

#[derive(Debug, Clone)]
pub struct RgbaImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

#[derive(Debug, Clone, Copy)]
pub struct DiffMetrics {
    pub width: u32,
    pub height: u32,
    pub ssim: f64,
    pub mae: f64,
    pub psnr_db: f64,
    pub diff12_pct: f64,
    pub diff32_pct: f64,
}

impl RgbaImage {
    pub fn decode_png(bytes: &[u8]) -> Result<Self, String> {
        let mut decoder = png::Decoder::new(Cursor::new(bytes));
        decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::ALPHA);
        let mut reader = decoder
            .read_info()
            .map_err(|e| format!("png header decode failed: {e}"))?;
        let size = reader
            .output_buffer_size()
            .ok_or("png is too large to decode")?;
        let mut buf = vec![0u8; size];
        let info = reader
            .next_frame(&mut buf)
            .map_err(|e| format!("png frame decode failed: {e}"))?;
        let raw = &buf[..info.buffer_size()];
        let width = info.width;
        let height = info.height;
        let pixel_count = (width as usize) * (height as usize);
        let rgba = match info.color_type {
            png::ColorType::Rgba => raw.to_vec(),
            png::ColorType::Rgb => {
                let mut out = Vec::with_capacity(pixel_count * 4);
                for px in raw.as_chunks::<3>().0 {
                    out.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
                out
            }
            png::ColorType::GrayscaleAlpha => {
                let mut out = Vec::with_capacity(pixel_count * 4);
                for px in raw.as_chunks::<2>().0 {
                    out.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
                }
                out
            }
            png::ColorType::Grayscale => {
                let mut out = Vec::with_capacity(pixel_count * 4);
                for &g in raw {
                    out.extend_from_slice(&[g, g, g, 255]);
                }
                out
            }
            other => return Err(format!("unsupported png color type: {other:?}")),
        };
        Ok(Self {
            width,
            height,
            rgba,
        })
    }
}

/// Computes perceptual and pixel-level fidelity metrics.
/// Fails if `reference` and `candidate` have unequal or zero dimensions so
/// broken/cropped captures can never falsely score high SSIM.
pub fn compare(reference: &RgbaImage, candidate: &RgbaImage) -> Result<DiffMetrics, String> {
    if reference.width != candidate.width || reference.height != candidate.height {
        return Err(format!(
            "image dimension mismatch: reference is {}x{}, candidate is {}x{}",
            reference.width, reference.height, candidate.width, candidate.height
        ));
    }
    if reference.width == 0 || reference.height == 0 {
        return Err(format!(
            "empty image dimensions: {}x{}",
            reference.width, reference.height
        ));
    }
    let w = reference.width as usize;
    let h = reference.height as usize;
    let total_px = w * h;

    let mut abs_err_sum: u64 = 0;
    let mut sq_err_sum: f64 = 0.0;
    let mut diff12: u64 = 0;
    let mut diff32: u64 = 0;

    let mut luma_ref = vec![0.0f64; w * h];
    let mut luma_cand = vec![0.0f64; w * h];

    for y in 0..h {
        let ref_row = y * (reference.width as usize) * 4;
        let cand_row = y * (candidate.width as usize) * 4;
        for x in 0..w {
            let ri = ref_row + x * 4;
            let ci = cand_row + x * 4;
            let rr = reference.rgba[ri];
            let rg = reference.rgba[ri + 1];
            let rb = reference.rgba[ri + 2];
            let cr = candidate.rgba[ci];
            let cg = candidate.rgba[ci + 1];
            let cb = candidate.rgba[ci + 2];

            let dr = rr.abs_diff(cr);
            let dg = rg.abs_diff(cg);
            let db = rb.abs_diff(cb);

            abs_err_sum += u64::from(dr) + u64::from(dg) + u64::from(db);
            sq_err_sum += f64::from(dr) * f64::from(dr)
                + f64::from(dg) * f64::from(dg)
                + f64::from(db) * f64::from(db);

            let max_d = dr.max(dg).max(db);
            if max_d > 12 {
                diff12 += 1;
            }
            if max_d > 32 {
                diff32 += 1;
            }

            let idx = y * w + x;
            luma_ref[idx] = 0.299 * f64::from(rr) + 0.587 * f64::from(rg) + 0.114 * f64::from(rb);
            luma_cand[idx] = 0.299 * f64::from(cr) + 0.587 * f64::from(cg) + 0.114 * f64::from(cb);
        }
    }

    let mae = (abs_err_sum as f64) / ((total_px * 3) as f64);
    let mse = sq_err_sum / ((total_px * 3) as f64);
    let psnr_db = if mse <= 1e-12 {
        99.99
    } else {
        10.0 * ((255.0 * 255.0) / mse).log10()
    };
    let ssim = compute_ssim(&luma_ref, &luma_cand, w, h);

    Ok(DiffMetrics {
        width: w as u32,
        height: h as u32,
        ssim,
        mae,
        psnr_db,
        diff12_pct: (diff12 as f64) * 100.0 / (total_px as f64),
        diff32_pct: (diff32 as f64) * 100.0 / (total_px as f64),
    })
}

/// 8x8 sliding-window luminance SSIM (step 4).
fn compute_ssim(a: &[f64], b: &[f64], w: usize, h: usize) -> f64 {
    const WIN: usize = 8;
    const STEP: usize = 4;
    const C1: f64 = (0.01 * 255.0) * (0.01 * 255.0);
    const C2: f64 = (0.03 * 255.0) * (0.03 * 255.0);
    const N: f64 = (WIN * WIN) as f64;

    if w < WIN || h < WIN {
        return 1.0;
    }

    let mut sum_ssim = 0.0;
    let mut windows = 0u64;

    let mut y = 0;
    while y + WIN <= h {
        let mut x = 0;
        while x + WIN <= w {
            let mut sum_a = 0.0;
            let mut sum_b = 0.0;
            let mut sum_aa = 0.0;
            let mut sum_bb = 0.0;
            let mut sum_ab = 0.0;

            for dy in 0..WIN {
                let row = (y + dy) * w + x;
                for dx in 0..WIN {
                    let va = a[row + dx];
                    let vb = b[row + dx];
                    sum_a += va;
                    sum_b += vb;
                    sum_aa += va * va;
                    sum_bb += vb * vb;
                    sum_ab += va * vb;
                }
            }

            let mu_a = sum_a / N;
            let mu_b = sum_b / N;
            let var_a = (sum_aa / N - mu_a * mu_a).max(0.0);
            let var_b = (sum_bb / N - mu_b * mu_b).max(0.0);
            let cov_ab = sum_ab / N - mu_a * mu_b;

            let num = (2.0 * mu_a * mu_b + C1) * (2.0 * cov_ab + C2);
            let den = (mu_a * mu_a + mu_b * mu_b + C1) * (var_a + var_b + C2);
            sum_ssim += num / den;
            windows += 1;
            x += STEP;
        }
        y += STEP;
    }

    if windows == 0 {
        1.0
    } else {
        sum_ssim / (windows as f64)
    }
}

/// Writes a 3-panel comparison PNG: `[Reference | Browsish | Amplified Error Heatmap]`.
pub fn write_triptych_png(
    path: &Path,
    reference: &RgbaImage,
    candidate: &RgbaImage,
) -> Result<(), String> {
    let w = reference.width.min(candidate.width) as usize;
    let h = reference.height.min(candidate.height) as usize;
    let divider = 2usize;
    let out_w = w * 3 + divider * 2;
    let mut rgb = vec![0u8; out_w * h * 3];

    for y in 0..h {
        let ref_row = y * (reference.width as usize) * 4;
        let cand_row = y * (candidate.width as usize) * 4;
        let out_row = y * out_w * 3;

        for x in 0..w {
            let ri = ref_row + x * 4;
            let ci = cand_row + x * 4;
            let (rr, rg, rb) = (reference.rgba[ri], reference.rgba[ri + 1], reference.rgba[ri + 2]);
            let (cr, cg, cb) = (candidate.rgba[ci], candidate.rgba[ci + 1], candidate.rgba[ci + 2]);

            // Panel 1: Reference
            let p1 = out_row + x * 3;
            rgb[p1] = rr;
            rgb[p1 + 1] = rg;
            rgb[p1 + 2] = rb;

            // Panel 2: Browsish
            let p2 = out_row + (w + divider + x) * 3;
            rgb[p2] = cr;
            rgb[p2 + 1] = cg;
            rgb[p2 + 2] = cb;

            // Panel 3: Amplified error heatmap over dimmed reference grayscale
            let p3 = out_row + (w * 2 + divider * 2 + x) * 3;
            let max_d = rr.abs_diff(cr).max(rg.abs_diff(cg)).max(rb.abs_diff(cb));
            let gray = ((u16::from(rr) * 30 + u16::from(rg) * 59 + u16::from(rb) * 11) / 300) as u8;
            if max_d <= 4 {
                rgb[p3] = gray;
                rgb[p3 + 1] = gray;
                rgb[p3 + 2] = gray;
            } else if max_d <= 24 {
                let t = ((u16::from(max_d) * 10).min(255)) as u8;
                rgb[p3] = t;
                rgb[p3 + 1] = (u16::from(t) * 3 / 4) as u8;
                rgb[p3 + 2] = gray;
            } else {
                let amp = (u16::from(max_d) * 4).min(255) as u8;
                rgb[p3] = 255;
                rgb[p3 + 1] = 255u8.saturating_sub(amp);
                rgb[p3 + 2] = amp / 2;
            }
        }

        // Crisp cyan dividers between panels
        for d in 0..divider {
            let d1 = out_row + (w + d) * 3;
            rgb[d1] = 56;
            rgb[d1 + 1] = 189;
            rgb[d1 + 2] = 248;
            let d2 = out_row + (w * 2 + divider + d) * 3;
            rgb[d2] = 56;
            rgb[d2 + 1] = 189;
            rgb[d2 + 2] = 248;
        }
    }

    let file = File::create(path).map_err(|e| format!("create {} failed: {e}", path.display()))?;
    let mut encoder = png::Encoder::new(BufWriter::new(file), out_w as u32, h as u32);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder
        .write_header()
        .map_err(|e| format!("png write header failed: {e}"))?;
    writer
        .write_image_data(&rgb)
        .map_err(|e| format!("png write data failed: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid_img(w: u32, h: u32, rgba_px: [u8; 4]) -> RgbaImage {
        let mut rgba = Vec::with_capacity((w * h * 4) as usize);
        for _ in 0..(w * h) {
            rgba.extend_from_slice(&rgba_px);
        }
        RgbaImage {
            width: w,
            height: h,
            rgba,
        }
    }

    #[test]
    fn identical_images_score_perfect_ssim() {
        let a = solid_img(64, 64, [40, 120, 220, 255]);
        let m = compare(&a, &a).unwrap();
        assert!((m.ssim - 1.0).abs() < 1e-6);
        assert_eq!(m.mae, 0.0);
        assert_eq!(m.diff12_pct, 0.0);
        assert_eq!(m.diff32_pct, 0.0);
    }

    #[test]
    fn different_images_detect_error() {
        let a = solid_img(64, 64, [240, 240, 240, 255]);
        let mut b = a.clone();
        // Paint half the image dark blue
        for y in 0..32 {
            for x in 0..64 {
                let i = ((y * 64 + x) * 4) as usize;
                b.rgba[i..i + 4].copy_from_slice(&[20, 40, 180, 255]);
            }
        }
        let m = compare(&a, &b).unwrap();
        assert!(m.ssim < 0.7, "expected low ssim, got {}", m.ssim);
        assert!((m.diff32_pct - 50.0).abs() < 0.01);
        assert!(m.mae > 60.0);
    }

    #[test]
    fn dimension_mismatch_returns_error() {
        let a = solid_img(64, 64, [240, 240, 240, 255]);
        let b = solid_img(32, 64, [240, 240, 240, 255]);
        assert!(compare(&a, &b).is_err());
    }
}
