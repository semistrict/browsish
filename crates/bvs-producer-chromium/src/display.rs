//! Desktop window and screen geometry.
//!
//! Browsish sizes the browser's real window so its web contents match the client's
//! viewport, and gives Chromium's headless display a common desktop resolution with a
//! top panel, like a GNOME desktop. Pages then see a consistent desktop: `outerHeight`
//! includes Chrome's own tab strip and toolbar, the screen is larger than the window,
//! `availHeight` excludes the panel, and the window sits inside the work area.
//!
//! Emulating the viewport with `Emulation.setDeviceMetricsOverride` instead made the
//! screen, the window and the viewport all the same size, with `availHeight` equal to
//! `height` and the window at 0,0: the classic headless-browser fingerprint.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::ChromiumError;
use crate::cdp::Cdp;

/// Height of the desktop's top panel (GNOME's top bar), excluded from the work area.
const PANEL_HEIGHT: u32 = 32;

/// Common desktop resolutions, smallest first. The display takes the smallest that
/// holds the window, so it looks like an ordinary monitor rather than one sized to fit.
const STANDARD_SCREENS: [(u32, u32); 9] = [
    (1366, 768),
    (1440, 900),
    (1600, 900),
    (1680, 1050),
    (1920, 1080),
    (1920, 1200),
    (2560, 1440),
    (2560, 1600),
    (3840, 2160),
];

/// The headless display of one browser process, shared by all of its tabs.
#[derive(Default)]
pub struct BrowserDisplay {
    /// Serializes window fits, and holds the screen size last given to Chromium.
    screen: tokio::sync::Mutex<Option<(u32, u32)>>,
}

impl BrowserDisplay {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Resizes the window holding `cdp`'s tab so its contents are `viewport()` (read once
    /// the display is free, so the latest request wins), grows the screen if the window
    /// no longer fits, and centers the window in the work area.
    pub(crate) async fn fit_window(
        &self,
        cdp: &Cdp,
        viewport: &Mutex<(u32, u32)>,
    ) -> Result<(), ChromiumError> {
        let mut screen = self.screen.lock().await;
        let (width, height) = *viewport.lock().unwrap();

        let window = cdp.call("Browser.getWindowForTarget", json!({})).await?;
        let window_id = window
            .get("windowId")
            .and_then(Value::as_i64)
            .ok_or_else(|| {
                ChromiumError::Cdp("Browser.getWindowForTarget returned no window".into())
            })?;
        cdp.call(
            "Browser.setContentsSize",
            json!({ "windowId": window_id, "width": width, "height": height }),
        )
        .await?;
        let mut bounds = cdp
            .call("Browser.getWindowBounds", json!({ "windowId": window_id }))
            .await?;
        let mut outer = (
            bounds_field(&bounds, "width")?,
            bounds_field(&bounds, "height")?,
        );

        // If the headless display was smaller than a tall virtual viewport (e.g. multiplayer
        // independent scroll extending height past 2160px), grow the screen first and retry
        // sizing the window; if the WM still clamps it, return an error so the caller falls
        // back to Emulation.setDeviceMetricsOverride.
        if outer.1 < height {
            let expanded = choose_screen(*screen, (outer.0.max(width), height + 160));
            if *screen != Some(expanded) {
                set_screen(cdp, expanded).await?;
                *screen = Some(expanded);
            }
            cdp.call(
                "Browser.setContentsSize",
                json!({ "windowId": window_id, "width": width, "height": height }),
            )
            .await?;
            bounds = cdp
                .call("Browser.getWindowBounds", json!({ "windowId": window_id }))
                .await?;
            outer = (
                bounds_field(&bounds, "width")?,
                bounds_field(&bounds, "height")?,
            );
            if outer.1 < height {
                return Err(ChromiumError::Cdp(format!(
                    "window height {} clamped below requested viewport height {}",
                    outer.1, height
                )));
            }
        }

        let wanted = choose_screen(*screen, outer);
        if *screen != Some(wanted) {
            set_screen(cdp, wanted).await?;
            *screen = Some(wanted);
        }

        let (left, top) = centered_position(wanted, outer);
        if (
            bounds_field(&bounds, "left")?,
            bounds_field(&bounds, "top")?,
        ) != (left, top)
        {
            cdp.call(
                "Browser.setWindowBounds",
                json!({ "windowId": window_id, "bounds": { "left": left, "top": top } }),
            )
            .await?;
        }
        Ok(())
    }
}

fn bounds_field(bounds: &Value, key: &str) -> Result<u32, ChromiumError> {
    bounds
        .pointer(&format!("/bounds/{key}"))
        .and_then(Value::as_i64)
        .map(|v| v.max(0) as u32)
        .ok_or_else(|| ChromiumError::Cdp(format!("Browser.getWindowBounds returned no {key}")))
}

async fn set_screen(cdp: &Cdp, (width, height): (u32, u32)) -> Result<(), ChromiumError> {
    let infos = cdp.call("Emulation.getScreenInfos", json!({})).await?;
    let screen_id = infos
        .get("screenInfos")
        .and_then(Value::as_array)
        .and_then(|screens| {
            screens
                .iter()
                .find(|s| s.get("isPrimary").and_then(Value::as_bool) == Some(true))
                .or_else(|| screens.first())
        })
        .and_then(|s| s.get("id").and_then(Value::as_str))
        .ok_or_else(|| ChromiumError::Cdp("Emulation.getScreenInfos returned no screen".into()))?
        .to_owned();
    cdp.call(
        "Emulation.updateScreen",
        json!({
            "screenId": screen_id,
            "left": 0,
            "top": 0,
            "width": width,
            "height": height,
            "workAreaInsets": { "top": PANEL_HEIGHT },
            "devicePixelRatio": 1,
            "colorDepth": 24,
        }),
    )
    .await?;
    Ok(())
}

/// The screen for a window of size `outer`: the current one while the window still fits
/// its work area (a real monitor doesn't change when a window is resized), otherwise the
/// smallest standard resolution that holds it, or the window's own size when none does.
fn choose_screen(current: Option<(u32, u32)>, outer: (u32, u32)) -> (u32, u32) {
    let fits = |(w, h): (u32, u32)| w >= outer.0 && h >= outer.1 + PANEL_HEIGHT;
    if let Some(screen) = current
        && fits(screen)
    {
        return screen;
    }
    STANDARD_SCREENS
        .into_iter()
        .find(|&screen| fits(screen))
        .unwrap_or((outer.0, outer.1 + PANEL_HEIGHT))
}

/// Top-left corner that centers a window of size `outer` in the screen's work area.
fn centered_position(screen: (u32, u32), outer: (u32, u32)) -> (u32, u32) {
    let left = screen.0.saturating_sub(outer.0) / 2;
    let top = PANEL_HEIGHT + (screen.1 - PANEL_HEIGHT).saturating_sub(outer.1) / 2;
    (left, top)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_smallest_standard_screen_holding_window_and_panel() {
        // A 1000x1022 viewport plus Chrome's 87px toolbar: 1050 rows are too few once
        // the panel is counted, so it gets a 1920x1200 monitor.
        assert_eq!(choose_screen(None, (1000, 1109)), (1920, 1200));
        assert_eq!(choose_screen(None, (1280, 800)), (1440, 900));
        assert_eq!(choose_screen(None, (1440, 868)), (1440, 900));
        assert_eq!(choose_screen(None, (1440, 869)), (1680, 1050));
    }

    #[test]
    fn keeps_screen_while_window_still_fits() {
        assert_eq!(choose_screen(Some((1920, 1200)), (1300, 700)), (1920, 1200));
        assert_eq!(choose_screen(Some((1440, 900)), (1500, 700)), (1600, 900));
    }

    #[test]
    fn oversized_window_gets_a_screen_of_its_own_size() {
        assert_eq!(choose_screen(None, (4000, 2500)), (4000, 2532));
    }

    #[test]
    fn centers_window_in_work_area() {
        assert_eq!(centered_position((1920, 1200), (1000, 1109)), (460, 61));
        assert_eq!(centered_position((4000, 2532), (4000, 2500)), (0, 32));
    }
}
