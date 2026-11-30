// Extract — finds every web link in a PDF, Word, Excel or PowerPoint file,
// with where it sits and the text you would click.

import Foundation
import PDFKit
import AppKit
import Vision

enum DocKind: String {
    case pdf = "PDF", word = "Word", excel = "Excel", powerpoint = "PowerPoint"

    static func of(_ url: URL) -> DocKind? {
        switch url.pathExtension.lowercased() {
        case "pdf": return .pdf
        case "docx", "docm", "dotx", "dotm": return .word
        case "xlsx", "xlsm", "xltx", "xltm": return .excel
        case "pptx", "pptm", "ppsx", "ppsm", "potx", "potm": return .powerpoint
        default: return nil
        }
    }
}

struct LinkItem: Identifiable {
    let id: Int
    var place: String        // "Page 6", "Slide 12", "Prices!B14", "Page 3 (approx.)"
    var context: String      // slide title, page title or nearest heading
    var text: String         // the words that carry the link
    var hint: String         // shown when there are no words: "Image or button, top right of the page"
    var url: String
    var pageIndex: Int?      // PDF only
    var rect: CGRect?        // PDF only, in page space
}

struct Extraction {
    var kind: DocKind
    var links: [LinkItem] = []
    var skipped: [String: Int] = [:]     // mailto, tel and so on
    var summary = ""                     // "72 pages"
    var pdf: PDFDocument?
    var note: String?
}

enum Extractor {
    static func extract(_ url: URL, progress: ((String) -> Void)? = nil) throws -> Extraction {
        guard let kind = DocKind.of(url) else {
            let ext = url.pathExtension.lowercased()
            if ["doc", "xls", "ppt"].contains(ext) {
                throw PGError("Old .\(ext) files can't be read. Open it and save it as .\(ext)x, then drop that in.")
            }
            throw PGError("Pare Link Checker reads PDF, Word (.docx), Excel (.xlsx) and PowerPoint (.pptx) files.")
        }
        var out: Extraction
        switch kind {
        case .pdf: out = try pdf(url, progress: progress)
        case .word: out = try office(url, kind: kind, parse: Office.word)
        case .excel: out = try office(url, kind: kind, parse: Office.excel)
        case .powerpoint: out = try office(url, kind: kind, parse: Office.powerpoint)
        }
        for i in out.links.indices { out.links[i] = renumbered(out.links[i], i) }
        return out
    }

    private static func renumbered(_ l: LinkItem, _ id: Int) -> LinkItem {
        LinkItem(id: id, place: l.place, context: l.context, text: l.text, hint: l.hint, url: l.url, pageIndex: l.pageIndex, rect: l.rect)
    }

    /// Returns the address if it is a web link; otherwise counts it as skipped.
    static func webURL(_ raw: String, skipped: inout [String: Int]) -> String? {
        let s = raw.trimmed
        guard !s.isEmpty else { return nil }
        let scheme = s.range(of: "^[A-Za-z][A-Za-z0-9+.-]*:", options: .regularExpression).map { String(s[$0]).dropLast().lowercased() }
        if scheme == "http" || scheme == "https" { return s }
        skipped[scheme ?? "other", default: 0] += 1
        return nil
    }

    // MARK: PDF

    /// Keynote and PowerPoint slice one clickable shape into many thin strips.
    /// Joins strips that touch so each clickable thing is reported once.
    static func mergeRects(_ rects: [CGRect], tol: CGFloat) -> [CGRect] {
        var parent = Array(rects.indices)
        func find(_ start: Int) -> Int {
            var i = start
            while parent[i] != i { parent[i] = parent[parent[i]]; i = parent[i] }
            return i
        }
        let grown = rects.map { $0.insetBy(dx: -tol, dy: -tol) }
        for i in rects.indices {
            for j in rects.indices where j > i {
                if grown[i].intersects(grown[j]) { parent[find(i)] = find(j) }
            }
        }
        var groups: [Int: CGRect] = [:]
        for i in rects.indices {
            let g = find(i)
            groups[g] = groups[g].map { $0.union(rects[i]) } ?? rects[i]
        }
        return Array(groups.values)
    }

    static func whereOnPage(_ rect: CGRect, in box: CGRect) -> String {
        let cx = (rect.midX - box.minX) / max(box.width, 1)
        let cy = 1 - (rect.midY - box.minY) / max(box.height, 1)
        let v = cy < 0.34 ? "top" : (cy < 0.67 ? "middle" : "bottom")
        let h = cx < 0.34 ? "left" : (cx < 0.67 ? "centre" : "right")
        return "\(v) \(h)"
    }

    /// The biggest text on the page: a human-friendly name for the slide or page.
    static func pageTitle(_ page: PDFPage) -> String {
        guard let s = page.attributedString, s.length > 0 else { return "" }
        var best = NSRange(location: 0, length: 0)
        var bestSize: CGFloat = 0
        s.enumerateAttribute(.font, in: NSRange(location: 0, length: s.length)) { value, range, _ in
            guard let font = value as? NSFont, font.pointSize > bestSize + 0.5 else { return }
            if s.attributedSubstring(from: range).string.trimmed.count >= 3 {
                bestSize = font.pointSize
                best = range
            }
        }
        return String(clean(s.attributedSubstring(from: best).string).prefix(80))
    }

    static func pdf(_ url: URL, progress: ((String) -> Void)? = nil) throws -> Extraction {
        guard let doc = PDFDocument(url: url) else { throw PGError("That PDF couldn't be opened.") }
        if doc.isLocked { throw PGError("That PDF is password protected. Remove the password, then drop it in again.") }
        var out = Extraction(kind: .pdf, pdf: doc)
        out.summary = doc.pageCount == 1 ? "1 page" : "\(doc.pageCount) pages"
        for p in 0..<doc.pageCount {
            progress?("Reading page \(p + 1) of \(doc.pageCount) and scanning it for QR codes…")
            autoreleasepool {
                if let page = doc.page(at: p) { pdfPage(page, index: p, into: &out) }
            }
        }
        return out
    }

    private static func pdfPage(_ page: PDFPage, index p: Int, into out: inout Extraction) {
        var byURL: [String: [CGRect]] = [:]
        var order: [String] = []
        for a in page.annotations {
            guard (a.type ?? "") == "Link" else { continue }
            guard let target = a.url ?? (a.action as? PDFActionURL)?.url else { continue }
            guard let web = webURL(target.absoluteString, skipped: &out.skipped) else { continue }
            if byURL[web] == nil { order.append(web) }
            byURL[web, default: []].append(a.bounds.standardized)
        }
        let codes = qrCodes(on: page)
        if order.isEmpty && codes.isEmpty { return }
        let box = page.bounds(for: .mediaBox)
        let title = pageTitle(page)
        var pageLinks: [LinkItem] = []
        for web in order {
            // The second pass joins an icon to its caption when both go to the same address.
            for rect in mergeRects(mergeRects(byURL[web] ?? [], tol: 3), tol: 25) {
                let text = String(clean(page.selection(for: rect.insetBy(dx: -1, dy: -1))?.string ?? "").prefix(140))
                pageLinks.append(LinkItem(id: 0, place: "Page \(p + 1)", context: title, text: text,
                                          hint: "Image or button with no text, \(whereOnPage(rect, in: box)) of the page",
                                          url: web, pageIndex: p, rect: rect))
            }
        }
        // An icon often sits near a text link to the same address: borrow that text.
        var named: [String: String] = [:]
        for l in pageLinks where !l.text.isEmpty && named[l.url] == nil { named[l.url] = l.text }
        for i in pageLinks.indices where pageLinks[i].text.isEmpty {
            if let n = named[pageLinks[i].url] { pageLinks[i].hint = "Image or button beside \u{201C}\(n)\u{201D}" }
        }
        pageLinks.sort { a, b in
            let ra = a.rect ?? .zero, rb = b.rect ?? .zero
            return abs(ra.maxY - rb.maxY) > 4 ? ra.maxY > rb.maxY : ra.minX < rb.minX
        }

        // QR codes drawn on the page: the address inside each one is checked like any other link.
        var qrLinks: [LinkItem] = []
        for code in codes {
            guard let web = qrWebAddress(code.payload) else { out.skipped["qr", default: 0] += 1; continue }
            let spot = whereOnPage(code.rect, in: box)
            let under = pageLinks.indices.filter { (pageLinks[$0].rect ?? .zero).intersects(code.rect) }
            if let twin = under.first(where: { sameAddress(pageLinks[$0].url, web) }) {
                // Already listed as a clickable link: just say it is a QR code.
                if pageLinks[twin].text.isEmpty { pageLinks[twin].hint = "QR code (also clickable), \(spot) of the page" }
                continue
            }
            var hint = "QR code, \(spot) of the page"
            if let other = under.first {
                hint += ". Its clickable link goes to a different address: \(pageLinks[other].url.prefix(90))"
            }
            qrLinks.append(LinkItem(id: 0, place: "Page \(p + 1)", context: title, text: "", hint: hint,
                                    url: web, pageIndex: p, rect: code.rect))
        }
        out.links += pageLinks + qrLinks
    }

    // MARK: QR codes

    struct QRHit {
        let payload: String
        let rect: CGRect      // in page space
    }

    /// Draws the page and asks macOS to find the QR codes on it.
    static func qrCodes(on page: PDFPage) -> [QRHit] {
        let box = page.bounds(for: .mediaBox)
        guard box.width > 1, box.height > 1 else { return [] }
        let k = min(4, 2000 / box.width)
        let w = Int((box.width * k).rounded()), h = Int((box.height * k).rounded())
        guard w > 0, h > 0,
              let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return [] }
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.scaleBy(x: k, y: k)
        page.draw(with: .mediaBox, to: ctx)
        guard let image = ctx.makeImage() else { return [] }
        let request = VNDetectBarcodesRequest()
        request.symbologies = [.qr]
        do { try VNImageRequestHandler(cgImage: image, options: [:]).perform([request]) } catch { return [] }
        var hits: [QRHit] = []
        for o in request.results ?? [] {
            guard let payload = o.payloadStringValue, !payload.isEmpty else { continue }
            let b = o.boundingBox      // 0...1, measured from the bottom left, like the page itself
            hits.append(QRHit(payload: payload,
                              rect: CGRect(x: box.minX + b.minX * box.width, y: box.minY + b.minY * box.height,
                                           width: b.width * box.width, height: b.height * box.height)))
        }
        return hits
    }

    /// "www.example.com/x" in a QR code opens as a web page on a phone, so it counts as one.
    static func qrWebAddress(_ payload: String) -> String? {
        let s = payload.trimmed
        if s.range(of: "^https?://", options: [.regularExpression, .caseInsensitive]) != nil {
            guard let r = s.range(of: "://") else { return s }
            return s[..<r.lowerBound].lowercased() + String(s[r.lowerBound...])
        }
        if s.range(of: "^(www\\.)?[a-z0-9-]+(\\.[a-z0-9-]+)*\\.[a-z]{2,}(/\\S*)?$", options: [.regularExpression, .caseInsensitive]) != nil {
            return "https://" + s
        }
        return nil
    }

    static func sameAddress(_ a: String, _ b: String) -> Bool {
        func plain(_ u: String) -> String {
            var t = u.lowercased()
            t = t.replacingOccurrences(of: "^https?://", with: "", options: .regularExpression)
            t = t.replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression)
            t = t.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
            return t
        }
        return plain(a) == plain(b)
    }

    /// A picture of the area around a link, with the link outlined in red.
    static func snapshot(page: PDFPage, rect: CGRect) -> NSImage? {
        let box = page.bounds(for: .mediaBox)
        let padX = max(70, (300 - rect.width) / 2), padY = max(50, (140 - rect.height) / 2)
        let crop = rect.insetBy(dx: -padX, dy: -padY).intersection(box)
        guard crop.width > 2, crop.height > 2 else { return nil }
        let k = min(3, 720 / crop.width)
        let w = Int((crop.width * k).rounded()), h = Int((crop.height * k).rounded())
        guard w > 0, h > 0,
              let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.scaleBy(x: k, y: k)
        ctx.translateBy(x: -(crop.minX - box.minX), y: -(crop.minY - box.minY))
        ctx.saveGState()
        page.draw(with: .mediaBox, to: ctx)
        ctx.restoreGState()
        ctx.setStrokeColor(CGColor(red: 0.86, green: 0.12, blue: 0.12, alpha: 1))
        ctx.setLineWidth(5 / k)
        ctx.stroke(rect.offsetBy(dx: -box.minX, dy: -box.minY).insetBy(dx: -3 / k, dy: -3 / k))
        guard let image = ctx.makeImage() else { return nil }
        return NSImage(cgImage: image, size: NSSize(width: CGFloat(w) / 2, height: CGFloat(h) / 2))
    }

    // MARK: Office files (zip archives of XML)

    private static func office(_ url: URL, kind: DocKind, parse: (URL, inout Extraction) throws -> Void) throws -> Extraction {
        let fm = FileManager.default
        let work = fm.temporaryDirectory.appendingPathComponent("PareLinkChecker-\(UUID().uuidString)")
        try fm.createDirectory(at: work, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: work) }
        guard Tools.runQuick("/usr/bin/ditto", ["-x", "-k", url.path, work.path]) == 0 else {
            throw PGError("That file couldn't be opened. If it has a password, remove it and try again.")
        }
        var out = Extraction(kind: kind)
        try parse(work, &out)
        return out
    }
}

// MARK: - XML helpers

final class SAX: NSObject, XMLParserDelegate {
    var onStart: ((String, [String: String]) -> Void)?
    var onEnd: ((String) -> Void)?
    var onText: ((String) -> Void)?

    @discardableResult
    func parse(_ url: URL) -> Bool {
        guard let parser = XMLParser(contentsOf: url) else { return false }
        parser.delegate = self
        return parser.parse()
    }

    func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?,
                qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
        onStart?(elementName, attributeDict)
    }
    func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
        onEnd?(elementName)
    }
    func parser(_ parser: XMLParser, foundCharacters string: String) { onText?(string) }
}

enum Office {
    struct Rel { let target: String; let type: String; let external: Bool }

    /// Reads the relationships file that sits beside a part (word/document.xml -> word/_rels/document.xml.rels).
    static func rels(for part: URL) -> [String: Rel] {
        let file = part.deletingLastPathComponent().appendingPathComponent("_rels").appendingPathComponent(part.lastPathComponent + ".rels")
        var out: [String: Rel] = [:]
        let sax = SAX()
        sax.onStart = { name, a in
            guard name == "Relationship", let id = a["Id"], let target = a["Target"] else { return }
            out[id] = Rel(target: target, type: a["Type"] ?? "", external: (a["TargetMode"] ?? "") == "External")
        }
        sax.parse(file)
        return out
    }

    static func resolve(_ target: String, from part: URL, root: URL) -> URL {
        if target.hasPrefix("/") { return root.appendingPathComponent(String(target.dropFirst())).standardizedFileURL }
        return part.deletingLastPathComponent().appendingPathComponent(target).standardizedFileURL
    }

    /// Pulls the address out of a field code such as: HYPERLINK "https://example.com" \o "tip"
    static func fieldURL(_ instr: String) -> String? {
        guard let r = instr.range(of: "HYPERLINK\\s+\"([^\"]+)\"", options: [.regularExpression, .caseInsensitive]) else { return nil }
        let m = String(instr[r])
        guard let a = m.firstIndex(of: "\""), let b = m.lastIndex(of: "\""), a < b else { return nil }
        return String(m[m.index(after: a)..<b])
    }

    // MARK: Word

    static func word(_ root: URL, _ out: inout Extraction) throws {
        let main = root.appendingPathComponent("word/document.xml")
        guard FileManager.default.fileExists(atPath: main.path) else { throw PGError("That doesn't look like a Word document.") }
        var links: [LinkItem] = []
        var skipped = out.skipped
        let pages = wordPart(main, label: nil, links: &links, skipped: &skipped)
        let dir = root.appendingPathComponent("word")
        let others = ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [])
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        for f in others where f.pathExtension == "xml" {
            let n = f.lastPathComponent
            var label: String?
            if n.hasPrefix("header") { label = "Header" }
            else if n.hasPrefix("footer") { label = "Footer" }
            else if n == "footnotes.xml" { label = "Footnotes" }
            else if n == "endnotes.xml" { label = "Endnotes" }
            if let label { _ = wordPart(f, label: label, links: &links, skipped: &skipped) }
        }
        out.links = links
        out.skipped = skipped
        out.summary = pages > 1 ? "about \(pages) pages" : "Word document"
        out.note = pages > 1
            ? "Page numbers come from the last time the document was laid out in Word, so treat them as approximate."
            : "This document has no saved page breaks, so links are located by their nearest heading."
    }

    /// Returns the number of pages seen (1 when the file carries no page marks).
    private static func wordPart(_ part: URL, label: String?, links: inout [LinkItem], skipped: inout [String: Int]) -> Int {
        let rels = Office.rels(for: part)
        var found: [LinkItem] = []
        var skip = skipped
        var page = 1, sawMarks = false
        var heading = "", para = "", style = ""
        var inText = false, inInstr = false
        var linkURL: String?, linkText = ""
        var instr = "", fieldURLNow: String?, fieldText = "", fieldOpen = false
        var paraItems: [Int] = []

        func place() -> String { label ?? "Page \(page)" }
        func emit(_ raw: String, _ text: String, hint: String) {
            guard let web = Extractor.webURL(raw, skipped: &skip) else { return }
            paraItems.append(found.count)
            found.append(LinkItem(id: 0, place: place(), context: heading, text: String(clean(text).prefix(140)),
                                  hint: hint, url: web, pageIndex: page, rect: nil))
        }

        let sax = SAX()
        sax.onStart = { name, a in
            switch name {
            case "w:p": para = ""; style = ""; paraItems = []
            case "w:pStyle": style = a["w:val"] ?? ""
            case "w:lastRenderedPageBreak": page += 1; sawMarks = true
            case "w:t": inText = true
            case "w:instrText": inInstr = true
            case "w:hyperlink":
                if let id = a["r:id"], let r = rels[id], r.external { linkURL = r.target; linkText = "" }
            case "w:fldSimple":
                if let u = fieldURL(a["w:instr"] ?? "") { linkURL = u; linkText = "" }
            case "w:fldChar":
                switch a["w:fldCharType"] ?? "" {
                case "begin": instr = ""; fieldURLNow = nil; fieldOpen = false
                case "separate":
                    if let u = fieldURL(instr) { fieldURLNow = u; fieldText = ""; fieldOpen = true }
                case "end":
                    if let u = fieldURLNow { emit(u, fieldText, hint: "Link with no text") }
                    fieldURLNow = nil; fieldOpen = false
                default: break
                }
            case "a:hlinkClick":
                if let id = a["r:id"], let r = rels[id], r.external { emit(r.target, "", hint: "Image") }
            default: break
            }
        }
        sax.onText = { s in
            if inInstr { instr += s }
            guard inText else { return }
            para += s
            if linkURL != nil { linkText += s }
            if fieldOpen { fieldText += s }
        }
        sax.onEnd = { name in
            switch name {
            case "w:t": inText = false
            case "w:instrText": inInstr = false
            case "w:hyperlink", "w:fldSimple":
                if let u = linkURL { emit(u, linkText, hint: "Link with no text") }
                linkURL = nil
            case "w:p":
                let text = clean(para)
                let s = style.lowercased()
                if !text.isEmpty, s.hasPrefix("heading") || s == "title" { heading = String(text.prefix(80)) }
                for i in paraItems where found[i].text.isEmpty && !text.isEmpty {
                    found[i].hint += ", in the paragraph \u{201C}\(text.prefix(60))\u{201D}"
                }
                paraItems = []
            default: break
            }
        }
        sax.parse(part)
        if label == nil {
            for i in found.indices {
                found[i].place = sawMarks ? "Page \(found[i].pageIndex ?? 1) (approx.)" : "Body text"
                found[i].pageIndex = nil
            }
        } else {
            for i in found.indices { found[i].pageIndex = nil }
        }
        links += found
        skipped = skip
        return sawMarks ? page : 1
    }

    // MARK: PowerPoint

    static func powerpoint(_ root: URL, _ out: inout Extraction) throws {
        let pres = root.appendingPathComponent("ppt/presentation.xml")
        guard FileManager.default.fileExists(atPath: pres.path) else { throw PGError("That doesn't look like a PowerPoint file.") }
        let presRels = rels(for: pres)
        var order: [String] = []
        let sax = SAX()
        sax.onStart = { name, a in if name == "p:sldId", let id = a["r:id"] { order.append(id) } }
        sax.parse(pres)
        var links: [LinkItem] = []
        var skipped = out.skipped
        var n = 0
        for id in order {
            guard let rel = presRels[id] else { continue }
            n += 1
            slide(resolve(rel.target, from: pres, root: root), number: n, links: &links, skipped: &skipped)
        }
        out.links = links
        out.skipped = skipped
        out.summary = n == 1 ? "1 slide" : "\(n) slides"
    }

    private static func slide(_ part: URL, number: Int, links: inout [LinkItem], skipped: inout [String: Int]) {
        let rels = Office.rels(for: part)
        var found: [LinkItem] = []
        var skip = skipped
        var title = ""
        // current shape
        var inShape = false, shapeName = "", shapeLink: String?, shapeText = "", shapeIsTitle = false, inProps = false, gotProps = false
        // current run
        var inRun = false, inRunProps = false, runLink: String?, runText = "", inText = false
        var paragraph = 0, lastRun: (index: Int, paragraph: Int)?, lastRunRaw = ""
        let shapes: Set<String> = ["p:sp", "p:pic", "p:graphicFrame", "p:cxnSp"]

        func target(_ a: [String: String]) -> String? {
            guard let id = a["r:id"], let r = rels[id], r.external else { return nil }
            return r.target
        }
        func add(_ raw: String, _ text: String, hint: String) -> Int? {
            guard let web = Extractor.webURL(raw, skipped: &skip) else { return nil }
            found.append(LinkItem(id: 0, place: "Slide \(number)", context: "", text: String(clean(text).prefix(140)),
                                  hint: hint, url: web, pageIndex: nil, rect: nil))
            return found.count - 1
        }

        let sax = SAX()
        sax.onStart = { name, a in
            if shapes.contains(name) {
                inShape = true; shapeName = ""; shapeLink = nil; shapeText = ""; shapeIsTitle = false; gotProps = false
                return
            }
            switch name {
            case "p:cNvPr":
                if inShape, !gotProps {
                    gotProps = true; inProps = true
                    shapeName = (a["descr"] ?? "").isEmpty ? (a["name"] ?? "") : (a["descr"] ?? "")
                }
            case "p:ph":
                let t = a["type"] ?? ""
                if t == "title" || t == "ctrTitle" { shapeIsTitle = true }
            case "a:p": paragraph += 1
            case "a:r": inRun = true; runLink = nil; runText = ""
            case "a:rPr": if inRun { inRunProps = true }
            case "a:t": inText = true
            case "a:hlinkClick":
                if inProps { shapeLink = target(a) ?? shapeLink }
                else if inRunProps { runLink = target(a) }
            default: break
            }
        }
        sax.onText = { s in
            guard inText else { return }
            if inRun { runText += s }
            if inShape { shapeText += s }
        }
        sax.onEnd = { name in
            if shapes.contains(name) {
                let text = clean(shapeText)
                if shapeIsTitle, !text.isEmpty { title = String(text.prefix(80)) }
                if let u = shapeLink {
                    let what = shapeName.isEmpty ? "Image or shape" : "Image or shape \u{201C}\(shapeName.prefix(60))\u{201D}"
                    _ = add(u, text, hint: what)
                }
                inShape = false
                return
            }
            switch name {
            case "p:cNvPr": inProps = false
            case "a:rPr": inRunProps = false
            case "a:t": inText = false
            case "a:p": if inShape { shapeText += " " }
            case "a:r":
                inRun = false
                guard let u = runLink else { lastRun = nil; return }
                // Words formatted separately but linked to the same place read as one link.
                if let last = lastRun, last.paragraph == paragraph, found[last.index].url == u.trimmed {
                    lastRunRaw += runText
                    found[last.index].text = String(clean(lastRunRaw).prefix(140))
                } else if let i = add(u, runText, hint: "Link with no text") {
                    lastRun = (i, paragraph)
                    lastRunRaw = runText
                }
            default: break
            }
        }
        sax.parse(part)
        for i in found.indices { found[i].context = title }
        links += found
        skipped = skip
    }

    // MARK: Excel

    static func excel(_ root: URL, _ out: inout Extraction) throws {
        let book = root.appendingPathComponent("xl/workbook.xml")
        guard FileManager.default.fileExists(atPath: book.path) else { throw PGError("That doesn't look like an Excel workbook.") }
        let bookRels = rels(for: book)
        var sheets: [(name: String, id: String)] = []
        let sax = SAX()
        sax.onStart = { name, a in if name == "sheet", let id = a["r:id"] { sheets.append((a["name"] ?? "Sheet", id)) } }
        sax.parse(book)

        // Shared strings: the text of most cells lives here.
        var strings: [String] = []
        var current = "", inT = false
        let ss = SAX()
        ss.onStart = { name, _ in if name == "si" { current = "" } else if name == "t" { inT = true } }
        ss.onText = { s in if inT { current += s } }
        ss.onEnd = { name in if name == "t" { inT = false } else if name == "si" { strings.append(current) } }
        ss.parse(root.appendingPathComponent("xl/sharedStrings.xml"))

        var links: [LinkItem] = []
        var skipped = out.skipped
        for s in sheets {
            guard let rel = bookRels[s.id] else { continue }
            sheet(resolve(rel.target, from: book, root: root), name: s.name, strings: strings, links: &links, skipped: &skipped)
        }
        out.links = links
        out.skipped = skipped
        out.summary = sheets.count == 1 ? "1 sheet" : "\(sheets.count) sheets"
    }

    private static func sheet(_ part: URL, name: String, strings: [String], links: inout [LinkItem], skipped: inout [String: Int]) {
        let rels = Office.rels(for: part)
        // Pass 1: the cells that carry a link.
        var targets: [(cell: String, url: String, display: String)] = []
        let first = SAX()
        first.onStart = { el, a in
            guard el == "hyperlink", let ref = a["ref"], let id = a["r:id"], let r = rels[id], r.external else { return }
            let cell = ref.split(separator: ":").first.map(String.init) ?? ref
            targets.append((cell, r.target, a["display"] ?? ""))
        }
        first.parse(part)
        let wanted = Set(targets.map { $0.cell })

        // Pass 2: what those cells say, plus any HYPERLINK() formulas.
        var values: [String: String] = [:]
        var formulas: [(cell: String, url: String, text: String)] = []
        var cell = "", type = "", value = "", formula = "", inV = false, inF = false, inIS = false
        let second = SAX()
        second.onStart = { el, a in
            switch el {
            case "c": cell = a["r"] ?? ""; type = a["t"] ?? ""; value = ""; formula = ""
            case "v": inV = true
            case "f": inF = true
            case "t": inIS = true
            default: break
            }
        }
        second.onText = { s in
            if inV { value += s } else if inF { formula += s } else if inIS { value += s }
        }
        second.onEnd = { el in
            switch el {
            case "v": inV = false
            case "f": inF = false
            case "t": inIS = false
            case "c":
                var shown = value
                if type == "s", let i = Int(value.trimmed), strings.indices.contains(i) { shown = strings[i] }
                if wanted.contains(cell) { values[cell] = shown }
                if let u = fieldURL(formula.replacingOccurrences(of: "(", with: " ")) {
                    // No saved result in the cell: fall back to the name given in the formula.
                    var text = clean(shown)
                    if text.isEmpty, let r = formula.range(of: "HYPERLINK\\(\\s*\"[^\"]+\"\\s*,\\s*\"[^\"]*\"", options: [.regularExpression, .caseInsensitive]) {
                        let parts = formula[r].components(separatedBy: "\"")
                        if parts.count >= 4 { text = parts[3] }
                    }
                    formulas.append((cell, u, text))
                }
            default: break
            }
        }
        if !wanted.isEmpty || (try? String(contentsOf: part, encoding: .utf8))?.contains("HYPERLINK(") == true {
            second.parse(part)
        }

        var skip = skipped
        for t in targets {
            guard let web = Extractor.webURL(t.url, skipped: &skip) else { continue }
            let text = clean(values[t.cell] ?? "").isEmpty ? clean(t.display) : clean(values[t.cell] ?? "")
            links.append(LinkItem(id: 0, place: "\(name)!\(t.cell)", context: "Sheet \u{201C}\(name)\u{201D}", text: String(text.prefix(140)),
                                  hint: "Cell with no text", url: web, pageIndex: nil, rect: nil))
        }
        for f in formulas {
            guard let web = Extractor.webURL(f.url, skipped: &skip) else { continue }
            links.append(LinkItem(id: 0, place: "\(name)!\(f.cell)", context: "Sheet \u{201C}\(name)\u{201D}", text: String(clean(f.text).prefix(140)),
                                  hint: "HYPERLINK formula", url: web, pageIndex: nil, rect: nil))
        }
        skipped = skip
    }
}
