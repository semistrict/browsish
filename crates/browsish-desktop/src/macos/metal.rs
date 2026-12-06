use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::ProtocolObject;
use objc2_core_foundation::CGSize;
use objc2_metal::{
    MTLCommandBuffer, MTLCommandQueue, MTLCreateSystemDefaultDevice, MTLDevice, MTLDrawable,
    MTLPixelFormat,
};
use objc2_quartz_core::{CAMetalDrawable, CAMetalLayer, CATransaction, kCAGravityTopLeft};
use skia_safe::gpu::{
    DirectContext, SurfaceOrigin, backend_render_targets, direct_contexts, mtl, surfaces,
};
use skia_safe::{Canvas, ColorType};

pub struct MetalSkiaContext {
    _device: Retained<ProtocolObject<dyn MTLDevice>>,
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    layer: Retained<CAMetalLayer>,
    direct_context: DirectContext,
    last_drawable_w: u32,
    last_drawable_h: u32,
    last_scale: f64,
    presents_with_transaction: bool,
}

impl MetalSkiaContext {
    pub fn new() -> Result<Self, String> {
        let device =
            MTLCreateSystemDefaultDevice().ok_or_else(|| "Metal device unavailable".to_owned())?;
        let queue = device
            .newCommandQueue()
            .ok_or_else(|| "failed to create Metal command queue".to_owned())?;

        let layer = CAMetalLayer::new();
        layer.setDevice(Some(&device));
        layer.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
        // Must be false so Skia Ganesh can read back for backdrop-filter / SaveLayer.
        layer.setFramebufferOnly(false);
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
        let direct_context = direct_contexts::make_metal(&backend, None)
            .ok_or_else(|| "failed to create Skia Metal DirectContext".to_owned())?;

        Ok(Self {
            _device: device,
            queue,
            layer,
            direct_context,
            last_drawable_w: 0,
            last_drawable_h: 0,
            last_scale: 0.0,
            presents_with_transaction: false,
        })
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
        let use_tx = sync_present || size_changed;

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
