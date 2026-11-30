/* Link Checker core: PDF link extraction and result classification.
   Runs in the page and in Node (for tests). No DOM access in this file. */
(function (root) {
  "use strict";

  var BROKEN = "broken", PROBLEM = "problem", UNVERIFIED = "unverified", WARN = "warn", OK = "ok";

  /* ---------- rectangles ---------- */
  // Keynote and PowerPoint slice one clickable shape into many thin strips.
  // Join strips that touch so each clickable thing is reported once.
  function mergeRects(rects, tol) {
    var n = rects.length, parent = [], i, j;
    for (i = 0; i < n; i++) parent[i] = i;
    function find(k) { while (parent[k] !== k) { parent[k] = parent[parent[k]]; k = parent[k]; } return k; }
    var order = rects.map(function (_, k) { return k; }).sort(function (a, b) { return rects[a][1] - rects[b][1]; });
    for (var a = 0; a < n; a++) {
      i = order[a];
      for (var b = a + 1; b < n; b++) {
        j = order[b];
        if (rects[j][1] - tol > rects[i][3] + tol) break;
        if (rects[i][0] - tol <= rects[j][2] + tol && rects[j][0] - tol <= rects[i][2] + tol &&
            rects[i][1] - tol <= rects[j][3] + tol && rects[j][1] - tol <= rects[i][3] + tol) {
          parent[find(i)] = find(j);
        }
      }
    }
    var groups = {};
    for (i = 0; i < n; i++) {
      var r = rects[i], g = find(i);
      if (!groups[g]) groups[g] = r.slice();
      else {
        groups[g][0] = Math.min(groups[g][0], r[0]); groups[g][1] = Math.min(groups[g][1], r[1]);
        groups[g][2] = Math.max(groups[g][2], r[2]); groups[g][3] = Math.max(groups[g][3], r[3]);
      }
    }
    return Object.keys(groups).map(function (k) { return groups[k]; });
  }

  function clean(s) { return String(s || "").replace(/\s+/g, " ").replace(/ ([®™©])/g, "$1").trim(); }

  function whereOnPage(rect, view) {
    var w = Math.max(view[2] - view[0], 1), h = Math.max(view[3] - view[1], 1);
    var cx = ((rect[0] + rect[2]) / 2 - view[0]) / w;
    var cy = 1 - ((rect[1] + rect[3]) / 2 - view[1]) / h;
    return (cy < 0.34 ? "top" : cy < 0.67 ? "middle" : "bottom") + " " + (cx < 0.34 ? "left" : cx < 0.67 ? "centre" : "right");
  }

  function pageTitle(items) {
    var best = null;
    items.forEach(function (it) {
      if (clean(it.str).length >= 3 && (!best || it.h > best.h + 0.5)) best = it;
    });
    if (!best) return "";
    var line = items.filter(function (it) { return Math.abs(it.h - best.h) < 0.6 && Math.abs(it.y - best.y) < 2; })
      .sort(function (a, b) { return a.x - b.x; });
    return clean(line.map(function (it) { return it.str; }).join(" ")).slice(0, 80);
  }

  /* ---------- extraction ---------- */
  async function extractLinks(pdf, onProgress) {
    var links = [], skipped = {};
    for (var p = 1; p <= pdf.numPages; p++) {
      if (onProgress) onProgress(p, pdf.numPages);
      var page = await pdf.getPage(p);
      var annots = await page.getAnnotations();
      var byUrl = {}, any = false;
      annots.forEach(function (a) {
        if (a.subtype !== "Link") return;
        var url = clean(a.url || a.unsafeUrl);
        if (!url || !a.rect) return;
        var m = /^([a-z][a-z0-9+.-]*):/i.exec(url), scheme = m ? m[1].toLowerCase() : "other";
        if (scheme !== "http" && scheme !== "https") { skipped[scheme] = (skipped[scheme] || 0) + 1; return; }
        var r = a.rect;
        (byUrl[url] = byUrl[url] || []).push([Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])]);
        any = true;
      });
      if (!any) { page.cleanup(); continue; }
      var tc = await page.getTextContent();
      var items = tc.items.filter(function (it) { return it.str && it.str.trim(); }).map(function (it) {
        var t = it.transform, h = it.height || Math.abs(t[3]) || 0;
        return { str: it.str, x: t[4], y: t[5], w: it.width || 0, h: h };
      });
      var title = pageTitle(items);
      Object.keys(byUrl).forEach(function (url) {
        // second pass joins an icon to its caption when both go to the same address
        mergeRects(mergeRects(byUrl[url], 3), 25).forEach(function (rect) {
          var inside = items.filter(function (it) {
            var cx = it.x + it.w / 2, cy = it.y + it.h / 2;
            return cx >= rect[0] - 2 && cx <= rect[2] + 2 && cy >= rect[1] - 2 && cy <= rect[3] + 2;
          }).sort(function (a, b) { return Math.abs(a.y - b.y) > Math.max(a.h, b.h) * 0.5 ? b.y - a.y : a.x - b.x; });
          var text = clean(inside.map(function (it) { return it.str; }).join(" ")).slice(0, 140);
          links.push({ place: "Page " + p, context: title, url: url, text: text,
            hint: "Image or button with no text, " + whereOnPage(rect, page.view) + " of the page", page: p, rect: rect });
        });
      });
      page.cleanup();
    }
    var named = {};
    links.forEach(function (l) { var k = l.page + "\n" + l.url; if (l.text && !named[k]) named[k] = l.text; });
    links.forEach(function (l) { var n = named[l.page + "\n" + l.url]; if (!l.text && n) l.hint = "Image or button beside \u201c" + n + "\u201d"; });
    links.sort(function (a, b) { return a.page - b.page || b.rect[3] - a.rect[3] || a.rect[0] - b.rect[0]; });
    return { links: links, skipped: skipped, summary: pdf.numPages === 1 ? "1 page" : pdf.numPages + " pages" };
  }

  /* ---------- checking ---------- */
  var NOT_FOUND_RE = new RegExp(
    "(page\\s+(was\\s+|is\\s+|could\\s+|can(no|')t\\s+be\\s+)?not\\s+(be\\s+)?found" +
    "|^\\s*404\\b|\\berror\\s+404\\b|\\b404\\s+(error|not\\s+found|page)" +
    "|^\\s*((file|document|content|resource|product|item|oops\\W*)\\s+)?not\\s+found\\b" +
    "|page\\s+(you\\s+(requested|are\\s+looking\\s+for)\\s+)?(does\\s*n[o']t|no\\s+longer)\\s+exist" +
    "|(page|file|document|content)\\s+(is\\s+)?no\\s+longer\\s+available" +
    "|can(no|')t\\s+find\\s+(that|the|this)\\s+page" +
    "|video\\s+unavailable)", "i");

  function decodeEntities(s) {
    return s.replace(/&(amp|lt|gt|quot|apos|nbsp|#39|#x27|#8217|rsquo);/gi, function (_, e) {
      e = e.toLowerCase();
      return { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " " }[e] || "'";
    });
  }

  function looksNotFound(body) {
    var m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body || "");
    var title = m ? clean(decodeEntities(m[1])) : "";
    if (title && NOT_FOUND_RE.test(title)) return 'Page title says: "' + title.slice(0, 80) + '"';
    m = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(body || "");
    var h1 = m ? clean(decodeEntities(m[1].replace(/<[^>]+>/g, " "))) : "";
    if (h1 && h1.length < 90 && NOT_FOUND_RE.test(h1)) return 'Page heading says: "' + h1.slice(0, 80) + '"';
    return "";
  }

  function parts(url) { try { return new URL(url); } catch (e) { return null; } }

  function isHome(path) {
    return /^\/?([a-z]{2}([-_][a-zA-Z]{2})?\/?)?$/.test(path || "/") || /^\/(australasia|home|index\.\w+)\/?$/.test(path || "/");
  }

  // A deleted YouTube video still returns a normal page, so it is checked through
  // YouTube's own lookup service instead. Returns the canonical video address, or null.
  function youtubeTarget(url) {
    var u = parts(url); if (!u) return null;
    var host = u.hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
    var seg = u.pathname.replace(/^\/+|\/+$/g, "");
    if (host === "youtu.be" && seg) return "https://www.youtube.com/watch?v=" + seg.split("/")[0];
    if (host === "youtube.com" || host === "youtube-nocookie.com") {
      if (u.pathname === "/watch" && u.searchParams.get("v")) return "https://www.youtube.com/watch?v=" + u.searchParams.get("v");
      if (u.pathname === "/playlist" && u.searchParams.get("list")) return "https://www.youtube.com/playlist?list=" + u.searchParams.get("list");
      var m = /^\/(shorts|embed|live)\/([\w-]{6,})/.exec(u.pathname);
      if (m) return "https://www.youtube.com/watch?v=" + m[2];
    }
    return null;
  }

  // What the app actually requests for a given link.
  function requestFor(url) {
    var yt = youtubeTarget(url);
    if (yt) return { kind: "youtube", fetch: "https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent(yt) };
    return { kind: "page", fetch: url.split("#")[0] };
  }

  function res(cat, detail, code, final) { return { cat: cat, detail: detail, code: code || null, final: final || null }; }

  // raw = { exit, code, ctype, final, body } as reported by curl
  function classify(url, raw) {
    var req = requestFor(url), code = raw.code || 0, exit = raw.exit || 0;
    if (exit === 6) return res(BROKEN, "Website address does not exist (domain not found)");
    if (exit === 28) return res(PROBLEM, "Timed out (site too slow or not responding)");
    if ([35, 51, 53, 58, 59, 60, 77, 83, 90, 91].indexOf(exit) >= 0) return res(PROBLEM, "Security certificate problem on the site");
    if (exit === 47) return res(PROBLEM, "Redirect loop");
    if (exit === 3) return res(PROBLEM, "The link address is malformed");
    if (!code) return res(PROBLEM, "Could not connect to the site");

    if (req.kind === "youtube") {
      if (code === 200) return res(OK, "Video exists", 200);
      if (code === 400 || code === 404) return res(BROKEN, "YouTube video not found (deleted or wrong link)", code);
      if (code === 401 || code === 403) return res(WARN, "YouTube video is private or restricted. Open it to confirm.", code);
      return res(UNVERIFIED, "YouTube would not confirm (HTTP " + code + ")", code);
    }

    var final = raw.final && raw.final.replace(/\/+$/, "") !== req.fetch.replace(/\/+$/, "") ? raw.final : null;
    if (code === 404 || code === 410) return res(BROKEN, code === 404 ? "404 Not Found" : "410 Gone (removed)", code, final);
    if ([401, 403, 405, 406, 429, 999].indexOf(code) >= 0) return res(UNVERIFIED, "Site refused the automated check (HTTP " + code + "). Open it to confirm.", code, final);
    if (code >= 500) return res(PROBLEM, "Server error (HTTP " + code + ")", code, final);
    if (code >= 400) return res(PROBLEM, "HTTP " + code, code, final);
    if (/html/i.test(raw.ctype || "")) {
      var said = looksNotFound(raw.body);
      if (said) return res(BROKEN, "Page not found (loads, but shows an error page). " + said, code, final);
    }
    if (final) {
      var a = parts(req.fetch), b = parts(final);
      if (a && b && !isHome(a.pathname) && isHome(b.pathname) && !b.search) {
        return res(WARN, "Redirects to the site home page. The original page has probably been removed.", code, final);
      }
    }
    return res(OK, final ? "OK (redirected)" : "OK", code, final);
  }

  function shouldRetry(r) {
    return r.cat === PROBLEM && (!r.code || r.code >= 500) && !/certificate|malformed|loop/.test(r.detail);
  }

  /* One shell command per link. The address arrives on stdin, so nothing from the
     PDF is ever pasted into the command itself. Output: curl's exit code, then
     "status|content-type|final-url", then the first part of the page if it is HTML. */
  var UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  var CHECK_COMMAND = [
    "IFS= read -r u",
    't=$(/usr/bin/mktemp -t linkcheck.XXXXXX) || exit 9',
    "m=$(/usr/bin/curl -sS -L --compressed --connect-timeout 12 --max-time 45 --max-redirs 10 --max-filesize 6000000" +
      " -A '" + UA + "'" +
      " -H 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8'" +
      " -H 'Accept-Language: en-AU,en;q=0.9'" +
      " -o \"$t\" -w '%{http_code}|%{content_type}|%{url_effective}' --url \"$u\" 2>/dev/null)",
    "c=$?",
    "printf '%s\\n%s\\n' \"$c\" \"$m\"",
    'case "$m" in *html*) /usr/bin/head -c 120000 "$t";; esac',
    '/bin/rm -f "$t"'
  ].join("; ");

  function parseCheckOutput(stdout) {
    var s = String(stdout || ""), i = s.indexOf("\n"), j = i < 0 ? -1 : s.indexOf("\n", i + 1);
    if (i < 0) return { exit: 0, code: 0, ctype: "", final: "", body: "" };
    var meta = (j < 0 ? s.slice(i + 1) : s.slice(i + 1, j)).split("|");
    var exit = parseInt(s.slice(0, i), 10) || 0, code = parseInt(meta[0], 10) || 0;
    // curl 63 = file bigger than the cap: the file exists, which is all we need
    if (exit === 63 && code >= 200 && code < 300) exit = 0;
    if (exit === 23 || exit === 18 || exit === 56 || exit === 61 || exit === 92) { if (code >= 200) exit = 0; }
    return { exit: exit, code: code, ctype: meta[1] || "", final: meta.slice(2).join("|"), body: j < 0 ? "" : s.slice(j + 1) };
  }

  function csvCell(v) { v = String(v == null ? "" : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
  var LABEL = { broken: "Broken", problem: "Failed", warn: "Check", unverified: "Unverified", ok: "OK" };
  function toCsv(links, results) {
    var order = { broken: 0, problem: 1, warn: 2, unverified: 3, ok: 4 };
    var rows = [["Result", "Location", "Slide, page or heading", "Link text", "URL", "Detail", "HTTP status", "Ends up at"]];
    links.map(function (l, i) { return { l: l, i: i }; }).sort(function (a, b) {
      var ra = results[a.l.url], rb = results[b.l.url];
      return (ra ? order[ra.cat] : 9) - (rb ? order[rb.cat] : 9) || a.i - b.i;
    }).forEach(function (x) {
      var l = x.l, r = results[l.url];
      rows.push([r ? LABEL[r.cat] : "Not checked", l.place, l.context, l.text || "[" + l.hint + "]", l.url,
        r ? r.detail : "", r && r.code || "", r && r.final || ""]);
    });
    return "\ufeff" + rows.map(function (r) { return r.map(csvCell).join(","); }).join("\r\n") + "\r\n";
  }

  root.LinkCore = {
    BROKEN: BROKEN, PROBLEM: PROBLEM, UNVERIFIED: UNVERIFIED, WARN: WARN, OK: OK, LABEL: LABEL,
    mergeRects: mergeRects, extractLinks: extractLinks, clean: clean, classify: classify, requestFor: requestFor,
    youtubeTarget: youtubeTarget, looksNotFound: looksNotFound, shouldRetry: shouldRetry,
    CHECK_COMMAND: CHECK_COMMAND, parseCheckOutput: parseCheckOutput, toCsv: toCsv
  };
})(typeof window !== "undefined" ? window : globalThis);
