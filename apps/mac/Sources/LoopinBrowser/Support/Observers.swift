import Foundation

/// A minimal main-actor multicast of events to registered handlers.
@MainActor
final class Observers<Event> {
    private var handlers: [UUID: @MainActor (Event) -> Void] = [:]

    func add(_ handler: @escaping @MainActor (Event) -> Void) -> ObservationToken {
        let id = UUID()
        handlers[id] = handler
        return ObservationToken { [weak self] in self?.handlers[id] = nil }
    }

    func notify(_ event: Event) {
        for handler in handlers.values {
            handler(event)
        }
    }
}

/// The first event matching a predicate, captured from the moment this is
/// created (so an action taken right after cannot race it) and awaited later.
@MainActor
final class NextEvent<Event> {
    private var token: ObservationToken?
    private var received: Event?
    private var expired = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(on observers: Observers<Event>, where predicate: @escaping @MainActor (Event) -> Bool = { _ in true }) {
        token = observers.add { [weak self] event in
            guard let self, received == nil, predicate(event) else { return }
            received = event
            token?.cancel()
            resumeWaiters()
        }
    }

    /// The event, or nil if none arrived within `seconds` (for checks that must fail, not hang).
    func value(within seconds: Double) async -> Event? {
        let deadline = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self else { return }
            expired = true
            token?.cancel()
            resumeWaiters()
        }
        defer { deadline.cancel() }
        while true {
            if let received { return received }
            if expired { return nil }
            await withCheckedContinuation { waiters.append($0) }
        }
    }

    private func resumeWaiters() {
        let waiting = waiters
        waiters.removeAll()
        waiting.forEach { $0.resume() }
    }

    var value: Event {
        get async {
            while true {
                if let received { return received }
                await withCheckedContinuation { waiters.append($0) }
            }
        }
    }

    func cancel() {
        token?.cancel()
    }
}

/// Cancels an observation. Observers living for the app lifetime may simply
/// keep it; shorter-lived ones call `cancel()` when they go away.
@MainActor
final class ObservationToken {
    private var onCancel: (@MainActor () -> Void)?

    init(_ onCancel: @escaping @MainActor () -> Void) {
        self.onCancel = onCancel
    }

    func cancel() {
        onCancel?()
        onCancel = nil
    }
}
