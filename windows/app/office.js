/* Finds the web links in Word, Excel and PowerPoint files (zip archives of XML).
   Mirrors Sources/Extract.swift in the Mac app. Needs JSZip and LinkCore. */
(function (root) {
  "use strict";
  var clean = root.LinkCore.clean;

  var KINDS = {
    pdf: "pdf",
    docx: "word", docm: "word", dotx: "word", dotm: "word",
    xlsx: "excel", xlsm: "excel", xltx: "excel", xltm: "excel",
    pptx: "powerpoint", pptm: "powerpoint", ppsx: "powerpoint", ppsm: "powerpoint", potx: "powerpoint", potm: "powerpoint"
  };
  function kindOf(name) {
    var ext = (/\.([a-z0-9]+)$/i.exec(name || "") || [])[1];
    return { ext: (ext || "").toLowerCase(), kind: KINDS[(ext || "").toLowerCase()] || null };
  }

  function webURL(raw, skipped) {
    var s = String(raw || "").trim();
    if (!s) return null;
    var m = /^([a-z][a-z0-9+.-]*):/i.exec(s), scheme = m ? m[1].toLowerCase() : "other";
    if (scheme === "http" || scheme === "https") return s;
    skipped[scheme] = (skipped[scheme] || 0) + 1;
    return null;
  }

  // Walks an XML document in order, like a streaming parser.
  function walk(doc, onStart, onText, onEnd) {
    (function visit(node) {
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 1) {
          var attrs = {};
          for (var i = 0; i < c.attributes.length; i++) attrs[c.attributes[i].name] = c.attributes[i].value;
          if (onStart) onStart(c.nodeName, attrs);
          visit(c);
          if (onEnd) onEnd(c.nodeName);
        } else if ((c.nodeType === 3 || c.nodeType === 4) && onText) onText(c.nodeValue);
      }
    })(doc);
  }

  async function xml(zip, path) {
    var f = zip.file(path);
    if (!f) return null;
    var doc = new DOMParser().parseFromString(await f.async("string"), "application/xml");
    return doc.getElementsByTagName("parsererror").length ? null : doc;
  }
  function relsPath(part) { var i = part.lastIndexOf("/"); return part.slice(0, i + 1) + "_rels/" + part.slice(i + 1) + ".rels"; }
  async function rels(zip, part) {
    var out = {}, doc = await xml(zip, relsPath(part));
    if (doc) walk(doc, function (name, a) {
      if (name === "Relationship" && a.Id && a.Target != null) out[a.Id] = { target: a.Target, external: a.TargetMode === "External" };
    });
    return out;
  }
  function resolve(target, part) {
    if (target.charAt(0) === "/") return target.slice(1);
    var segs = part.split("/"); segs.pop();
    target.split("/").forEach(function (s) { if (s === "..") segs.pop(); else if (s !== ".") segs.push(s); });
    return segs.join("/");
  }
  function fieldURL(instr) { var m = /HYPERLINK\s+"([^"]+)"/i.exec(instr || ""); return m ? m[1] : null; }

  /* ---------- Word ---------- */
  async function wordPart(zip, part, label, links, skipped) {
    var doc = await xml(zip, part);
    if (!doc) return 1;
    var r = await rels(zip, part), found = [];
    var page = 1, sawMarks = false, heading = "", para = "", style = "";
    var inText = false, inInstr = false, linkURL = null, linkText = "";
    var instr = "", fieldNow = null, fieldText = "", fieldOpen = false, paraItems = [];
    function emit(raw, text, hint) {
      var web = webURL(raw, skipped); if (!web) return;
      paraItems.push(found.length);
      found.push({ place: label || "Page " + page, context: heading, text: clean(text).slice(0, 140), hint: hint, url: web, _page: page });
    }
    walk(doc, function (name, a) {
      switch (name) {
        case "w:p": para = ""; style = ""; paraItems = []; break;
        case "w:pStyle": style = a["w:val"] || ""; break;
        case "w:lastRenderedPageBreak": page++; sawMarks = true; break;
        case "w:t": inText = true; break;
        case "w:instrText": inInstr = true; break;
        case "w:hyperlink": if (a["r:id"] && r[a["r:id"]] && r[a["r:id"]].external) { linkURL = r[a["r:id"]].target; linkText = ""; } break;
        case "w:fldSimple": var u = fieldURL(a["w:instr"]); if (u) { linkURL = u; linkText = ""; } break;
        case "w:fldChar":
          var t = a["w:fldCharType"];
          if (t === "begin") { instr = ""; fieldNow = null; fieldOpen = false; }
          else if (t === "separate") { var fu = fieldURL(instr); if (fu) { fieldNow = fu; fieldText = ""; fieldOpen = true; } }
          else if (t === "end") { if (fieldNow) emit(fieldNow, fieldText, "Link with no text"); fieldNow = null; fieldOpen = false; }
          break;
        case "a:hlinkClick": if (a["r:id"] && r[a["r:id"]] && r[a["r:id"]].external) emit(r[a["r:id"]].target, "", "Image"); break;
      }
    }, function (s) {
      if (inInstr) instr += s;
      if (!inText) return;
      para += s;
      if (linkURL !== null) linkText += s;
      if (fieldOpen) fieldText += s;
    }, function (name) {
      switch (name) {
        case "w:t": inText = false; break;
        case "w:instrText": inInstr = false; break;
        case "w:hyperlink": case "w:fldSimple":
          if (linkURL !== null) emit(linkURL, linkText, "Link with no text");
          linkURL = null; break;
        case "w:p":
          var text = clean(para), s = style.toLowerCase();
          if (text && (s.indexOf("heading") === 0 || s === "title")) heading = text.slice(0, 80);
          paraItems.forEach(function (i) { if (!found[i].text && text) found[i].hint += ", in the paragraph “" + text.slice(0, 60) + "”"; });
          paraItems = []; break;
      }
    });
    found.forEach(function (l) {
      if (!label) l.place = sawMarks ? "Page " + l._page + " (approx.)" : "Body text";
      delete l._page; links.push(l);
    });
    return sawMarks ? page : 1;
  }

  async function word(zip) {
    if (!zip.file("word/document.xml")) throw new Error("That doesn't look like a Word document.");
    var links = [], skipped = {};
    var pages = await wordPart(zip, "word/document.xml", null, links, skipped);
    var others = Object.keys(zip.files).filter(function (n) { return /^word\/[^\/]+\.xml$/.test(n); }).sort();
    for (var i = 0; i < others.length; i++) {
      var n = others[i].slice(5);
      var label = n.indexOf("header") === 0 ? "Header" : n.indexOf("footer") === 0 ? "Footer" : n === "footnotes.xml" ? "Footnotes" : n === "endnotes.xml" ? "Endnotes" : null;
      if (label) await wordPart(zip, others[i], label, links, skipped);
    }
    return {
      links: links, skipped: skipped, summary: pages > 1 ? "about " + pages + " pages" : "Word document",
      note: pages > 1 ? "Page numbers come from the last time the document was laid out in Word, so treat them as approximate."
        : "This document has no saved page breaks, so links are located by their nearest heading."
    };
  }

  /* ---------- PowerPoint ---------- */
  var SHAPES = { "p:sp": 1, "p:pic": 1, "p:graphicFrame": 1, "p:cxnSp": 1 };
  async function slide(zip, part, number, links, skipped) {
    var doc = await xml(zip, part);
    if (!doc) return;
    var r = await rels(zip, part), found = [], title = "";
    var inShape = false, shapeName = "", shapeLink = null, shapeText = "", shapeIsTitle = false, inProps = false, gotProps = false;
    var inRun = false, inRunProps = false, runLink = null, runText = "", inText = false, paragraph = 0, lastRun = null;
    function target(a) { var x = a["r:id"] && r[a["r:id"]]; return x && x.external ? x.target : null; }
    function add(raw, text, hint) {
      var web = webURL(raw, skipped); if (!web) return -1;
      found.push({ place: "Slide " + number, context: "", text: clean(text).slice(0, 140), hint: hint, url: web });
      return found.length - 1;
    }
    walk(doc, function (name, a) {
      if (SHAPES[name]) { inShape = true; shapeName = ""; shapeLink = null; shapeText = ""; shapeIsTitle = false; gotProps = false; return; }
      switch (name) {
        case "p:cNvPr": if (inShape && !gotProps) { gotProps = true; inProps = true; shapeName = a.descr || a.name || ""; } break;
        case "p:ph": if (a.type === "title" || a.type === "ctrTitle") shapeIsTitle = true; break;
        case "a:p": paragraph++; break;
        case "a:r": inRun = true; runLink = null; runText = ""; break;
        case "a:rPr": if (inRun) inRunProps = true; break;
        case "a:t": inText = true; break;
        case "a:hlinkClick": if (inProps) shapeLink = target(a) || shapeLink; else if (inRunProps) runLink = target(a); break;
      }
    }, function (s) {
      if (!inText) return;
      if (inRun) runText += s;
      if (inShape) shapeText += s;
    }, function (name) {
      if (SHAPES[name]) {
        var text = clean(shapeText);
        if (shapeIsTitle && text) title = text.slice(0, 80);
        if (shapeLink) add(shapeLink, text, shapeName ? "Image or shape “" + shapeName.slice(0, 60) + "”" : "Image or shape");
        inShape = false; return;
      }
      switch (name) {
        case "p:cNvPr": inProps = false; break;
        case "a:rPr": inRunProps = false; break;
        case "a:t": inText = false; break;
        case "a:p": if (inShape) shapeText += " "; break;
        case "a:r":
          inRun = false;
          if (!runLink) { lastRun = null; break; }
          // Words formatted separately but linked to the same place read as one link.
          if (lastRun && lastRun.paragraph === paragraph && found[lastRun.index].url === runLink.trim()) {
            lastRun.raw += runText;
            found[lastRun.index].text = clean(lastRun.raw).slice(0, 140);
          } else { var i = add(runLink, runText, "Link with no text"); if (i >= 0) lastRun = { index: i, paragraph: paragraph, raw: runText }; }
          break;
      }
    });
    found.forEach(function (l) { l.context = title; links.push(l); });
  }

  async function powerpoint(zip) {
    var pres = "ppt/presentation.xml", doc = await xml(zip, pres);
    if (!doc) throw new Error("That doesn't look like a PowerPoint file.");
    var r = await rels(zip, pres), order = [], links = [], skipped = {}, n = 0;
    walk(doc, function (name, a) { if (name === "p:sldId" && a["r:id"]) order.push(a["r:id"]); });
    for (var i = 0; i < order.length; i++) {
      if (!r[order[i]]) continue;
      n++;
      await slide(zip, resolve(r[order[i]].target, pres), n, links, skipped);
    }
    return { links: links, skipped: skipped, summary: n === 1 ? "1 slide" : n + " slides" };
  }

  /* ---------- Excel ---------- */
  async function excel(zip) {
    var book = "xl/workbook.xml", doc = await xml(zip, book);
    if (!doc) throw new Error("That doesn't look like an Excel workbook.");
    var r = await rels(zip, book), sheets = [], strings = [], links = [], skipped = {};
    walk(doc, function (name, a) { if (name === "sheet" && a["r:id"]) sheets.push({ name: a.name || "Sheet", id: a["r:id"] }); });
    var ss = await xml(zip, "xl/sharedStrings.xml");
    if (ss) { var cur = "", inT = false;
      walk(ss, function (name) { if (name === "si") cur = ""; else if (name === "t") inT = true; },
        function (s) { if (inT) cur += s; },
        function (name) { if (name === "t") inT = false; else if (name === "si") strings.push(cur); });
    }
    for (var i = 0; i < sheets.length; i++) {
      var rel = r[sheets[i].id]; if (!rel) continue;
      var part = resolve(rel.target, book), sdoc = await xml(zip, part); if (!sdoc) continue;
      var sr = await rels(zip, part), name = sheets[i].name, targets = [], values = {}, formulas = [];
      var cell = "", type = "", value = "", formula = "", inV = false, inF = false, inIS = false;
      walk(sdoc, function (el, a) {
        switch (el) {
          case "hyperlink": if (a.ref && a["r:id"] && sr[a["r:id"]] && sr[a["r:id"]].external) targets.push({ cell: a.ref.split(":")[0], url: sr[a["r:id"]].target, display: a.display || "" }); break;
          case "c": cell = a.r || ""; type = a.t || ""; value = ""; formula = ""; break;
          case "v": inV = true; break;
          case "f": inF = true; break;
          case "t": inIS = true; break;
        }
      }, function (s) { if (inV) value += s; else if (inF) formula += s; else if (inIS) value += s; },
      function (el) {
        switch (el) {
          case "v": inV = false; break;
          case "f": inF = false; break;
          case "t": inIS = false; break;
          case "c":
            var shown = value;
            if (type === "s" && strings[parseInt(value, 10)] != null) shown = strings[parseInt(value, 10)];
            values[cell] = shown;
            var u = fieldURL(formula.replace(/\(/g, " "));
            if (u) { var fn = /HYPERLINK\(\s*"[^"]+"\s*,\s*"([^"]*)"/i.exec(formula); formulas.push({ cell: cell, url: u, text: clean(shown) || (fn ? fn[1] : "") }); }
            break;
        }
      });
      var ctx = "Sheet “" + name + "”";
      targets.forEach(function (t) {
        var web = webURL(t.url, skipped); if (!web) return;
        links.push({ place: name + "!" + t.cell, context: ctx, text: (clean(values[t.cell] || "") || clean(t.display)).slice(0, 140), hint: "Cell with no text", url: web });
      });
      formulas.forEach(function (f) {
        var web = webURL(f.url, skipped); if (!web) return;
        links.push({ place: name + "!" + f.cell, context: ctx, text: clean(f.text).slice(0, 140), hint: "HYPERLINK formula", url: web });
      });
    }
    return { links: links, skipped: skipped, summary: sheets.length === 1 ? "1 sheet" : sheets.length + " sheets" };
  }

  async function extractOffice(kind, data) {
    var zip;
    try { zip = await root.JSZip.loadAsync(data); }
    catch (e) { throw new Error("That file couldn't be opened. If it has a password, remove it and try again."); }
    if (kind === "word") return word(zip);
    if (kind === "excel") return excel(zip);
    return powerpoint(zip);
  }

  root.LinkOffice = { kindOf: kindOf, extractOffice: extractOffice };
})(typeof window !== "undefined" ? window : globalThis);
