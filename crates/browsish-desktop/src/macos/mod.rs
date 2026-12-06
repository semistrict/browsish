pub mod actions;
pub mod menu;
pub mod metal;
pub mod metal_view;
pub mod state;
pub mod surface_view;
pub mod titlebar_view;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{MainThreadMarker, sel};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSBezelStyle, NSBox,
    NSBoxType, NSButton, NSColor, NSFont, NSImage, NSImageScaling, NSImageView, NSLayoutAttribute,
    NSLayoutConstraint, NSLayoutPriority, NSScrollView, NSStackView, NSTextField,
    NSTextFieldBezelStyle, NSUserInterfaceLayoutOrientation, NSView, NSVisualEffectBlendingMode,
    NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView, NSWindow, NSWindowStyleMask,
    NSWindowTitleVisibility,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSString, NSTimer};

use crate::config::{DEFAULT_REMOTE_HOST, DesktopConfig};
use crate::exit_node::ExitNodeHandle;
use crate::macos::actions::BrowsishActionTarget;
use crate::macos::menu::build_main_menu;
use crate::macos::metal::MetalSkiaContext;
use crate::macos::metal_view::BrowsishMetalView;
use crate::macos::state::{
    AppState, SIDE_PANEL_EXPANDED_WIDTH, SIDEBAR_EXPANDED_WIDTH, install_app_state, with_app,
};
use crate::macos::titlebar_view::{BrowsishFlippedView, BrowsishTitlebarView};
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
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(240.0, 38.0)),
    );
    v.setMaterial(material);
    v.setBlendingMode(NSVisualEffectBlendingMode::WithinWindow);
    v.setState(NSVisualEffectState::FollowsWindowActiveState);
    v.setTranslatesAutoresizingMaskIntoConstraints(false);
    v
}

pub fn run(opts: LaunchOptions) -> Result<(), String> {
    let mtm = MainThreadMarker::new()
        .ok_or_else(|| "Browsish must run on the main thread".to_owned())?;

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
    let frame = CGRect::new(CGPoint::new(100.0, 100.0), CGSize::new(1360.0, 860.0));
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
    window.setMinSize(CGSize::new(560.0, 380.0));
    window.setDelegate(Some(ProtocolObject::from_ref(&*action_target)));
    window.center();

    let root = window
        .contentView()
        .ok_or_else(|| "NSWindow has no contentView".to_owned())?;
    let target_obj: &AnyObject = &action_target;

    // --- Unified 42pt Top Chrome Bar (double-click to maximize, drag to move) ---
    let titlebar = BrowsishTitlebarView::new(mtm);
    let sidebar_toggle_btn = symbol_button(
        mtm,
        "sidebar.left",
        "◧",
        target_obj,
        sel!(onToggleSidebar:),
    );
    let back_btn = symbol_button(mtm, "chevron.left", "◀", target_obj, sel!(onBack:));
    let fwd_btn = symbol_button(mtm, "chevron.right", "▶", target_obj, sel!(onForward:));
    let reload_btn = symbol_button(mtm, "arrow.clockwise", "↻", target_obj, sel!(onReload:));
    back_btn.setEnabled(false);
    fwd_btn.setEnabled(false);

    let url_field = NSTextField::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(540.0, 26.0)),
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

    // Extension action toolbar strip + puzzle overflow menu button
    let ext_strip_stack = NSStackView::new(mtm);
    ext_strip_stack.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    ext_strip_stack.setSpacing(2.0);
    ext_strip_stack.setTranslatesAutoresizingMaskIntoConstraints(false);
    ext_strip_stack.setContentHuggingPriority_forOrientation(
        750.0 as NSLayoutPriority,
        objc2_app_kit::NSLayoutConstraintOrientation::Horizontal,
    );

    let ext_menu_btn = symbol_button(
        mtm,
        "puzzlepiece.extension",
        "🧩",
        target_obj,
        sel!(onExtensionsMenuClick:),
    );
    ext_menu_btn.setToolTip(Some(&NSString::from_str("Extensions")));

    let exit_node_btn = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str("Exit: Direct"),
            Some(target_obj),
            Some(sel!(onExitNodeClicked:)),
            mtm,
        )
    };
    exit_node_btn.setBezelStyle(NSBezelStyle::AccessoryBarAction);
    exit_node_btn.setFont(Some(&NSFont::systemFontOfSize(11.5)));
    exit_node_btn.setTranslatesAutoresizingMaskIntoConstraints(false);
    exit_node_btn.setContentCompressionResistancePriority_forOrientation(
        850.0 as NSLayoutPriority,
        objc2_app_kit::NSLayoutConstraintOrientation::Horizontal,
    );
    exit_node_btn.setToolTip(Some(&NSString::from_str(
        "Use this Mac as an exit node for the active cloud browser (no Tailscale needed)",
    )));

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
    status_btn.setContentCompressionResistancePriority_forOrientation(
        900.0 as NSLayoutPriority,
        objc2_app_kit::NSLayoutConstraintOrientation::Horizontal,
    );

    titlebar.addSubview(&sidebar_toggle_btn);
    titlebar.addSubview(&back_btn);
    titlebar.addSubview(&fwd_btn);
    titlebar.addSubview(&reload_btn);
    titlebar.addSubview(&url_field);
    titlebar.addSubview(&ext_strip_stack);
    titlebar.addSubview(&ext_menu_btn);
    titlebar.addSubview(&exit_node_btn);
    titlebar.addSubview(&status_btn);

    let top_sep = NSBox::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(1360.0, 1.0)),
    );
    top_sep.setBoxType(NSBoxType::Separator);
    top_sep.setTranslatesAutoresizingMaskIntoConstraints(false);

    // --- Collapsible Left Sidebar (clipped outer container + fixed-width sliding inner view) ---
    let sidebar_vfx = make_vibrant_bar(mtm, NSVisualEffectMaterial::Sidebar);
    sidebar_vfx.setWantsLayer(true);
    if let Some(layer) = sidebar_vfx.layer() {
        layer.setMasksToBounds(true);
    }

    let sidebar_inner = NSView::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(SIDEBAR_EXPANDED_WIDTH, 700.0)),
    );
    sidebar_inner.setTranslatesAutoresizingMaskIntoConstraints(false);
    sidebar_vfx.addSubview(&sidebar_inner);

    let sidebar_hdr_label = NSTextField::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(140.0, 16.0)),
    );
    sidebar_hdr_label.setEditable(false);
    sidebar_hdr_label.setBordered(false);
    sidebar_hdr_label.setDrawsBackground(false);
    sidebar_hdr_label.setStringValue(&NSString::from_str("BROWSERS"));
    sidebar_hdr_label.setFont(Some(&NSFont::boldSystemFontOfSize(10.5)));
    sidebar_hdr_label.setTextColor(Some(&NSColor::secondaryLabelColor()));
    sidebar_hdr_label.setTranslatesAutoresizingMaskIntoConstraints(false);

    let add_browser_btn = symbol_button(
        mtm,
        "plus.rectangle.on.rectangle",
        "+",
        target_obj,
        sel!(onCreateCloudInstance:),
    );
    add_browser_btn.setToolTip(Some(&NSString::from_str("New Cloud Browser")));

    let sidebar_scroll = NSScrollView::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(SIDEBAR_EXPANDED_WIDTH, 700.0)),
    );
    sidebar_scroll.setDrawsBackground(false);
    sidebar_scroll.setHasVerticalScroller(true);
    sidebar_scroll.setHasHorizontalScroller(false);
    sidebar_scroll.setTranslatesAutoresizingMaskIntoConstraints(false);

    let sidebar_doc = BrowsishFlippedView::new(mtm);
    let sidebar_stack = NSStackView::new(mtm);
    sidebar_stack.setOrientation(NSUserInterfaceLayoutOrientation::Vertical);
    sidebar_stack.setAlignment(NSLayoutAttribute::Leading);
    sidebar_stack.setSpacing(2.0);
    sidebar_stack.setTranslatesAutoresizingMaskIntoConstraints(false);
    sidebar_doc.addSubview(&sidebar_stack);
    sidebar_scroll.setDocumentView(Some(&sidebar_doc));

    sidebar_inner.addSubview(&sidebar_hdr_label);
    sidebar_inner.addSubview(&add_browser_btn);
    sidebar_inner.addSubview(&sidebar_scroll);

    let sidebar_sep_box = NSBox::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(1.0, 700.0)),
    );
    sidebar_sep_box.setBoxType(NSBoxType::Separator);
    sidebar_sep_box.setTranslatesAutoresizingMaskIntoConstraints(false);

    // --- Docked Right Extension Side Panel (clipped outer container + fixed-width inner view) ---
    let side_panel_vfx = make_vibrant_bar(mtm, NSVisualEffectMaterial::Sidebar);
    side_panel_vfx.setWantsLayer(true);
    if let Some(layer) = side_panel_vfx.layer() {
        layer.setMasksToBounds(true);
    }
    side_panel_vfx.setHidden(true);

    let side_panel_inner = NSView::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(SIDE_PANEL_EXPANDED_WIDTH, 700.0)),
    );
    side_panel_inner.setTranslatesAutoresizingMaskIntoConstraints(false);
    side_panel_vfx.addSubview(&side_panel_inner);

    let side_panel_icon = NSImageView::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(16.0, 16.0)),
    );
    side_panel_icon.setImageScaling(NSImageScaling::ScaleProportionallyDown);
    side_panel_icon.setTranslatesAutoresizingMaskIntoConstraints(false);

    let side_panel_title = NSTextField::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(220.0, 18.0)),
    );
    side_panel_title.setEditable(false);
    side_panel_title.setBordered(false);
    side_panel_title.setDrawsBackground(false);
    side_panel_title.setStringValue(&NSString::from_str("Side Panel"));
    side_panel_title.setFont(Some(&NSFont::boldSystemFontOfSize(12.5)));
    side_panel_title.setTranslatesAutoresizingMaskIntoConstraints(false);

    let side_panel_close_btn =
        symbol_button(mtm, "xmark", "✕", target_obj, sel!(onCloseSidePanel:));

    let side_panel_hdr_sep = NSBox::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(SIDE_PANEL_EXPANDED_WIDTH, 1.0)),
    );
    side_panel_hdr_sep.setBoxType(NSBoxType::Separator);
    side_panel_hdr_sep.setTranslatesAutoresizingMaskIntoConstraints(false);

    let side_panel_host = NSView::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(SIDE_PANEL_EXPANDED_WIDTH, 660.0)),
    );
    side_panel_host.setTranslatesAutoresizingMaskIntoConstraints(false);

    side_panel_inner.addSubview(&side_panel_icon);
    side_panel_inner.addSubview(&side_panel_title);
    side_panel_inner.addSubview(&side_panel_close_btn);
    side_panel_inner.addSubview(&side_panel_hdr_sep);
    side_panel_inner.addSubview(&side_panel_host);

    let side_panel_sep_box = NSBox::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(1.0, 700.0)),
    );
    side_panel_sep_box.setBoxType(NSBoxType::Separator);
    side_panel_sep_box.setTranslatesAutoresizingMaskIntoConstraints(false);
    side_panel_sep_box.setHidden(true);

    // --- Collapsible Find Bar (Cmd+F) ---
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

    // Mount all subviews into window root
    root.addSubview(&titlebar);
    root.addSubview(&top_sep);
    root.addSubview(&sidebar_vfx);
    root.addSubview(&sidebar_sep_box);
    root.addSubview(&find_bar);
    root.addSubview(&metal_view);
    root.addSubview(&side_panel_sep_box);
    root.addSubview(&side_panel_vfx);

    let sidebar_width = sidebar_vfx
        .widthAnchor()
        .constraintEqualToConstant(SIDEBAR_EXPANDED_WIDTH);
    let side_panel_width = side_panel_vfx.widthAnchor().constraintEqualToConstant(0.0);
    let find_bar_height = find_bar.heightAnchor().constraintEqualToConstant(0.0);

    let constraints: Vec<Retained<NSLayoutConstraint>> = vec![
        // Unified titlebar at top
        titlebar
            .topAnchor()
            .constraintEqualToAnchor(&root.topAnchor()),
        titlebar
            .leadingAnchor()
            .constraintEqualToAnchor(&root.leadingAnchor()),
        titlebar
            .trailingAnchor()
            .constraintEqualToAnchor(&root.trailingAnchor()),
        titlebar.heightAnchor().constraintEqualToConstant(42.0),
        // Inside titlebar (78pt left inset for traffic lights)
        sidebar_toggle_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&titlebar.leadingAnchor(), 78.0),
        sidebar_toggle_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        sidebar_toggle_btn
            .widthAnchor()
            .constraintEqualToConstant(28.0),
        sidebar_toggle_btn
            .heightAnchor()
            .constraintEqualToConstant(26.0),
        back_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&sidebar_toggle_btn.trailingAnchor(), 8.0),
        back_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        back_btn.widthAnchor().constraintEqualToConstant(26.0),
        back_btn.heightAnchor().constraintEqualToConstant(26.0),
        fwd_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&back_btn.trailingAnchor(), 2.0),
        fwd_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        fwd_btn.widthAnchor().constraintEqualToConstant(26.0),
        fwd_btn.heightAnchor().constraintEqualToConstant(26.0),
        reload_btn
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&fwd_btn.trailingAnchor(), 2.0),
        reload_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        reload_btn.widthAnchor().constraintEqualToConstant(26.0),
        reload_btn.heightAnchor().constraintEqualToConstant(26.0),
        url_field
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&reload_btn.trailingAnchor(), 10.0),
        url_field
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&ext_strip_stack.leadingAnchor(), -8.0),
        url_field
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        ext_strip_stack
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&ext_menu_btn.leadingAnchor(), -4.0),
        ext_strip_stack
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        ext_menu_btn
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&exit_node_btn.leadingAnchor(), -6.0),
        ext_menu_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        ext_menu_btn.widthAnchor().constraintEqualToConstant(26.0),
        ext_menu_btn.heightAnchor().constraintEqualToConstant(26.0),
        exit_node_btn
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&status_btn.leadingAnchor(), -6.0),
        exit_node_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        status_btn
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&titlebar.trailingAnchor(), -12.0),
        status_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&titlebar.centerYAnchor()),
        // Top separator
        top_sep
            .topAnchor()
            .constraintEqualToAnchor(&titlebar.bottomAnchor()),
        top_sep
            .leadingAnchor()
            .constraintEqualToAnchor(&root.leadingAnchor()),
        top_sep
            .trailingAnchor()
            .constraintEqualToAnchor(&root.trailingAnchor()),
        top_sep.heightAnchor().constraintEqualToConstant(1.0),
        // Collapsible left sidebar outer clip container
        sidebar_vfx
            .topAnchor()
            .constraintEqualToAnchor(&top_sep.bottomAnchor()),
        sidebar_vfx
            .leadingAnchor()
            .constraintEqualToAnchor(&root.leadingAnchor()),
        sidebar_vfx
            .bottomAnchor()
            .constraintEqualToAnchor(&root.bottomAnchor()),
        sidebar_width.clone(),
        // Fixed-width inner sidebar pinned to trailing edge so content slides smoothly off left
        sidebar_inner
            .topAnchor()
            .constraintEqualToAnchor(&sidebar_vfx.topAnchor()),
        sidebar_inner
            .bottomAnchor()
            .constraintEqualToAnchor(&sidebar_vfx.bottomAnchor()),
        sidebar_inner
            .trailingAnchor()
            .constraintEqualToAnchor(&sidebar_vfx.trailingAnchor()),
        sidebar_inner
            .widthAnchor()
            .constraintEqualToConstant(SIDEBAR_EXPANDED_WIDTH),
        // Inside sidebar_inner
        sidebar_hdr_label
            .topAnchor()
            .constraintEqualToAnchor_constant(&sidebar_inner.topAnchor(), 10.0),
        sidebar_hdr_label
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&sidebar_inner.leadingAnchor(), 12.0),
        add_browser_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&sidebar_hdr_label.centerYAnchor()),
        add_browser_btn
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&sidebar_inner.trailingAnchor(), -8.0),
        add_browser_btn.widthAnchor().constraintEqualToConstant(24.0),
        add_browser_btn
            .heightAnchor()
            .constraintEqualToConstant(22.0),
        sidebar_scroll
            .topAnchor()
            .constraintEqualToAnchor_constant(&sidebar_hdr_label.bottomAnchor(), 8.0),
        sidebar_scroll
            .leadingAnchor()
            .constraintEqualToAnchor(&sidebar_inner.leadingAnchor()),
        sidebar_scroll
            .trailingAnchor()
            .constraintEqualToAnchor(&sidebar_inner.trailingAnchor()),
        sidebar_scroll
            .bottomAnchor()
            .constraintEqualToAnchor(&sidebar_inner.bottomAnchor()),
        sidebar_doc
            .widthAnchor()
            .constraintEqualToAnchor(&sidebar_scroll.contentView().widthAnchor()),
        sidebar_stack
            .topAnchor()
            .constraintEqualToAnchor_constant(&sidebar_doc.topAnchor(), 2.0),
        sidebar_stack
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&sidebar_doc.leadingAnchor(), 6.0),
        sidebar_stack
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&sidebar_doc.trailingAnchor(), -6.0),
        sidebar_stack
            .bottomAnchor()
            .constraintEqualToAnchor_constant(&sidebar_doc.bottomAnchor(), -8.0),
        // Left sidebar vertical divider
        sidebar_sep_box
            .topAnchor()
            .constraintEqualToAnchor(&top_sep.bottomAnchor()),
        sidebar_sep_box
            .leadingAnchor()
            .constraintEqualToAnchor(&sidebar_vfx.trailingAnchor()),
        sidebar_sep_box
            .bottomAnchor()
            .constraintEqualToAnchor(&root.bottomAnchor()),
        sidebar_sep_box.widthAnchor().constraintEqualToConstant(1.0),
        // Right extension side panel outer clip container
        side_panel_vfx
            .topAnchor()
            .constraintEqualToAnchor(&top_sep.bottomAnchor()),
        side_panel_vfx
            .trailingAnchor()
            .constraintEqualToAnchor(&root.trailingAnchor()),
        side_panel_vfx
            .bottomAnchor()
            .constraintEqualToAnchor(&root.bottomAnchor()),
        side_panel_width.clone(),
        // Fixed-width inner side panel pinned to leading edge so content slides smoothly off right
        side_panel_inner
            .topAnchor()
            .constraintEqualToAnchor(&side_panel_vfx.topAnchor()),
        side_panel_inner
            .bottomAnchor()
            .constraintEqualToAnchor(&side_panel_vfx.bottomAnchor()),
        side_panel_inner
            .leadingAnchor()
            .constraintEqualToAnchor(&side_panel_vfx.leadingAnchor()),
        side_panel_inner
            .widthAnchor()
            .constraintEqualToConstant(SIDE_PANEL_EXPANDED_WIDTH),
        // Inside side_panel_inner
        side_panel_icon
            .topAnchor()
            .constraintEqualToAnchor_constant(&side_panel_inner.topAnchor(), 10.0),
        side_panel_icon
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&side_panel_inner.leadingAnchor(), 12.0),
        side_panel_icon
            .widthAnchor()
            .constraintEqualToConstant(16.0),
        side_panel_icon
            .heightAnchor()
            .constraintEqualToConstant(16.0),
        side_panel_title
            .centerYAnchor()
            .constraintEqualToAnchor(&side_panel_icon.centerYAnchor()),
        side_panel_title
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&side_panel_icon.trailingAnchor(), 8.0),
        side_panel_title
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&side_panel_close_btn.leadingAnchor(), -6.0),
        side_panel_close_btn
            .centerYAnchor()
            .constraintEqualToAnchor(&side_panel_icon.centerYAnchor()),
        side_panel_close_btn
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&side_panel_inner.trailingAnchor(), -8.0),
        side_panel_close_btn
            .widthAnchor()
            .constraintEqualToConstant(24.0),
        side_panel_hdr_sep
            .topAnchor()
            .constraintEqualToAnchor_constant(&side_panel_inner.topAnchor(), 36.0),
        side_panel_hdr_sep
            .leadingAnchor()
            .constraintEqualToAnchor(&side_panel_inner.leadingAnchor()),
        side_panel_hdr_sep
            .trailingAnchor()
            .constraintEqualToAnchor(&side_panel_inner.trailingAnchor()),
        side_panel_hdr_sep
            .heightAnchor()
            .constraintEqualToConstant(1.0),
        side_panel_host
            .topAnchor()
            .constraintEqualToAnchor(&side_panel_hdr_sep.bottomAnchor()),
        side_panel_host
            .leadingAnchor()
            .constraintEqualToAnchor(&side_panel_inner.leadingAnchor()),
        side_panel_host
            .trailingAnchor()
            .constraintEqualToAnchor(&side_panel_inner.trailingAnchor()),
        side_panel_host
            .bottomAnchor()
            .constraintEqualToAnchor(&side_panel_inner.bottomAnchor()),
        // Right side panel vertical divider
        side_panel_sep_box
            .topAnchor()
            .constraintEqualToAnchor(&top_sep.bottomAnchor()),
        side_panel_sep_box
            .trailingAnchor()
            .constraintEqualToAnchor(&side_panel_vfx.leadingAnchor()),
        side_panel_sep_box
            .bottomAnchor()
            .constraintEqualToAnchor(&root.bottomAnchor()),
        side_panel_sep_box
            .widthAnchor()
            .constraintEqualToConstant(1.0),
        // Find bar between left sidebar and right side panel
        find_bar
            .topAnchor()
            .constraintEqualToAnchor(&top_sep.bottomAnchor()),
        find_bar
            .leadingAnchor()
            .constraintEqualToAnchor(&sidebar_sep_box.trailingAnchor()),
        find_bar
            .trailingAnchor()
            .constraintEqualToAnchor(&side_panel_sep_box.leadingAnchor()),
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
        // Metal Skia viewport fills space between left sidebar and right side panel
        metal_view
            .topAnchor()
            .constraintEqualToAnchor(&find_bar.bottomAnchor()),
        metal_view
            .leadingAnchor()
            .constraintEqualToAnchor(&sidebar_sep_box.trailingAnchor()),
        metal_view
            .trailingAnchor()
            .constraintEqualToAnchor(&side_panel_sep_box.leadingAnchor()),
        metal_view
            .bottomAnchor()
            .constraintEqualToAnchor(&root.bottomAnchor()),
    ];
    for c in &constraints {
        c.setActive(true);
    }

    let wake_flag = Arc::new(AtomicBool::new(false));
    let wake_flag_cb = Arc::clone(&wake_flag);
    let wake_ui: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let wf = Arc::clone(&wake_flag_cb);
        DispatchQueue::main().exec_async(move || {
            if with_app(|app| app.drain_transport()).is_none() {
                wf.store(false, std::sync::atomic::Ordering::Release);
            }
        });
    });
    let init_dpr = (window.backingScaleFactor() as f32).max(1.0);
    let (transport, transport_rx) = TransportHandle::spawn(
        (1126.0, 817.0, init_dpr),
        Arc::clone(&wake_flag),
        Arc::clone(&wake_ui),
    );

    let exit_node = ExitNodeHandle::spawn(Arc::clone(&wake_ui));
    let config = DesktopConfig::load();
    let initial_remote = opts
        .remote_url
        .or_else(|| config.last_remote_url.clone())
        .unwrap_or_else(|| DEFAULT_REMOTE_HOST.to_owned());

    let hud_font = AppState::make_hud_font();
    let default_globe_icon = AppState::make_default_globe_icon();
    let find_bar_view: Retained<NSView> = Retained::into_super(find_bar);
    let sidebar_view: Retained<NSView> = Retained::into_super(sidebar_vfx);
    let sidebar_sep: Retained<NSView> = Retained::into_super(sidebar_sep_box);
    let side_panel_view: Retained<NSView> = Retained::into_super(side_panel_vfx);
    let side_panel_sep: Retained<NSView> = Retained::into_super(side_panel_sep_box);
    let now = Instant::now();

    let state = AppState {
        mtm,
        config,
        endpoint: None,
        transport,
        transport_rx,
        wake_flag,
        wake_ui,
        parked_sessions: HashMap::new(),
        renderer: BvsRenderer::new(),
        metal,
        window: window.clone(),
        metal_view: metal_view.clone(),
        url_field,
        back_btn,
        fwd_btn,
        reload_btn,
        ext_strip_stack,
        ext_toolbar_buttons: Vec::new(),
        ext_menu_btn,
        exit_node_btn,
        exit_node,
        last_exit_node_label: "Exit: Direct".to_owned(),
        status_btn,
        sidebar_view,
        sidebar_sep,
        sidebar_width,
        sidebar_stack,
        sidebar_rows: Vec::new(),
        sidebar_tab_targets: Vec::new(),
        sidebar_open: true,
        sidebar_anim: None,
        side_panel_view,
        side_panel_sep,
        side_panel_width,
        side_panel_title,
        side_panel_icon,
        side_panel_host,
        side_panel_open: false,
        side_panel_anim: None,
        extensions: Vec::new(),
        popup_surface: None,
        side_panel_surface: None,
        find_field,
        find_count_label,
        find_bar_height,
        find_bar_view,
        find_open: false,
        action_target: action_target.clone(),
        conn_state: ConnectionState::Disconnected,
        connect_started_at: now,
        conn_state_since: now,
        status_anim_ticks: 0,
        cloud_session: None,
        cloud_instances: Vec::new(),
        active_cloud_slug: None,
        cloud_instance_tabs: HashMap::new(),
        tabs: Vec::new(),
        active_tab_id: 0,
        favicon_cache: HashMap::new(),
        favicon_in_flight: HashSet::new(),
        default_globe_icon,
        current_url: String::new(),
        current_title: String::new(),
        can_go_back: false,
        can_go_forward: false,
        is_loading: false,
        input_seq: 0,
        pending_scroll: None,
        last_scroll_flush: now,
        last_move_sent: now,
        last_pointer_view: None,
        last_context_menu: None,
        last_select_options: Vec::new(),
        last_viewport_sent: (0.0, 0.0, init_dpr),
        show_hud: opts.show_hud,
        hud_font,
    };
    install_app_state(state);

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

    let initial_page = opts.initial_page_url;
    DispatchQueue::main().exec_async(move || {
        with_app(|app| {
            app.sync_viewport_if_changed();
            if let Err(err) = app.connect_remote(&initial_remote, initial_page) {
                app.conn_state = ConnectionState::Error(err);
                app.conn_state_since = Instant::now();
                app.update_status_ui();
                app.render_now(false);
            }
        });
    });

    app.run();
    Ok(())
}
