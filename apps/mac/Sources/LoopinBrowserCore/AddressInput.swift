import Foundation

/// Interprets what the user typed into the address bar: a URL to load, or a
/// query for the search engine.
public enum AddressInput {
    /// Schemes typed verbatim are taken as URLs (other `foo:bar` text is not,
    /// so "localhost:3000" or "note: buy milk" are not misread as schemes).
    static let explicitSchemes: Set<String> = ["http", "https", "file", "about", "data", "mailto", "tel"]

    public static let defaultSearchTemplate = "https://duckduckgo.com/?q=%s"

    /// The URL to navigate to for `text`, or `nil` if it is blank.
    public static func url(for text: String, searchTemplate: String = defaultSearchTemplate) -> URL? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if trimmed.hasPrefix("?") {
            return searchURL(String(trimmed.dropFirst()), template: searchTemplate)
        }
        if let url = explicitURL(trimmed) {
            return url
        }
        if !trimmed.contains(where: \.isWhitespace), let url = implicitURL(trimmed) {
            return url
        }
        return searchURL(trimmed, template: searchTemplate)
    }

    public static func searchURL(_ query: String, template: String = defaultSearchTemplate) -> URL? {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=?#/")
        let encoded = query.addingPercentEncoding(withAllowedCharacters: allowed) ?? query
        return URL(string: template.replacingOccurrences(of: "%s", with: encoded))
    }

    // MARK: - Recognition

    private static func explicitURL(_ text: String) -> URL? {
        guard let colon = text.firstIndex(of: ":") else { return nil }
        let scheme = text[..<colon].lowercased()
        guard explicitSchemes.contains(scheme), !text.contains(where: \.isWhitespace) else { return nil }
        if scheme == "http" || scheme == "https" {
            guard let url = URL(string: text), url.host?.isEmpty == false else { return nil }
            return url
        }
        return URL(string: text)
    }

    /// "example.com/x", "localhost:3000", "192.168.1.2", "[::1]:8080".
    private static func implicitURL(_ text: String) -> URL? {
        let hostEnd = text.firstIndex(where: { "/?#".contains($0) }) ?? text.endIndex
        let authority = String(text[..<hostEnd])
        guard !authority.isEmpty, !authority.contains("@") else { return nil }
        guard let (host, port) = splitHostPort(authority) else { return nil }
        if let port, !(port.allSatisfy(\.isNumber) && !port.isEmpty) { return nil }

        let scheme: String
        if host.lowercased() == "localhost" || isIPv4(host) || isBracketedIPv6(host) || host.lowercased().hasSuffix(".local") {
            scheme = "http"
        } else if isDomainName(host) {
            scheme = "https"
        } else {
            return nil
        }
        guard let url = URL(string: "\(scheme)://\(text)"), url.host != nil else { return nil }
        return url
    }

    private static func splitHostPort(_ authority: String) -> (String, String?)? {
        if authority.hasPrefix("[") {
            guard let close = authority.firstIndex(of: "]") else { return nil }
            let host = String(authority[...close])
            let rest = authority[authority.index(after: close)...]
            if rest.isEmpty { return (host, nil) }
            guard rest.hasPrefix(":") else { return nil }
            return (host, String(rest.dropFirst()))
        }
        let parts = authority.split(separator: ":", omittingEmptySubsequences: false)
        switch parts.count {
        case 1: return (authority, nil)
        case 2: return (String(parts[0]), String(parts[1]))
        default: return nil
        }
    }

    private static func isIPv4(_ host: String) -> Bool {
        let octets = host.split(separator: ".", omittingEmptySubsequences: false)
        return octets.count == 4 && octets.allSatisfy { octet in
            !octet.isEmpty && octet.count <= 3 && octet.allSatisfy(\.isNumber) && (Int(octet) ?? 256) <= 255
        }
    }

    private static func isBracketedIPv6(_ host: String) -> Bool {
        guard host.hasPrefix("["), host.hasSuffix("]"), host.count > 2 else { return false }
        return host.dropFirst().dropLast().allSatisfy { $0.isHexDigit || $0 == ":" || $0 == "." }
    }

    /// Dotted labels ending in an alphabetic (or punycode) top-level domain.
    private static func isDomainName(_ host: String) -> Bool {
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2, let tld = labels.last else { return false }
        let labelOK = labels.allSatisfy { label in
            !label.isEmpty && label.count <= 63 && !label.hasPrefix("-") && !label.hasSuffix("-")
                && label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
        }
        let tldOK = tld.count >= 2 && (tld.allSatisfy(\.isLetter) || tld.lowercased().hasPrefix("xn--"))
        return labelOK && tldOK
    }
}
