use std::time::Instant;

use bvs_producer_synth::SyntheticProducer;
use bvs_proto::{ServerMessage, decode_server_message, encode_server_message};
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

fn bench_scene(name: &str, url: Option<&str>, export_path: Option<&str>) {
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

    // Encode exact wire frames (including zstd compression) so both native and Wasm decode identical bytes.
    let wire_frames: Vec<Vec<u8>> = msgs.iter().map(encode_server_message).collect();
    let wire_bytes: usize = wire_frames.iter().map(Vec::len).sum();

    if let Some(path) = export_path {
        let mut blob = Vec::with_capacity(wire_bytes + wire_frames.len() * 4);
        for f in &wire_frames {
            blob.extend_from_slice(&(f.len() as u32).to_le_bytes());
            blob.extend_from_slice(f);
        }
        std::fs::write(path, blob).expect("failed to export bench wire frames");
    }

    // 1. Measure Rust bvs-proto wire decode (including zstd decompression) — average of 10 runs
    let mut decode_runs = Vec::new();
    let mut decoded_once = Vec::new();
    for run in 0..10 {
        let t0 = Instant::now();
        let mut out = Vec::with_capacity(wire_frames.len());
        for f in &wire_frames {
            out.push(decode_server_message(f).unwrap());
        }
        decode_runs.push(t0.elapsed().as_secs_f64() * 1000.0);
        if run == 0 {
            decoded_once = out;
        }
    }

    // 2. Measure DisplayList compile + font/image ingest (average of 5 fresh renderers)
    let mut compile_runs = Vec::new();
    let mut renderer = BvsRenderer::new();
    for run in 0..5 {
        let mut r = BvsRenderer::new();
        let t0 = Instant::now();
        for msg in &decoded_once {
            r.handle_message(msg.clone(), 0);
        }
        compile_runs.push(t0.elapsed().as_secs_f64() * 1000.0);
        if run == 4 {
            renderer = r;
        }
    }

    // Extract display-list-only compile time too
    let dl_msgs: Vec<ServerMessage> = decoded_once
        .iter()
        .filter(|m| matches!(m, ServerMessage::DefineDisplayList { .. }))
        .cloned()
        .collect();
    let mut dl_only_runs = Vec::new();
    for _ in 0..10 {
        let t0 = Instant::now();
        for m in &dl_msgs {
            renderer.handle_message(m.clone(), 0);
        }
        dl_only_runs.push(t0.elapsed().as_secs_f64() * 1000.0);
    }

    // 3. Measure 120 scroll composite frames on real Apple Silicon Metal GPU (2560x1600 Retina)
    #[cfg(target_os = "macos")]
    let metal_times = {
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

        // Warmup 10 frames (shader pipeline compilation)
        for i in 0..10 {
            renderer
                .scroll
                .apply_local_delta(1, 0.0, 24.0, i + 1, Instant::now());
            renderer.composite(surface.canvas(), vw, vh, dpr);
            let _ = ctx.flush_and_submit();
        }
        renderer.scroll.apply_local_delta(1, 0.0, -10000.0, 11, Instant::now());

        // Measure 120 frames with sync_cpu=true so GPU work is actually completed per frame
        let mut frame_ms = Vec::with_capacity(120);
        for i in 0..120 {
            renderer
                .scroll
                .apply_local_delta(1, 0.0, 32.0, 20 + i, Instant::now());
            let t0 = Instant::now();
            renderer.composite(surface.canvas(), vw, vh, dpr);
            let _ = ctx.flush_submit_and_sync_cpu();
            frame_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        (init_ms, frame_ms)
    };

    // 4. Measure 60 scroll composite frames on CPU Raster (2560x1600)
    let mut cpu_surface = skia_safe::surfaces::raster_n32_premul((px_w, px_h)).unwrap();
    renderer.scroll.apply_local_delta(1, 0.0, -100000.0, 200, Instant::now());
    let mut cpu_times = Vec::with_capacity(60);
    for i in 0..60 {
        renderer
            .scroll
            .apply_local_delta(1, 0.0, 32.0, 201 + i, Instant::now());
        let t0 = Instant::now();
        renderer.composite(cpu_surface.canvas(), vw, vh, dpr);
        cpu_times.push(t0.elapsed().as_secs_f64() * 1000.0);
    }

    #[cfg(target_os = "macos")]
    let (metal_init_ms, metal_frames) = metal_times;

    let report = serde_json::json!({
        "scene": name,
        "wire_frames": wire_frames.len(),
        "wire_bytes": wire_bytes,
        "native_metal_init_ms": metal_init_ms,
        "wire_decode_p50_ms": percentile(decode_runs, 0.50),
        "full_ingest_p50_ms": percentile(compile_runs, 0.50),
        "dl_compile_p50_ms": percentile(dl_only_runs, 0.50),
        "metal_composite_p50_ms": percentile(metal_frames.clone(), 0.50),
        "metal_composite_p95_ms": percentile(metal_frames.clone(), 0.95),
        "metal_composite_max_ms": percentile(metal_frames, 1.00),
        "cpu_composite_p50_ms": percentile(cpu_times.clone(), 0.50),
        "cpu_composite_p95_ms": percentile(cpu_times, 0.95),
    });
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
}

fn main() {
    bench_scene("demo", None, Some("/tmp/browsish-bench-demo.bin"));
    bench_scene(
        "stress-2000-cards",
        Some("browsish://stress"),
        Some("/tmp/browsish-bench-stress.bin"),
    );
}
