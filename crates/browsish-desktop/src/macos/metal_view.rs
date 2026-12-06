use bvs_proto::{KeyKind, PointerKind};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{
    NSEvent, NSTrackingArea, NSTrackingAreaOptions, NSView,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_quartz_core::CALayer;

use crate::keycodes::{macos_keycode_to_web, printable_key_text};
use crate::macos::state::{modifiers_from_ns, with_app};

define_class!(
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "BrowsishMetalView"]
    pub struct BrowsishMetalView;

    impl BrowsishMetalView {
        #[unsafe(method(acceptsFirstResponder))]
        fn accepts_first_responder(&self) -> bool {
            true
        }

        #[unsafe(method(setFrameSize:))]
        fn set_frame_size(&self, new_size: CGSize) {
            let _: () = unsafe { msg_send![super(self), setFrameSize: new_size] };
            with_app(|app| {
                app.on_metal_view_resized();
            });
        }

        #[unsafe(method(viewDidChangeBackingProperties))]
        fn view_did_change_backing_properties(&self) {
            let _: () = unsafe { msg_send![super(self), viewDidChangeBackingProperties] };
            with_app(|app| {
                app.on_metal_view_resized();
            });
        }

        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            self.focus_self();
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| {
                app.dismiss_extension_popup(true);
                app.handle_pointer(PointerKind::Down, 0, clicks, vx, vy, mods);
            });
        }

        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| app.handle_pointer(PointerKind::Up, 0, clicks, vx, vy, mods));
        }

        #[unsafe(method(rightMouseDown:))]
        fn right_mouse_down(&self, event: &NSEvent) {
            self.focus_self();
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| {
                app.handle_pointer(PointerKind::Down, 2, clicks, vx, vy, mods);
                app.request_context_menu(vx, vy);
            });
        }

        #[unsafe(method(rightMouseUp:))]
        fn right_mouse_up(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| app.handle_pointer(PointerKind::Up, 2, clicks, vx, vy, mods));
        }

        #[unsafe(method(otherMouseDown:))]
        fn other_mouse_down(&self, event: &NSEvent) {
            self.focus_self();
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| app.handle_pointer(PointerKind::Down, 1, clicks, vx, vy, mods));
        }

        #[unsafe(method(otherMouseUp:))]
        fn other_mouse_up(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let clicks = event.clickCount().clamp(1, 3) as u8;
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| app.handle_pointer(PointerKind::Up, 1, clicks, vx, vy, mods));
        }

        #[unsafe(method(mouseMoved:))]
        fn mouse_moved(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| app.handle_pointer(PointerKind::Move, 0, 1, vx, vy, mods));
        }

        #[unsafe(method(mouseDragged:))]
        fn mouse_dragged(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| app.handle_pointer(PointerKind::Move, 1, 1, vx, vy, mods));
        }

        #[unsafe(method(rightMouseDragged:))]
        fn right_mouse_dragged(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let mods = modifiers_from_ns(event.modifierFlags());
            with_app(|app| app.handle_pointer(PointerKind::Move, 2, 1, vx, vy, mods));
        }

        #[unsafe(method(scrollWheel:))]
        fn scroll_wheel(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let precise = event.hasPreciseScrollingDeltas();
            let scale = if precise { 1.0_f64 } else { 18.0_f64 };
            // AppKit scrollingDelta is positive when pulling content down/right;
            // web/BVS scroll delta is positive when scrolling further down/right into the page.
            let dx = (-event.scrollingDeltaX() * scale) as f32;
            let dy = (-event.scrollingDeltaY() * scale) as f32;
            with_app(|app| app.handle_scroll(vx, vy, dx, dy));
        }

        #[unsafe(method(magnifyWithEvent:))]
        fn magnify_with_event(&self, event: &NSEvent) {
            let (vx, vy) = self.event_point(event);
            let factor = (1.0 + event.magnification() as f32).clamp(0.5, 2.0);
            with_app(|app| app.handle_zoom_factor(factor, vx, vy));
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
            let text = printable_key_text(&chars, mods);
            with_app(|app| {
                app.send_key(KeyKind::Down, mods, code, &key, &text);
            });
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
            with_app(|app| {
                app.send_key(KeyKind::Up, mods, code, &key, "");
            });
        }

        // Standard First Responder Edit actions: when this Metal view is focused,
        // native macOS Edit menu items (Cmd+C/X/V/A/Z) route straight here instead
        // of getting swallowed by an outer browser!
        #[unsafe(method(copy:))]
        fn on_copy(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.send_key(KeyKind::Down, 8, "KeyC", "c", "");
                app.send_key(KeyKind::Up, 8, "KeyC", "c", "");
            });
        }

        #[unsafe(method(cut:))]
        fn on_cut(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.send_key(KeyKind::Down, 8, "KeyX", "x", "");
                app.send_key(KeyKind::Up, 8, "KeyX", "x", "");
            });
        }

        #[unsafe(method(paste:))]
        fn on_paste(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.paste_from_clipboard());
        }

        #[unsafe(method(selectAll:))]
        fn on_select_all(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.send_key(KeyKind::Down, 8, "KeyA", "a", "");
                app.send_key(KeyKind::Up, 8, "KeyA", "a", "");
            });
        }

        #[unsafe(method(undo:))]
        fn on_undo(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.send_key(KeyKind::Down, 8, "KeyZ", "z", "");
                app.send_key(KeyKind::Up, 8, "KeyZ", "z", "");
            });
        }

        #[unsafe(method(redo:))]
        fn on_redo(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.send_key(KeyKind::Down, 8 | 1, "KeyZ", "z", "");
                app.send_key(KeyKind::Up, 8 | 1, "KeyZ", "z", "");
            });
        }
    }
);

impl BrowsishMetalView {
    pub fn new(mtm: MainThreadMarker, layer: &CALayer) -> Retained<Self> {
        let view: Retained<Self> = unsafe {
            msg_send![mtm.alloc::<Self>(), initWithFrame: CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(1280.0, 800.0))]
        };
        view.setLayer(Some(layer));
        view.setWantsLayer(true);

        let opts = NSTrackingAreaOptions::MouseMoved
            | NSTrackingAreaOptions::ActiveInKeyWindow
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
