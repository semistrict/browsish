use std::cell::Cell;

use bvs_proto::{KeyKind, PointerKind};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{NSEvent, NSTrackingArea, NSTrackingAreaOptions, NSView};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_quartz_core::CALayer;

use crate::extensions::SurfaceSlot;
use crate::keycodes::{macos_keycode_to_web, printable_key_text};
use crate::macos::state::{modifiers_from_ns, with_app};

pub struct SurfaceViewIvars {
    slot: Cell<u8>,
}

define_class!(
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[ivars = SurfaceViewIvars]
    #[name = "BrowsishSurfaceView"]
    pub struct BrowsishSurfaceView;

    impl BrowsishSurfaceView {
        #[unsafe(method(acceptsFirstResponder))]
        fn accepts_first_responder(&self) -> bool {
            true
        }

        #[unsafe(method(setFrameSize:))]
        fn set_frame_size(&self, new_size: CGSize) {
            let _: () = unsafe { msg_send![super(self), setFrameSize: new_size] };
            let slot = self.slot();
            with_app(|app| app.render_surface(slot, true));
        }

        #[unsafe(method(viewDidChangeBackingProperties))]
        fn view_did_change_backing_properties(&self) {
            let _: () = unsafe { msg_send![super(self), viewDidChangeBackingProperties] };
            let slot = self.slot();
            with_app(|app| app.render_surface(slot, true));
        }

        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            self.focus_self();
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            let slot = self.slot();
            with_app(|app| app.handle_surface_pointer(slot, PointerKind::Down, 0, clicks, vx, vy, mods));
        }

        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            let slot = self.slot();
            with_app(|app| app.handle_surface_pointer(slot, PointerKind::Up, 0, clicks, vx, vy, mods));
        }

        #[unsafe(method(rightMouseDown:))]
        fn right_mouse_down(&self, event: &NSEvent) {
            self.focus_self();
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            let slot = self.slot();
            with_app(|app| app.handle_surface_pointer(slot, PointerKind::Down, 2, clicks, vx, vy, mods));
        }

        #[unsafe(method(rightMouseUp:))]
        fn right_mouse_up(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            let slot = self.slot();
            with_app(|app| app.handle_surface_pointer(slot, PointerKind::Up, 2, clicks, vx, vy, mods));
        }

        #[unsafe(method(mouseMoved:))]
        fn mouse_moved(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let mods = modifiers_from_ns(event.modifierFlags());
            let slot = self.slot();
            with_app(|app| app.handle_surface_pointer(slot, PointerKind::Move, 0, 1, vx, vy, mods));
        }

        #[unsafe(method(mouseDragged:))]
        fn mouse_dragged(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let mods = modifiers_from_ns(event.modifierFlags());
            let slot = self.slot();
            with_app(|app| app.handle_surface_pointer(slot, PointerKind::Move, 1, 1, vx, vy, mods));
        }

        #[unsafe(method(scrollWheel:))]
        fn scroll_wheel(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let scale = if event.hasPreciseScrollingDeltas() {
                1.0_f64
            } else {
                18.0_f64
            };
            let dx = (-event.scrollingDeltaX() * scale) as f32;
            let dy = (-event.scrollingDeltaY() * scale) as f32;
            let slot = self.slot();
            with_app(|app| app.handle_surface_scroll(slot, vx, vy, dx, dy));
        }

        #[unsafe(method(keyDown:))]
        fn key_down(&self, event: &NSEvent) {
            let keycode = event.keyCode();
            let mods = modifiers_from_ns(event.modifierFlags());
            let chars = event
                .characters()
                .map(|s| s.to_string())
                .unwrap_or_default();
            let chars_no_mods = event
                .charactersIgnoringModifiers()
                .map(|s| s.to_string())
                .unwrap_or_else(|| chars.clone());
            let (code, key) = macos_keycode_to_web(keycode, &chars_no_mods);
            let slot = self.slot();
            if slot == SurfaceSlot::Popup && code == "Escape" {
                with_app(|app| app.dismiss_extension_popup(true));
                return;
            }
            let text = printable_key_text(&chars, mods);
            with_app(|app| app.send_surface_key(slot, KeyKind::Down, mods, code, &key, &text));
        }

        #[unsafe(method(keyUp:))]
        fn key_up(&self, event: &NSEvent) {
            let keycode = event.keyCode();
            let mods = modifiers_from_ns(event.modifierFlags());
            let chars_no_mods = event
                .charactersIgnoringModifiers()
                .map(|s| s.to_string())
                .unwrap_or_default();
            let (code, key) = macos_keycode_to_web(keycode, &chars_no_mods);
            let slot = self.slot();
            with_app(|app| app.send_surface_key(slot, KeyKind::Up, mods, code, &key, ""));
        }

        #[unsafe(method(copy:))]
        fn on_copy(&self, _sender: Option<&AnyObject>) {
            let slot = self.slot();
            with_app(|app| {
                app.send_surface_key(slot, KeyKind::Down, 8, "KeyC", "c", "");
                app.send_surface_key(slot, KeyKind::Up, 8, "KeyC", "c", "");
            });
        }

        #[unsafe(method(cut:))]
        fn on_cut(&self, _sender: Option<&AnyObject>) {
            let slot = self.slot();
            with_app(|app| {
                app.send_surface_key(slot, KeyKind::Down, 8, "KeyX", "x", "");
                app.send_surface_key(slot, KeyKind::Up, 8, "KeyX", "x", "");
            });
        }

        #[unsafe(method(paste:))]
        fn on_paste(&self, _sender: Option<&AnyObject>) {
            let slot = self.slot();
            with_app(|app| app.paste_to_surface(slot));
        }

        #[unsafe(method(selectAll:))]
        fn on_select_all(&self, _sender: Option<&AnyObject>) {
            let slot = self.slot();
            with_app(|app| {
                app.send_surface_key(slot, KeyKind::Down, 8, "KeyA", "a", "");
                app.send_surface_key(slot, KeyKind::Up, 8, "KeyA", "a", "");
            });
        }
    }
);

impl BrowsishSurfaceView {
    pub fn new(mtm: MainThreadMarker, slot: SurfaceSlot, layer: &CALayer) -> Retained<Self> {
        let this = mtm.alloc::<Self>().set_ivars(SurfaceViewIvars {
            slot: Cell::new(slot as u8),
        });
        let view: Retained<Self> = unsafe {
            msg_send![super(this), initWithFrame: CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(340.0, 480.0))]
        };
        view.setLayer(Some(layer));
        view.setWantsLayer(true);

        let opts = NSTrackingAreaOptions::MouseMoved
            | NSTrackingAreaOptions::ActiveAlways
            | NSTrackingAreaOptions::InVisibleRect;
        let area = unsafe {
            NSTrackingArea::initWithRect_options_owner_userInfo(
                mtm.alloc(),
                CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(0.0, 0.0)),
                opts,
                Some(&view),
                None,
            )
        };
        view.addTrackingArea(&area);
        view
    }

    fn slot(&self) -> SurfaceSlot {
        if self.ivars().slot.get() == SurfaceSlot::Popup as u8 {
            SurfaceSlot::Popup
        } else {
            SurfaceSlot::SidePanel
        }
    }

    fn focus_self(&self) {
        if let Some(win) = self.window() {
            win.makeFirstResponder(Some(self));
        }
    }

    fn event_point(&self, event: &NSEvent) -> (f32, f32) {
        let win_pt = event.locationInWindow();
        let local = self.convertPoint_fromView(win_pt, None);
        let bounds = self.bounds();
        let x = local.x as f32;
        let y = (bounds.size.height - local.y) as f32;
        (x, y)
    }
}
