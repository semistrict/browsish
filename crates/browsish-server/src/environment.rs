//! The environment of the device that owns the browser: its color scheme and timezone.
//!
//! The first read/write client to connect claims it, so the remote browser reports its
//! user's own appearance and local time. A browser that says UTC from behind a New York
//! IP address is an automation tell. The owning client keeps it current as its system
//! settings change, and "Resize to this device" hands ownership to whichever device
//! asks.

use bvs_producer_chromium::ChromiumSession;
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ColorScheme {
    Dark,
    Light,
}

impl ColorScheme {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "dark" => Some(Self::Dark),
            "light" => Some(Self::Light),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Dark => "dark",
            Self::Light => "light",
        }
    }
}

/// An IANA timezone id (`America/New_York`), as the client's
/// `Intl.DateTimeFormat().resolvedOptions().timeZone` reports it. Chromium rejects ids
/// it doesn't know; this only keeps out what can't be one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Timezone(String);

impl Timezone {
    fn parse(raw: &str) -> Option<Self> {
        let id = raw.trim();
        let valid = !id.is_empty()
            && id.len() <= 64
            && !id.starts_with('/')
            && !id.ends_with('/')
            && !id.contains("//")
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'+'));
        valid.then(|| Self(id.to_owned()))
    }
}

/// Color scheme and timezone; a field left `None` is unknown (or, in an update, unchanged).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ClientEnvironment {
    pub(crate) color_scheme: Option<ColorScheme>,
    pub(crate) timezone: Option<Timezone>,
}

impl ClientEnvironment {
    /// Reads the `color_scheme` and `timezone` fields of a request body. Absent fields
    /// stay `None`; present but invalid ones are an error.
    pub(crate) fn from_json(body: &Value) -> Result<Self, String> {
        let color_scheme = match body.get("color_scheme") {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                v.as_str()
                    .and_then(ColorScheme::parse)
                    .ok_or("invalid color_scheme (expected 'dark' or 'light')")?,
            ),
        };
        let timezone = match body.get("timezone") {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                v.as_str()
                    .and_then(Timezone::parse)
                    .ok_or("invalid timezone (expected an IANA id such as 'America/New_York')")?,
            ),
        };
        Ok(Self {
            color_scheme,
            timezone,
        })
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({
            "color_scheme": self.color_scheme.map(ColorScheme::as_str),
            "timezone": self.timezone.as_ref().map(|t| t.0.as_str()),
        })
    }

    pub(crate) fn color_scheme_str(&self) -> Option<&'static str> {
        self.color_scheme.map(ColorScheme::as_str)
    }

    /// Applies the known fields to a tab.
    pub(crate) fn apply_to(&self, session: &ChromiumSession) {
        if let Some(scheme) = self.color_scheme {
            session.set_color_scheme(scheme.as_str());
        }
        if let Some(timezone) = &self.timezone {
            session.set_timezone(&timezone.0);
        }
    }

    fn merge(&mut self, update: Self) {
        if update.color_scheme.is_some() {
            self.color_scheme = update.color_scheme;
        }
        if update.timezone.is_some() {
            self.timezone = update.timezone;
        }
    }
}

/// The browser's environment and whether a client has claimed it yet.
#[derive(Debug, Default)]
pub(crate) struct OwnedEnvironment {
    current: ClientEnvironment,
    claimed: bool,
}

impl OwnedEnvironment {
    pub(crate) fn current(&self) -> &ClientEnvironment {
        &self.current
    }

    /// Merges `update` in. A client's `initial` report only takes effect while no
    /// client has claimed the environment; later reports (from the owner) always do.
    /// Returns whether it took effect.
    pub(crate) fn update(&mut self, update: ClientEnvironment, initial: bool) -> bool {
        if initial && self.claimed {
            return false;
        }
        self.claimed = true;
        self.current.merge(update);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(body: Value) -> ClientEnvironment {
        ClientEnvironment::from_json(&body).unwrap()
    }

    #[test]
    fn parses_fields_and_rejects_invalid_values() {
        let e = env(json!({ "color_scheme": "Dark", "timezone": "America/New_York" }));
        assert_eq!(e.color_scheme, Some(ColorScheme::Dark));
        assert_eq!(e.timezone, Some(Timezone("America/New_York".into())));
        assert_eq!(env(json!({})), ClientEnvironment::default());
        assert!(Timezone::parse("Etc/GMT+5").is_some());
        assert!(Timezone::parse("America/Argentina/Buenos_Aires").is_some());
        for bad in [
            "",
            "/etc/passwd",
            "America//York",
            "New York",
            "a\"b",
            "Europe/",
        ] {
            assert!(Timezone::parse(bad).is_none(), "{bad:?}");
        }
        assert!(ClientEnvironment::from_json(&json!({ "timezone": 5 })).is_err());
        assert!(ClientEnvironment::from_json(&json!({ "color_scheme": "blue" })).is_err());
    }

    #[test]
    fn first_initial_report_claims_and_later_initial_reports_are_ignored() {
        let mut owned = OwnedEnvironment::default();
        let ny = env(json!({ "color_scheme": "dark", "timezone": "America/New_York" }));
        assert!(owned.update(ny.clone(), true));
        assert!(!owned.update(env(json!({ "timezone": "Asia/Tokyo" })), true));
        assert_eq!(owned.current(), &ny);
    }

    #[test]
    fn owner_updates_merge_only_the_fields_they_carry() {
        let mut owned = OwnedEnvironment::default();
        owned.update(
            env(json!({ "color_scheme": "dark", "timezone": "America/New_York" })),
            true,
        );
        assert!(owned.update(env(json!({ "color_scheme": "light" })), false));
        assert_eq!(
            owned.current(),
            &env(json!({ "color_scheme": "light", "timezone": "America/New_York" }))
        );
    }
}
