use base64::Engine as _;
use reqwest::Client;
use url::Url;

/// Resolve a tab's favicon URL: uses `tab.favicon_url` if non-empty, otherwise falls back
/// to `<origin>/favicon.ico` for `http(s)://` pages.
pub fn resolve_favicon_url(favicon_url: &str, page_url: &str) -> Option<String> {
    let fav = favicon_url.trim();
    if !fav.is_empty() {
        return Some(fav.to_owned());
    }
    let parsed = Url::parse(page_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?;
    let origin = match parsed.port() {
        Some(p) => format!("{}://{}:{}", parsed.scheme(), host, p),
        None => format!("{}://{}", parsed.scheme(), host),
    };
    Some(format!("{origin}/favicon.ico"))
}

/// Decode a `data:` image URL synchronously (e.g. `data:image/png;base64,...`).
pub fn decode_data_url(url: &str) -> Option<Vec<u8>> {
    let rest = url.strip_prefix("data:")?;
    let (meta, body) = rest.split_once(',')?;
    if meta.ends_with(";base64") {
        base64::engine::general_purpose::STANDARD
            .decode(body.trim())
            .ok()
    } else {
        // Percent-decoded raw bytes (e.g. inline SVG)
        let decoded: Vec<u8> = url::form_urlencoded::parse(format!("v={body}").as_bytes())
            .next()
            .map(|(_, v)| v.into_owned().into_bytes())
            .unwrap_or_else(|| body.as_bytes().to_vec());
        Some(decoded)
    }
}

/// Fetch a favicon from `http(s)://` (capped at 512 KiB).
pub async fn fetch_favicon_bytes(client: &Client, url: &str) -> Option<Vec<u8>> {
    if url.starts_with("data:") {
        return decode_data_url(url);
    }
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return None;
    }
    let resp = client
        .get(url)
        .timeout(std::time::Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > 512 * 1024 {
        return None;
    }
    Some(bytes.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_explicit_or_fallback_favicon() {
        assert_eq!(
            resolve_favicon_url("https://cdn.example/icon.png", "https://example.com/a"),
            Some("https://cdn.example/icon.png".to_owned())
        );
        assert_eq!(
            resolve_favicon_url("", "https://github.com/semistrict/browsish"),
            Some("https://github.com/favicon.ico".to_owned())
        );
        assert_eq!(resolve_favicon_url("", "about:blank"), None);
    }

    #[test]
    fn decodes_base64_data_url() {
        let bytes = decode_data_url("data:image/png;base64,aGVsbG8=").unwrap();
        assert_eq!(bytes, b"hello");
    }
}
