use muda::accelerator::{Accelerator, Code, Modifiers};
use muda::{Menu, MenuId, MenuItem, PredefinedMenuItem, Submenu};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuAction {
    NewTab,
    CloseTab,
    FocusAddressBar,
    Reload,
    ToggleSidebar,
    ZoomIn,
    ZoomOut,
    ZoomReset,
    ToggleDevTools,
    GoBack,
    GoForward,
    PrevTab,
    NextTab,
    SelectTab(usize),
    TogglePopup,
    Quit,
}

pub struct AppMenu {
    pub menu: Menu,
}

impl AppMenu {
    pub fn build() -> Self {
        let menu = Menu::new();
        let primary = if cfg!(target_os = "macos") {
            Modifiers::META
        } else {
            Modifiers::CONTROL
        };

        #[cfg(target_os = "macos")]
        {
            let app_menu = Submenu::new("Loopin", true);
            let _ = app_menu.append(&PredefinedMenuItem::about(Some("About Loopin"), None));
            let _ = app_menu.append(&PredefinedMenuItem::separator());
            let _ = app_menu.append(&PredefinedMenuItem::services(None));
            let _ = app_menu.append(&PredefinedMenuItem::separator());
            let _ = app_menu.append(&PredefinedMenuItem::hide(Some("Hide Loopin")));
            let _ = app_menu.append(&PredefinedMenuItem::hide_others(None));
            let _ = app_menu.append(&PredefinedMenuItem::show_all(None));
            let _ = app_menu.append(&PredefinedMenuItem::separator());
            let _ = app_menu.append(&MenuItem::with_id(
                "quit",
                "Quit Loopin",
                true,
                Some(Accelerator::new(Modifiers::META, Code::KeyQ)),
            ));
            let _ = menu.append(&app_menu);
        }

        // File
        let file = Submenu::new("File", true);
        let _ = file.append(&MenuItem::with_id(
            "new_tab",
            "New Tab",
            true,
            Some(Accelerator::new(primary, Code::KeyT)),
        ));
        let _ = file.append(&MenuItem::with_id(
            "focus_address",
            "Open Location…",
            true,
            Some(Accelerator::new(primary, Code::KeyL)),
        ));
        let _ = file.append(&PredefinedMenuItem::separator());
        let _ = file.append(&MenuItem::with_id(
            "close_tab",
            "Close Tab",
            true,
            Some(Accelerator::new(primary, Code::KeyW)),
        ));
        #[cfg(not(target_os = "macos"))]
        {
            let _ = file.append(&PredefinedMenuItem::separator());
            let _ = file.append(&MenuItem::with_id(
                "quit",
                "Quit",
                true,
                Some(Accelerator::new(Modifiers::CONTROL, Code::KeyQ)),
            ));
        }
        let _ = menu.append(&file);

        // Edit (essential so Cmd/Ctrl+C/V/X/A/Z work inside child webviews)
        let edit = Submenu::new("Edit", true);
        let _ = edit.append(&PredefinedMenuItem::undo(None));
        let _ = edit.append(&PredefinedMenuItem::redo(None));
        let _ = edit.append(&PredefinedMenuItem::separator());
        let _ = edit.append(&PredefinedMenuItem::cut(None));
        let _ = edit.append(&PredefinedMenuItem::copy(None));
        let _ = edit.append(&PredefinedMenuItem::paste(None));
        let _ = edit.append(&PredefinedMenuItem::select_all(None));
        let _ = menu.append(&edit);

        // View
        let view = Submenu::new("View", true);
        let sidebar_accel = if cfg!(target_os = "macos") {
            Accelerator::new(Modifiers::META | Modifiers::CONTROL, Code::KeyS)
        } else {
            Accelerator::new(Modifiers::CONTROL, Code::KeyB)
        };
        let _ = view.append(&MenuItem::with_id(
            "toggle_sidebar",
            "Toggle Tab Sidebar",
            true,
            Some(sidebar_accel),
        ));
        let _ = view.append(&PredefinedMenuItem::separator());
        let _ = view.append(&MenuItem::with_id(
            "reload",
            "Reload Page",
            true,
            Some(Accelerator::new(primary, Code::KeyR)),
        ));
        let _ = view.append(&PredefinedMenuItem::separator());
        let _ = view.append(&MenuItem::with_id(
            "zoom_reset",
            "Actual Size",
            true,
            Some(Accelerator::new(primary, Code::Digit0)),
        ));
        let _ = view.append(&MenuItem::with_id(
            "zoom_in",
            "Zoom In",
            true,
            Some(Accelerator::new(primary, Code::Equal)),
        ));
        let _ = view.append(&MenuItem::with_id(
            "zoom_out",
            "Zoom Out",
            true,
            Some(Accelerator::new(primary, Code::Minus)),
        ));
        let _ = view.append(&PredefinedMenuItem::separator());
        let devtools_mods = if cfg!(target_os = "macos") {
            Modifiers::META | Modifiers::ALT
        } else {
            Modifiers::CONTROL | Modifiers::SHIFT
        };
        let _ = view.append(&MenuItem::with_id(
            "toggle_devtools",
            "Developer Tools",
            true,
            Some(Accelerator::new(devtools_mods, Code::KeyI)),
        ));
        let _ = view.append(&MenuItem::with_id(
            "toggle_popup",
            "Loopin Status",
            true,
            Some(Accelerator::new(primary | Modifiers::SHIFT, Code::KeyL)),
        ));
        let _ = menu.append(&view);

        // History
        let history = Submenu::new("History", true);
        let (back_accel, fwd_accel) = if cfg!(target_os = "macos") {
            (
                Accelerator::new(Modifiers::META, Code::BracketLeft),
                Accelerator::new(Modifiers::META, Code::BracketRight),
            )
        } else {
            (
                Accelerator::new(Modifiers::ALT, Code::ArrowLeft),
                Accelerator::new(Modifiers::ALT, Code::ArrowRight),
            )
        };
        let _ = history.append(&MenuItem::with_id("back", "Back", true, Some(back_accel)));
        let _ = history.append(&MenuItem::with_id("forward", "Forward", true, Some(fwd_accel)));
        let _ = menu.append(&history);

        // Window / Tabs
        let window_menu = Submenu::new("Window", true);
        let _ = window_menu.append(&PredefinedMenuItem::minimize(None));
        let _ = window_menu.append(&PredefinedMenuItem::separator());
        let _ = window_menu.append(&MenuItem::with_id(
            "prev_tab",
            "Show Previous Tab",
            true,
            Some(Accelerator::new(primary | Modifiers::SHIFT, Code::BracketLeft)),
        ));
        let _ = window_menu.append(&MenuItem::with_id(
            "next_tab",
            "Show Next Tab",
            true,
            Some(Accelerator::new(primary | Modifiers::SHIFT, Code::BracketRight)),
        ));
        let digit_codes = [
            Code::Digit1,
            Code::Digit2,
            Code::Digit3,
            Code::Digit4,
            Code::Digit5,
            Code::Digit6,
            Code::Digit7,
            Code::Digit8,
            Code::Digit9,
        ];
        for (idx, code) in digit_codes.into_iter().enumerate() {
            let num = idx + 1;
            let _ = window_menu.append(&MenuItem::with_id(
                format!("tab_{num}"),
                if num == 9 {
                    "Select Last Tab".to_string()
                } else {
                    format!("Select Tab {num}")
                },
                true,
                Some(Accelerator::new(primary, code)),
            ));
        }
        let _ = menu.append(&window_menu);

        Self { menu }
    }

    pub fn parse_id(id: &MenuId) -> Option<MenuAction> {
        match id.0.as_str() {
            "new_tab" => Some(MenuAction::NewTab),
            "close_tab" => Some(MenuAction::CloseTab),
            "focus_address" => Some(MenuAction::FocusAddressBar),
            "reload" => Some(MenuAction::Reload),
            "toggle_sidebar" => Some(MenuAction::ToggleSidebar),
            "zoom_in" => Some(MenuAction::ZoomIn),
            "zoom_out" => Some(MenuAction::ZoomOut),
            "zoom_reset" => Some(MenuAction::ZoomReset),
            "toggle_devtools" => Some(MenuAction::ToggleDevTools),
            "toggle_popup" => Some(MenuAction::TogglePopup),
            "back" => Some(MenuAction::GoBack),
            "forward" => Some(MenuAction::GoForward),
            "prev_tab" => Some(MenuAction::PrevTab),
            "next_tab" => Some(MenuAction::NextTab),
            "quit" => Some(MenuAction::Quit),
            other => other
                .strip_prefix("tab_")
                .and_then(|s| s.parse::<usize>().ok())
                .map(MenuAction::SelectTab),
        }
    }
}
