// Opens one address and reports what came back, in the shape the shared checker (app/core.js) understands:
// { exit, code, ctype, final, body }. "exit" uses curl's numbering for failures (6 = no such site, 28 = timed out, 60 = certificate).
"use strict";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HEADERS = {
  "User-Agent": UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
  "Accept-Language": "en-AU,en;q=0.9",
};

function exitFor(error, timedOut) {
  if (timedOut) return 28;
  const text = [error && error.message, error && error.code, error && error.cause && error.cause.code, error && error.cause && error.cause.message]
    .filter(Boolean).join(" ");
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION/i.test(text)) return 6;
  if (/TIMED_OUT|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT/i.test(text)) return 28;
  if (/CERT|SSL|TLS|UNABLE_TO_VERIFY|SELF_SIGNED/i.test(text)) return 60;
  if (/TOO_MANY_REDIRECTS|redirect count exceeded/i.test(text)) return 47;
  if (/ERR_INVALID_URL|Invalid URL/i.test(text)) return 3;
  return 7;
}

async function fetchRaw(address, fetchImpl) {
  const raw = { exit: 0, code: 0, ctype: "", final: "", body: "" };
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, 45000);
  try {
    const res = await (fetchImpl || fetch)(address, { redirect: "follow", signal: ac.signal, headers: HEADERS, cache: "no-store" });
    raw.code = res.status;
    raw.ctype = res.headers.get("content-type") || "";
    raw.final = res.url || "";
    if (res.status < 400 && /html/i.test(raw.ctype) && res.body) {
      try {
        const reader = res.body.getReader();
        const chunks = [];
        let size = 0;
        while (size < 120000) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
          size += value.length;
        }
        raw.body = Buffer.concat(chunks).toString("utf8").slice(0, 120000);
      } catch (e) { /* the status is what matters */ }
    }
    ac.abort();   // stop downloading: large files only need their status
  } catch (e) {
    if (!raw.code) raw.exit = exitFor(e, timedOut);
  } finally {
    clearTimeout(timer);
  }
  return raw;
}

module.exports = { fetchRaw, UA };
