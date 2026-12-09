"""Builds inspo-seed.json from a local clone of github.com/Nutlope/inspo (MIT). Not run by the app or the tests.

    python3 -I build-inspo-seed.py <path-to-inspo-clone> > inspo-seed.json

Selection (so the seed is reproducible): one row per site (the highest qualityScore, then the first), the sites
ordered by qualityScore, then taken round-robin over the macrostructures until SITES rows are chosen. Text fields only:
no image URL, no thumbnail, no design system, no autopsy and no component source. Screenshots belong to their
designers and the catalogue's media terms are not settled, so none are referenced.
"""
import json
import subprocess
import sys
from collections import OrderedDict, defaultdict

SITES = 120
root = sys.argv[1]
db = f"{root}/packages/db/src"
commit = subprocess.run(["git", "-C", root, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
screens = json.load(open(f"{db}/static-screens.json"))
components = json.load(open(f"{db}/reference-components.json"))

best = OrderedDict()
for r in screens:
    cur = best.get(r["siteSlug"])
    if cur is None or (r.get("qualityScore") or 0) > (cur.get("qualityScore") or 0):
        best[r["siteSlug"]] = r
ranked = sorted(best.values(), key=lambda r: -(r.get("qualityScore") or 0))
by_macro = defaultdict(list)
for r in ranked:
    by_macro[r["tags"].get("macrostructure") or "other"].append(r)
picked = []
while len(picked) < SITES and any(by_macro.values()):
    for macro in sorted(by_macro):
        if by_macro[macro] and len(picked) < SITES:
            picked.append(by_macro[macro].pop(0))


def clip(s, n):
    return " ".join(str(s).split())[:n]


def site(r):
    t = r["tags"]
    return {
        "id": r["siteSlug"],
        "title": clip(r["title"], 120),
        "url": r["sourceUrl"],
        "capturedAt": r.get("capturedAt"),
        "description": clip(r.get("description", "").split("·")[0], 300),
        "keywords": [clip(k, 40) for k in r.get("description", "").split("·")[1:] for k in k.split(",") if k.strip()][:8],
        "palette": [c.lower() for c in r.get("palette", [])][:6],
        "fonts": [clip(f, 40) for f in r.get("fonts", [])][:4],
        "tech": [clip(f, 40) for f in r.get("tech", [])][:8],
        "mode": r.get("mode"),
        "pageType": r.get("pageType"),
        "style": t.get("style", [])[:6],
        "industry": t.get("industry", [])[:4],
        "vibe": t.get("vibe", [])[:6],
        "macro": t.get("macrostructure"),
        "parts": sorted({c["type"] for c in r.get("components", []) if isinstance(c, dict) and "type" in c})[:10],
    }


out = {
    "source": {
        "name": "Nutlope/inspo",
        "repo": "https://github.com/Nutlope/inspo",
        "commit": commit,
        "license": "MIT, Copyright (c) 2026 Together AI and contributors",
        "note": "Metadata only. Screenshots remain the designers' work and are not referenced.",
    },
    "sites": [site(r) for r in picked],
    "components": [{"id": c["id"], "type": c["type"], "label": c["label"], "macro": c["macro"], "note": c["note"]} for c in components],
}
json.dump(out, sys.stdout, indent=1, ensure_ascii=False)
print()
