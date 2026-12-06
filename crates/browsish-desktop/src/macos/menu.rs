use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Sel};
use objc2::{MainThreadMarker, sel};
use objc2_app_kit::{NSEventModifierFlags, NSMenu, NSMenuItem};
use objc2_foundation::NSString;

use crate::macos::actions::BrowsishActionTarget;

fn make_item(
    mtm: MainThreadMarker,
    title: &str,
    action: Option<Sel>,
    key_equiv: &str,
    target: Option<&AnyObject>,
    mods: Option<NSEventModifierFlags>,
) -> Retained<NSMenuItem> {
    let item = unsafe {
        NSMenuItem::initWithTitle_action_keyEquivalent(
            mtm.alloc(),
            &NSString::from_str(title),
            action,
            &NSString::from_str(key_equiv),
        )
    };
    if let Some(t) = target {
        unsafe { item.setTarget(Some(t)) };
    }
    if let Some(m) = mods {
        item.setKeyEquivalentModifierMask(m);
    }
    item
}

pub fn build_main_menu(
    mtm: MainThreadMarker,
    target: &BrowsishActionTarget,
) -> Retained<NSMenu> {
    let target_obj: &AnyObject = target;
    let main_menu = NSMenu::new(mtm);

    // 1. Browsish app menu
    let app_item = NSMenuItem::new(mtm);
    let app_menu = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str("Browsish"));
    app_menu.addItem(&make_item(
        mtm,
        "Connect to Remote…",
        Some(sel!(onConnectRemote:)),
        "k",
        Some(target_obj),
        None,
    ));
    app_menu.addItem(&make_item(
        mtm,
        "Disconnect",
        Some(sel!(onDisconnectRemote:)),
        "",
        Some(target_obj),
        None,
    ));
    app_menu.addItem(&NSMenuItem::separatorItem(mtm));
    app_menu.addItem(&make_item(
        mtm,
        "Hide Browsish",
        Some(sel!(hide:)),
        "h",
        None,
        None,
    ));
    app_menu.addItem(&make_item(
        mtm,
        "Quit Browsish",
        Some(sel!(terminate:)),
        "q",
        None,
        None,
    ));
    app_item.setSubmenu(Some(&app_menu));
    main_menu.addItem(&app_item);

    // 2. File menu (real browser tab shortcuts!)
    let file_item = NSMenuItem::new(mtm);
    let file_menu = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str("File"));
    file_menu.addItem(&make_item(
        mtm,
        "New Tab",
        Some(sel!(onNewTab:)),
        "t",
        Some(target_obj),
        None,
    ));
    file_menu.addItem(&make_item(
        mtm,
        "Close Tab",
        Some(sel!(onCloseTab:)),
        "w",
        Some(target_obj),
        None,
    ));
    file_menu.addItem(&NSMenuItem::separatorItem(mtm));
    file_menu.addItem(&make_item(
        mtm,
        "Open Location…",
        Some(sel!(onFocusUrlBar:)),
        "l",
        Some(target_obj),
        None,
    ));
    file_item.setSubmenu(Some(&file_menu));
    main_menu.addItem(&file_item);

    // 3. Edit menu (routes via First Responder so URL/Find fields AND remote page both work!)
    let edit_item = NSMenuItem::new(mtm);
    let edit_menu = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str("Edit"));
    edit_menu.addItem(&make_item(mtm, "Undo", Some(sel!(undo:)), "z", None, None));
    edit_menu.addItem(&make_item(
        mtm,
        "Redo",
        Some(sel!(redo:)),
        "Z",
        None,
        Some(NSEventModifierFlags::Command | NSEventModifierFlags::Shift),
    ));
    edit_menu.addItem(&NSMenuItem::separatorItem(mtm));
    edit_menu.addItem(&make_item(mtm, "Cut", Some(sel!(cut:)), "x", None, None));
    edit_menu.addItem(&make_item(mtm, "Copy", Some(sel!(copy:)), "c", None, None));
    edit_menu.addItem(&make_item(
        mtm,
        "Paste",
        Some(sel!(paste:)),
        "v",
        None,
        None,
    ));
    edit_menu.addItem(&make_item(
        mtm,
        "Select All",
        Some(sel!(selectAll:)),
        "a",
        None,
        None,
    ));
    edit_menu.addItem(&NSMenuItem::separatorItem(mtm));
    edit_menu.addItem(&make_item(
        mtm,
        "Find…",
        Some(sel!(onToggleFind:)),
        "f",
        Some(target_obj),
        None,
    ));
    edit_menu.addItem(&make_item(
        mtm,
        "Find Next",
        Some(sel!(onFindNext:)),
        "g",
        Some(target_obj),
        None,
    ));
    edit_menu.addItem(&make_item(
        mtm,
        "Find Previous",
        Some(sel!(onFindPrev:)),
        "G",
        Some(target_obj),
        Some(NSEventModifierFlags::Command | NSEventModifierFlags::Shift),
    ));
    edit_item.setSubmenu(Some(&edit_menu));
    main_menu.addItem(&edit_item);

    // 4. View menu
    let view_item = NSMenuItem::new(mtm);
    let view_menu = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str("View"));
    view_menu.addItem(&make_item(
        mtm,
        "Toggle Sidebar",
        Some(sel!(onToggleSidebar:)),
        "\\",
        Some(target_obj),
        None,
    ));
    view_menu.addItem(&NSMenuItem::separatorItem(mtm));
    view_menu.addItem(&make_item(
        mtm,
        "Reload This Page",
        Some(sel!(onReload:)),
        "r",
        Some(target_obj),
        None,
    ));
    view_menu.addItem(&make_item(
        mtm,
        "Back",
        Some(sel!(onBack:)),
        "[",
        Some(target_obj),
        None,
    ));
    view_menu.addItem(&make_item(
        mtm,
        "Forward",
        Some(sel!(onForward:)),
        "]",
        Some(target_obj),
        None,
    ));
    view_menu.addItem(&NSMenuItem::separatorItem(mtm));
    view_menu.addItem(&make_item(
        mtm,
        "Zoom In",
        Some(sel!(onZoomIn:)),
        "=",
        Some(target_obj),
        None,
    ));
    view_menu.addItem(&make_item(
        mtm,
        "Zoom Out",
        Some(sel!(onZoomOut:)),
        "-",
        Some(target_obj),
        None,
    ));
    view_menu.addItem(&make_item(
        mtm,
        "Actual Size",
        Some(sel!(onZoomReset:)),
        "0",
        Some(target_obj),
        None,
    ));
    view_menu.addItem(&NSMenuItem::separatorItem(mtm));
    view_menu.addItem(&make_item(
        mtm,
        "Toggle Performance HUD",
        Some(sel!(onToggleHud:)),
        "i",
        Some(target_obj),
        Some(NSEventModifierFlags::Command | NSEventModifierFlags::Option),
    ));
    view_item.setSubmenu(Some(&view_menu));
    main_menu.addItem(&view_item);

    // 5. Window menu (with Cmd+1..9 tab switching!)
    let win_item = NSMenuItem::new(mtm);
    let win_menu = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str("Window"));
    win_menu.addItem(&make_item(
        mtm,
        "Minimize",
        Some(sel!(performMiniaturize:)),
        "m",
        None,
        None,
    ));
    win_menu.addItem(&make_item(
        mtm,
        "Zoom",
        Some(sel!(performZoom:)),
        "",
        None,
        None,
    ));
    win_menu.addItem(&NSMenuItem::separatorItem(mtm));
    for i in 0..9 {
        let key = format!("{}", i + 1);
        let item = make_item(
            mtm,
            &format!("Select Tab {}", i + 1),
            Some(sel!(onSelectTabByTag:)),
            &key,
            Some(target_obj),
            None,
        );
        item.setTag(i as isize);
        win_menu.addItem(&item);
    }
    win_item.setSubmenu(Some(&win_menu));
    main_menu.addItem(&win_item);

    main_menu
}
