use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::ProtocolObject;
use objc2_core_foundation::CGSize;
use objc2_metal::{
    MTLCommandBuffer, MTLCommandQueue, MTLCreateSystemDefaultDevice, MTLDevice, MTLDrawable,
    MTLPixelFormat,
};
use objc2_quartz_core::{CAMetalDrawable, CAMetalLayer, CATransaction, kCAGravityTopLeft};
use skia_safe::gpu::{
    Budgeted, DirectContext, SurfaceOrigin, backend_render_targets, direct_contexts, mtl, surfaces,
};
use skia_safe::{AlphaType, Canvas, ColorSpace, ColorType, EncodedImageFormat, ImageInfo, Surface};

pub const DEFAULT_SKIA_RESOURCE_CACHE_BYTES: usize = 128 * 1024 * 1024;
pub const IOS_SKIA_RESOURCE_CACHE_BYTES: usize = 40 * 1024 * 1024;

pub struct MetalSkiaContext {
    _device: Retained<ProtocolObject<dyn MTLDevice>>,
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    layer: Retained<CAMetalLayer>,
    direct_context: DirectContext,
    last_drawable_w: u32,
    last_drawable_h: u32,
    last_scale: f64,
    presents_with_transaction: bool,
    framebuffer_only: bool,
}

impl MetalSkiaContext {
    pub fn new() -> Result<Self, String> {
        let layer = CAMetalLayer::new();
        Self::with_existing_layer(layer, DEFAULT_SKIA_RESOURCE_CACHE_BYTES)
    }

    pub fn with_existing_layer(
        layer: Retained<CAMetalLayer>,
        resource_cache_limit: usize,
    ) -> Result<Self, String> {
        let device =
            MTLCreateSystemDefaultDevice().ok_or_else(|| "Metal device unavailable".to_owned())?;
        let queue = device
            .newCommandQueue()
            .ok_or_else(|| "failed to create Metal command queue".to_owned())?;

        layer.setDevice(Some(&device));
        layer.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
        // Enable Apple Silicon TBDR fast-path by default; switch to false only when backdrop-filter is present.
        layer.setFramebufferOnly(true);
        #[cfg(target_os = "macos")]
        layer.setDisplaySyncEnabled(true);
        unsafe {
            layer.setContentsGravity(kCAGravityTopLeft);
        }

        let backend = unsafe {
            mtl::BackendContext::new(
                Retained::as_ptr(&device) as mtl::Handle,
                Retained::as_ptr(&queue) as mtl::Handle,
            )
        };
        let mut direct_context = direct_contexts::make_metal(&backend, None)
            .ok_or_else(|| "failed to create Skia Metal DirectContext".to_owned())?;
        direct_context.set_resource_cache_limit(resource_cache_limit);

        Ok(Self {
            _device: device,
            queue,
            layer,
            direct_context,
            last_drawable_w: 0,
            last_drawable_h: 0,
            last_scale: 0.0,
            presents_with_transaction: false,
            framebuffer_only: true,
        })
    }

    pub fn set_needs_readback(&mut self, needs_readback: bool) {
        let want_fb_only = !needs_readback;
        if want_fb_only != self.framebuffer_only {
            self.layer.setFramebufferOnly(want_fb_only);
            self.framebuffer_only = want_fb_only;
        }
    }

    pub fn purge_resources(&mut self) {
        self.direct_context.free_gpu_resources();
    }

    pub fn layer(&self) -> &CAMetalLayer {
        &self.layer
    }

    /// Render a frame into the `CAMetalLayer`.
    /// When `sync_present` is true (or the drawable size changed this frame), presents inside
    /// the current CoreAnimation transaction (`presentsWithTransaction` + `waitUntilScheduled`
    /// + `drawable.present()`) so live window resizes and sidebar slides never flash black.
    pub fn render<F>(&mut self, view_w: f32, view_h: f32, dpr: f32, sync_present: bool, draw: F)
    where
        F: FnOnce(&Canvas),
    {
        let scale = (dpr as f64).max(1.0);
        let px_w = ((view_w as f64) * scale).round().max(1.0) as u32;
        let px_h = ((view_h as f64) * scale).round().max(1.0) as u32;

        let size_changed = px_w != self.last_drawable_w
            || px_h != self.last_drawable_h
            || (scale - self.last_scale).abs() > 1e-3;
        // On macOS, synchronize live window/sidebar resizes inside the CATransaction to avoid
        // black edge flashes. On iOS, `CADisplayLink` is already synchronized with CoreAnimation
        // and calling `waitUntilScheduled()` during mobile toolbar auto-hide stalls scrolling.
        #[cfg(target_os = "macos")]
        let use_tx = sync_present || size_changed;
        #[cfg(not(target_os = "macos"))]
        let use_tx = sync_present;

        if use_tx != self.presents_with_transaction {
            self.layer.setPresentsWithTransaction(use_tx);
            self.presents_with_transaction = use_tx;
        }

        if size_changed {
            CATransaction::begin();
            CATransaction::setDisableActions(true);
            self.layer.setContentsScale(scale);
            self.layer
                .setDrawableSize(CGSize::new(px_w as f64, px_h as f64));
            CATransaction::commit();
            self.last_drawable_w = px_w;
            self.last_drawable_h = px_h;
            self.last_scale = scale;
        }

        autoreleasepool(|_| {
            let Some(drawable) = self.layer.nextDrawable() else {
                return;
            };
            let texture = drawable.texture();
            let tex_info =
                unsafe { mtl::TextureInfo::new(Retained::as_ptr(&texture) as mtl::Handle) };
            let backend_rt =
                backend_render_targets::make_mtl((px_w as i32, px_h as i32), &tex_info);

            let Some(mut surface) = surfaces::wrap_backend_render_target(
                &mut self.direct_context,
                &backend_rt,
                SurfaceOrigin::TopLeft,
                ColorType::BGRA8888,
                None,
                None,
            ) else {
                return;
            };

            draw(surface.canvas());
            drop(surface);
            let _ = self.direct_context.flush_and_submit();

            if let Some(cmd_buf) = self.queue.commandBuffer() {
                let mtl_drawable: &ProtocolObject<dyn MTLDrawable> =
                    ProtocolObject::from_ref(&*drawable);
                if use_tx {
                    cmd_buf.commit();
                    cmd_buf.waitUntilScheduled();
                    mtl_drawable.present();
                } else {
                    cmd_buf.presentDrawable(mtl_drawable);
                    cmd_buf.commit();
                }
            }
        });
    }
}

/// Offscreen Metal GPU render target for headless fidelity testing and benchmarking.
pub struct HeadlessMetalSurface {
    _device: Retained<ProtocolObject<dyn MTLDevice>>,
    _queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    direct_context: DirectContext,
    surface: Surface,
    px_w: i32,
    px_h: i32,
}

impl HeadlessMetalSurface {
    pub fn new(px_w: i32, px_h: i32) -> Result<Self, String> {
        let device =
            MTLCreateSystemDefaultDevice().ok_or_else(|| "Metal device unavailable".to_owned())?;
        let queue = device
            .newCommandQueue()
            .ok_or_else(|| "failed to create Metal command queue".to_owned())?;
        let backend = unsafe {
            mtl::BackendContext::new(
                Retained::as_ptr(&device) as mtl::Handle,
                Retained::as_ptr(&queue) as mtl::Handle,
            )
        };
        let mut direct_context = direct_contexts::make_metal(&backend, None)
            .ok_or_else(|| "failed to create Skia Metal DirectContext".to_owned())?;
        direct_context.set_resource_cache_limit(DEFAULT_SKIA_RESOURCE_CACHE_BYTES);
        let info = ImageInfo::new(
            (px_w.max(1), px_h.max(1)),
            ColorType::BGRA8888,
            AlphaType::Premul,
            Some(ColorSpace::new_srgb()),
        );
        let surface = surfaces::render_target(
            &mut direct_context,
            Budgeted::Yes,
            &info,
            None,
            SurfaceOrigin::TopLeft,
            None,
            false,
            false,
        )
        .ok_or_else(|| "failed to create Metal offscreen render target".to_owned())?;
        Ok(Self {
            _device: device,
            _queue: queue,
            direct_context,
            surface,
            px_w,
            px_h,
        })
    }

    pub fn render_and_encode_png<F>(&mut self, draw: F) -> Result<Vec<u8>, String>
    where
        F: FnOnce(&Canvas),
    {
        draw(self.surface.canvas());
        let _ = self.direct_context.flush_submit_and_sync_cpu();
        let img = self.surface.image_snapshot();
        let data = img
            .encode(Some(&mut self.direct_context), EncodedImageFormat::PNG, Some(100))
            .ok_or_else(|| {
                format!(
                    "failed to encode Metal surface ({}x{}) to PNG",
                    self.px_w, self.px_h
                )
            })?;
        Ok(data.as_bytes().to_vec())
    }

    pub fn render_and_read_rgba<F>(&mut self, draw: F) -> Result<Vec<u8>, String>
    where
        F: FnOnce(&Canvas),
    {
        draw(self.surface.canvas());
        let _ = self.direct_context.flush_submit_and_sync_cpu();
        let info = ImageInfo::new(
            (self.px_w, self.px_h),
            ColorType::RGBA8888,
            AlphaType::Unpremul,
            Some(ColorSpace::new_srgb()),
        );
        let row_bytes = (self.px_w as usize) * 4;
        let mut rgba = vec![0u8; row_bytes * (self.px_h as usize)];
        if !self.surface.read_pixels(&info, &mut rgba, row_bytes, (0, 0)) {
            return Err(format!(
                "failed to read RGBA pixels from Metal surface ({}x{})",
                self.px_w, self.px_h
            ));
        }
        Ok(rgba)
    }
}
