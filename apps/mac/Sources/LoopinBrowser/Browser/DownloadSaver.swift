import AppKit
import WebKit

/// Saves downloads straight into ~/Downloads under a non-clashing name and
/// bounces the Downloads stack. Deliberately not a downloads manager.
@MainActor
final class DownloadSaver: NSObject, WKDownloadDelegate {
    static let shared = DownloadSaver()

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String) async -> URL?
    {
        let fm = FileManager.default
        guard let directory = fm.urls(for: .downloadsDirectory, in: .userDomainMask).first else { return nil }
        let name = (suggestedFilename as NSString).lastPathComponent
        let base = (name as NSString).deletingPathExtension
        let ext = (name as NSString).pathExtension
        var candidate = directory.appendingPathComponent(name.isEmpty ? "download" : name)
        var counter = 2
        while fm.fileExists(atPath: candidate.path) {
            let numbered = "\(base) \(counter)" + (ext.isEmpty ? "" : ".\(ext)")
            candidate = directory.appendingPathComponent(numbered)
            counter += 1
        }
        return candidate
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let path = download.progress.fileURL?.path {
            DistributedNotificationCenter.default().post(name: .init("com.apple.DownloadFileFinished"), object: path)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        NSSound.beep()
    }
}
