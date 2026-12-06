pub mod actions;
pub mod menu;
pub mod metal;
pub mod metal_view;
pub mod state;

use std::sync::Arc;
use std::time::Instant;

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{MainThreadMarker, sel};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSBezelStyle, NSBox,
    NSBoxType, NSButton, NSColor, NSFont, NSImage, NSLayoutConstraint, NSLayoutPriority,
    NSStackView, NSTextField, NSTextFieldBezelStyle, NSUserInterfaceLayoutOrientation, NSView,
    NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView,
    NSWindow, NSWindowStyleMask, NSWindowTitleVisibility,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSString, NSTimer};

use crate::config::{DEFAULT_REMOTE_HOST, DesktopConfig};
use crate::macos::actions::BrowsishActionTarget;
use crate::macos::menu::build_main_menu;
use crate::macos::metal::MetalSkiaContext;
use crate::macos::metal_view::BrowsishMetalView;
use crate::macos::state::{AppState, install_app_state, with_app};
use crate::renderer::BvsRenderer;
use crate::transport::{ConnectionState, TransportHandle};

pub struct LaunchOptions {
    pub remote_url: Option<String>,
    pub initial_page_url: Option<String>,
    pub show_hud: bool,
}

fn symbol_button(
    mtm: MainThreadMarker,
    symbol: &str,
    fallback_title: &str,
    target: &AnyObject,
    action: objc2::runtime::Sel,
) -> Retained<NSButton> {
    let btn = if let Some(img) = NSImage::imageWithSystemSymbolName_accessibilityDescription(
        &NSString::from_str(symbol),
        Some(&NSString::from_str(fallback_title)),
    ) {
        unsafe { NSButton::buttonWithImage_target_action(&img, Some(target), Some(action), mtm) }
    } else {
        unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(fallback_title),
                Some(target),
                Some(action),
                mtm,
            )
        }
    };
    btn.setBezelStyle(NSBezelStyle::AccessoryBarAction);
    btn.setBordered(false);
    btn.setTranslatesAutoresizingMaskIntoConstraints(false);
    btn
}

fn make_vibrant_bar(
    mtm: MainThreadMarker,
    material: NSVisualEffectMaterial,
) -> Retained<NSVisualEffectView> {
    let v = NSVisualEffectView::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(1280.0, 38.0)),
    );
    v.setMaterial(material);
    v.setBlendingMode(NSVisualEffectBlendingMode::WithinWindow);
    v.setState(NSVisualEffectState::FollowsWindowActiveState);
    v.setTranslatesAutoresizingMaskIntoConstraints(false);
    v
}

pub fn run(opts: LaunchOptions) -> Result<(), String> {
    let mtm = MainThreadMarker::new()
        .ok_or_else(|| "browsish-desktop must run on the main thread".to_owned())?;

    let app = NSApplication::sharedApplication(mtm);
    app.setActivationPolicy(NSApplicationActivationPolicy::Regular);

    let action_target = BrowsishActionTarget::new(mtm);
    app.setDelegate(Some(ProtocolObject::from_ref(&*action_target)));

    let main_menu = build_main_menu(mtm, &action_target);
    app.setMainMenu(Some(&main_menu));

    let metal = MetalSkiaContext::new()?;
    let metal_view = BrowsishMetalView::new(mtm, metal.layer());
    metal_view.setTranslatesAutoresizingMaskIntoConstraints(false);

    let style = NSWindowStyleMask::Titled
        | NSWindowStyleMask::Closable
        | NSWindowStyleMask::Miniaturizable
        | NSWindowStyleMask::Resizable
        | NSWindowStyleMask::FullSizeContentView;
    let frame = CGRect::new(CGPoint::new(120.0, 120.0), CGSize::new(1280.0, 840.0));
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            mtm.alloc(),
            frame,
            style,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    window.setTitle(&NSString::from_str("Browsish"));
    window.setTitleVisibility(NSWindowTitleVisibility::Hidden);
    window.setTitlebarAppearsTransparent(true);
    window.setMovableByWindowBackground(true);
    window.setMinSize(CGSize::new(520.0, 380.0));
    window.setDelegate(Some(ProtocolObject::from_ref(&*action_target)));
    window.center();

    let root = window
        .contentView()
        .ok_or_else(|| "NSWindow has no contentView".to_owned())?;

    let target_obj: &AnyObject = &action_target;

    // --- Row 1: Tab strip integrated beside traffic lights ---
    let tab_bar = make_vibrant_bar(mtm, NSVisualEffectMaterial::Titlebar);
    let tab_strip_stack = NSStackView::new(mtm);
    tab_strip_stack.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    tab_strip_stack.setSpacing(4.0);
    tab_strip_stack.setTranslatesAutoresizingMaskIntoConstraints(false);

    let new_tab_btn = symbol_button(mtm, "plus", "+", target_obj, sel!(onNewTab:));
    let status_btn = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str("Connect…"),
            Some(target_obj),
            Some(sel!(onStatusClicked:)),
            mtm,
        )
    };
    status_btn.setBezelStyle(NSBezelStyle::AccessoryBarAction);
    status_btn.setFont(Some(&NSFont::systemFontOfSize(11.5)));
    status_btn.setTranslatesAutoresizingMaskIntoConstraints(false);

    tab_bar.addSubview(&tab_strip_stack);
    tab_bar.addSubview(&new_tab_btn);
    tab_bar.addSubview(&status_btn);

    // --- Row 2: Native browser toolbar (Back / Forward / Reload / URL field) ---
    let toolbar = make_vibrant_bar(mtm, NSVisualEffectMaterial::HeaderView);
    let back_btn = symbol_button(mtm, "chevron.left", "◀", target_obj, sel!(onBack:));
    let fwd_btn = symbol_button(mtm, "chevron.right", "▶", target_obj, sel!(onForward:));
    let reload_btn = symbol_button(mtm, "arrow.clockwise", "↻", target_obj, sel!(onReload:));
    back_btn.setEnabled(false);
    fwd_btn.setEnabled(false);

    let url_field = NSTextField::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(600.0, 26.0)),
    );
    url_field.setBezelStyle(NSTextFieldBezelStyle::RoundedBezel);
    url_field.setPlaceholderString(Some(&NSString::from_str("Enter URL or search…")));
    url_field.setFont(Some(&NSFont::systemFontOfSize(13.0)));
    url_field.setTranslatesAutoresizingMaskIntoConstraints(false);
    unsafe {
        url_field.setDelegate(Some(ProtocolObject::from_ref(&*action_target)));
        url_field.setTarget(Some(target_obj));
        url_field.setAction(Some(sel!(onUrlSubmit:)));
    }
    url_field.setContentHuggingPriority_forOrientation(
        100.0 as NSLayoutPriority,
        objc2_app_kit::NSLayoutConstraintOrientation::Horizontal,
    );

    toolbar.addSubview(&back_btn);
    toolbar.addSubview(&fwd_btn);
    toolbar.addSubview(&reload_btn);
    toolbar.addSubview(&url_field);

    // Hairline separator
    let sep = NSBox::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(1280.0, 1.0)),
    );
    sep.setBoxType(NSBoxType::Separator);
    sep.setTranslatesAutoresizingMaskIntoConstraints(false);

    // --- Row 3: Collapsible Find bar (Cmd+F) ---
    let find_bar = make_vibrant_bar(mtm, NSVisualEffectMaterial::HeaderView);
    find_bar.setHidden(true);

    let find_field = NSTextField::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(240.0, 22.0)),
    );
    find_field.setBezelStyle(NSTextFieldBezelStyle::RoundedBezel);
    find_field.setPlaceholderString(Some(&NSString::from_str("Find in page…")));
    find_field.setFont(Some(&NSFont::systemFontOfSize(12.5)));
    find_field.setTranslatesAutoresizingMaskIntoConstraints(false);
    unsafe {
        find_field.setDelegate(Some(ProtocolObject::from_ref(&*action_target)));
        find_field.setTarget(Some(target_obj));
        find_field.setAction(Some(sel!(onFindSubmit:)));
    }

    let find_count_label = NSTextField::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(64.0, 18.0)),
    );
    find_count_label.setEditable(false);
    find_count_label.setBordered(false);
    find_count_label.setDrawsBackground(false);
    find_count_label.setFont(Some(&NSFont::systemFontOfSize(11.5)));
    find_count_label.setTextColor(Some(&NSColor::secondaryLabelColor()));
    find_count_label.setTranslatesAutoresizingMaskIntoConstraints(false);

    let find_prev_btn = symbol_button(mtm, "chevron.up", "▲", target_obj, sel!(onFindPrev:));
    let find_next_btn = symbol_button(mtm, "chevron.down", "▼", target_obj, sel!(onFindNext:));
    let find_close_btn = symbol_button(mtm, "xmark", "✕", target_obj, sel!(onCloseFind:));

    find_bar.addSubview(&find_field);
    find_bar.addSubview(&find_count_label);
    find_bar.addSubview(&find_prev_btn);
    find_bar.addSubview(&find_next_btn);
    find_bar.addSubview(&find_close_btn);

    // Add top-level rows to window contentView
    root.addSubview(&tab_bar);
    root.addSubview(&toolbar);
    root.addSubview(&sep);
    root.addSubview(&find_bar);
    root.addSubview(&metal_view);

    let find_bar_height = find_bar.heightAnchor().constraintEqualToConstant(0.0);

    // Activate Auto Layout constraints
    let constraints: Vec<Retained<NSLayoutConstraint>> = vec![
        // Tab bar pinned to top
        tab_bar.topAnchor().constraintEqualToAnchor(&root.topAnchor()),
        tab_bar.leadingAnchor().constraintEqualToAnchor(&root.leadingAnchor()),
        tab_bar.trailingAnchor().constraintEqualToAnchor(&root.trailingAnchor()),
        tab_bar.heightAnchor().constraintEqualToConstant(38.0),
        // Inside tab bar (78pt left inset for macOS traffic lights)
        tab_strip_stack
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&tab_bar.leadingAnchor(), 78.0),
        tab_strip_stack
            .centerYAnchor()
            .constraintEqualToAnchor(&tab_bar.centerYAnchor()),
        new_tab_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&tab_strip_stack.trailingAnchor(), 6.0),
        new_tab_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&tab_bar.centerYAnchor()),
        new_tab_btn.widthAnchor().constraintEqualToConstant(26.0),
        new_tab_btn.heightAnchor().constraintEqualToConstant(24.0),
        status_btn
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&tab_bar.trailingAnchor(), -10.0),
        status_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&tab_bar.centerYAnchor()),
        new_tab_btn
            .trailingAnchor()
            .constraintLessThanOrEqualToAnchor_constant(&status_btn.leadingAnchor(), -8.0),
        // Toolbar below tab bar
        toolbar
            .topAnchor()
            .constraintEqualToAnchor(&tab_bar.bottomAnchor()),
        toolbar.leadingAnchor().constraintEqualToAnchor(&root.leadingAnchor()),
        toolbar
            .trailingAnchor()
            .constraintEqualToAnchor(&root.trailingAnchor()),
        toolbar.heightAnchor().constraintEqualToConstant(38.0),
        // Inside toolbar
        back_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&toolbar.leadingAnchor(), 10.0),
        back_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&toolbar.centerYAnchor()),
        back_btn.widthAnchor().constraintEqualToConstant(28.0),
        back_btn.heightAnchor().constraintEqualToConstant(26.0),
        fwd_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&back_btn.trailingAnchor(), 2.0),
        fwd_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&toolbar.centerYAnchor()),
        fwd_btn.widthAnchor().constraintEqualToConstant(28.0),
        fwd_btn.heightAnchor().constraintEqualToConstant(26.0),
        reload_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&fwd_btn.trailingAnchor(), 2.0),
        reload_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&toolbar.centerYAnchor()),
        reload_btn.widthAnchor().constraintEqualToConstant(28.0),
        reload_btn.heightAnchor().constraintEqualToConstant(26.0),
        url_field
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&reload_btn.trailingAnchor(), 8.0),
        url_field
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&toolbar.trailingAnchor(), -12.0),
        url_field
            .centerYAnchor()
            .constraintEqualToAnchor(&toolbar.centerYAnchor()),
        // Hairline separator
        sep.topAnchor().constraintEqualToAnchor(&toolbar.bottomAnchor()),
        sep.leadingAnchor().constraintEqualToAnchor(&root.leadingAnchor()),
        sep.trailingAnchor().constraintEqualToAnchor(&root.trailingAnchor()),
        sep.heightAnchor().constraintEqualToConstant(1.0),
        // Find bar below separator
        find_bar
            .topAnchor()
            .constraintEqualToAnchor(&sep.bottomAnchor()),
        find_bar.leadingAnchor().constraintEqualToAnchor(&root.leadingAnchor()),
        find_bar
            .trailingAnchor()
            .constraintEqualToAnchor(&root.trailingAnchor()),
        find_bar_height.clone(),
        // Inside find bar
        find_field
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&find_bar.leadingAnchor(), 12.0),
        find_field
            .centerYAnchor()
            .constraintEqualToAnchor(&find_bar.centerYAnchor()),
        find_field.widthAnchor().constraintEqualToConstant(260.0),
        find_count_label
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&find_field.trailingAnchor(), 8.0),
        find_count_label
            .centerYAnchor()
            .constraintEqualToAnchor(&find_bar.centerYAnchor()),
        find_prev_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&find_count_label.trailingAnchor(), 6.0),
        find_prev_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&find_bar.centerYAnchor()),
        find_prev_btn.widthAnchor().constraintEqualToConstant(24.0),
        find_next_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&find_prev_btn.trailingAnchor(), 2.0),
        find_next_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&find_bar.centerYAnchor()),
        find_next_btn.widthAnchor().constraintEqualToConstant(24.0),
        find_close_btn
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&find_bar.trailingAnchor(), -10.0),
        find_close_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&find_bar.centerYAnchor()),
        find_close_btn.widthAnchor().constraintEqualToConstant(24.0),
        // Metal Skia viewport fills all remaining space
        metal_view
            .topAnchor()
            .constraintEqualToAnchor(&find_bar.bottomAnchor()),
        metal_view
            .leadingAnchor()
            .constraintEqualToAnchor(&root.leadingAnchor()),
        metal_view
            .trailingAnchor()
            .constraintEqualToAnchor(&root.trailingAnchor()),
        metal_view
            .bottomAnchor()
            .constraintEqualToAnchor(&root.bottomAnchor()),
    ];
    for c in &constraints {
        c.setActive(true);
    }

    // Spawn background Tokio BVS transport waking AppKit main queue directly via GCD.
    let wake_ui = Arc::new(|| {
        DispatchQueue::main().exec_async(|| {
            with_app(|app| app.drain_transport());
        });
    });
    let init_dpr = (window.backingScaleFactor() as f32).max(1.0);
    let (transport, transport_rx) = TransportHandle::spawn((1280.0, 763.0, init_dpr), wake_ui);

    let config = DesktopConfig::load();
    let initial_remote = opts
        .remote_url
        .or_else(|| config.last_remote_url.clone())
        .unwrap_or_else(|| DEFAULT_REMOTE_HOST.to_owned());

    let hud_font = AppState::make_hud_font();
    let find_bar_view: Retained<NSView> = Retained::into_super(find_bar);

    let state = AppState {
        mtm,
        config,
        endpoint: None,
        transport,
        transport_rx,
        renderer: BvsRenderer::new(),
        metal,
        window: window.clone(),
        metal_view: metal_view.clone(),
        url_field,
        back_btn,
        fwd_btn,
        reload_btn,
        status_btn,
        tab_strip_stack,
        tab_buttons: Vec::new(),
        find_field,
        find_count_label,
        find_bar_height,
        find_bar_view,
        find_open: false,
        action_target: action_target.clone(),
        conn_state: ConnectionState::Disconnected,
        cloud_session: None,
        cloud_instances: Vec::new(),
        active_cloud_slug: None,
        tabs: Vec::new(),
        active_tab_id: 0,
        current_url: String::new(),
        current_title: String::new(),
        can_go_back: false,
        can_go_forward: false,
        is_loading: false,
        input_seq: 0,
        pending_scroll: None,
        last_scroll_flush: Instant::now(),
        last_move_sent: Instant::now(),
        last_pointer_view: None,
        last_context_menu: None,
        last_select_options: Vec::new(),
        last_viewport_sent: (0.0, 0.0, init_dpr),
        show_hud: opts.show_hud,
        hud_font,
    };
    install_app_state(state);

    // 60Hz lightweight tick timer for 30Hz wire scroll flush + 120ms scroll quiescence reconciliation.
    let _timer = unsafe {
        NSTimer::scheduledTimerWithTimeInterval_target_selector_userInfo_repeats(
            1.0 / 60.0,
            &action_target,
            sel!(onTick:),
            None,
            true,
        )
    };

    window.makeKeyAndOrderFront(None);
    window.makeFirstResponder(Some(&metal_view));
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);

    // Connect immediately to CLI URL, saved URL, or default https://browsish.semistrict.com.
    let initial_page = opts.initial_page_url;
    DispatchQueue::main().exec_async(move || {
        with_app(|app| {
            app.sync_viewport_if_changed();
            if let Err(err) = app.connect_remote(&initial_remote, initial_page) {
                app.conn_state = ConnectionState::Error(err);
                app.update_status_ui();
                app.render_now();
            }
        });
    });

    app.run();
    Ok(())
}
