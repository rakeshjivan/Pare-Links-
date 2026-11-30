// Pare Link Checker — drop in a PDF, Word, Excel or PowerPoint file and see which of its web links are broken,
// with the page, slide or cell each one sits on.

import SwiftUI
import AppKit
import PDFKit
import UniformTypeIdentifiers

@main
struct PareLinkCheckerApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        WindowGroup("Pare Link Checker") {
            MainView()
                .frame(minWidth: 980, minHeight: 640)
                .task { await Updater.shared.checkNow() }
        }
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("Open…") { Session.shared.choose() }.keyboardShortcut("o")
            }
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated { Updater.shared.install(relaunch: false) }
    }
    func application(_ sender: NSApplication, openFile filename: String) -> Bool {
        MainActor.assumeIsolated { Session.shared.open(URL(fileURLWithPath: filename)) }
        return true
    }
}

extension Category {
    var color: Color {
        switch self {
        case .broken: return .red
        case .problem: return .orange
        case .warn: return .yellow
        case .unverified: return .indigo
        case .ok: return .green
        }
    }
}

// MARK: - Session

@MainActor
final class Session: ObservableObject {
    static let shared = Session()
    enum Phase { case idle, reading, checking, drawing, done }

    @Published var fileURL: URL?
    @Published var doc: Extraction?
    @Published var results: [String: CheckResult] = [:]
    @Published var thumbs: [Int: NSImage] = [:]
    @Published var phase: Phase = .idle
    @Published var done = 0
    @Published var total = 0
    @Published var notice: String?
    @Published var filter: Category?
    @Published var readingNote = "Reading the file…"

    private var run = 0
    private var queue: [String] = []

    var busy: Bool { phase == .reading || phase == .checking || phase == .drawing }
    var links: [LinkItem] { doc?.links ?? [] }
    var checked: Bool { !results.isEmpty }

    var uniqueURLs: [String] {
        var seen = Set<String>(), out: [String] = []
        for l in links where seen.insert(l.url).inserted { out.append(l.url) }
        return out
    }
    var problemURLs: [String] { uniqueURLs.filter { (results[$0]?.cat ?? .problem) != .ok } }

    /// Says what was found but not checked: email and phone links, and QR codes that hold no web address.
    var skippedNote: String? {
        guard let skipped = doc?.skipped, !skipped.isEmpty else { return nil }
        let names = ["mailto": "email", "tel": "phone"]
        var parts: [String] = []
        let others = skipped.filter { $0.key != "qr" }.sorted { $0.key < $1.key }.map { entry -> String in
            let name = names[entry.key] ?? entry.key
            return "\(entry.value) \(name)"
        }
        if !others.isEmpty { parts.append("Not checked: " + others.joined(separator: ", ") + " links, which are not web pages.") }
        if let q = skipped["qr"], q > 0 {
            parts.append(q == 1 ? "1 QR code was found that does not hold a web address." : "\(q) QR codes were found that do not hold a web address.")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    func count(_ c: Category) -> Int { links.reduce(0) { $0 + (results[$1.url]?.cat == c ? 1 : 0) } }

    var shown: [LinkItem] {
        guard let f = filter else { return links }
        return links.filter { results[$0.url]?.cat == f }
    }

    func choose() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.allowedContentTypes = ["pdf", "docx", "docm", "xlsx", "xlsm", "pptx", "pptm", "ppsx"].compactMap { UTType(filenameExtension: $0) }
        panel.message = "Choose a PDF, Word, Excel or PowerPoint file to check"
        if panel.runModal() == .OK, let url = panel.url { open(url) }
    }

    func open(_ url: URL) {
        run += 1
        let token = run
        fileURL = url; doc = nil; results = [:]; thumbs = [:]; notice = nil; filter = nil
        done = 0; total = 0
        readingNote = "Reading the file…"
        phase = .reading
        Task {
            do {
                let found = try await Task.detached(priority: .userInitiated) {
                    try Extractor.extract(url) { note in
                        Task { @MainActor in
                            if Session.shared.phase == .reading { Session.shared.readingNote = note }
                        }
                    }
                }.value
                guard token == self.run else { return }
                self.doc = found
                if found.links.isEmpty {
                    self.phase = .done
                    self.notice = "No web links found in this file."
                    return
                }
                await self.runChecks(self.uniqueURLs, token: token)
            } catch {
                guard token == self.run else { return }
                self.phase = .idle
                self.fileURL = nil
                self.notice = error.localizedDescription
            }
        }
    }

    /// Re-checks the links that didn't come back OK (or everything, if nothing has been checked yet).
    func checkAgain() {
        guard doc != nil, !busy else { return }
        let urls = checked ? problemURLs : uniqueURLs
        guard !urls.isEmpty else { return }
        run += 1
        let token = run
        for u in urls { results[u] = nil }
        for l in links where urls.contains(l.url) { thumbs[l.id] = nil }
        Task { await runChecks(urls, token: token) }
    }

    private func runChecks(_ urls: [String], token: Int) async {
        phase = .checking
        done = 0
        total = urls.count
        notice = nil
        let online = await Checker.online()
        guard token == run else { return }
        guard online else {
            phase = .done
            notice = "No internet connection, so links can't be checked. Connect, then click Check Again."
            return
        }
        queue = urls
        var workers: [Task<Void, Never>] = []
        for _ in 0..<min(8, urls.count) {
            workers.append(Task {
                while token == self.run, !self.queue.isEmpty {
                    let u = self.queue.removeFirst()
                    let r = await Checker.check(u)
                    guard token == self.run else { return }
                    self.results[u] = r
                    self.done += 1
                }
            })
        }
        for w in workers { await w.value }
        guard token == run else { return }

        if let pdf = doc?.pdf {
            phase = .drawing
            for l in links where thumbs[l.id] == nil {
                guard let r = results[l.url], r.cat != .ok, let p = l.pageIndex, let rect = l.rect,
                      let page = pdf.page(at: p) else { continue }
                let image = await Task.detached { Extractor.snapshot(page: page, rect: rect) }.value
                guard token == run else { return }
                if let image { thumbs[l.id] = image }
            }
        }
        phase = .done
        filter = [Category.broken, .problem, .warn, .unverified].first { count($0) > 0 }
    }

    // MARK: Export

    private func baseName() -> String {
        let name = fileURL?.deletingPathExtension().lastPathComponent ?? "Links"
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd HHmm"
        return "\(name) - link report \(f.string(from: Date()))"
    }

    private func save(_ data: Data, ext: String) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = baseName() + "." + ext
        if let type = UTType(filenameExtension: ext) { panel.allowedContentTypes = [type] }
        panel.directoryURL = fileURL?.deletingLastPathComponent()
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try data.write(to: url)
            NSWorkspace.shared.activateFileViewerSelecting([url])
        } catch {
            notice = "Couldn't save the report: \(error.localizedDescription)"
        }
    }

    private var sorted: [LinkItem] {
        links.sorted { a, b in
            let ra = results[a.url]?.cat.rank ?? 9, rb = results[b.url]?.cat.rank ?? 9
            return ra != rb ? ra < rb : a.id < b.id
        }
    }

    func exportCSV() {
        func cell(_ s: String) -> String {
            s.contains(",") || s.contains("\"") || s.contains("\n") ? "\"" + s.replacingOccurrences(of: "\"", with: "\"\"") + "\"" : s
        }
        var rows = [["Result", "Location", "Slide, page or heading", "Link text", "URL", "Detail", "HTTP status", "Ends up at"]]
        for l in sorted {
            let r = results[l.url]
            rows.append([r?.cat.label ?? "Not checked", l.place, l.context, l.text.isEmpty ? "[\(l.hint)]" : l.text, l.url,
                         r?.detail ?? "", r?.code.map { String($0) } ?? "", r?.landed ?? ""])
        }
        let text = "\u{FEFF}" + rows.map { $0.map(cell).joined(separator: ",") }.joined(separator: "\r\n") + "\r\n"
        save(Data(text.utf8), ext: "csv")
    }

    func exportHTML() {
        func jpeg(_ image: NSImage) -> String? {
            guard let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.75]) else { return nil }
            return "data:image/jpeg;base64," + data.base64EncodedString()
        }
        let colors: [Category: String] = [.broken: "#c42b2b", .problem: "#c96a00", .warn: "#8f7400", .unverified: "#5a56c9", .ok: "#1f7f55"]
        var h = """
        <!doctype html><html lang="en"><head><meta charset="utf-8"><title>Link report</title><style>
        body{font:15px/1.5 -apple-system,Helvetica,Arial,sans-serif;margin:0;background:#f3f5f8;color:#141a26}
        main{max-width:1160px;margin:0 auto;padding:26px 20px 60px}
        h1{font-size:24px;margin:0 0 4px}.sub{color:#5b6578;font-size:14px;margin:0 0 20px}
        section{background:#fff;border-radius:10px;padding:16px 18px;margin-bottom:18px}
        h2{font-size:18px;margin:0 0 4px}.hint{color:#5b6578;font-size:13.5px;margin:0 0 10px}
        table{border-collapse:collapse;width:100%}
        th{font-size:11.5px;text-transform:uppercase;letter-spacing:.05em;color:#5b6578;text-align:left;padding:8px 10px;border-bottom:2px solid #dfe4ec}
        td{padding:11px 10px;border-bottom:1px solid #e6e9ef;vertical-align:top}
        .pl{font-weight:700;white-space:nowrap}.pl small{display:block;font-weight:400;color:#5b6578;white-space:normal;max-width:170px}
        .tx{font-weight:600}.im{color:#5b6578;font-style:italic}
        .url{font:12.5px/1.45 ui-monospace,Menlo,monospace;word-break:break-all}.url a{color:#1f4fd8}
        img{display:block;max-width:260px;border:1px solid #dfe4ec;border-radius:6px;margin-top:6px}
        .pill{display:inline-block;font-size:11.5px;font-weight:700;text-transform:uppercase;padding:3px 8px;border-radius:20px;border:1.5px solid;margin-bottom:4px}
        </style></head><body><main>
        """
        let name = htmlEscape(fileURL?.lastPathComponent ?? "")
        let f = DateFormatter()
        f.dateStyle = .medium
        f.timeStyle = .short
        h += "<h1>Link report</h1><p class=\"sub\">\(name) &middot; \(htmlEscape(doc?.summary ?? "")) &middot; \(links.count) links (\(uniqueURLs.count) unique addresses) &middot; checked \(htmlEscape(f.string(from: Date())))</p>"
        for cat in Category.allCases {
            let items = links.filter { results[$0.url]?.cat == cat }
            let color = colors[cat] ?? "#333"
            h += "<section><h2 style=\"color:\(color)\">\(cat.title) (\(items.count))</h2><p class=\"hint\">\(htmlEscape(cat.explanation))</p>"
            if items.isEmpty { h += "<p>None.</p></section>"; continue }
            h += "<table><thead><tr><th>Location</th><th>Link</th><th>Address</th><th>Result</th></tr></thead><tbody>"
            for l in items {
                let r = results[l.url]
                let label = l.text.isEmpty ? "<span class=\"im\">\(htmlEscape(l.hint))</span>" : "<span class=\"tx\">\(htmlEscape(l.text))</span>"
                let picture = (cat != .ok ? thumbs[l.id].flatMap(jpeg) : nil).map { "<img src=\"\($0)\" alt=\"\">" } ?? ""
                let landed = r?.landed.map { "<div style=\"color:#5b6578\">Ends up at: \(htmlEscape($0))</div>" } ?? ""
                h += "<tr><td class=\"pl\">\(htmlEscape(l.place))<small>\(htmlEscape(l.context))</small></td><td>\(label)\(picture)</td>"
                h += "<td class=\"url\"><a href=\"\(htmlEscape(l.url))\">\(htmlEscape(l.url))</a>\(landed)</td>"
                h += "<td><span class=\"pill\" style=\"color:\(color)\">\(cat.label)</span><br>\(htmlEscape(r?.detail ?? ""))</td></tr>"
            }
            h += "</tbody></table></section>"
        }
        h += "</main></body></html>"
        save(Data(h.utf8), ext: "html")
    }
}

// MARK: - Main window

struct MainView: View {
    @ObservedObject private var s = Session.shared
    @State private var targeted = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Image(systemName: "link").font(.title2).foregroundStyle(Color.accentColor)
                Text("Pare Link Checker").font(.title2.weight(.semibold))
                Spacer()
                if s.doc != nil {
                    Button { s.choose() } label: { Label("Open…", systemImage: "doc") }
                        .disabled(s.busy)
                    Button { s.checkAgain() } label: { Label(s.checked ? "Re-check Problems" : "Check Again", systemImage: "arrow.clockwise") }
                        .disabled(s.busy || (s.checked && s.problemURLs.isEmpty))
                        .help("Checks again the links that did not come back OK")
                    Menu {
                        Button("Report to share (HTML, with pictures)…") { s.exportHTML() }
                        Button("Spreadsheet (CSV)…") { s.exportCSV() }
                    } label: { Label("Export", systemImage: "square.and.arrow.up") }
                        .fixedSize()
                        .disabled(s.busy || !s.checked)
                }
                UpdateButton(busy: s.busy)
            }
            .padding(.horizontal, 18).padding(.vertical, 12)
            UpdateBanner(busy: s.busy).padding(.horizontal, 18)
            Divider()
            if s.doc == nil && s.phase != .reading { DropView(targeted: targeted) } else { ResultsView() }
        }
        .onDrop(of: [UTType.fileURL], isTargeted: $targeted) { providers in
            guard !s.busy, let provider = providers.first else { return false }
            _ = provider.loadObject(ofClass: URL.self) { url, _ in
                guard let url else { return }
                Task { @MainActor in Session.shared.open(url) }
            }
            return true
        }
    }
}

struct DropView: View {
    @ObservedObject private var s = Session.shared
    let targeted: Bool

    var body: some View {
        VStack(spacing: 16) {
            Spacer()
            Image(systemName: "arrow.down.doc").font(.system(size: 46)).foregroundStyle(Color.accentColor)
            Text("Drop a file here to check its links").font(.title2.weight(.semibold))
            Text("PDF, Word (.docx), Excel (.xlsx) or PowerPoint (.pptx). Every web link is opened once from this Mac; the file itself never leaves it.")
                .foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 520)
            Button("Choose File…") { s.choose() }.controlSize(.large).keyboardShortcut(.defaultAction)
            if let n = s.notice { Text(n).foregroundStyle(.orange).multilineTextAlignment(.center).frame(maxWidth: 520) }
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(targeted ? Color.accentColor : Color.secondary.opacity(0.35), style: StrokeStyle(lineWidth: 2, dash: [8]))
                .padding(18)
        )
    }
}

struct ResultsView: View {
    @ObservedObject private var s = Session.shared

    private var headline: String {
        var parts = [s.fileURL?.lastPathComponent ?? ""]
        if let d = s.doc {
            parts.append(d.summary)
            parts.append("\(d.links.count) links (\(s.uniqueURLs.count) unique addresses)")
        }
        return parts.filter { !$0.isEmpty }.joined(separator: "  ·  ")
    }

    private var progressLabel: String {
        switch s.phase {
        case .reading: return s.readingNote
        case .checking: return "Checked \(s.done) of \(s.total) addresses"
        case .drawing: return "Drawing where each problem link sits…"
        default: return ""
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(headline).font(.callout).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            if s.busy {
                HStack(spacing: 10) {
                    if s.phase == .checking {
                        ProgressView(value: Double(s.done), total: Double(max(s.total, 1))).frame(maxWidth: 360)
                    } else {
                        ProgressView().controlSize(.small)
                    }
                    Text(progressLabel).font(.callout).foregroundStyle(.secondary).monospacedDigit()
                }
            }
            if let n = s.notice { Text(n).foregroundStyle(.orange) }
            if s.doc != nil, !s.links.isEmpty {
                HStack(spacing: 10) {
                    ForEach(Category.allCases, id: \.self) { c in
                        Tile(count: s.count(c), title: c == .broken ? "Broken (404 / not found)" : c.title,
                             color: c.color, selected: s.filter == c) { s.filter = s.filter == c ? nil : c }
                    }
                    Tile(count: s.links.count, title: "All links", color: .secondary, selected: s.filter == nil) { s.filter = nil }
                }
                if let f = s.filter { Text(f.explanation).font(.callout).foregroundStyle(.secondary) }
                if let note = s.doc?.note { Text(note).font(.caption).foregroundStyle(.secondary) }
                if let skipped = s.skippedNote { Text(skipped).font(.caption).foregroundStyle(.secondary) }
                if s.shown.isEmpty {
                    Text(s.busy ? "None so far." : "None.").foregroundStyle(.green).fontWeight(.semibold).padding(.top, 6)
                    Spacer()
                } else {
                    ScrollView {
                        LazyVStack(spacing: 8) {
                            ForEach(s.shown) { link in
                                LinkRow(link: link, result: s.results[link.url], thumb: s.thumbs[link.id], waiting: s.busy)
                            }
                        }
                        .padding(.bottom, 12)
                    }
                }
            } else {
                Spacer()
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct Tile: View {
    let count: Int
    let title: String
    let color: Color
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(count)").font(.system(size: 26, weight: .bold, design: .rounded)).foregroundStyle(color).monospacedDigit()
                Text(title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 9).fill(Color(nsColor: .controlBackgroundColor)))
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(selected ? color : Color.secondary.opacity(0.2), lineWidth: selected ? 2 : 1))
        }
        .buttonStyle(.plain)
        .help("Show only: \(title)")
    }
}

struct LinkRow: View {
    let link: LinkItem
    let result: CheckResult?
    let thumb: NSImage?
    let waiting: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            VStack(alignment: .leading, spacing: 3) {
                Text(link.place).font(.headline)
                if !link.context.isEmpty { Text(link.context).font(.caption).foregroundStyle(.secondary).lineLimit(3) }
            }
            .frame(width: 150, alignment: .leading)

            VStack(alignment: .leading, spacing: 6) {
                if link.text.isEmpty {
                    Text(link.hint).italic().foregroundStyle(.secondary)
                } else {
                    Text(link.text).fontWeight(.semibold)
                }
                if let thumb {
                    Image(nsImage: thumb).resizable().scaledToFit().frame(maxWidth: 280, maxHeight: 150, alignment: .leading)
                        .overlay(Rectangle().strokeBorder(Color.secondary.opacity(0.3)))
                }
            }
            .frame(minWidth: 200, maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .leading, spacing: 5) {
                Text(link.url).font(.system(size: 11, design: .monospaced)).textSelection(.enabled).lineLimit(4)
                if let landed = result?.landed {
                    Text("Ends up at: \(landed)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary).lineLimit(2)
                }
                HStack(spacing: 12) {
                    Button("Open") { if let u = URL(string: link.url) { NSWorkspace.shared.open(u) } }
                    Button("Copy") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(link.url, forType: .string)
                    }
                }
                .buttonStyle(.link).font(.caption)
            }
            .frame(minWidth: 220, maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .leading, spacing: 5) {
                let color = result?.cat.color ?? Color.secondary
                Text(result?.cat.label ?? (waiting ? "Waiting" : "Not checked"))
                    .font(.caption.weight(.bold)).textCase(.uppercase)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .foregroundStyle(color)
                    .overlay(Capsule().strokeBorder(color, lineWidth: 1.5))
                if let d = result?.detail { Text(d).font(.callout).fixedSize(horizontal: false, vertical: true) }
            }
            .frame(width: 230, alignment: .leading)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color(nsColor: .controlBackgroundColor)))
    }
}
