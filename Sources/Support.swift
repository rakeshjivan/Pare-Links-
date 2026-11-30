// Small shared helpers.

import Foundation

struct PGError: LocalizedError {
    let message: String
    init(_ m: String) { message = m }
    var errorDescription: String? { message }
}

enum Tools {
    @discardableResult
    static func runQuick(_ path: String, _ args: [String], cwd: URL? = nil) -> Int32 {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        if let cwd { p.currentDirectoryURL = cwd }
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return -1 }
        p.waitUntilExit()
        return p.terminationStatus
    }

    static func download(_ url: String, to dest: URL) async throws {
        guard let u = URL(string: url) else { throw PGError("Bad address") }
        let (tmp, resp) = try await URLSession.shared.download(from: u)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw PGError("Download failed") }
        try? FileManager.default.removeItem(at: dest)
        try FileManager.default.moveItem(at: tmp, to: dest)
    }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

/// Collapses runs of whitespace and tidies trademark marks left hanging by PDF text.
func clean(_ s: String) -> String {
    var out = s.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
    out = out.replacingOccurrences(of: " ([®™©])", with: "$1", options: .regularExpression)
    return out.trimmed
}

func htmlEscape(_ s: String) -> String {
    s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
}
