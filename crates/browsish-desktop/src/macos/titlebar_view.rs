use objc2::rc::Retained;
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{
    NSEvent, NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState,
    NSVisualEffectView,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};

define_class!(
    #[unsafe(super(NSVisualEffectView))]
    #[thread_kind = MainThreadOnly]
    #[name = "BrowsishTitlebarView"]
    pub struct BrowsishTitlebarView;

    impl BrowsishTitlebarView {
        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            if let Some(win) = self.window() {
                if event.clickCount() == 2 {
                    win.performZoom(None);
                    return;
                }
                win.performWindowDragWithEvent(event);
            }
        }
    }
);

impl BrowsishTitlebarView {
    pub fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let view: Retained<Self> = unsafe {
            msg_send![
                mtm.alloc::<Self>(),
                initWithFrame: CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(1280.0, 42.0))
            ]
        };
        view.setMaterial(NSVisualEffectMaterial::Titlebar);
        view.setBlendingMode(NSVisualEffectBlendingMode::WithinWindow);
        view.setState(NSVisualEffectState::FollowsWindowActiveState);
        view.setTranslatesAutoresizingMaskIntoConstraints(false);
        view
    }
}

// Flipped `NSView` so vertical sidebar tabs anchor cleanly from the top down inside `NSScrollView`.
define_class!(
    #[unsafe(super(objc2_app_kit::NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "BrowsishFlippedView"]
    pub struct BrowsishFlippedView;

    impl BrowsishFlippedView {
        #[unsafe(method(isFlipped))]
        fn is_flipped(&self) -> bool {
            true
        }
    }
);

impl BrowsishFlippedView {
    pub fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let view: Retained<Self> = unsafe {
            msg_send![
                mtm.alloc::<Self>(),
                initWithFrame: CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(228.0, 600.0))
            ]
        };
        view.setTranslatesAutoresizingMaskIntoConstraints(false);
        view
    }
}
