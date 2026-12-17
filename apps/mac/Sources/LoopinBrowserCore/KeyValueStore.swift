import Foundation

/// A durable JSON key/value store backed by one file readable only by the user
/// (mode 0600 in a 0700 directory): it holds refresh tokens and private keys.
///
/// Every mutation is written through atomically (temp file + rename) before it
/// returns, and reports which keys actually changed so callers can emit
/// `storage.changed` only for real changes.
public actor KeyValueStore {
    public enum StoreError: Error, CustomStringConvertible {
        case corrupt(URL, underlying: String)
        case io(String)

        public var description: String {
            switch self {
            case .corrupt(let url, let underlying): "Storage file \(url.path) is not a JSON object: \(underlying)"
            case .io(let message): "Storage I/O failed: \(message)"
            }
        }
    }

    public let fileURL: URL
    private var cache: [String: JSONValue]?

    public init(fileURL: URL) {
        self.fileURL = fileURL
    }

    /// Values for the keys that exist; missing keys are omitted (as in `chrome.storage`).
    public func get(_ keys: [String]) throws -> [String: JSONValue] {
        let items = try load()
        var result: [String: JSONValue] = [:]
        for key in keys {
            if let value = items[key] { result[key] = value }
        }
        return result
    }

    /// Stores `items`, returning the keys whose stored value changed.
    @discardableResult
    public func set(_ items: [String: JSONValue]) throws -> [String] {
        var current = try load()
        let changed = items.keys.filter { current[$0] != items[$0] }.sorted()
        guard !changed.isEmpty else { return [] }
        current.merge(items) { _, new in new }
        try persist(current)
        return changed
    }

    /// Removes `keys`, returning the ones that existed.
    @discardableResult
    public func remove(_ keys: [String]) throws -> [String] {
        var current = try load()
        let removed = Set(keys).filter { current[$0] != nil }.sorted()
        guard !removed.isEmpty else { return [] }
        for key in removed { current[key] = nil }
        try persist(current)
        return removed
    }

    // MARK: - File I/O

    private func load() throws -> [String: JSONValue] {
        if let cache { return cache }
        let items: [String: JSONValue]
        if FileManager.default.fileExists(atPath: fileURL.path) {
            let data: Data
            do {
                data = try Data(contentsOf: fileURL)
            } catch {
                throw StoreError.io(error.localizedDescription)
            }
            do {
                items = try JSONDecoder().decode([String: JSONValue].self, from: data)
            } catch {
                throw StoreError.corrupt(fileURL, underlying: String(describing: error))
            }
        } else {
            items = [:]
        }
        cache = items
        return items
    }

    private func persist(_ items: [String: JSONValue]) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(items)
        let fm = FileManager.default
        let directory = fileURL.deletingLastPathComponent()
        do {
            try fm.createDirectory(at: directory, withIntermediateDirectories: true,
                                   attributes: [.posixPermissions: 0o700])
        } catch {
            throw StoreError.io("cannot create \(directory.path): \(error.localizedDescription)")
        }
        let temp = directory.appendingPathComponent(".\(fileURL.lastPathComponent).\(UUID().uuidString).tmp")
        guard fm.createFile(atPath: temp.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            throw StoreError.io("cannot write \(temp.path)")
        }
        guard rename(temp.path, fileURL.path) == 0 else {
            let reason = String(cString: strerror(errno))
            try? fm.removeItem(at: temp)
            throw StoreError.io("cannot replace \(fileURL.path): \(reason)")
        }
        cache = items
    }
}
