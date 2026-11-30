// Pare Link Checker relay (Cloudflare Worker).
// A web page isn't allowed to open other sites itself, so the browser version of Pare Link Checker
// asks this relay to open each link and say what came back.
//
// It is deliberately not a general proxy:
//   - it answers only pages served from ALLOWED_ORIGINS
//   - it only makes GET requests to public http(s) addresses
//   - it never returns page content: only the status, the content type, where the link ended up,
//     and the page's title and main heading (used to spot "page not found" pages)

const ALLOWED_ORIGINS = [
  "https://rakeshjivan.github.io",
];

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const TIMEOUT_MS = 25000;
const MAX_BODY = 120000;

function allowedOrigin(request) {
  const origin = request.headers.get("Origin") || "";
  return ALLOWED_ORIGINS.includes(origin) ? origin : null;
}

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-store" }, origin ? cors(origin) : {}),
  });
}

// Refuse addresses that point at private networks or at a machine by number.
function publicTarget(address) {
  let u;
  try { u = new URL(address); } catch (e) { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".")) return null;                                   // localhost, bare machine names
  if (/^[0-9.]+$/.test(host) || host.startsWith("[") || host.includes(":")) return null;   // IP addresses
  if (/\.(local|internal|localhost|lan|home|corp|test|invalid|example)$/.test(host)) return null;
  if (u.port && !["80", "443", "8080", "8443"].includes(u.port)) return null;
  return u;
}

function pick(body, tag) {
  const m = new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">", "i").exec(body);
  return m ? m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

async function check(address) {
  const raw = { exit: 0, code: 0, ctype: "", final: "", body: "" };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TIMEOUT_MS);
  try {
    const res = await fetch(address, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
        "Accept-Language": "en-AU,en;q=0.9",
      },
    });
    raw.code = res.status;
    raw.ctype = res.headers.get("content-type") || "";
    raw.final = res.url || "";
    let text = "";
    const wantBody = /html|text\/plain/i.test(raw.ctype) && res.body && (res.status < 400 || res.status === 530);
    if (wantBody) {
      try {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let size = 0;
        while (size < MAX_BODY) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          text += decoder.decode(value, { stream: true });
        }
        reader.cancel().catch(() => {});
      } catch (e) { /* the status is what matters */ }
    } else if (res.body) {
      res.body.cancel().catch(() => {});
    }
    // Cloudflare answers 530 / "error code: 1016" when the website's name doesn't exist.
    if (res.status === 530 && /\b1016\b/.test(text)) { raw.exit = 6; raw.code = 0; }
    else if (res.status < 400 && /html/i.test(raw.ctype)) {
      // Only the title and the main heading go back, never the page itself.
      raw.body = "<title>" + pick(text, "title") + "</title><h1>" + pick(text, "h1") + "</h1>";
    }
  } catch (e) {
    const message = String((e && e.message) || e);
    if (timedOut) raw.exit = 28;
    else if (/redirect/i.test(message)) raw.exit = 47;
    else if (/certificate|TLS|SSL/i.test(message)) raw.exit = 60;
    else if (/DNS|resolve|ENOTFOUND|no such host/i.test(message)) raw.exit = 6;
    else raw.exit = 7;
  } finally {
    clearTimeout(timer);
  }
  return raw;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const origin = allowedOrigin(request);
    if (request.method === "OPTIONS") {
      return origin ? new Response(null, { status: 204, headers: cors(origin) }) : new Response(null, { status: 403 });
    }
    if (url.pathname === "/") return new Response("Pare Link Checker relay", { headers: { "Content-Type": "text/plain" } });
    if (url.pathname !== "/check" || request.method !== "GET") return json({ error: "Not found" }, 404, origin);
    if (!origin) return json({ error: "This relay only answers the Pare Link Checker web app." }, 403, null);
    const target = publicTarget(url.searchParams.get("url") || "");
    if (!target) return json({ exit: 3, code: 0, ctype: "", final: "", body: "" }, 200, origin);
    return json(await check(target.href), 200, origin);
  },
};
