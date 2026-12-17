import Foundation
import Testing
@testable import LoopinBrowserCore

@Suite struct AddressInputTests {
    private func resolve(_ text: String) -> String? {
        AddressInput.url(for: text)?.absoluteString
    }

    @Test(arguments: [
        ("https://example.com/a?b=c", "https://example.com/a?b=c"),
        ("http://localhost:3000", "http://localhost:3000"),
        ("  example.com  ", "https://example.com"),
        ("example.com/path#frag", "https://example.com/path#frag"),
        ("sub.domain.co.uk", "https://sub.domain.co.uk"),
        ("localhost:8080/x", "http://localhost:8080/x"),
        ("192.168.1.20", "http://192.168.1.20"),
        ("[::1]:8080", "http://[::1]:8080"),
        ("printer.local", "http://printer.local"),
        ("about:blank", "about:blank"),
        ("xn--bcher-kva.example", "https://xn--bcher-kva.example"),
    ])
    func recognizesURLs(input: String, expected: String) {
        #expect(resolve(input) == expected)
    }

    @Test(arguments: [
        "swift concurrency",
        "hello",
        "note: buy milk",
        "1.5",
        "what is example.com",
        "foo.b",
        "user@example.com",
        "999.1.1.1",
        "https://",
    ])
    func searchesEverythingElse(input: String) throws {
        let url = try #require(AddressInput.url(for: input))
        #expect(url.host == "duckduckgo.com")
    }

    @Test func encodesQueries() {
        #expect(resolve("a&b c+d?") == "https://duckduckgo.com/?q=a%26b%20c%2Bd%3F")
        #expect(resolve("?example.com") == "https://duckduckgo.com/?q=example.com")
    }

    @Test func blankIsNothing() {
        #expect(AddressInput.url(for: "   ") == nil)
    }
}
