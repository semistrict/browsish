import Foundation
import Testing
@testable import LoopinBrowserCore

@Suite struct KeyValueStoreTests {
    let directory: URL
    let file: URL

    init() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("loopin-kv-\(UUID().uuidString)", isDirectory: true)
        file = directory.appendingPathComponent("nested/storage.json")
    }

    @Test func missingFileReadsEmpty() async throws {
        let store = KeyValueStore(fileURL: file)
        #expect(try await store.get(["a"]) == [:])
    }

    @Test func roundTripsAndPersistsAcrossInstances() async throws {
        let value: JSONValue = ["token": "secret", "n": 1.5, "list": [true, nil, "x"]]
        let first = KeyValueStore(fileURL: file)
        let changed = try await first.set(["a": value, "b": 2])
        #expect(changed == ["a", "b"])

        let second = KeyValueStore(fileURL: file)
        #expect(try await second.get(["a", "b", "missing"]) == ["a": value, "b": 2])
    }

    @Test func fileAndDirectoryAreOwnerOnly() async throws {
        try await KeyValueStore(fileURL: file).set(["k": "v"])
        let fileMode = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int
        let dirMode = try FileManager.default.attributesOfItem(
            atPath: file.deletingLastPathComponent().path)[.posixPermissions] as? Int
        #expect(fileMode == 0o600)
        #expect(dirMode == 0o700)
    }

    @Test func reportsOnlyRealChanges() async throws {
        let store = KeyValueStore(fileURL: file)
        try await store.set(["a": 1, "b": 2])
        #expect(try await store.set(["a": 1, "b": 3]) == ["b"])
        #expect(try await store.set(["a": 1]) == [])
        #expect(try await store.remove(["a", "nope"]) == ["a"])
        #expect(try await store.remove(["a"]) == [])
        #expect(try await KeyValueStore(fileURL: file).get(["a", "b"]) == ["b": 3])
    }

    @Test func corruptFileIsAnError() async throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("[1,2]".utf8).write(to: file)
        await #expect(throws: KeyValueStore.StoreError.self) {
            try await KeyValueStore(fileURL: file).get(["a"])
        }
    }
}
