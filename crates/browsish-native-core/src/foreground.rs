//! Disconnects the desktop app from its cloud browsers while it is not the foreground app, as
//! the web client does for a tab left hidden (`client/src/background_pause.ts`): a connected
//! viewer counts as someone using the browser, so one left open in the background would keep
//! its cloud container up all day.
//!
//! After [`BACKGROUND_PAUSE`] in the background (and not playing audio, which someone may be
//! listening to), every view disconnects; coming back to the foreground reconnects the one on
//! screen, which wakes its browser if it went to sleep meanwhile. Parked views reconnect when
//! next shown, so returning to the app never wakes every browser it has open.

use std::time::{Duration, Instant};

/// How long the app may sit in the background before its views disconnect.
pub const BACKGROUND_PAUSE: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transition {
    /// Disconnect every view.
    Pause,
    /// Reconnect the view on screen.
    Resume,
}

#[derive(Debug)]
pub struct ForegroundPause {
    pause_after: Duration,
    background_since: Option<Instant>,
    paused: bool,
}

impl Default for ForegroundPause {
    fn default() -> Self {
        Self::new()
    }
}

impl ForegroundPause {
    pub fn new() -> Self {
        Self::with_pause_after(BACKGROUND_PAUSE)
    }

    pub fn with_pause_after(pause_after: Duration) -> Self {
        Self {
            pause_after,
            background_since: None,
            paused: false,
        }
    }

    /// Whether the views are disconnected for being in the background.
    pub fn paused(&self) -> bool {
        self.paused
    }

    /// Call often (every tick) with whether the app is in the foreground and whether it played
    /// audio in the last few seconds; returns what to do, if anything.
    pub fn update(&mut self, foreground: bool, audible: bool, now: Instant) -> Option<Transition> {
        if foreground {
            self.background_since = None;
            if self.paused {
                self.paused = false;
                return Some(Transition::Resume);
            }
            return None;
        }
        if self.paused {
            return None;
        }
        if audible {
            // Listening is using it: the grace period starts again once the audio stops.
            self.background_since = Some(now);
            return None;
        }
        let since = *self.background_since.get_or_insert(now);
        if now.duration_since(since) >= self.pause_after {
            self.paused = true;
            return Some(Transition::Pause);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEC: Duration = Duration::from_secs(1);

    #[test]
    fn staying_in_the_foreground_changes_nothing() {
        let mut p = ForegroundPause::new();
        let t0 = Instant::now();
        assert_eq!(p.update(true, false, t0), None);
        assert_eq!(p.update(true, false, t0 + BACKGROUND_PAUSE * 10), None);
        assert!(!p.paused());
    }

    #[test]
    fn views_disconnect_after_the_grace_period_in_the_background_and_reconnect_in_front() {
        let mut p = ForegroundPause::new();
        let t0 = Instant::now();
        assert_eq!(p.update(false, false, t0), None);
        assert_eq!(p.update(false, false, t0 + BACKGROUND_PAUSE - SEC), None);
        assert_eq!(p.update(false, false, t0 + BACKGROUND_PAUSE), Some(Transition::Pause));
        assert!(p.paused());
        assert_eq!(p.update(false, false, t0 + BACKGROUND_PAUSE * 3), None, "pauses once");
        assert_eq!(p.update(true, false, t0 + BACKGROUND_PAUSE * 4), Some(Transition::Resume));
        assert!(!p.paused());
    }

    #[test]
    fn a_brief_switch_away_does_not_disconnect() {
        let mut p = ForegroundPause::new();
        let t0 = Instant::now();
        p.update(false, false, t0);
        assert_eq!(p.update(true, false, t0 + 30 * SEC), None);
        // The next spell in the background starts its own grace period.
        p.update(false, false, t0 + 40 * SEC);
        assert_eq!(p.update(false, false, t0 + 40 * SEC + BACKGROUND_PAUSE - SEC), None);
    }

    #[test]
    fn audio_playing_in_the_background_keeps_views_connected() {
        let mut p = ForegroundPause::new();
        let t0 = Instant::now();
        p.update(false, false, t0);
        assert_eq!(p.update(false, true, t0 + BACKGROUND_PAUSE * 5), None);
        // Once the audio stops, the grace period starts from then.
        let stopped = t0 + BACKGROUND_PAUSE * 5 + SEC;
        assert_eq!(p.update(false, false, stopped + BACKGROUND_PAUSE - 2 * SEC), None);
        assert_eq!(p.update(false, false, stopped + BACKGROUND_PAUSE), Some(Transition::Pause));
    }
}
