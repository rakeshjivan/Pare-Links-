// Assembles the browser version into site/: the Windows app's window (windows/app) plus web/api.js,
// with the wording and the security policy adjusted for a page that talks to the relay.
import { cpSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";

const relay = JSON.parse(readFileSync("web/config.json", "utf8")).relay.replace(/\/+$/, "");
rmSync("site", { recursive: true, force: true });
mkdirSync("site");
cpSync("windows/app", "site", { recursive: true });
cpSync("web/api.js", "site/api.js");

function swap(text, from, to) {
  if (!text.includes(from)) throw new Error("Build: expected text not found: " + from.slice(0, 60));
  return text.replace(from, to);
}

let html = readFileSync("site/index.html", "utf8");
html = swap(html, "connect-src 'self' blob: data:", "connect-src 'self' blob: data: " + relay);
html = swap(html, '<script src="app.js"></script>',
  "<script src=\"relay.js\"></script>\n<script src=\"api.js\"></script>\n<script src=\"app.js\"></script>");
html = swap(html, "Every web link is opened once from this computer; the file itself never leaves it.",
  "The file is read in your browser and is never uploaded. Only the link addresses are sent to the Pare relay, which opens each one and reports back.");
html = swap(html, '<p class="sub" id="version"></p>',
  '<p class="sub" id="version" hidden></p>\n  <p class="sub">Checking from a browser goes through a relay, and some sites refuse it. For the most reliable results use the <a href="https://github.com/rakeshjivan/Pare-Links-/releases/latest">Mac or Windows app</a>, which checks straight from your computer.</p>');
writeFileSync("site/index.html", html);
writeFileSync("site/relay.js", "window.PARE_RELAY = " + JSON.stringify(relay) + ";\n");

let app = readFileSync("site/app.js", "utf8");
app = swap(app, "No internet connection, so links can't be checked. Connect, then press Check links.",
  "The link-checking relay can't be reached. Check your internet connection, then press Check links.");
app = swap(app, 'if (p) toast("Saved: " + p);', 'if (p) toast("Saved to " + p);');
writeFileSync("site/app.js", app);
writeFileSync("site/.nojekyll", "");
console.log("Built site/ with relay " + relay);
