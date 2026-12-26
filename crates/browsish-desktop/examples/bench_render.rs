use std::collections::HashMap;
use std::time::Instant;

use bvs_producer_synth::SyntheticProducer;
use bvs_proto::{
    MSG_DEFINE_DISPLAY_LIST, PaintOp, ServerMessage, decode_server_message,
    decode_server_messages_batch, encode_server_message,
};
use skia_safe::{AlphaType, ColorSpace, ColorType, ImageInfo};

use browsish_desktop::renderer::BvsRenderer;

fn percentile(mut values: Vec<f64>, p: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(|a, b| a.total_cmp(b));
    let idx = ((values.len() as f64 - 1.0) * p).round() as usize;
    values[idx.min(values.len() - 1)]
}

fn msg_kind_name(m: &ServerMessage) -> &'static str {
    match m {
        ServerMessage::HelloAck { .. } => "HelloAck",
        ServerMessage::DefineFont { .. } => "DefineFont",
        ServerMessage::DefineImage { .. } => "DefineImage",
        ServerMessage::DefineAlphabet { .. } => "DefineAlphabet",
        ServerMessage::InputAck { .. } => "InputAck",
        ServerMessage::DefineDisplayList { .. } => "DefineDisplayList",
        ServerMessage::EvictResources { .. } => "EvictResources",
        ServerMessage::SceneFrame { .. } => "SceneFrame",
        ServerMessage::PageMeta { .. } => "PageMeta",
        ServerMessage::ClipboardCopy { .. } => "ClipboardCopy",
        ServerMessage::TabList { .. } => "TabList",
        ServerMessage::AccessibilityTree { .. } => "AccessibilityTree",
        ServerMessage::UpdateExternalTexture { .. } => "UpdateExternalTexture",
        ServerMessage::AudioChunk { .. } => "AudioChunk",
        ServerMessage::FindResult { .. } => "FindResult",
        ServerMessage::SelectPopup { .. } => "SelectPopup",
        ServerMessage::FileChooserOpened { .. } => "FileChooserOpened",
        ServerMessage::DownloadReady { .. } => "DownloadReady",
        ServerMessage::CursorRegions { .. } => "CursorRegions",
        ServerMessage::ContextMenu { .. } => "ContextMenu",
        ServerMessage::ConfigureExternalVideo { .. } => "ConfigureExternalVideo",
        ServerMessage::PresentExternalTexture { .. } => "PresentExternalTexture",
        ServerMessage::MultiplayerState { .. } => "MultiplayerState",
        ServerMessage::PageWithheld { .. } => "PageWithheld",
        ServerMessage::CollabState { .. } => "CollabState",
    }
}

fn op_kind_name(op: &PaintOp) -> &'static str {
    match op {
        PaintOp::Save => "Save",
        PaintOp::Restore => "Restore",
        PaintOp::SaveLayer { .. } => "SaveLayer",
        PaintOp::Translate { .. } => "Translate",
        PaintOp::Scale { .. } => "Scale",
        PaintOp::ConcatMatrix { .. } => "ConcatMatrix",
        PaintOp::ClipRect { .. } => "ClipRect",
        PaintOp::ClipRRect { .. } => "ClipRRect",
        PaintOp::ClipPath { .. } => "ClipPath",
        PaintOp::DrawRect { .. } => "DrawRect",
        PaintOp::DrawRRect { .. } => "DrawRRect",
        PaintOp::DrawDRRect { .. } => "DrawDRRect",
        PaintOp::DrawOval { .. } => "DrawOval",
        PaintOp::DrawCircle { .. } => "DrawCircle",
        PaintOp::DrawLine { .. } => "DrawLine",
        PaintOp::DrawPath { .. } => "DrawPath",
        PaintOp::DrawImageRect { .. } => "DrawImageRect",
        PaintOp::DrawGlyphs { .. } => "DrawGlyphs",
        PaintOp::DrawText { .. } => "DrawText",
    }
}

fn bench_scene(name: &str, url: Option<&str>, profile: bool) {
    let vw = 1280.0_f32;
    let vh = 800.0_f32;
    let dpr = 2.0_f32;
    let px_w = (vw * dpr) as i32;
    let px_h = (vh * dpr) as i32;

    let mut synth = SyntheticProducer::new(vw, vh, dpr);
    let mut msgs = synth.initial_sync();
    if let Some(u) = url {
        msgs.extend(synth.navigate(u));
    }

    let wire_frames: Vec<Vec<u8>> = msgs.iter().map(encode_server_message).collect();
    let wire_bytes: usize = wire_frames.iter().map(Vec::len).sum();

    if profile {
        println!("\n==================== PROFILE: {name} ====================");
        let mut by_kind: HashMap<&'static str, (usize, usize, f64)> = HashMap::new();
        let mut op_counts: HashMap<&'static str, usize> = HashMap::new();
        let mut total_ops = 0usize;
        let mut total_compressed_frames = 0usize;

        for f in &wire_frames {
            if (f[4] & 1) != 0 {
                total_compressed_frames += 1;
            }

            let t0 = Instant::now();
            let decoded = decode_server_message(f).unwrap();
            let us = t0.elapsed().as_secs_f64() * 1e6;
            let k = msg_kind_name(&decoded);
            let e = by_kind.entry(k).or_insert((0, 0, 0.0));
            e.0 += 1;
            e.1 += f.len();
            e.2 += us;
            if let ServerMessage::DefineDisplayList { ops, .. } = &decoded {
                total_ops += ops.len();
                for op in ops {
                    *op_counts.entry(op_kind_name(op)).or_insert(0) += 1;
                }
            }
        }
        println!(
            "Wire frames: {} ({} zstd-compressed, {} bytes wire)",
            wire_frames.len(),
            total_compressed_frames,
            wire_bytes,
        );
        let mut kinds: Vec<_> = by_kind.into_iter().collect();
        kinds.sort_by(|a, b| b.1.2.total_cmp(&a.1.2));
        for (k, (cnt, bytes, us)) in kinds {
            println!("  decode {:22} count={:3}  wire={:7}B  time={:7.3} ms", k, cnt, bytes, us / 1000.0);
        }
        println!("Total PaintOps across DisplayLists: {total_ops}");
        let mut ops_vec: Vec<_> = op_counts.into_iter().collect();
        ops_vec.sort_by(|a, b| b.1.cmp(&a.1));
        for (k, cnt) in ops_vec {
            println!("  op {:18} count={}", k, cnt);
        }
    }

    // 1a. Measure single-threaded bvs-proto wire decode (20 runs, drop warmup)
    let mut decode_runs = Vec::new();
    let mut decoded_once = Vec::new();
    for run in 0..25 {
        let t0 = Instant::now();
        let mut out = Vec::with_capacity(wire_frames.len());
        for f in &wire_frames {
            out.push(decode_server_message(f).unwrap());
        }
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        if run >= 5 {
            decode_runs.push(ms);
        }
        if run == 0 {
            decoded_once = out;
        }
    }

    // 1b. Measure parallel batch bvs-proto wire decode (20 runs, drop warmup)
    let mut batch_decode_runs = Vec::new();
    for run in 0..25 {
        let t0 = Instant::now();
        let _out = decode_server_messages_batch(&wire_frames).unwrap();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        if run >= 5 {
            batch_decode_runs.push(ms);
        }
    }

    // 2. Measure DisplayList compile + font/image ingest (per-message breakdown in profile mode)
    if profile {
        let mut r = BvsRenderer::new();
        let mut ingest_by_kind: HashMap<&'static str, (usize, f64)> = HashMap::new();
        for msg in &decoded_once {
            let k = msg_kind_name(msg);
            let t0 = Instant::now();
            r.handle_message_ref(msg, 0);
            let us = t0.elapsed().as_secs_f64() * 1e6;
            let e = ingest_by_kind.entry(k).or_insert((0, 0.0));
            e.0 += 1;
            e.1 += us;
        }
        println!("Ingest breakdown (cold renderer):");
        let mut v: Vec<_> = ingest_by_kind.into_iter().collect();
        v.sort_by(|a, b| b.1.1.total_cmp(&a.1.1));
        for (k, (cnt, us)) in v {
            println!("  ingest {:22} count={:3}  time={:7.3} ms", k, cnt, us / 1000.0);
        }
    }

    let mut compile_runs = Vec::new();
    let mut renderer = BvsRenderer::new();
    for run in 0..10 {
        let mut r = BvsRenderer::new();
        let t0 = Instant::now();
        for msg in &decoded_once {
            r.handle_message_ref(msg, 0);
        }
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        if run >= 2 {
            compile_runs.push(ms);
        }
        if run == 9 {
            renderer = r;
        }
    }

    let dl_msgs: Vec<ServerMessage> = decoded_once
        .iter()
        .filter(|m| matches!(m, ServerMessage::DefineDisplayList { .. }))
        .cloned()
        .collect();
    let mut dl_only_runs = Vec::new();
    for run in 0..25 {
        let t0 = Instant::now();
        for m in &dl_msgs {
            renderer.handle_message_ref(m, 0);
        }
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        if run >= 5 {
            dl_only_runs.push(ms);
        }
    }

    // 2b. Zero-copy direct wire -> SkPicture DisplayList decode+compile
    let dl_wire_frames: Vec<&[u8]> = wire_frames
        .iter()
        .filter(|f| f.len() >= 10 && f[3] == MSG_DEFINE_DISPLAY_LIST)
        .map(Vec::as_slice)
        .collect();
    let mut dl_wire_runs = Vec::new();
    for run in 0..25 {
        let t0 = Instant::now();
        for f in &dl_wire_frames {
            renderer.ingest_wire_frame(f).unwrap();
        }
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        if run >= 5 {
            dl_wire_runs.push(ms);
        }
    }

    // 3. Measure 120 scroll composite frames on real Apple Silicon Metal GPU (2560x1600 Retina)
    #[cfg(target_os = "macos")]
    let (metal_init_ms, metal_cpu_record, metal_submit, metal_sync) = {
        use objc2::rc::Retained;
        use objc2_metal::{MTLCreateSystemDefaultDevice, MTLDevice};
        use skia_safe::gpu::{Budgeted, SurfaceOrigin, direct_contexts, mtl, surfaces};

        let t_init = Instant::now();
        let device = MTLCreateSystemDefaultDevice().expect("Metal device required");
        let queue = device.newCommandQueue().expect("Metal queue required");
        let backend = unsafe {
            mtl::BackendContext::new(
                Retained::as_ptr(&device) as mtl::Handle,
                Retained::as_ptr(&queue) as mtl::Handle,
            )
        };
        let mut ctx = direct_contexts::make_metal(&backend, None).expect("Skia Metal DirectContext");
        let info = ImageInfo::new(
            (px_w, px_h),
            ColorType::BGRA8888,
            AlphaType::Premul,
            Some(ColorSpace::new_srgb()),
        );
        let mut surface = surfaces::render_target(
            &mut ctx,
            Budgeted::Yes,
            &info,
            None,
            SurfaceOrigin::TopLeft,
            None,
            false,
            false,
        )
        .expect("Metal offscreen surface");
        let init_ms = t_init.elapsed().as_secs_f64() * 1000.0;

        // Measure empty GPU clear+sync floor & 120-frame throughput (pipelined GPU, no per-frame CPU stall)
        let mut floor_ms = Vec::with_capacity(30);
        for _ in 0..30 {
            let t0 = Instant::now();
            surface.canvas().clear(skia_safe::Color::WHITE);
            let _ = ctx.flush_submit_and_sync_cpu();
            floor_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }

        // Warmup 15 frames
        for i in 0..15 {
            renderer
                .scroll
                .scroll_by(1, 0.0, 24.0, i + 1, Instant::now());
            renderer.composite(surface.canvas(), vw, vh, dpr);
            let _ = ctx.flush_submit_and_sync_cpu();
        }
        renderer.scroll.scroll_by(1, 0.0, -10000.0, 16, Instant::now());

        let stats_before = renderer.stats();
        let mut rec_ms = Vec::with_capacity(120);
        let mut sub_ms = Vec::with_capacity(120);
        let mut sync_ms = Vec::with_capacity(120);
        for i in 0..120 {
            renderer
                .scroll
                .scroll_by(1, 0.0, 32.0, 20 + i, Instant::now());
            let t0 = Instant::now();
            renderer.composite(surface.canvas(), vw, vh, dpr);
            let t1 = Instant::now();
            let _ = ctx.flush_submit_and_sync_cpu();
            let t2 = Instant::now();
            rec_ms.push((t1 - t0).as_secs_f64() * 1000.0);
            sync_ms.push((t2 - t0).as_secs_f64() * 1000.0);
        }
        let stats_after = renderer.stats();

        // Measure non-blocking CPU record + Metal flush/submit separately (matches real vsync app loop)
        renderer.scroll.scroll_by(1, 0.0, -10000.0, 150, Instant::now());
        for i in 0..120 {
            renderer
                .scroll
                .scroll_by(1, 0.0, 32.0, 151 + i, Instant::now());
            let t0 = Instant::now();
            renderer.composite(surface.canvas(), vw, vh, dpr);
            let _ = ctx.flush_and_submit();
            sub_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        let _ = ctx.flush_submit_and_sync_cpu();

        // Also measure pipelined 120-frame GPU throughput (1 sync at end, like real Metal swapchain)
        renderer.scroll.scroll_by(1, 0.0, -10000.0, 200, Instant::now());
        let t_pipe = Instant::now();
        for i in 0..120 {
            renderer
                .scroll
                .scroll_by(1, 0.0, 32.0, 201 + i, Instant::now());
            renderer.composite(surface.canvas(), vw, vh, dpr);
            let _ = ctx.flush_and_submit();
        }
        let _ = ctx.flush_submit_and_sync_cpu();
        let pipelined_ms_per_frame = t_pipe.elapsed().as_secs_f64() * 1000.0 / 120.0;

        if profile {
            println!(
                "  Tile cache: hits={} misses={} mem={:.1} MB | empty clear+sync floor p50={:.3} ms | pipelined avg={:.3} ms/frame ({:.0} fps)",
                stats_after.tile_cache_hits - stats_before.tile_cache_hits,
                stats_after.tile_cache_misses - stats_before.tile_cache_misses,
                stats_after.tile_cache_bytes as f64 / (1024.0 * 1024.0),
                percentile(floor_ms, 0.50),
                pipelined_ms_per_frame,
                1000.0 / pipelined_ms_per_frame.max(1e-6),
            );
        }
        (init_ms, rec_ms, sub_ms, sync_ms)
    };

    if profile {
        println!(
            "Metal scroll composite breakdown (120 frames @ 2560x1600):"
        );
        println!(
            "  CPU record (composite):    p50={:.3} ms  p95={:.3} ms",
            percentile(metal_cpu_record.clone(), 0.50),
            percentile(metal_cpu_record.clone(), 0.95)
        );
        println!(
            "  CPU record+flush+submit:   p50={:.3} ms  p95={:.3} ms",
            percentile(metal_submit.clone(), 0.50),
            percentile(metal_submit.clone(), 0.95)
        );
        println!(
            "  Full GPU sync (CPU+GPU):   p50={:.3} ms  p95={:.3} ms  max={:.3} ms",
            percentile(metal_sync.clone(), 0.50),
            percentile(metal_sync.clone(), 0.95),
            percentile(metal_sync.clone(), 1.00)
        );
    }

    let report = serde_json::json!({
        "scene": name,
        "wire_frames": wire_frames.len(),
        "wire_bytes": wire_bytes,
        "native_metal_init_ms": metal_init_ms,
        "wire_decode_single_p50_ms": percentile(decode_runs, 0.50),
        "wire_decode_batch_p50_ms": percentile(batch_decode_runs, 0.50),
        "full_ingest_p50_ms": percentile(compile_runs, 0.50),
        "dl_compile_p50_ms": percentile(dl_only_runs, 0.50),
        "dl_wire_to_picture_p50_ms": percentile(dl_wire_runs, 0.50),
        "metal_record_p50_ms": percentile(metal_cpu_record, 0.50),
        "metal_submit_p50_ms": percentile(metal_submit, 0.50),
        "metal_sync_p50_ms": percentile(metal_sync.clone(), 0.50),
        "metal_sync_p95_ms": percentile(metal_sync.clone(), 0.95),
        "metal_sync_max_ms": percentile(metal_sync, 1.00),
    });
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
}

fn main() {
    let profile = std::env::args().any(|a| a == "--profile");
    bench_scene("demo", None, profile);
    bench_scene("stress-2000-cards", Some("browsish://stress"), profile);
}
