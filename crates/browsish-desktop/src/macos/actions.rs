use bvs_proto::{ClientMessage, KeyKind, NavActionKind};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Sel};
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSApplication, NSApplicationDelegate, NSButton, NSControl, NSControlTextEditingDelegate,
    NSMenuItem, NSTextFieldDelegate, NSTextView, NSWindowDelegate,
};
use objc2_foundation::{NSNotification, NSObject, NSObjectProtocol, NSString, NSTimer};

use crate::macos::state::{
    StatusClickOutcome, run_connect_remote_modal, run_create_cloud_instance_modal, with_app,
    write_clipboard,
};

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "BrowsishActionTarget"]
    pub struct BrowsishActionTarget;

    unsafe impl NSObjectProtocol for BrowsishActionTarget {}

    unsafe impl NSApplicationDelegate for BrowsishActionTarget {
        #[unsafe(method(applicationShouldTerminateAfterLastWindowClosed:))]
        fn should_terminate(&self, _sender: &NSApplication) -> bool {
            true
        }

        #[unsafe(method(applicationWillTerminate:))]
        fn will_terminate(&self, _notification: &NSNotification) {
            with_app(|app| {
                app.exit_node.configure(None, false);
            });
            // Brief grace window so the exit-node WebSocket Close frame flushes cleanly.
            std::thread::sleep(std::time::Duration::from_millis(120));
        }
    }

    unsafe impl NSWindowDelegate for BrowsishActionTarget {
        #[unsafe(method(windowDidResize:))]
        fn window_did_resize(&self, _notification: &NSNotification) {
            with_app(|app| {
                app.on_metal_view_resized();
                app.reposition_extension_popup();
            });
        }

        #[unsafe(method(windowDidMove:))]
        fn window_did_move(&self, _notification: &NSNotification) {
            with_app(|app| {
                app.reposition_extension_popup();
            });
        }

        #[unsafe(method(windowDidChangeBackingProperties:))]
        fn window_did_change_backing(&self, _notification: &NSNotification) {
            with_app(|app| {
                app.on_metal_view_resized();
            });
        }
    }

    unsafe impl NSControlTextEditingDelegate for BrowsishActionTarget {
        #[unsafe(method(controlTextDidChange:))]
        fn control_text_did_change(&self, notification: &NSNotification) {
            with_app(|app| {
                let Some(obj) = notification.object() else {
                    return;
                };
                let obj_ptr: *const AnyObject = &*obj;
                let find_ptr: *const AnyObject = (&*app.find_field) as *const _ as *const AnyObject;
                if obj_ptr == find_ptr {
                    app.find_query(true, false);
                }
            });
        }

        #[unsafe(method(control:textView:doCommandBySelector:))]
        fn control_do_command(
            &self,
            control: &NSControl,
            _text_view: &NSTextView,
            command_selector: Sel,
        ) -> bool {
            let handled = if command_selector == sel!(cancelOperation:) {
                with_app(|app| {
                    let ctrl_ptr: *const AnyObject = control as *const _ as *const AnyObject;
                    let find_ptr: *const AnyObject =
                        (&*app.find_field) as *const _ as *const AnyObject;
                    let url_ptr: *const AnyObject =
                        (&*app.url_field) as *const _ as *const AnyObject;
                    if ctrl_ptr == find_ptr {
                        app.set_find_open(false);
                        return true;
                    }
                    if ctrl_ptr == url_ptr {
                        app.url_field
                            .setStringValue(&NSString::from_str(&app.current_url));
                        app.focus_viewport();
                        return true;
                    }
                    false
                })
                .unwrap_or(false)
            } else {
                false
            };
            handled
        }
    }

    unsafe impl NSTextFieldDelegate for BrowsishActionTarget {}

    impl BrowsishActionTarget {
        #[unsafe(method(onTick:))]
        fn on_tick(&self, _timer: &NSTimer) {
            with_app(|app| app.tick());
        }

        #[unsafe(method(onBack:))]
        fn on_back(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.nav_action(NavActionKind::Back));
        }

        #[unsafe(method(onForward:))]
        fn on_forward(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.nav_action(NavActionKind::Forward));
        }

        #[unsafe(method(onReload:))]
        fn on_reload(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.nav_action(NavActionKind::Reload));
        }

        #[unsafe(method(onUrlSubmit:))]
        fn on_url_submit(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.navigate_from_url_bar());
        }

        #[unsafe(method(onFocusUrlBar:))]
        fn on_focus_url_bar(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.focus_url_bar());
        }

        #[unsafe(method(onNewTab:))]
        fn on_new_tab(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.create_tab("");
                app.focus_url_bar();
            });
        }

        #[unsafe(method(onCloseTab:))]
        fn on_close_tab(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.close_active_tab());
        }

        #[unsafe(method(onToggleSidebar:))]
        fn on_toggle_sidebar(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.toggle_sidebar());
        }

        #[unsafe(method(onSidebarTabClicked:))]
        fn on_sidebar_tab_clicked(&self, sender: &NSButton) {
            let idx = sender.tag();
            if idx >= 0 {
                with_app(|app| app.select_sidebar_tab(idx as usize));
            }
        }

        #[unsafe(method(onCloseTabByTag:))]
        fn on_close_tab_by_tag(&self, sender: &NSButton) {
            let tab_id = sender.tag() as u32;
            if tab_id != 0 {
                with_app(|app| app.close_tab(tab_id));
            }
        }

        #[unsafe(method(onSelectTabByTag:))]
        fn on_select_tab_by_tag(&self, sender: &NSMenuItem) {
            let idx = sender.tag();
            if idx >= 0 {
                with_app(|app| app.select_tab_by_index(idx as usize));
            }
        }

        #[unsafe(method(onStatusClicked:))]
        fn on_status_clicked(&self, _sender: Option<&AnyObject>) {
            match with_app(|app| app.prepare_status_click()) {
                Some(StatusClickOutcome::Menu(menu, pt, view)) => {
                    menu.popUpMenuPositioningItem_atLocation_inView(None, pt, Some(&view));
                }
                Some(StatusClickOutcome::PromptConnect { mtm, prefill }) => {
                    run_connect_remote_modal(mtm, &prefill);
                }
                None => {}
            }
        }

        #[unsafe(method(onExitNodeClicked:))]
        fn on_exit_node_clicked(&self, _sender: Option<&AnyObject>) {
            if let Some((menu, pt, view)) = with_app(|app| app.build_exit_node_menu()) {
                menu.popUpMenuPositioningItem_atLocation_inView(None, pt, Some(&view));
            }
        }

        #[unsafe(method(onToggleExitNode:))]
        fn on_toggle_exit_node(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.toggle_exit_node());
        }

        #[unsafe(method(onToggleExitNodeAllowLan:))]
        fn on_toggle_exit_node_allow_lan(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.toggle_exit_node_allow_lan());
        }

        #[unsafe(method(onSelectCloudInstance:))]
        fn on_select_cloud_instance(&self, sender: &AnyObject) {
            let idx: isize = unsafe { msg_send![sender, tag] };
            if idx >= 0 {
                with_app(|app| app.switch_cloud_instance(idx as usize, None));
            }
        }

        #[unsafe(method(onCreateCloudInstance:))]
        fn on_create_cloud_instance(&self, _sender: Option<&AnyObject>) {
            let prep = with_app(|app| app.prepare_create_cloud_instance());
            match prep {
                Some(Some((mtm, sess))) => run_create_cloud_instance_modal(mtm, sess),
                Some(None) => {
                    with_app(|app| {
                        app.create_tab("");
                        app.focus_url_bar();
                    });
                }
                None => {}
            }
        }

        #[unsafe(method(onSignOutCloud:))]
        fn on_sign_out_cloud(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.sign_out_cloud());
        }

        #[unsafe(method(onConnectRemote:))]
        fn on_connect_remote(&self, _sender: Option<&AnyObject>) {
            if let Some((mtm, prefill)) = with_app(|app| app.prepare_connect_remote()) {
                run_connect_remote_modal(mtm, &prefill);
            }
        }

        #[unsafe(method(onDisconnectRemote:))]
        fn on_disconnect_remote(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.disconnect_remote());
        }

        #[unsafe(method(onToggleFind:))]
        fn on_toggle_find(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.set_find_open(true));
        }

        #[unsafe(method(onCloseFind:))]
        fn on_close_find(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.set_find_open(false));
        }

        #[unsafe(method(onFindSubmit:))]
        fn on_find_submit(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.find_query(true, true));
        }

        #[unsafe(method(onFindNext:))]
        fn on_find_next(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                if !app.find_open {
                    app.set_find_open(true);
                } else {
                    app.find_query(true, true);
                }
            });
        }

        #[unsafe(method(onFindPrev:))]
        fn on_find_prev(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                if !app.find_open {
                    app.set_find_open(true);
                } else {
                    app.find_query(false, true);
                }
            });
        }

        #[unsafe(method(onZoomIn:))]
        fn on_zoom_in(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                let (vw, vh, _) = app.viewport_metrics();
                app.handle_zoom_factor(1.15, vw * 0.5, vh * 0.5);
            });
        }

        #[unsafe(method(onZoomOut:))]
        fn on_zoom_out(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                let (vw, vh, _) = app.viewport_metrics();
                app.handle_zoom_factor(1.0 / 1.15, vw * 0.5, vh * 0.5);
            });
        }

        #[unsafe(method(onZoomReset:))]
        fn on_zoom_reset(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.reset_zoom());
        }

        #[unsafe(method(onToggleHud:))]
        fn on_toggle_hud(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.show_hud = !app.show_hud;
                app.render_now(false);
            });
        }

        #[unsafe(method(ctxOpenLinkNewTab:))]
        fn ctx_open_link_new_tab(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                if let Some(ctx) = app.last_context_menu.clone() {
                    if !ctx.link_url.is_empty() {
                        app.create_tab(&ctx.link_url);
                    }
                }
            });
        }

        #[unsafe(method(ctxCopyLink:))]
        fn ctx_copy_link(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                if let Some(ctx) = &app.last_context_menu {
                    if !ctx.link_url.is_empty() {
                        write_clipboard(&ctx.link_url);
                    }
                }
            });
        }

        #[unsafe(method(ctxCopySelection:))]
        fn ctx_copy_selection(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                if let Some(ctx) = &app.last_context_menu {
                    if !ctx.selection_text.is_empty() {
                        write_clipboard(&ctx.selection_text);
                    }
                }
            });
        }

        #[unsafe(method(ctxPaste:))]
        fn ctx_paste(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.paste_from_clipboard());
        }

        #[unsafe(method(ctxSelectAll:))]
        fn ctx_select_all(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.send_key(KeyKind::Down, 8, "KeyA", "a", "");
                app.send_key(KeyKind::Up, 8, "KeyA", "a", "");
            });
        }

        #[unsafe(method(onSelectOption:))]
        fn on_select_option(&self, sender: &NSMenuItem) {
            let idx = sender.tag() as i32;
            with_app(|app| {
                app.transport
                    .send(ClientMessage::SelectOption { index: idx });
            });
        }

        #[unsafe(method(onExtensionToolbarClick:))]
        fn on_extension_toolbar_click(&self, sender: &NSButton) {
            let idx = sender.tag();
            if idx >= 0 {
                with_app(|app| app.click_toolbar_extension(idx as usize));
            }
        }

        #[unsafe(method(onExtensionsMenuClick:))]
        fn on_extensions_menu_click(&self, _sender: Option<&AnyObject>) {
            if let Some((menu, pt, view)) = with_app(|app| app.build_extensions_menu()) {
                menu.popUpMenuPositioningItem_atLocation_inView(None, pt, Some(&view));
            }
        }

        #[unsafe(method(onExtensionMenuAction:))]
        fn on_extension_menu_action(&self, sender: &NSMenuItem) {
            let idx = sender.tag();
            if idx >= 0 {
                with_app(|app| app.trigger_extension_action_by_index(idx as usize));
            }
        }

        #[unsafe(method(onExtensionMenuSidePanel:))]
        fn on_extension_menu_side_panel(&self, sender: &NSMenuItem) {
            let idx = sender.tag();
            if idx >= 0 {
                with_app(|app| app.toggle_extension_side_panel_by_index(idx as usize));
            }
        }

        #[unsafe(method(onExtensionMenuReload:))]
        fn on_extension_menu_reload(&self, sender: &NSMenuItem) {
            let idx = sender.tag();
            if idx >= 0 {
                with_app(|app| app.reload_extension_by_index(idx as usize));
            }
        }

        #[unsafe(method(onExtensionMenuToggleEnabled:))]
        fn on_extension_menu_toggle_enabled(&self, sender: &NSMenuItem) {
            let idx = sender.tag();
            if idx >= 0 {
                with_app(|app| app.toggle_extension_enabled_by_index(idx as usize));
            }
        }

        #[unsafe(method(onManageExtensions:))]
        fn on_manage_extensions(&self, _sender: Option<&AnyObject>) {
            with_app(|app| {
                app.create_tab("chrome://extensions");
            });
        }

        #[unsafe(method(onCloseSidePanel:))]
        fn on_close_side_panel(&self, _sender: Option<&AnyObject>) {
            with_app(|app| app.close_extension_side_panel(true));
        }
    }
);

impl BrowsishActionTarget {
    pub fn new(mtm: MainThreadMarker) -> Retained<Self> {
        unsafe { msg_send![mtm.alloc::<Self>(), init] }
    }
}
