import LoopinBrowserCore

/// Holds the indicator states the agent core sets (`indicator.set`) and tells
/// the UI when they change.
@MainActor
final class IndicatorController: IndicatorService {
    private(set) var board = IndicatorBoard()
    /// Notified with the tab whose state changed, or `nil` for the global state.
    let changes = Observers<TabID?>()

    private let browser: Browser
    private var browserObservation: ObservationToken?

    init(browser: Browser) {
        self.browser = browser
        browserObservation = browser.changes.add { [weak self] change in
            guard let self, case .tabClosed(let tabId, _) = change, board.perTab[tabId] != nil else { return }
            board.removeTab(tabId)
            changes.notify(tabId)
        }
    }

    func setIndicator(_ state: IndicatorState?, for tabId: TabID?) throws {
        if let tabId, browser.tab(tabId) == nil {
            throw BridgeError.noTab(tabId)
        }
        let before = board
        board.set(state, for: tabId)
        if board != before {
            changes.notify(tabId)
        }
    }
}
