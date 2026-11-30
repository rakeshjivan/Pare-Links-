// Checker — opens each address once from this Mac and decides whether it works.

import Foundation

enum Category: String, CaseIterable {
    case broken, problem, warn, unverified, ok

    var label: String {
        switch self {
        case .broken: return "Broken"
        case .problem: return "Failed"
        case .warn: return "Check"
        case .unverified: return "Unverified"
        case .ok: return "OK"
        }
    }
    var title: String {
        switch self {
        case .broken: return "Broken"
        case .problem: return "Other failures"
        case .warn: return "Probably wrong"
        case .unverified: return "Could not verify"
        case .ok: return "Working"
        }
    }
    var explanation: String {
        switch self {
        case .broken: return "404 or page not found. These need fixing."
        case .problem: return "The site errored, timed out or could not be reached. Often temporary, so re-check before changing these."
        case .warn: return "The link opens, but lands somewhere suspicious such as the site home page or a private video."
        case .unverified: return "These sites block automated checks, so the result is unknown. Open each one to confirm."
        case .ok: return "These links opened normally."
        }
    }
    var rank: Int { Category.allCases.firstIndex(of: self) ?? 0 }
}

struct CheckResult {
    var cat: Category
    var detail: String
    var code: Int?
    var landed: String?
}

enum Checker {
    static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 25
        c.timeoutIntervalForResource = 60
        c.httpMaximumConnectionsPerHost = 3
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpAdditionalHeaders = [
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
            "Accept-Language": "en-AU,en;q=0.9",
        ]
        return URLSession(configuration: c)
    }()

    struct Raw {
        var code = 0
        var contentType = ""
        var endURL = ""
        var body = ""
        var error: URLError.Code?
        var malformed = false
    }

    /// Requests the address and reads only the start of the page: enough to see its title.
    static func fetch(_ address: String) async -> Raw {
        var raw = Raw()
        guard let url = URL(string: address), url.host != nil else { raw.malformed = true; return raw }
        do {
            let (bytes, response) = try await session.bytes(for: URLRequest(url: url))
            guard let http = response as? HTTPURLResponse else { return raw }
            raw.code = http.statusCode
            raw.contentType = http.value(forHTTPHeaderField: "Content-Type") ?? ""
            raw.endURL = http.url?.absoluteString ?? ""
            if raw.code < 400, raw.contentType.lowercased().contains("html") {
                var data = Data()
                do {
                    for try await byte in bytes {
                        data.append(byte)
                        if data.count >= 120_000 { break }
                    }
                } catch {}
                raw.body = String(decoding: data, as: UTF8.self)
            }
            bytes.task.cancel()
        } catch let e as URLError {
            raw.error = e.code
        } catch {
            raw.error = .unknown
        }
        return raw
    }

    // MARK: What to request

    /// A deleted YouTube video still returns a normal page, so those are checked through
    /// YouTube's own lookup service. Returns the plain video address, or nil.
    static func youtubeTarget(_ address: String) -> String? {
        guard let c = URLComponents(string: address), var host = c.host?.lowercased() else { return nil }
        for prefix in ["www.", "m."] where host.hasPrefix(prefix) { host = String(host.dropFirst(prefix.count)) }
        let path = c.path
        let seg = path.split(separator: "/").map(String.init)
        func query(_ name: String) -> String? { c.queryItems?.first { $0.name == name }?.value }
        if host == "youtu.be", let id = seg.first { return "https://www.youtube.com/watch?v=\(id)" }
        guard host == "youtube.com" || host == "youtube-nocookie.com" else { return nil }
        if path == "/watch", let v = query("v") { return "https://www.youtube.com/watch?v=\(v)" }
        if path == "/playlist", let l = query("list") { return "https://www.youtube.com/playlist?list=\(l)" }
        if seg.count >= 2, ["shorts", "embed", "live"].contains(seg[0]) { return "https://www.youtube.com/watch?v=\(seg[1])" }
        return nil
    }

    static func requestFor(_ address: String) -> (youtube: Bool, fetch: String) {
        if let yt = youtubeTarget(address) {
            var allowed = CharacterSet.alphanumerics
            allowed.insert(charactersIn: "-._~")
            let q = yt.addingPercentEncoding(withAllowedCharacters: allowed) ?? yt
            return (true, "https://www.youtube.com/oembed?format=json&url=\(q)")
        }
        return (false, address.components(separatedBy: "#").first ?? address)
    }

    // MARK: Reading the answer

    private static let notFound = try! NSRegularExpression(pattern:
        #"(page\s+(was\s+|is\s+|could\s+|can(no|')t\s+be\s+)?not\s+(be\s+)?found"# +
        #"|^\s*404\b|\berror\s+404\b|\b404\s+(error|not\s+found|page)"# +
        #"|^\s*((file|document|content|resource|product|item|oops\W*)\s+)?not\s+found\b"# +
        #"|page\s+(you\s+(requested|are\s+looking\s+for)\s+)?(does\s*n[o']t|no\s+longer)\s+exist"# +
        #"|(page|file|document|content)\s+(is\s+)?no\s+longer\s+available"# +
        #"|can(no|')t\s+find\s+(that|the|this)\s+page"# +
        #"|video\s+unavailable)"#, options: [.caseInsensitive])

    private static func saysNotFound(_ s: String) -> Bool {
        notFound.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    private static func capture(_ pattern: String, in s: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators]),
              let m = re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)), m.numberOfRanges > 1,
              let r = Range(m.range(at: 1), in: s) else { return nil }
        return String(s[r])
    }

    private static func decodeEntities(_ s: String) -> String {
        var out = s
        for (a, b) in [("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&nbsp;", " "),
                       ("&#39;", "'"), ("&#x27;", "'"), ("&apos;", "'"), ("&#8217;", "'"), ("&rsquo;", "'")] {
            out = out.replacingOccurrences(of: a, with: b, options: .caseInsensitive)
        }
        return out
    }

    /// Catches pages that load normally but only say "page not found".
    static func looksNotFound(_ body: String) -> String? {
        if let t = capture("<title[^>]*>(.*?)</title>", in: body) {
            let title = clean(decodeEntities(t))
            if !title.isEmpty, saysNotFound(title) { return "Page title says: \u{201C}\(title.prefix(80))\u{201D}" }
        }
        if let h = capture("<h1[^>]*>(.*?)</h1>", in: body) {
            let h1 = clean(decodeEntities(h.replacingOccurrences(of: "<[^>]+>", with: " ", options: .regularExpression)))
            if !h1.isEmpty, h1.count < 90, saysNotFound(h1) { return "Page heading says: \u{201C}\(h1.prefix(80))\u{201D}" }
        }
        return nil
    }

    private static func isHome(_ path: String) -> Bool {
        let p = path.isEmpty ? "/" : path
        return p.range(of: #"^/?([a-z]{2}([-_][a-zA-Z]{2})?/?)?$"#, options: .regularExpression) != nil
            || p.range(of: #"^/(australasia|home|index\.\w+)/?$"#, options: .regularExpression) != nil
    }

    private static func stripSlash(_ s: String) -> String {
        var t = s
        while t.hasSuffix("/") { t.removeLast() }
        return t
    }

    static func classify(_ address: String, _ raw: Raw) -> CheckResult {
        let req = requestFor(address)
        if raw.malformed { return CheckResult(cat: .problem, detail: "The link address is malformed") }
        if raw.code == 0 {
            let e = raw.error
            if e == .cannotFindHost || e == .dnsLookupFailed {
                return CheckResult(cat: .broken, detail: "Website address does not exist (domain not found)")
            }
            if e == .timedOut { return CheckResult(cat: .problem, detail: "Timed out (site too slow or not responding)") }
            if e == .secureConnectionFailed || e == .serverCertificateUntrusted || e == .serverCertificateHasBadDate
                || e == .serverCertificateHasUnknownRoot || e == .serverCertificateNotYetValid || e == .clientCertificateRejected {
                return CheckResult(cat: .problem, detail: "Security certificate problem on the site")
            }
            if e == .httpTooManyRedirects { return CheckResult(cat: .problem, detail: "Redirect loop") }
            if e == .badURL || e == .unsupportedURL { return CheckResult(cat: .problem, detail: "The link address is malformed") }
            return CheckResult(cat: .problem, detail: "Could not connect to the site")
        }
        let code = raw.code
        if req.youtube {
            if code == 200 { return CheckResult(cat: .ok, detail: "Video exists", code: 200) }
            if code == 400 || code == 404 { return CheckResult(cat: .broken, detail: "YouTube video not found (deleted or wrong link)", code: code) }
            if code == 401 || code == 403 { return CheckResult(cat: .warn, detail: "YouTube video is private or restricted. Open it to confirm.", code: code) }
            return CheckResult(cat: .unverified, detail: "YouTube would not confirm (HTTP \(code))", code: code)
        }
        let landed: String? = (!raw.endURL.isEmpty && stripSlash(raw.endURL) != stripSlash(req.fetch)) ? raw.endURL : nil
        if code == 404 { return CheckResult(cat: .broken, detail: "404 Not Found", code: code, landed: landed) }
        if code == 410 { return CheckResult(cat: .broken, detail: "410 Gone (removed)", code: code, landed: landed) }
        if [401, 403, 405, 406, 429, 999].contains(code) {
            return CheckResult(cat: .unverified, detail: "Site refused the automated check (HTTP \(code)). Open it to confirm.", code: code, landed: landed)
        }
        if code >= 500 { return CheckResult(cat: .problem, detail: "Server error (HTTP \(code))", code: code, landed: landed) }
        if code >= 400 { return CheckResult(cat: .problem, detail: "HTTP \(code)", code: code, landed: landed) }
        if raw.contentType.lowercased().contains("html"), let said = looksNotFound(raw.body) {
            return CheckResult(cat: .broken, detail: "Page not found (loads, but shows an error page). \(said)", code: code, landed: landed)
        }
        if let landed, let a = URLComponents(string: req.fetch), let b = URLComponents(string: landed),
           !isHome(a.path), isHome(b.path), (b.query ?? "").isEmpty {
            return CheckResult(cat: .warn, detail: "Redirects to the site home page. The original page has probably been removed.", code: code, landed: landed)
        }
        return CheckResult(cat: .ok, detail: landed == nil ? "OK" : "OK (redirected)", code: code, landed: landed)
    }

    /// One address, checked up to twice when the first try looks like a passing fault.
    static func check(_ address: String) async -> CheckResult {
        let req = requestFor(address)
        var result = classify(address, await fetch(req.fetch))
        let passing = result.cat == .problem && (result.code == nil || (result.code ?? 0) >= 500)
            && !result.detail.contains("certificate") && !result.detail.contains("malformed") && !result.detail.contains("loop")
        if passing {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            result = classify(address, await fetch(req.fetch))
        }
        return result
    }

    static func online() async -> Bool {
        for probe in ["https://www.apple.com/library/test/success.html", "https://www.google.com/generate_204"] {
            if await fetch(probe).code != 0 { return true }
        }
        return false
    }
}
