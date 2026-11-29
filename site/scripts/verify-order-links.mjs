// Checks the built pages in dist/public for "Order Online" links.
//   node scripts/verify-order-links.mjs --expect https://order.cassidyspizza.com
//   node scripts/verify-order-links.mjs --expect none
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const i = process.argv.indexOf("--expect");
const expectRaw = i > -1 ? process.argv[i + 1] : undefined;
if (!expectRaw) {
  console.error("FAIL usage: node scripts/verify-order-links.mjs --expect <url|none>");
  process.exit(2);
}
const dir = path.resolve("dist/public");
const pages = { "/": "index.html", "/menu": "menu/index.html", "/about": "about/index.html", "/full-menu": "full-menu/index.html" };
const fail = (msg) => { console.error(`FAIL ${msg}`); process.exit(1); };
const html = {};
for (const [route, file] of Object.entries(pages)) {
  const p = path.join(dir, file);
  if (!existsSync(p)) fail(`${route}: missing built page ${p} (run npm run build)`);
  html[route] = readFileSync(p, "utf8");
}
const anchors = (s) => [...s.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map((m) => m[0]);
const isOrderLink = (a) => /Order Online/.test(a);

if (expectRaw === "none") {
  for (const [route, s] of Object.entries(html)) {
    const hits = anchors(s).filter(isOrderLink);
    if (hits.length) fail(`${route}: found ${hits.length} "Order Online" link(s) but expected none`);
    if (/class="[^"]*cp-actionbar--4/.test(s) || /cp-actionbar__order/.test(s)) fail(`${route}: ordering action bar item present but expected none`);
  }
  console.log("PASS no Order Online links on any page");
  process.exit(0);
}

const url = expectRaw.replace(/\/+$/, "");
const countOf = (s) => anchors(s).filter((a) => a.includes(`href="${url}"`)).length;
const counts = {};
for (const [route, s] of Object.entries(html)) {
  counts[route] = countOf(s);
  if (counts[route] < 1) fail(`${route}: no link with href="${url}"`);
}
const need = (route, cls, label) => {
  const ok = anchors(html[route]).some((a) => a.includes(`href="${url}"`) && a.includes(cls));
  if (!ok) fail(`${route}: missing ${label} link (class ${cls}) to ${url}`);
};
// Header and action bar are on every page.
for (const route of Object.keys(html)) {
  need(route, "cp-header__order", "header");
  need(route, "cp-actionbar__order", "mobile action bar");
}
if (!anchors(html["/"]).some((a) => a.includes(`href="${url}"`) && a.includes('class="cp-btn cp-btn--mustard"'))) fail("/: missing hero link");
if (!anchors(html["/menu"]).some((a) => a.includes(`href="${url}"`) && a.includes("cp-btn--onsauce"))) fail("/menu: missing Ready to Order band link");
if (!anchors(html["/menu"]).some((a) => a.includes(`href="${url}"`) && a.includes("cp-btn--sauce cp-btn--sm"))) fail("/menu: missing build-your-own card link");
if (!anchors(html["/about"]).some((a) => a.includes(`href="${url}"`) && a.includes("cp-btn--onsauce"))) fail("/about: missing Come Visit Us band link");
console.log(`PASS ${url} found on all 4 pages (${Object.entries(counts).map(([r, n]) => `${r}:${n}`).join(", ")}); header, hero, menu band, BYO card, about band, action bar all present`);
