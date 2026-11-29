#!/usr/bin/env python3
"""Cassidy's Pizza redesign: content + SEO parity check.

Compares a candidate build against tools/baseline/ (the live prerendered HTML
captured 2026-10-04, before the redesign) and fails if anything that must be
preserved went missing:

  * every visible text string (copy)
  * every <h1> text
  * every non-empty image alt text
  * every link destination (internal routes, tel:, maps, social, shop)
  * <title>, meta description, canonical, og:* tags, geo tags, and JSON-LD

Usage
  python3 tools/check_parity.py --candidate-dir prototype          # the redesign prototype
  python3 tools/check_parity.py --candidate-dir dist/public        # the prerendered production build
  python3 tools/check_parity.py --candidate-url http://localhost:5000   # a running build that prerenders

Only the Python standard library is used. Exit code 0 = parity, 1 = something is missing.
"""
import argparse, html, json, os, re, sys, urllib.request
from html.parser import HTMLParser

HERE = os.path.dirname(os.path.abspath(__file__))
BASELINE = os.path.join(HERE, "baseline")
ROUTES = {"/": "index", "/menu": "menu", "/about": "about", "/full-menu": "full-menu"}

# On the live site these actions were JS-only <button>s (no href in the HTML), so the
# baseline can't show them. The redesign makes them real links; require them here.
REQUIRED_HREFS = {
    "/": ["tel:+18317242271", "/menu", "https://fb1bgw-0t.myshopify.com", "#contact"],
    "/menu": ["tel:+18317242271", "/full-menu", "#pizzas", "#appetizers", "#sandwiches", "#salads", "#contact"],
    "/about": ["tel:+18317242271", "#contact"],
    "/full-menu": ["tel:+18317242271", "/menu", "#contact"],
}

# Links the redesign intentionally points at the same destination in a new form.
HREF_ALIASES = {
    "index.html": "/", "menu.html": "/menu", "about.html": "/about", "full-menu.html": "/full-menu",
    "tel:8317242271": "tel:+18317242271",
}


class Extract(HTMLParser):
    SKIP = {"script", "style", "svg", "noscript", "template"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.texts, self.h1, self.alts, self.hrefs = [], [], [], set()
        self._skip = 0
        self._h1 = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in self.SKIP:
            self._skip += 1
        if tag == "h1":
            self._h1 = []
        if tag == "img" and a.get("alt"):
            self.alts.append(norm(a["alt"]))
        if tag == "a" and a.get("href"):
            self.hrefs.add(norm_href(a["href"]))

    def handle_endtag(self, tag):
        if tag in self.SKIP and self._skip:
            self._skip -= 1
        if tag == "h1" and self._h1 is not None:
            self.h1.append(norm(" ".join(self._h1)))
            self._h1 = None

    def handle_data(self, data):
        if self._skip:
            return
        t = norm(data)
        if t:
            self.texts.append(t)
            if self._h1 is not None:
                self._h1.append(t)


def norm(s):
    s = html.unescape(s).replace(" ", " ")
    return re.sub(r"\s+", " ", s).strip()


def norm_href(h):
    h = h.strip()
    h = HREF_ALIASES.get(h, h)
    if h.startswith("http") and "cassidyspizza.com" in h:
        h = re.sub(r"^https?://(www\.)?cassidyspizza\.com", "", h) or "/"
    if h.startswith("/") and len(h) > 1:
        h = h.rstrip("/")
    return h


def head_meta(doc):
    head = doc.split("</head>")[0]
    out = {}
    m = re.search(r"<title>(.*?)</title>", head, re.S)
    out["title"] = norm(m.group(1)) if m else None
    for name in ("description", "geo.region", "geo.placename", "google-site-verification"):
        m = re.search(r'<meta name="%s" content="([^"]*)"' % re.escape(name), head)
        out[name] = norm(m.group(1)) if m else None
    m = re.search(r'<link rel="canonical" href="([^"]*)"', head)
    out["canonical"] = m.group(1) if m else None
    for prop in re.findall(r'<meta property="(og:[^"]+)"', head):
        m = re.search(r'<meta property="%s" content="([^"]*)"' % re.escape(prop), head)
        out[prop] = norm(m.group(1)) if m else None
    lds = re.findall(r'<script type="application/ld\+json">(.*?)</script>', head, re.S)
    out["json-ld"] = [json.loads(x) for x in lds]
    return out


def parse(doc):
    p = Extract()
    p.feed(doc.split("<body", 1)[1] if "<body" in doc else doc)
    return p


def load_candidate(args, key, route):
    if args.candidate_url:
        url = args.candidate_url.rstrip("/") + route
        with urllib.request.urlopen(url) as r:
            return r.read().decode("utf-8")
    for name in (f"{key}.html", f"{key}/index.html", f"{route.strip('/')}/index.html"):
        path = os.path.join(args.candidate_dir, name)
        if os.path.isfile(path):
            return open(path, encoding="utf-8").read()
    raise FileNotFoundError(f"no file for route {route} in {args.candidate_dir}")


def split_parts(s):
    # bullets are formatting, not copy: "• Personal" -> "Personal"; "A • B" -> ["A", "B"]
    s = s.lstrip("•").strip()
    return [p.strip() for p in s.split("•") if p.strip()]


def main():
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--candidate-dir")
    g.add_argument("--candidate-url")
    ap.add_argument("--skip-head", action="store_true", help="only check body content")
    args = ap.parse_args()

    failures = 0
    for route, key in ROUTES.items():
        live_doc = open(os.path.join(BASELINE, f"{key}.html"), encoding="utf-8").read()
        cand_doc = load_candidate(args, key, route)
        live, cand = parse(live_doc), parse(cand_doc)
        cand_text = " " + " ".join(cand.texts) + " "
        problems = []

        for t in dict.fromkeys(live.texts):
            for part in split_parts(t):
                if part not in cand_text:
                    problems.append(f"copy missing: {part!r}")
        for h in live.h1:
            if h not in cand.h1:
                problems.append(f"h1 changed: live {h!r} vs candidate {cand.h1!r}")
        for a in dict.fromkeys(live.alts):
            if a not in cand.alts:
                problems.append(f"alt text missing: {a!r}")
        for h in sorted(live.hrefs | set(REQUIRED_HREFS[route])):
            if h not in cand.hrefs:
                problems.append(f"link missing: {h}")
        if 'id="contact"' not in cand_doc:
            problems.append('no element with id="contact" (the Contact nav link target)')

        if not args.skip_head:
            lm, cm = head_meta(live_doc), head_meta(cand_doc)
            for k, v in lm.items():
                if cm.get(k) != v:
                    problems.append(f"head changed: {k}: live {v!r} vs candidate {cm.get(k)!r}")

        status = "OK " if not problems else "FAIL"
        print(f"[{status}] {route:<11} {len(live.texts)} strings, {len(set(live.alts))} alts, "
              f"{len(live.hrefs)} links checked")
        for p in problems:
            print("        - " + p)
        failures += len(problems)

    print("\nParity: PASS" if not failures else f"\nParity: FAIL ({failures} problems)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
