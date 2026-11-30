/* Finds QR codes drawn on PDF pages and adds the web addresses inside them to the list of links.
   Mirrors the QR scanning in Sources/Extract.swift. Needs the ZXing reader (vendor/zxing-reader.js). */
(function (root) {
  "use strict";

  // "www.example.com/x" in a QR code opens as a web page on a phone, so treat it as one.
  function webAddress(payload) {
    var s = String(payload || "").trim();
    if (/^https?:\/\//i.test(s)) return s.replace(/^https?/i, function (m) { return m.toLowerCase(); });
    if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(\/\S*)?$/i.test(s)) return "https://" + s;
    return null;
  }
  function same(a, b) {
    var n = function (u) { return String(u).replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase(); };
    return n(a) === n(b);
  }
  function overlaps(a, b) { return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]; }
  function whereOnPage(rect, view) {
    var w = Math.max(view[2] - view[0], 1), h = Math.max(view[3] - view[1], 1);
    var cx = ((rect[0] + rect[2]) / 2 - view[0]) / w, cy = 1 - ((rect[1] + rect[3]) / 2 - view[1]) / h;
    return (cy < 0.34 ? "top" : cy < 0.67 ? "middle" : "bottom") + " " + (cx < 0.34 ? "left" : cx < 0.67 ? "centre" : "right");
  }

  // The reader is WebAssembly. Its file is handed over as bytes, so it loads the same way in the app and in a browser.
  var ready = null;
  function prepare() {
    if (!ready) ready = (async function () {
      var bytes = root.api && root.api.wasm ? await root.api.wasm() : await (await fetch("vendor/zxing_reader.wasm")).arrayBuffer();
      if (bytes && bytes.buffer && bytes.byteLength !== bytes.buffer.byteLength) bytes = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      else if (bytes && bytes.buffer) bytes = bytes.buffer;
      await root.ZXingWASM.prepareZXingModule({ overrides: { wasmBinary: bytes }, fireImmediately: true });
    })();
    return ready;
  }

  // Every QR code on the drawn page, with its bounding box in canvas pixels.
  async function codesOnCanvas(canvas) {
    await prepare();
    var g = canvas.getContext("2d", { willReadFrequently: true });
    var img = g.getImageData(0, 0, canvas.width, canvas.height);
    var hits = await root.ZXingWASM.readBarcodes(img, { formats: ["QRCode"], tryHarder: true, maxNumberOfSymbols: 64 });
    return hits.filter(function (h) { return h.isValid !== false && h.text; }).map(function (h) {
      var P = h.position, xs = [P.topLeft.x, P.topRight.x, P.bottomLeft.x, P.bottomRight.x], ys = [P.topLeft.y, P.topRight.y, P.bottomLeft.y, P.bottomRight.y];
      return { data: h.text, box: [Math.min.apply(null, xs), Math.min.apply(null, ys), Math.max.apply(null, xs), Math.max.apply(null, ys)] };
    });
  }

  async function scanPdf(pdf, links, skipped, onProgress) {
    var added = [];
    for (var p = 1; p <= pdf.numPages; p++) {
      if (onProgress) onProgress(p, pdf.numPages);
      var page = await pdf.getPage(p), codes = [];
      try {
        var base = page.getViewport({ scale: 1 });
        var vp = page.getViewport({ scale: Math.min(4, 2000 / base.width) });
        var canvas = document.createElement("canvas"); canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
        var g = canvas.getContext("2d", { willReadFrequently: true });
        g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: g, viewport: vp }).promise;
        codes = (await codesOnCanvas(canvas)).map(function (c) {
          var a = vp.convertToPdfPoint(c.box[0], c.box[1]), b = vp.convertToPdfPoint(c.box[2], c.box[3]);
          return { data: c.data, rect: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])] };
        });
        canvas.width = canvas.height = 0;
      } catch (e) { if (root.console) root.console.warn("QR scan skipped page " + p + ": " + e); }
      var onPage = links.filter(function (l) { return l.page === p && l.rect; });
      var title = (onPage[0] && onPage[0].context) || "";
      codes.forEach(function (c) {
        var web = webAddress(c.data);
        if (!web) { skipped.qr = (skipped.qr || 0) + 1; return; }
        var under = onPage.filter(function (l) { return overlaps(l.rect, c.rect); });
        var twin = under.filter(function (l) { return same(l.url, web); })[0];
        if (twin) {            // already listed as a clickable link: just say it is a QR code
          twin.qr = true;
          if (!twin.text) twin.hint = "QR code (also clickable), " + whereOnPage(c.rect, page.view) + " of the page";
          return;
        }
        var hint = "QR code, " + whereOnPage(c.rect, page.view) + " of the page";
        if (under.length) hint += ". Its clickable link goes to a different address: " + under[0].url.slice(0, 90);
        added.push({ place: "Page " + p, context: title, url: web, text: "", page: p, rect: c.rect, qr: true, hint: hint });
      });
      page.cleanup();
    }
    added.forEach(function (l) { links.push(l); });
    links.sort(function (a, b) { return (a.page || 0) - (b.page || 0); });
    return added.length;
  }

  root.LinkQR = { scanPdf: scanPdf, webAddress: webAddress };
})(typeof window !== "undefined" ? window : globalThis);
