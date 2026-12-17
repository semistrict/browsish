import Foundation

/// What Loopin.app gives coding agents: the `loopin` command on the PATH and the agent skills, as
/// symlinks into this copy of the app, so they update with it.
///
/// - `~/.local/bin/loopin` → `Loopin.app/Contents/Helpers/loopin` (the standalone CLI)
/// - `~/.agents/skills/<name>` → `Loopin.app/Contents/Resources/skills/<name>`, where `npx skills`
///   keeps skills, and `~/.claude/skills/<name>` → `../../.agents/skills/<name>` beside it when
///   Claude Code is set up (`~/.claude` exists)
///
/// Only links loopin made are ever replaced: a link into some Loopin.app (an older or moved copy),
/// or a dangling one. Anything else at those paths is the user's and is left alone, reported as
/// a conflict.
public struct AgentTools: Sendable {
    /// One symlink to put in place.
    public struct Link: Sendable {
        /// Where the symlink goes.
        public let path: URL
        /// What it points at, as written into the link.
        public let destination: String
        /// Recognizes destinations of links loopin made, which it may replace.
        let isLoopinDestination: @Sendable (String) -> Bool
    }

    public enum LinkState: Sendable, Equatable {
        /// The link is there and points here.
        case current
        /// Nothing there yet.
        case missing
        /// A link loopin made earlier that points elsewhere (another copy of the app) or nowhere.
        case stale(destination: String)
        /// Something of the user's: never touched.
        case conflict(description: String)
    }

    public let links: [Link]

    /// - Parameters:
    ///   - helperExecutable: the app's `Contents/Helpers/loopin`.
    ///   - skillsDirectory: the app's `Contents/Resources/skills`, one folder per skill.
    ///   - home: the user's home directory.
    public init(helperExecutable: URL, skillsDirectory: URL, home: URL,
                fileManager: FileManager = .default) {
        var links = [Link(
            path: home.appendingPathComponent(".local/bin/loopin"),
            destination: helperExecutable.path,
            isLoopinDestination: { $0.hasSuffix(".app/Contents/Helpers/loopin") })]

        let skills = ((try? fileManager.contentsOfDirectory(atPath: skillsDirectory.path)) ?? [])
            .filter { name in
                var isDirectory: ObjCBool = false
                return fileManager.fileExists(
                    atPath: skillsDirectory.appendingPathComponent(name).path, isDirectory: &isDirectory)
                    && isDirectory.boolValue
            }
            .sorted()
        let claudeIsSetUp = fileManager.fileExists(atPath: home.appendingPathComponent(".claude").path)
        for name in skills {
            links.append(Link(
                path: home.appendingPathComponent(".agents/skills/\(name)"),
                destination: skillsDirectory.appendingPathComponent(name).path,
                isLoopinDestination: { $0.hasSuffix(".app/Contents/Resources/skills/\(name)") }))
            if claudeIsSetUp {
                let relative = "../../.agents/skills/\(name)"
                links.append(Link(
                    path: home.appendingPathComponent(".claude/skills/\(name)"),
                    destination: relative,
                    isLoopinDestination: { $0 == relative }))
            }
        }
        self.links = links
    }

    public func state(of link: Link, fileManager: FileManager = .default) -> LinkState {
        let path = link.path.path
        guard let destination = try? fileManager.destinationOfSymbolicLink(atPath: path) else {
            // Not a symlink: either nothing, or a file or folder of the user's.
            var isDirectory: ObjCBool = false
            guard fileManager.fileExists(atPath: path, isDirectory: &isDirectory) else { return .missing }
            return .conflict(description: isDirectory.boolValue ? "a folder" : "a file")
        }
        if destination == link.destination { return .current }
        let resolved = URL(fileURLWithPath: destination, relativeTo: link.path.deletingLastPathComponent())
        let dangling = !fileManager.fileExists(atPath: resolved.path)
        if dangling || link.isLoopinDestination(destination) { return .stale(destination: destination) }
        return .conflict(description: "a link to \(destination)")
    }

    /// Whether installing would change anything: some link is missing or stale. Conflicts alone
    /// do not count, since installing leaves them as they are.
    public func needsInstall(fileManager: FileManager = .default) -> Bool {
        links.contains { link in
            switch state(of: link, fileManager: fileManager) {
            case .missing, .stale: true
            case .current, .conflict: false
            }
        }
    }

    public struct Conflict: Sendable, Equatable {
        public let path: URL
        public let description: String
    }

    public struct Failure: Sendable, Equatable {
        public let path: URL
        public let error: String
    }

    public struct Report: Sendable, Equatable {
        /// Links created or repointed.
        public var installed: [URL] = []
        /// Links already in place.
        public var unchanged: [URL] = []
        /// Paths left alone because something of the user's is there.
        public var conflicts: [Conflict] = []
        /// Paths that could not be written.
        public var failures: [Failure] = []
    }

    /// Puts every link in place, creating parent folders as needed.
    @discardableResult
    public func install(fileManager: FileManager = .default) -> Report {
        var report = Report()
        for link in links {
            switch state(of: link, fileManager: fileManager) {
            case .current:
                report.unchanged.append(link.path)
                continue
            case .conflict(let description):
                report.conflicts.append(Conflict(path: link.path, description: description))
                continue
            case .missing, .stale:
                break
            }
            do {
                try fileManager.createDirectory(at: link.path.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
                if (try? fileManager.destinationOfSymbolicLink(atPath: link.path.path)) != nil {
                    try fileManager.removeItem(at: link.path)
                }
                try fileManager.createSymbolicLink(atPath: link.path.path, withDestinationPath: link.destination)
                report.installed.append(link.path)
            } catch {
                report.failures.append(Failure(path: link.path, error: error.localizedDescription))
            }
        }
        return report
    }
}
