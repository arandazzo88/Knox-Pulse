#!/usr/bin/env python3
"""
Prove newsletter/build.py slug_for() is byte-identical to the real site's
functions/_shared/slug.js slugFor(), for a sample of real listings.

Generates each slug two ways and asserts they match:
  * Python: build.slug_for(listing)
  * Node:   import slugFor from functions/_shared/slug.js

Run: python3 newsletter/test_slug_parity.py   (needs `node` on PATH)
Exits non-zero on any mismatch.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import build  # same directory

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
SLUG_JS = REPO / "functions" / "_shared" / "slug.js"

NODE_SCRIPT = r"""
import { slugFor } from %s;
import { readFileSync } from 'node:fs';
const listings = JSON.parse(readFileSync(process.argv[2], 'utf8'));
process.stdout.write(JSON.stringify(listings.map(l => slugFor(l))));
"""


def node_slugs(sample):
    """Compute slugs for `sample` via the real slug.js, return list of strings."""
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        listings_path = td / "sample.json"
        listings_path.write_text(json.dumps(sample), encoding="utf-8")
        script_path = td / "run.mjs"
        script_path.write_text(NODE_SCRIPT % json.dumps(SLUG_JS.as_posix()), encoding="utf-8")
        out = subprocess.run(
            ["node", str(script_path), str(listings_path)],
            capture_output=True, text=True, check=True,
        )
        return json.loads(out.stdout)


def pick_sample(listings, n=40):
    """A spread: first, last, and every stride in between — plus any titles
    with tricky characters (unicode, punctuation, long titles)."""
    sample = list(listings[:: max(1, len(listings) // n)])[:n]
    tricky = [l for l in listings
              if any(ord(c) > 127 for c in str(l.get("title", "")))
              or len(str(l.get("title", ""))) > 60]
    for l in tricky[:10]:
        if l not in sample:
            sample.append(l)
    return sample


def main():
    listings = build.load_listings()
    sample = pick_sample(listings)
    py = [build.slug_for(l) for l in sample]
    js = node_slugs(sample)

    assert len(py) == len(js) == len(sample), "length mismatch"
    mismatches = []
    for l, p, j in zip(sample, py, js):
        if p != j:
            mismatches.append((l.get("id"), l.get("title"), p, j))

    if mismatches:
        print("SLUG PARITY FAILED (%d mismatches):" % len(mismatches))
        for mid, title, p, j in mismatches[:20]:
            print("  id=%r title=%r  python=%r  node=%r" % (mid, title, p, j))
        return 1

    print("SLUG PARITY OK: %d sample slugs identical between Python and slug.js" % len(sample))
    print("  e.g. %s -> %s" % (sample[0].get("title"), py[0]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
