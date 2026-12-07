use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

use crate::metrics::{DiffMetrics, RgbaImage, compare};

/// Axis-aligned bounding box in pixel coordinates `[x0, y0, x1, y1)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelBBox {
    pub x0: u32,
    pub y0: u32,
    pub x1: u32,
    pub y1: u32,
}

/// Spatial tile-localized error analysis: catches small high-contrast artifacts
/// (like a single misaligned table, ghost shadow, or clip-rect tear) that get
/// diluted in full-frame SSIM.
#[derive(Debug, Clone, Copy)]
pub struct TileErrorSummary {
    pub tile_size: u32,
    pub max_tile_mae: f64,
    pub max_tile_diff32_pct: f64,
    pub bad_tile_count: u32,
    pub worst_bbox: Option<PixelBBox>,
}

/// Motion-compensated temporal artifact metrics between frame `k-1` and frame `k`.
#[derive(Debug, Clone, Copy, Default)]
pub struct TemporalMetrics {
    /// Expected scroll delta `(dx, dy)` between `k-1` and `k` in pixels.
    pub expected_dx: i32,
    pub expected_dy: i32,
    /// Visual vertical displacement estimated by 1D row-profile cross-correlation on candidate.
    pub measured_cand_dy: Option<i32>,
    /// Visual vertical displacement estimated by 1D row-profile cross-correlation on reference.
    pub measured_ref_dy: Option<i32>,
    /// Percentage of interior overlapping pixels whose motion-compensated change in
    /// candidate exceeds the reference's motion-compensated change by > 16 RGB levels.
    /// Catches frozen/lagging layers, teleports, mirrors, ghosts, and clip tears.
    pub excess_temporal_pct: f64,
    /// Mean excess temporal error across the overlapping interior.
    pub excess_temporal_mae: f64,
    /// Peak per-tile excess temporal artifact percentage (32x32 tiles).
    pub max_tile_temporal_pct: f64,
    /// True if candidate visual displacement reversed direction or stalled/jumped by >= 8px
    /// compared to reference displacement.
    pub stutter: bool,
}

/// Complete per-frame analysis combining spatial fidelity, tile localization,
/// motion-compensated temporal analysis, and optional stale-scroll ghost attribution.
#[derive(Debug, Clone)]
pub struct FrameAnalysis {
    pub index: usize,
    pub t_ms: f64,
    pub pred_x: f32,
    pub pred_y: f32,
    pub srv_x: f32,
    pub srv_y: f32,
    pub frame_seq: u64,
    pub layer_count: usize,
    pub spatial: DiffMetrics,
    pub tiles: TileErrorSummary,
    pub temporal: TemporalMetrics,
    /// Fraction (%) of spatial error pixels (`>24`) that closely match `R(srv_scroll)` (`<=14`),
    /// proving that the error is caused by a layer or clip lagging at the server's stale offset.
    pub stale_scroll_ghost_pct: f64,
    pub is_artifact: bool,
}

/// Summary over an entire recorded video comparison run.
#[derive(Debug, Clone)]
pub struct VideoSummary {
    pub frame_count: usize,
    pub mean_ssim: f64,
    pub min_ssim: f64,
    pub p05_ssim: f64,
    pub mean_mae: f64,
    pub max_mae: f64,
    pub max_diff32_pct: f64,
    pub max_tile_mae: f64,
    pub max_tile_diff32_pct: f64,
    pub max_temporal_pct: f64,
    pub max_tile_temporal_pct: f64,
    pub max_stale_ghost_pct: f64,
    pub artifact_frames: usize,
    pub stutter_frames: usize,
    pub worst_frame_index: usize,
    pub worst_temporal_frame_index: usize,
}

impl RgbaImage {
    pub fn write_png(&self, path: &Path) -> Result<(), String> {
        let file =
            File::create(path).map_err(|e| format!("create {} failed: {e}", path.display()))?;
        let mut encoder = png::Encoder::new(BufWriter::new(file), self.width, self.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("png write header failed: {e}"))?;
        writer
            .write_image_data(&self.rgba)
            .map_err(|e| format!("png write data failed: {e}"))?;
        Ok(())
    }
}

/// Computes per-tile spatial error metrics and localizes the bounding box of bad tiles.
/// Excludes the rightmost 16px native OS scrollbar gutter on viewports wider than 160px so
/// scrollbar thumb fade/position differences between live scroll and resting screenshots
/// don't create false-positive tile artifacts.
pub fn analyze_tiles(reference: &RgbaImage, candidate: &RgbaImage, tile_size: u32) -> TileErrorSummary {
    let raw_w = reference.width.min(candidate.width) as usize;
    let w = if raw_w > 160 { raw_w - 16 } else { raw_w };
    let h = reference.height.min(candidate.height) as usize;
    let ts = (tile_size as usize).max(8);
    let cols = w.div_ceil(ts);
    let rows = h.div_ceil(ts);

    let mut max_tile_mae = 0.0f64;
    let mut max_tile_diff32_pct = 0.0f64;
    let mut bad_tile_count = 0u32;
    let mut bad_x0 = u32::MAX;
    let mut bad_y0 = u32::MAX;
    let mut bad_x1 = 0u32;
    let mut bad_y1 = 0u32;

    let mut worst_tile_box: Option<PixelBBox> = None;

    for tr in 0..rows {
        let y0 = tr * ts;
        let y1 = (y0 + ts).min(h);
        for tc in 0..cols {
            let x0 = tc * ts;
            let x1 = (x0 + ts).min(w);
            let px_count = (x1 - x0) * (y1 - y0);
            if px_count == 0 {
                continue;
            }
            let mut abs_sum = 0u64;
            let mut diff32 = 0u64;
            for y in y0..y1 {
                let r_row = y * (reference.width as usize) * 4;
                let c_row = y * (candidate.width as usize) * 4;
                for x in x0..x1 {
                    let ri = r_row + x * 4;
                    let ci = c_row + x * 4;
                    let dr = reference.rgba[ri].abs_diff(candidate.rgba[ci]);
                    let dg = reference.rgba[ri + 1].abs_diff(candidate.rgba[ci + 1]);
                    let db = reference.rgba[ri + 2].abs_diff(candidate.rgba[ci + 2]);
                    abs_sum += u64::from(dr) + u64::from(dg) + u64::from(db);
                    if dr.max(dg).max(db) > 32 {
                        diff32 += 1;
                    }
                }
            }
            let mae = (abs_sum as f64) / ((px_count * 3) as f64);
            let d32_pct = (diff32 as f64) * 100.0 / (px_count as f64);
            if mae > max_tile_mae {
                max_tile_mae = mae;
            }
            if d32_pct > max_tile_diff32_pct {
                max_tile_diff32_pct = d32_pct;
                worst_tile_box = Some(PixelBBox {
                    x0: x0 as u32,
                    y0: y0 as u32,
                    x1: x1 as u32,
                    y1: y1 as u32,
                });
            }
            if d32_pct >= 5.0 || mae >= 10.0 {
                bad_tile_count += 1;
                bad_x0 = bad_x0.min(x0 as u32);
                bad_y0 = bad_y0.min(y0 as u32);
                bad_x1 = bad_x1.max(x1 as u32);
                bad_y1 = bad_y1.max(y1 as u32);
            }
        }
    }

    let worst_bbox = if bad_tile_count > 0 {
        Some(PixelBBox {
            x0: bad_x0,
            y0: bad_y0,
            x1: bad_x1,
            y1: bad_y1,
        })
    } else if max_tile_diff32_pct > 1.0 {
        worst_tile_box
    } else {
        None
    };

    TileErrorSummary {
        tile_size,
        max_tile_mae,
        max_tile_diff32_pct,
        bad_tile_count,
        worst_bbox,
    }
}

/// Estimates vertical pixel scroll displacement `dy` (positive = scrolled down, content moved up)
/// between `prev` and `curr` by minimizing L1 distance on mean-luma row profiles over the central
/// horizontal band. Fast (`O(H * search_range)`) and resilient to fixed headers/footers.
pub fn estimate_vertical_shift(prev: &RgbaImage, curr: &RgbaImage, expected_dy: i32) -> Option<i32> {
    let w = prev.width.min(curr.width) as usize;
    let h = prev.height.min(curr.height) as usize;
    if w < 32 || h < 120 {
        return None;
    }

    // Use central 70% vertically (skip top sticky headers / bottom bars) and central 80% horizontally.
    let x0 = w / 10;
    let x1 = w - x0;
    let cols_sampled = ((x1 - x0) / 4).max(1);

    let row_profile = |img: &RgbaImage| -> Vec<f32> {
        let mut prof = vec![0.0f32; h];
        let stride = img.width as usize * 4;
        for y in 0..h {
            let row = y * stride;
            let mut sum = 0.0f32;
            let mut x = x0;
            while x < x1 {
                let i = row + x * 4;
                sum += 0.299 * f32::from(img.rgba[i])
                    + 0.587 * f32::from(img.rgba[i + 1])
                    + 0.114 * f32::from(img.rgba[i + 2]);
                x += 4;
            }
            prof[y] = sum / (cols_sampled as f32);
        }
        prof
    };

    let p_prev = row_profile(prev);
    let p_curr = row_profile(curr);

    // Check that there is enough vertical contrast in the middle band to estimate motion reliably.
    let band_y0 = h / 5;
    let band_y1 = (h * 4) / 5;
    let mean: f32 = p_curr[band_y0..band_y1].iter().sum::<f32>() / ((band_y1 - band_y0) as f32);
    let var: f32 = p_curr[band_y0..band_y1]
        .iter()
        .map(|v| (v - mean) * (v - mean))
        .sum::<f32>()
        / ((band_y1 - band_y0) as f32);
    if var < 4.0 {
        return None;
    }

    let radius = (expected_dy.abs() + 48).clamp(48, 220);
    let min_dy = (expected_dy - radius).max(-(h as i32 / 3));
    let max_dy = (expected_dy + radius).min(h as i32 / 3);

    let mut best_dy = expected_dy;
    let mut best_err = f64::INFINITY;
    for dy in min_dy..=max_dy {
        // When scrolling down by +dy, content that was at prev[y + dy] moves to curr[y].
        let mut err = 0.0f64;
        let mut count = 0usize;
        for y in band_y0..band_y1 {
            let py = y as i32 + dy;
            if py >= 0 && (py as usize) < h {
                err += f64::from((p_curr[y] - p_prev[py as usize]).abs());
                count += 1;
            }
        }
        if count >= 40 {
            let avg = err / (count as f64);
            if avg < best_err - 1e-6 || ((avg - best_err).abs() <= 1e-6 && (dy - expected_dy).abs() < (best_dy - expected_dy).abs()) {
                best_err = avg;
                best_dy = dy;
            }
        }
    }
    Some(best_dy)
}

/// Computes motion-compensated temporal artifact metrics between `(prev_ref, prev_cand)` and
/// `(curr_ref, curr_cand)` for an expected scroll step `(expected_dx, expected_dy)`.
///
/// Any pixel where the candidate's motion-compensated residual exceeds the reference's
/// motion-compensated residual by > 16 RGB levels is flagged as a temporal artifact.
/// Legitimate sticky/fixed headers change identically in both reference and candidate, so they
/// cancel out cleanly!
pub fn analyze_temporal(
    prev_ref: &RgbaImage,
    curr_ref: &RgbaImage,
    prev_cand: &RgbaImage,
    curr_cand: &RgbaImage,
    expected_dx: i32,
    expected_dy: i32,
) -> TemporalMetrics {
    let raw_w = curr_ref.width.min(curr_cand.width) as i32;
    let w = if raw_w > 160 { raw_w - 16 } else { raw_w };
    let h = curr_ref.height.min(curr_cand.height) as i32;
    let prev_raw_w = prev_ref.width.min(prev_cand.width) as i32;
    let prev_w = if prev_raw_w > 160 { prev_raw_w - 16 } else { prev_raw_w };
    let prev_h = prev_ref.height.min(prev_cand.height) as i32;

    // Overlapping interior where both (x, y) in curr and (x + dx, y + dy) in prev are in bounds.
    // Compute in signed i32 first so displacements larger than the viewport yield an empty range
    // instead of wrapping a negative endpoint to usize::MAX.
    let x0_i = 0i32.max(-expected_dx);
    let x1_i = w.min(prev_w.saturating_sub(expected_dx));
    let y0_i = 0i32.max(-expected_dy);
    let y1_i = h.min(prev_h.saturating_sub(expected_dy));

    let mut excess_px = 0u64;
    let mut excess_sum = 0u64;
    let mut total_px = 0u64;

    let ts = 32usize;
    let tile_cols = (w.max(0) as usize).div_ceil(ts);
    let tile_rows = (h.max(0) as usize).div_ceil(ts);
    let mut tile_bad = vec![0u32; tile_cols * tile_rows];
    let mut tile_tot = vec![0u32; tile_cols * tile_rows];

    if x1_i > x0_i && y1_i > y0_i {
        let x0 = x0_i as usize;
        let x1 = x1_i as usize;
        let y0 = y0_i as usize;
        let y1 = y1_i as usize;
        let r_stride = curr_ref.width as usize * 4;
        let pr_stride = prev_ref.width as usize * 4;
        let c_stride = curr_cand.width as usize * 4;
        let pc_stride = prev_cand.width as usize * 4;
        for y in y0..y1 {
            let py = (y as i32 + expected_dy) as usize;
            let tr = y / ts;
            for x in x0..x1 {
                let px = (x as i32 + expected_dx) as usize;
                let ri = y * r_stride + x * 4;
                let pri = py * pr_stride + px * 4;
                let ci = y * c_stride + x * 4;
                let pci = py * pc_stride + px * 4;

                let ref_d = curr_ref.rgba[ri]
                    .abs_diff(prev_ref.rgba[pri])
                    .max(curr_ref.rgba[ri + 1].abs_diff(prev_ref.rgba[pri + 1]))
                    .max(curr_ref.rgba[ri + 2].abs_diff(prev_ref.rgba[pri + 2]));

                let cand_d = curr_cand.rgba[ci]
                    .abs_diff(prev_cand.rgba[pci])
                    .max(curr_cand.rgba[ci + 1].abs_diff(prev_cand.rgba[pci + 1]))
                    .max(curr_cand.rgba[ci + 2].abs_diff(prev_cand.rgba[pci + 2]));

                let excess = cand_d.saturating_sub(ref_d);
                excess_sum += u64::from(excess);
                total_px += 1;

                let tidx = tr * tile_cols + (x / ts);
                tile_tot[tidx] += 1;
                if excess > 16 {
                    excess_px += 1;
                    tile_bad[tidx] += 1;
                }
            }
        }
    }

    let mut max_tile_temporal_pct = 0.0f64;
    for i in 0..tile_bad.len() {
        if tile_tot[i] >= 128 {
            let pct = (tile_bad[i] as f64) * 100.0 / (tile_tot[i] as f64);
            if pct > max_tile_temporal_pct {
                max_tile_temporal_pct = pct;
            }
        }
    }

    let measured_cand_dy = estimate_vertical_shift(prev_cand, curr_cand, expected_dy);
    let measured_ref_dy = estimate_vertical_shift(prev_ref, curr_ref, expected_dy);
    let stutter = match (measured_cand_dy, measured_ref_dy) {
        (Some(cdy), Some(rdy)) => {
            let diff = (cdy - rdy).abs();
            let reversed = expected_dy.abs() >= 4 && cdy.signum() != 0 && cdy.signum() != expected_dy.signum();
            diff >= 8 || reversed
        }
        _ => false,
    };

    TemporalMetrics {
        expected_dx,
        expected_dy,
        measured_cand_dy,
        measured_ref_dy,
        excess_temporal_pct: if total_px > 0 {
            (excess_px as f64) * 100.0 / (total_px as f64)
        } else {
            0.0
        },
        excess_temporal_mae: if total_px > 0 {
            (excess_sum as f64) / (total_px as f64)
        } else {
            0.0
        },
        max_tile_temporal_pct,
        stutter,
    }
}

/// Checks what percentage of spatial-error pixels (`|cand - ref_pred| > 24`) closely match
/// the server's stale scroll reference (`|cand - ref_srv| <= 14`).
pub fn compute_stale_scroll_ghost_pct(
    ref_pred: &RgbaImage,
    ref_srv: &RgbaImage,
    cand: &RgbaImage,
) -> f64 {
    let w = ref_pred.width.min(ref_srv.width).min(cand.width) as usize;
    let h = ref_pred.height.min(ref_srv.height).min(cand.height) as usize;
    if w == 0 || h == 0 {
        return 0.0;
    }
    let mut ghost_px = 0u64;
    let total_px = (w * h) as u64;
    for y in 0..h {
        let r_row = y * ref_pred.width as usize * 4;
        let s_row = y * ref_srv.width as usize * 4;
        let c_row = y * cand.width as usize * 4;
        for x in 0..w {
            let ri = r_row + x * 4;
            let si = s_row + x * 4;
            let ci = c_row + x * 4;
            let d_pred = ref_pred.rgba[ri]
                .abs_diff(cand.rgba[ci])
                .max(ref_pred.rgba[ri + 1].abs_diff(cand.rgba[ci + 1]))
                .max(ref_pred.rgba[ri + 2].abs_diff(cand.rgba[ci + 2]));
            if d_pred > 24 {
                let d_srv = ref_srv.rgba[si]
                    .abs_diff(cand.rgba[ci])
                    .max(ref_srv.rgba[si + 1].abs_diff(cand.rgba[ci + 1]))
                    .max(ref_srv.rgba[si + 2].abs_diff(cand.rgba[ci + 2]));
                let d_ref_changed = ref_pred.rgba[ri]
                    .abs_diff(ref_srv.rgba[si])
                    .max(ref_pred.rgba[ri + 1].abs_diff(ref_srv.rgba[si + 1]))
                    .max(ref_pred.rgba[ri + 2].abs_diff(ref_srv.rgba[si + 2]));
                if d_srv <= 14 && d_ref_changed > 24 {
                    ghost_px += 1;
                }
            }
        }
    }
    (ghost_px as f64) * 100.0 / (total_px as f64)
}

pub fn analyze_frame(
    index: usize,
    t_ms: f64,
    pred_x: f32,
    pred_y: f32,
    srv_x: f32,
    srv_y: f32,
    frame_seq: u64,
    layer_count: usize,
    reference: &RgbaImage,
    candidate: &RgbaImage,
    prev: Option<(&RgbaImage, &RgbaImage, f32, f32)>,
    stale_srv_ref: Option<&RgbaImage>,
) -> Result<FrameAnalysis, String> {
    let spatial = compare(reference, candidate)?;
    let tiles = analyze_tiles(reference, candidate, 32);
    let temporal = match prev {
        Some((prev_ref, prev_cand, prev_x, prev_y)) => {
            let dx = (pred_x - prev_x).round() as i32;
            let dy = (pred_y - prev_y).round() as i32;
            analyze_temporal(prev_ref, reference, prev_cand, candidate, dx, dy)
        }
        None => TemporalMetrics::default(),
    };
    let stale_scroll_ghost_pct = match stale_srv_ref {
        Some(srv_img) if (pred_x - srv_x).abs() > 1.0 || (pred_y - srv_y).abs() > 1.0 => {
            compute_stale_scroll_ghost_pct(reference, srv_img, candidate)
        }
        _ => 0.0,
    };

    let is_artifact = spatial.ssim < 0.965
        || spatial.diff32_pct > 2.5
        || tiles.max_tile_diff32_pct >= 18.0
        || temporal.excess_temporal_pct >= 1.5
        || temporal.max_tile_temporal_pct >= 25.0
        || temporal.stutter
        || stale_scroll_ghost_pct >= 0.5;

    Ok(FrameAnalysis {
        index,
        t_ms,
        pred_x,
        pred_y,
        srv_x,
        srv_y,
        frame_seq,
        layer_count,
        spatial,
        tiles,
        temporal,
        stale_scroll_ghost_pct,
        is_artifact,
    })
}

pub fn summarize_video(frames: &[FrameAnalysis]) -> VideoSummary {
    if frames.is_empty() {
        return VideoSummary {
            frame_count: 0,
            mean_ssim: 1.0,
            min_ssim: 1.0,
            p05_ssim: 1.0,
            mean_mae: 0.0,
            max_mae: 0.0,
            max_diff32_pct: 0.0,
            max_tile_mae: 0.0,
            max_tile_diff32_pct: 0.0,
            max_temporal_pct: 0.0,
            max_tile_temporal_pct: 0.0,
            max_stale_ghost_pct: 0.0,
            artifact_frames: 0,
            stutter_frames: 0,
            worst_frame_index: 0,
            worst_temporal_frame_index: 0,
        };
    }

    let mut ssims: Vec<f64> = frames.iter().map(|f| f.spatial.ssim).collect();
    ssims.sort_by(|a, b| a.total_cmp(b));
    let p05_idx = ((ssims.len() as f64) * 0.05).floor() as usize;

    let mean_ssim = ssims.iter().sum::<f64>() / (frames.len() as f64);
    let min_ssim = ssims[0];
    let p05_ssim = ssims[p05_idx.min(ssims.len() - 1)];
    let mean_mae = frames.iter().map(|f| f.spatial.mae).sum::<f64>() / (frames.len() as f64);

    let mut max_mae = 0.0f64;
    let mut max_diff32_pct = 0.0f64;
    let mut max_tile_mae = 0.0f64;
    let mut max_tile_diff32_pct = 0.0f64;
    let mut max_temporal_pct = 0.0f64;
    let mut max_tile_temporal_pct = 0.0f64;
    let mut max_stale_ghost_pct = 0.0f64;
    let mut artifact_frames = 0usize;
    let mut stutter_frames = 0usize;
    let mut worst_frame_index = frames[0].index;
    let mut worst_score = f64::INFINITY;
    let mut worst_temporal_frame_index = frames[0].index;
    let mut worst_temp_val = -1.0f64;

    for f in frames {
        max_mae = max_mae.max(f.spatial.mae);
        max_diff32_pct = max_diff32_pct.max(f.spatial.diff32_pct);
        max_tile_mae = max_tile_mae.max(f.tiles.max_tile_mae);
        max_tile_diff32_pct = max_tile_diff32_pct.max(f.tiles.max_tile_diff32_pct);
        max_temporal_pct = max_temporal_pct.max(f.temporal.excess_temporal_pct);
        max_tile_temporal_pct = max_tile_temporal_pct.max(f.temporal.max_tile_temporal_pct);
        max_stale_ghost_pct = max_stale_ghost_pct.max(f.stale_scroll_ghost_pct);
        if f.is_artifact {
            artifact_frames += 1;
        }
        if f.temporal.stutter {
            stutter_frames += 1;
        }
        // Rank worst spatial frame by combined SSIM drop + localized tile error.
        let score = f.spatial.ssim - f.tiles.max_tile_diff32_pct * 0.002 - f.stale_scroll_ghost_pct * 0.01;
        if score < worst_score {
            worst_score = score;
            worst_frame_index = f.index;
        }
        let t_val = f.temporal.excess_temporal_pct + f.temporal.max_tile_temporal_pct * 0.1;
        if t_val > worst_temp_val {
            worst_temp_val = t_val;
            worst_temporal_frame_index = f.index;
        }
    }

    VideoSummary {
        frame_count: frames.len(),
        mean_ssim,
        min_ssim,
        p05_ssim,
        mean_mae,
        max_mae,
        max_diff32_pct,
        max_tile_mae,
        max_tile_diff32_pct,
        max_temporal_pct,
        max_tile_temporal_pct,
        max_stale_ghost_pct,
        artifact_frames,
        stutter_frames,
        worst_frame_index,
        worst_temporal_frame_index,
    }
}

pub fn frame_analysis_to_json(f: &FrameAnalysis) -> Value {
    json!({
        "index": f.index,
        "t_ms": (f.t_ms * 10.0).round() / 10.0,
        "pred_scroll": [f.pred_x, f.pred_y],
        "srv_scroll": [f.srv_x, f.srv_y],
        "scroll_lag_px": ((f.pred_y - f.srv_y).hypot(f.pred_x - f.srv_x) * 10.0).round() / 10.0,
        "frame_seq": f.frame_seq,
        "layer_count": f.layer_count,
        "ssim": (f.spatial.ssim * 10000.0).round() / 10000.0,
        "mae": (f.spatial.mae * 100.0).round() / 100.0,
        "psnr_db": (f.spatial.psnr_db * 100.0).round() / 100.0,
        "diff12_pct": (f.spatial.diff12_pct * 100.0).round() / 100.0,
        "diff32_pct": (f.spatial.diff32_pct * 100.0).round() / 100.0,
        "max_tile_mae": (f.tiles.max_tile_mae * 100.0).round() / 100.0,
        "max_tile_diff32_pct": (f.tiles.max_tile_diff32_pct * 100.0).round() / 100.0,
        "bad_tiles": f.tiles.bad_tile_count,
        "worst_bbox": f.tiles.worst_bbox.map(|b| [b.x0, b.y0, b.x1, b.y1]),
        "expected_dy": f.temporal.expected_dy,
        "measured_cand_dy": f.temporal.measured_cand_dy,
        "measured_ref_dy": f.temporal.measured_ref_dy,
        "excess_temporal_pct": (f.temporal.excess_temporal_pct * 100.0).round() / 100.0,
        "max_tile_temporal_pct": (f.temporal.max_tile_temporal_pct * 100.0).round() / 100.0,
        "stale_scroll_ghost_pct": (f.stale_scroll_ghost_pct * 100.0).round() / 100.0,
        "stutter": f.temporal.stutter,
        "is_artifact": f.is_artifact,
    })
}

pub fn summary_to_json(s: &VideoSummary) -> Value {
    json!({
        "frame_count": s.frame_count,
        "mean_ssim": (s.mean_ssim * 10000.0).round() / 10000.0,
        "min_ssim": (s.min_ssim * 10000.0).round() / 10000.0,
        "p05_ssim": (s.p05_ssim * 10000.0).round() / 10000.0,
        "mean_mae": (s.mean_mae * 100.0).round() / 100.0,
        "max_mae": (s.max_mae * 100.0).round() / 100.0,
        "max_diff32_pct": (s.max_diff32_pct * 100.0).round() / 100.0,
        "max_tile_mae": (s.max_tile_mae * 100.0).round() / 100.0,
        "max_tile_diff32_pct": (s.max_tile_diff32_pct * 100.0).round() / 100.0,
        "max_temporal_pct": (s.max_temporal_pct * 100.0).round() / 100.0,
        "max_tile_temporal_pct": (s.max_tile_temporal_pct * 100.0).round() / 100.0,
        "max_stale_ghost_pct": (s.max_stale_ghost_pct * 100.0).round() / 100.0,
        "artifact_frames": s.artifact_frames,
        "stutter_frames": s.stutter_frames,
        "worst_frame_index": s.worst_frame_index,
        "worst_temporal_frame_index": s.worst_temporal_frame_index,
    })
}

/// Renders a scaled 3-panel RGB frame `[Reference | Browsish | Amplified Diff + BBox]` with
/// a crisp HUD header bar. Output dimensions are always even for H.264/yuv420p compatibility.
pub fn render_triptych_frame_rgb(
    reference: &RgbaImage,
    candidate: &RgbaImage,
    analysis: &FrameAnalysis,
    panel_scale: usize,
) -> (u32, u32, Vec<u8>) {
    let scale = panel_scale.max(1);
    let src_w = reference.width.min(candidate.width) as usize;
    let src_h = reference.height.min(candidate.height) as usize;
    let pw = src_w / scale;
    let ph = src_h / scale;
    let divider = 2usize;
    let hud_h = 28usize;
    let out_w = ((pw * 3 + divider * 2) + 1) & !1;
    let out_h = ((ph + hud_h) + 1) & !1;
    let mut rgb = vec![0u8; out_w * out_h * 3];

    // Fill HUD bar background (dark red tint on flagged artifact frames, slate otherwise).
    let hud_bg = if analysis.is_artifact {
        [92u8, 22u8, 28u8]
    } else {
        [15u8, 23u8, 42u8]
    };
    for y in 0..hud_h {
        let row = y * out_w * 3;
        for x in 0..out_w {
            rgb[row + x * 3] = hud_bg[0];
            rgb[row + x * 3 + 1] = hud_bg[1];
            rgb[row + x * 3 + 2] = hud_bg[2];
        }
    }

    let lag_y = (analysis.pred_y - analysis.srv_y).round() as i32;
    let hud_text = format!(
        "F{:04}  T={:4.0}MS  PY={:<5.0} SY={:<5.0} LAG={:+4}  SSIM={:.4}  D32={:4.1}%  TILE={:4.1}%  TEMP={:4.1}%  GHOST={:4.1}%{}",
        analysis.index,
        analysis.t_ms,
        analysis.pred_y,
        analysis.srv_y,
        lag_y,
        analysis.spatial.ssim,
        analysis.spatial.diff32_pct,
        analysis.tiles.max_tile_diff32_pct,
        analysis.temporal.excess_temporal_pct,
        analysis.stale_scroll_ghost_pct,
        if analysis.is_artifact { "  [ARTIFACT]" } else { "" }
    );
    draw_bitmap_text(&mut rgb, out_w, out_h, 10, 7, 2, &hud_text, [248, 250, 252]);

    // Panel labels in HUD right side if room, or just panel content below HUD.
    for py in 0..ph {
        let sy = (py * scale).min(src_h - 1);
        let r_row = sy * (reference.width as usize) * 4;
        let c_row = sy * (candidate.width as usize) * 4;
        let out_row = (hud_h + py) * out_w * 3;

        for px in 0..pw {
            let sx = (px * scale).min(src_w - 1);
            let ri = r_row + sx * 4;
            let ci = c_row + sx * 4;
            let (rr, rg, rb) = (reference.rgba[ri], reference.rgba[ri + 1], reference.rgba[ri + 2]);
            let (cr, cg, cb) = (candidate.rgba[ci], candidate.rgba[ci + 1], candidate.rgba[ci + 2]);

            // Panel 1: Reference
            let p1 = out_row + px * 3;
            rgb[p1] = rr;
            rgb[p1 + 1] = rg;
            rgb[p1 + 2] = rb;

            // Panel 2: Browsish Candidate
            let p2 = out_row + (pw + divider + px) * 3;
            rgb[p2] = cr;
            rgb[p2 + 1] = cg;
            rgb[p2 + 2] = cb;

            // Panel 3: Amplified Error Heatmap over dimmed reference grayscale
            let p3 = out_row + (pw * 2 + divider * 2 + px) * 3;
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

        // Cyan dividers between panels.
        for d in 0..divider {
            let d1 = out_row + (pw + d) * 3;
            rgb[d1] = 56;
            rgb[d1 + 1] = 189;
            rgb[d1 + 2] = 248;
            let d2 = out_row + (pw * 2 + divider + d) * 3;
            rgb[d2] = 56;
            rgb[d2 + 1] = 189;
            rgb[d2 + 2] = 248;
        }
    }

    // Draw bright green/red bounding box around the worst artifact region on Panel 3 & Panel 2.
    if analysis.tiles.max_tile_diff32_pct >= 8.0
        && let Some(bbox) = analysis.tiles.worst_bbox
    {
        let bx0 = (bbox.x0 as usize) / scale;
        let by0 = (bbox.y0 as usize) / scale;
        let bx1 = ((bbox.x1 as usize) / scale).min(pw.saturating_sub(1));
        let by1 = ((bbox.y1 as usize) / scale).min(ph.saturating_sub(1));
        draw_rect_outline(
            &mut rgb,
            out_w,
            out_h,
            pw * 2 + divider * 2 + bx0,
            hud_h + by0,
            pw * 2 + divider * 2 + bx1,
            hud_h + by1,
            [34, 211, 238],
        );
    }

    (out_w as u32, out_h as u32, rgb)
}

/// Writes a vertical stack PNG of the selected frames' triptychs (e.g. top-N worst frames).
/// Supports frames of varying dimensions (e.g. mid-recording viewport resizes) by using the
/// maximum width across selected frames and copying row-by-row.
pub fn write_contact_sheet_png(
    path: &Path,
    frames: &[(u32, u32, Vec<u8>)],
) -> Result<(), String> {
    if frames.is_empty() {
        return Ok(());
    }
    let w = frames.iter().map(|(fw, _, _)| *fw as usize).max().unwrap_or(0);
    if w == 0 {
        return Ok(());
    }
    let gap = 4usize;
    let total_h: usize = frames.iter().map(|(_, h, _)| *h as usize).sum::<usize>()
        + gap * frames.len().saturating_sub(1);
    let mut rgb = vec![15u8; w * total_h * 3];
    let mut y_cursor = 0usize;
    for (idx, (fw, fh, data)) in frames.iter().enumerate() {
        let fw = *fw as usize;
        let h = *fh as usize;
        let expected = fw * h * 3;
        if data.len() < expected {
            return Err(format!(
                "contact sheet frame {idx} RGB buffer too small: got {}, need {expected}",
                data.len()
            ));
        }
        let copy_row_bytes = fw.min(w) * 3;
        for y in 0..h {
            let src_off = y * fw * 3;
            let dst_off = (y_cursor + y) * w * 3;
            rgb[dst_off..dst_off + copy_row_bytes]
                .copy_from_slice(&data[src_off..src_off + copy_row_bytes]);
        }
        y_cursor += h;
        if idx + 1 < frames.len() {
            y_cursor += gap;
        }
    }

    let file = File::create(path).map_err(|e| format!("create {} failed: {e}", path.display()))?;
    let mut encoder = png::Encoder::new(BufWriter::new(file), w as u32, total_h as u32);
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

/// Encodes a stream of RGB24 triptych frames into an MP4 video via `ffmpeg`.
pub fn encode_mp4_from_rgb_frames(
    path: &Path,
    width: u32,
    height: u32,
    fps: u32,
    frames: &[Vec<u8>],
) -> Result<(), String> {
    if frames.is_empty() {
        return Err("no frames to encode".into());
    }
    let mut child = Command::new("ffmpeg")
        .arg("-y")
        .arg("-loglevel")
        .arg("error")
        .arg("-f")
        .arg("rawvideo")
        .arg("-pix_fmt")
        .arg("rgb24")
        .arg("-s")
        .arg(format!("{width}x{height}"))
        .arg("-r")
        .arg(fps.max(1).to_string())
        .arg("-i")
        .arg("-")
        .arg("-c:v")
        .arg("libx264")
        .arg("-preset")
        .arg("fast")
        .arg("-crf")
        .arg("18")
        .arg("-pix_fmt")
        .arg("yuv420p")
        .arg("-movflags")
        .arg("+faststart")
        .arg(path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to launch ffmpeg: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        for frame in frames {
            stdin
                .write_all(frame)
                .map_err(|e| format!("ffmpeg stdin write failed: {e}"))?;
        }
    }

    let output = child
        .wait_with_output()
        .map_err(|e| format!("ffmpeg wait failed: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "ffmpeg exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

fn draw_rect_outline(
    rgb: &mut [u8],
    w: usize,
    h: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    color: [u8; 3],
) {
    let x0 = x0.min(w.saturating_sub(1));
    let x1 = x1.min(w.saturating_sub(1));
    let y0 = y0.min(h.saturating_sub(1));
    let y1 = y1.min(h.saturating_sub(1));
    for thickness in 0..2 {
        let yt = (y0 + thickness).min(y1);
        let yb = y1.saturating_sub(thickness).max(y0);
        for x in x0..=x1 {
            set_px(rgb, w, h, x, yt, color);
            set_px(rgb, w, h, x, yb, color);
        }
        let xl = (x0 + thickness).min(x1);
        let xr = x1.saturating_sub(thickness).max(x0);
        for y in y0..=y1 {
            set_px(rgb, w, h, xl, y, color);
            set_px(rgb, w, h, xr, y, color);
        }
    }
}

#[inline]
fn set_px(rgb: &mut [u8], w: usize, h: usize, x: usize, y: usize, color: [u8; 3]) {
    if x < w && y < h {
        let i = (y * w + x) * 3;
        rgb[i] = color[0];
        rgb[i + 1] = color[1];
        rgb[i + 2] = color[2];
    }
}

/// Minimal crisp 5x7 uppercase ASCII bitmap font for HUD overlays.
fn draw_bitmap_text(
    rgb: &mut [u8],
    w: usize,
    h: usize,
    mut x: usize,
    y: usize,
    scale: usize,
    text: &str,
    color: [u8; 3],
) {
    for ch in text.chars() {
        let glyph = glyph_5x7(ch.to_ascii_uppercase());
        for (row, &bits) in glyph.iter().enumerate() {
            for col in 0..5 {
                if (bits & (1 << (4 - col))) != 0 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            set_px(rgb, w, h, x + col * scale + sx, y + row * scale + sy, color);
                        }
                    }
                }
            }
        }
        x += 6 * scale;
        if x + 5 * scale >= w {
            break;
        }
    }
}

fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch {
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        '3' => [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        '=' => [0x00, 0x00, 0x1F, 0x00, 0x1F, 0x00, 0x00],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        ':' => [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00],
        '%' => [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
        '+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
        '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '[' => [0x0E, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0E],
        ']' => [0x0E, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0E],
        _ => [0x00; 7],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_striped_page(w: u32, h: u32, scroll_y: i32, frozen_table_y: Option<i32>) -> RgbaImage {
        let mut rgba = vec![255u8; (w * h * 4) as usize];
        for y in 0..h {
            let doc_y = y as i32 + scroll_y;
            let stripe = ((doc_y.div_euclid(24)) & 1) == 0;
            let bg = if stripe { 245u8 } else { 210u8 };
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                rgba[i] = bg;
                rgba[i + 1] = bg;
                rgba[i + 2] = bg;
                rgba[i + 3] = 255;
            }
        }
        // Draw a dark blue "table" either at its true scrolled position or frozen at an old Y.
        let ty = frozen_table_y.unwrap_or(200 - scroll_y);
        for y in 0..h {
            let yi = y as i32;
            if yi >= ty && yi < ty + 80 {
                for x in 40..(w - 40) {
                    let i = ((y * w + x) * 4) as usize;
                    rgba[i] = 25;
                    rgba[i + 1] = 60;
                    rgba[i + 2] = 160;
                }
            }
        }
        RgbaImage { width: w, height: h, rgba }
    }

    #[test]
    fn detects_frozen_table_spatial_temporal_and_stale_ghost() {
        let ref0 = make_striped_page(256, 256, 0, None);
        let cand0 = ref0.clone();

        // Scroll down by 40px: reference moves everything by 40px, candidate leaves table frozen at y=200!
        let ref1 = make_striped_page(256, 256, 40, None);
        let cand1 = make_striped_page(256, 256, 40, Some(200));

        let a = analyze_frame(
            1,
            16.7,
            0.0,
            40.0,
            0.0,
            0.0,
            2,
            2,
            &ref1,
            &cand1,
            Some((&ref0, &cand0, 0.0, 0.0)),
            Some(&ref0),
        )
        .unwrap();

        assert!(a.is_artifact, "frozen table must be flagged as artifact");
        assert!(
            a.tiles.max_tile_diff32_pct > 50.0,
            "expected high localized tile diff, got {}",
            a.tiles.max_tile_diff32_pct
        );
        assert!(
            a.temporal.excess_temporal_pct > 5.0,
            "expected high motion-compensated temporal error, got {}",
            a.temporal.excess_temporal_pct
        );
        assert!(
            a.stale_scroll_ghost_pct > 5.0,
            "expected stale-scroll ghost attribution, got {}",
            a.stale_scroll_ghost_pct
        );
    }

    #[test]
    fn clean_scroll_scores_zero_temporal_artifacts() {
        let ref0 = make_striped_page(256, 256, 0, None);
        let ref1 = make_striped_page(256, 256, 40, None);
        let a = analyze_frame(
            1,
            16.7,
            0.0,
            40.0,
            0.0,
            0.0,
            2,
            2,
            &ref1,
            &ref1,
            Some((&ref0, &ref0, 0.0, 0.0)),
            Some(&ref0),
        )
        .unwrap();
        assert!(!a.is_artifact);
        assert_eq!(a.temporal.excess_temporal_pct, 0.0);
        assert_eq!(a.stale_scroll_ghost_pct, 0.0);
    }

    #[test]
    fn analyze_temporal_handles_large_displacement_and_frame_resize_without_panicking() {
        let small = make_striped_page(100, 100, 0, None);
        let large = make_striped_page(220, 220, 40, None);
        // Frame resize between prev (100x100) and curr (220x220).
        let resized = analyze_temporal(&small, &large, &small, &large, 0, 0);
        assert_eq!(resized.excess_temporal_pct, 0.0);
        // Scroll displacement larger than viewport height (negative overlap endpoint).
        let huge_step = analyze_temporal(&large, &large, &large, &large, 0, 500);
        assert_eq!(huge_step.excess_temporal_pct, 0.0);
    }
}
