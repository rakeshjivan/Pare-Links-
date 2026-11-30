/* Pare Link Checker for Windows: the window's behaviour. Network checks run in the main process (window.api). */
(function () {
  "use strict";
  var C = window.LinkCore, O = window.LinkOffice, api = window.api;
  var $ = function (id) { return document.getElementById(id); };
  var S = { name: "", pdf: null, links: [], skipped: {}, summary: "", note: "", results: {}, thumbs: {}, running: false, run: 0, checked: false };
  var INTRO = $("sub").textContent;

  var GROUPS = [
    ["broken", "Broken links", "404 or page not found. These need fixing."],
    ["problem", "Other failures", "The site errored, timed out or could not be reached. Often temporary, so re-check before changing these."],
    ["warn", "Probably wrong", "The link opens, but lands somewhere suspicious such as the site home page or a private video."],
    ["unverified", "Could not verify", "These sites block automated checks, so the result is unknown. Open each one to confirm."]
  ];
  var TILES = [["broken", "Broken (404 / not found)"], ["problem", "Other failures"], ["warn", "Probably wrong"], ["unverified", "Could not verify"], ["ok", "Working"]];

  window.pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  var toastTimer;
  function toast(msg) { var t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 6000); }
  function gate(text) { $("gateText").textContent = text; $("gate").hidden = false; }
  function setProgress(done, total, label) {
    $("progress").hidden = false;
    $("barFill").style.width = (total ? Math.round(done / total * 100) : 0) + "%";
    $("progressText").textContent = label;
  }
  function uniqueUrls(links) { var seen = {}, out = []; links.forEach(function (l) { if (!seen[l.url]) { seen[l.url] = 1; out.push(l.url); } }); return out; }
  function errText(e) { return (e && e.message) || String(e); }

  /* ---------- checking ---------- */
  var hostBusy = {};
  function hostOf(u) { try { return new URL(u).hostname; } catch (e) { return ""; } }
  async function withHost(url, fn) {
    var h = hostOf(url);
    while ((hostBusy[h] || 0) >= 3) await new Promise(function (r) { setTimeout(r, 120); });
    hostBusy[h] = (hostBusy[h] || 0) + 1;
    try { return await fn(); } finally { hostBusy[h]--; }
  }
  async function checkUrl(url) {
    return withHost(url, async function () {
      var req = C.requestFor(url), r = null;
      for (var attempt = 0; attempt < 2; attempt++) {
        try { r = C.classify(url, await api.check(req.fetch)); }
        catch (e) { r = { cat: C.PROBLEM, detail: "Check could not run: " + errText(e).slice(0, 80), code: null, final: null }; }
        if (!C.shouldRetry(r)) break;
        await new Promise(function (res) { setTimeout(res, 1500); });
      }
      return r;
    });
  }

  async function runChecks(urls) {
    if (S.running || !urls.length) return;
    $("gate").hidden = true;
    S.running = true; var run = ++S.run; setButtons();
    setProgress(0, urls.length, "Checking the internet connection");
    var probe = await api.check("https://www.msftconnecttest.com/connecttest.txt").catch(function () { return { code: 0 }; });
    if (!probe.code) probe = await api.check("https://www.google.com/generate_204").catch(function () { return { code: 0 }; });
    if (run !== S.run) return;
    if (!probe.code) {
      S.running = false; $("progress").hidden = true; setButtons(); render();
      gate("No internet connection, so links can't be checked. Connect, then press Check links."); return;
    }
    var queue = urls.slice(), done = 0, lastPaint = 0;
    async function worker() {
      while (queue.length && run === S.run) {
        var u = queue.shift(), r = await checkUrl(u);
        if (run !== S.run) return;
        S.results[u] = r; done++;
        setProgress(done, urls.length, "Checked " + done + " of " + urls.length + " addresses");
        if (Date.now() - lastPaint > 700) { lastPaint = Date.now(); render(); }
      }
    }
    var workers = []; for (var i = 0; i < 8; i++) workers.push(worker());
    await Promise.all(workers);
    if (run !== S.run) return;
    S.checked = true; render();
    if (S.pdf) { setProgress(1, 1, "Drawing where each problem link sits"); await makeThumbs(run); if (run !== S.run) return; }
    S.running = false; $("progress").hidden = true; setButtons(); render();
    var n = S.links.filter(function (l) { return S.results[l.url] && S.results[l.url].cat === C.BROKEN; }).length;
    toast(n ? n + " broken link" + (n === 1 ? "" : "s") + " found" : "No broken links found");
  }

  /* ---------- pictures of problem links (PDF only) ---------- */
  async function makeThumbs(run) {
    var byPage = {};
    S.links.forEach(function (l, i) {
      var r = S.results[l.url];
      if (l.rect && r && r.cat !== C.OK && !S.thumbs[i]) (byPage[l.page] = byPage[l.page] || []).push(i);
    });
    var pages = Object.keys(byPage);
    for (var k = 0; k < pages.length; k++) {
      if (run !== S.run) return;
      try {
        var page = await S.pdf.getPage(+pages[k]);
        var base = page.getViewport({ scale: 1 });
        var vp = page.getViewport({ scale: Math.min(2, 1500 / base.width) });
        var canvas = document.createElement("canvas"); canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
        await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
        byPage[pages[k]].forEach(function (i) {
          var q = vp.convertToViewportRectangle(S.links[i].rect);
          var x0 = Math.min(q[0], q[2]), y0 = Math.min(q[1], q[3]), w = Math.abs(q[2] - q[0]), h = Math.abs(q[3] - q[1]);
          var padX = Math.max(60, (260 - w) / 2), padY = Math.max(45, (130 - h) / 2);
          var cx = Math.max(0, x0 - padX), cy = Math.max(0, y0 - padY);
          var cw = Math.min(canvas.width, x0 + w + padX) - cx, ch = Math.min(canvas.height, y0 + h + padY) - cy;
          var k2 = Math.min(1, 480 / cw);
          var out = document.createElement("canvas"); out.width = Math.max(1, Math.round(cw * k2)); out.height = Math.max(1, Math.round(ch * k2));
          var g = out.getContext("2d");
          g.fillStyle = "#fff"; g.fillRect(0, 0, out.width, out.height);
          g.drawImage(canvas, cx, cy, cw, ch, 0, 0, out.width, out.height);
          g.strokeStyle = "#dc1e1e"; g.lineWidth = 3;
          g.strokeRect((x0 - cx) * k2 - 2, (y0 - cy) * k2 - 2, w * k2 + 4, h * k2 + 4);
          S.thumbs[i] = out.toDataURL("image/jpeg", 0.8);
        });
        canvas.width = canvas.height = 0; page.cleanup();
      } catch (e) { /* a missing picture never blocks the report */ }
    }
  }

  /* ---------- rendering ---------- */
  function row(l, i, r, withThumb) {
    var tr = el("tr");
    var pg = el("td", "pg", l.place); if (l.context) pg.appendChild(el("small", "", l.context)); tr.appendChild(pg);
    var label = el("td"); label.appendChild(l.text ? el("span", "txt", l.text) : el("span", "img", l.hint)); tr.appendChild(label);
    if (withThumb) {
      var t = el("td", "th");
      if (S.thumbs[i]) { var im = el("img", "thumb"); im.src = S.thumbs[i]; im.alt = "Where the link sits, " + l.place; t.appendChild(im); }
      tr.appendChild(t);
    }
    var u = el("td", "url");
    var a = el("a", "", l.url); a.href = l.url; a.target = "_blank"; a.rel = "noopener noreferrer"; u.appendChild(a);
    if (r && r.final) u.appendChild(el("div", "final", "Ends up at: " + r.final));
    tr.appendChild(u);
    var res = el("td", "res c-" + (r ? r.cat : "none"));
    res.appendChild(el("span", "pill", r ? C.LABEL[r.cat] : (S.running ? "Waiting" : "Not checked")));
    if (r) { res.appendChild(el("br")); res.appendChild(el("span", "", r.detail)); }
    tr.appendChild(res);
    return tr;
  }
  function table(items, withThumb) {
    var wrap = el("div", "scroll"), t = el("table"), head = el("thead"), hr = el("tr");
    (withThumb ? ["Location", "Link text", "Where on the page", "Address", "Result"] : ["Location", "Link text", "Address", "Result"])
      .forEach(function (h) { var th = el("th", "", h); th.scope = "col"; hr.appendChild(th); });
    head.appendChild(hr); t.appendChild(head);
    var body = el("tbody"); items.forEach(function (it) { body.appendChild(row(it.l, it.i, it.r, withThumb)); });
    t.appendChild(body); wrap.appendChild(t); return wrap;
  }
  function render() {
    var out = $("results"); out.textContent = "";
    var tiles = $("tiles"); tiles.textContent = "";
    if (!S.links.length) { tiles.hidden = true; return; }
    var by = { broken: [], problem: [], warn: [], unverified: [], ok: [], none: [] };
    S.links.forEach(function (l, i) { var r = S.results[l.url]; by[r ? r.cat : "none"].push({ l: l, i: i, r: r }); });
    var anyResult = Object.keys(S.results).length > 0, pics = !!S.pdf;
    if (anyResult) {
      tiles.hidden = false;
      TILES.forEach(function (t) {
        var a = el("a", "tile c-" + t[0]); a.href = "#" + t[0];
        a.appendChild(el("b", "", String(by[t[0]].length))); a.appendChild(el("span", "", t[1])); tiles.appendChild(a);
      });
      GROUPS.forEach(function (g) {
        var sec = el("section", "group"); sec.id = g[0];
        var h = el("h2", "", g[1] + " "); h.appendChild(el("small", "", "(" + by[g[0]].length + ")")); sec.appendChild(h);
        sec.appendChild(el("p", "hint", g[2]));
        if (by[g[0]].length) sec.appendChild(table(by[g[0]], pics)); else sec.appendChild(el("p", "none", S.running ? "None so far." : "None."));
        out.appendChild(sec);
      });
    } else tiles.hidden = true;
    var rest = by.ok.concat(by.none);
    if (rest.length) {
      var sec = el("section", "group"); sec.id = "ok";
      var det = el("details"); det.open = !anyResult;
      var sum = el("summary", "", anyResult ? (by.none.length ? "Working and waiting links " : "Working links ") : "Web links found "); sum.appendChild(el("small", "", "(" + rest.length + ")"));
      det.appendChild(sum); det.appendChild(table(rest, false)); sec.appendChild(det); out.appendChild(sec);
    }
    var foot = [];
    if (S.note) foot.push(S.note);
    var sk = Object.keys(S.skipped);
    var other = sk.filter(function (k) { return k !== "qr"; });
    if (other.length) foot.push("Not checked: " + other.map(function (k) { return S.skipped[k] + " " + ({ mailto: "email", tel: "phone" }[k] || k); }).join(", ") + " links, which are not web pages. Links between pages of the same document are ignored.");
    if (S.skipped.qr) foot.push(S.skipped.qr + " QR code" + (S.skipped.qr === 1 ? "" : "s") + " found that " + (S.skipped.qr === 1 ? "does" : "do") + " not hold a web address, so there was nothing to check.");
    foot.forEach(function (f) { out.appendChild(el("p", "sub", f)); });
  }
  function setButtons() {
    var hasProblems = S.links.some(function (l) { var r = S.results[l.url]; return r && r.cat !== C.OK; });
    $("actions").hidden = !S.name;
    $("btnRecheck").hidden = !(S.checked && hasProblems && !S.running);
    $("btnSave").hidden = !(S.checked && !S.running);
    $("btnReport").hidden = !(S.checked && !S.running);
  }

  /* ---------- opening a file ---------- */
  async function openFile(file) {
    if (!file) return;
    var k = O.kindOf(file.name);
    if (!k.kind) {
      toast(["doc", "xls", "ppt"].indexOf(k.ext) >= 0
        ? "Old ." + k.ext + " files can't be read. Open it and save it as ." + k.ext + "x, then drop that in."
        : "Pare Link Checker reads PDF, Word (.docx), Excel (.xlsx) and PowerPoint (.pptx) files.");
      return;
    }
    S.run++; S.running = false; S.results = {}; S.thumbs = {}; S.links = []; S.skipped = {}; S.checked = false; S.note = ""; S.summary = "";
    if (S.pdf) { try { S.pdf.destroy(); } catch (e) {} S.pdf = null; }
    S.name = file.name; $("gate").hidden = true; $("drop").hidden = true; render();
    $("sub").textContent = file.name; setProgress(0, 1, "Reading " + file.name);
    try {
      var data = new Uint8Array(await file.arrayBuffer()), found;
      if (k.kind === "pdf") {
        S.pdf = await window.pdfjsLib.getDocument({ data: data, verbosity: 0, isEvalSupported: false }).promise;
        found = await C.extractLinks(S.pdf, function (p, n) { setProgress(p, n, "Reading page " + p + " of " + n); });
        await window.LinkQR.scanPdf(S.pdf, found.links, found.skipped, function (p, n) { setProgress(p, n, "Scanning page " + p + " of " + n + " for QR codes"); });
      } else found = await O.extractOffice(k.kind, data);
      S.links = found.links; S.skipped = found.skipped; S.summary = found.summary || ""; S.note = found.note || "";
    } catch (e) {
      S.name = ""; $("progress").hidden = true; $("drop").hidden = false; $("sub").textContent = INTRO; setButtons();
      var msg = errText(e);
      toast(/password/i.test(msg) ? "That file is password protected. Remove the password, then try again." : "Could not read that file: " + msg); return;
    }
    $("progress").hidden = true;
    var urls = uniqueUrls(S.links);
    $("sub").textContent = [file.name, S.summary, S.links.length + " links (" + urls.length + " unique addresses)"].filter(Boolean).join(" · ");
    setButtons(); render();
    if (!S.links.length) { toast("No web links found in this file."); return; }
    runChecks(urls);
  }

  function stamp() {
    var d = new Date(), pad = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + pad(d.getMinutes());
  }
  function baseName() { return S.name.replace(/\.[a-z0-9]+$/i, "").replace(/[\/:\\*?"<>|]/g, "-") + " - link report " + stamp(); }
  async function save(name, text) {
    try { var p = await api.saveFile({ name: name, text: text }); if (p) toast("Saved: " + p); }
    catch (e) { toast("Could not save the report: " + errText(e)); }
  }
  function reportHtml() {
    var clone = $("report").cloneNode(true);
    clone.querySelectorAll("details").forEach(function (d) { d.open = true; });
    var esc = function (s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;"); };
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Link report</title><style>' + $("css").textContent +
      '</style></head><body><main><header><div><h1>Link report</h1><p class="sub">' + esc($("sub").textContent) +
      " · checked " + esc(new Date().toLocaleString()) + "</p></div></header>" + clone.innerHTML + "</main></body></html>";
  }

  /* ---------- events ---------- */
  $("file").addEventListener("change", function (e) { openFile(e.target.files[0]); e.target.value = ""; });
  $("btnNew").addEventListener("click", function () { $("file").click(); });
  $("btnRetry").addEventListener("click", function () { runChecks(uniqueUrls(S.links)); });
  $("btnRecheck").addEventListener("click", function () {
    var urls = uniqueUrls(S.links.filter(function (l) { var r = S.results[l.url]; return r && r.cat !== C.OK; }));
    S.links.forEach(function (l, i) { if (urls.indexOf(l.url) >= 0) delete S.thumbs[i]; });
    runChecks(urls);
  });
  $("btnSave").addEventListener("click", function () { save(baseName() + ".csv", C.toCsv(S.links, S.results)); });
  $("btnReport").addEventListener("click", function () { save(baseName() + ".html", reportHtml()); });
  $("btnUpdate").addEventListener("click", function () { api.restartToUpdate(); });
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[href]");
    if (!a) return;
    var href = a.getAttribute("href");
    if (/^https?:\/\//i.test(href)) { e.preventDefault(); api.openExternal(href); }
  });
  var depth = 0;
  window.addEventListener("dragenter", function (e) { e.preventDefault(); depth++; $("drop").classList.add("over"); });
  window.addEventListener("dragleave", function () { depth = Math.max(0, depth - 1); if (!depth) $("drop").classList.remove("over"); });
  window.addEventListener("dragover", function (e) { e.preventDefault(); });
  window.addEventListener("drop", function (e) {
    e.preventDefault(); depth = 0; $("drop").classList.remove("over");
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f && !S.running) openFile(f);
  });
  api.onUpdateReady(function () { $("update").hidden = false; });
  api.version().then(function (v) { $("version").textContent = "Version " + v; }).catch(function () {});
})();
