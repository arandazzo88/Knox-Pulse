#!/usr/bin/env python3
"""
Package 8 — Organizer list for outreach.

Builds `data/organizers.csv`: one row per venue/organizer, derived from
`data/listings.json` (grouped by `venueName`) and enriched from
`data/venues.json`. Columns (exact order):

    name, instagram, website, neighborhood, num_listings, last_event_date, email

- `neighborhood`   — the most common neighborhood among that venue's listings.
- `num_listings`   — number of listings for that venue.
- `last_event_date`— the latest date among the venue's *one-time* listings
                     (normalized to YYYY-MM-DD); blank when the venue has none.
- `instagram`/`website` — pulled from the listings, falling back to venues.json.
- `email`          — a best-effort, robots-aware fetch of a *plainly published*
                     contact email from the venue website's contact page. Left
                     blank when nothing is plainly published or the site is
                     unreachable. Emails are NEVER guessed or fabricated.

The email step is defensive: every network call is capped and wrapped so the
script can never crash on it. Where the network is unavailable (e.g. the local
sandbox, where venue sites are firewalled) the column simply stays blank; the
real fetch runs in CI where outbound network is allowed.

Usage:  python3 scripts/organizers.py
"""

from __future__ import annotations

import csv
import json
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

# ── Paths ────────────────────────────────────────────────────────────────────

REPO_ROOT = Path(__file__).resolve().parent.parent
LISTINGS_PATH = REPO_ROOT / "data" / "listings.json"
VENUES_PATH = REPO_ROOT / "data" / "venues.json"
OUT_PATH = REPO_ROOT / "data" / "organizers.csv"

COLUMNS = [
    "name",
    "instagram",
    "website",
    "neighborhood",
    "num_listings",
    "last_event_date",
    "email",
]

# ── Date parsing (listings use a mix of ISO and human-written dates) ──────────

_MONTHS = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}

# "July12, 2026" / "July 12, 2026" / "Aug4-9, 2026" / "Sep17-18, 2026"
_HUMAN_DATE_RE = re.compile(
    r"^\s*([A-Za-z]+)\s*(\d{1,2})(?:\s*-\s*\d{1,2})?\s*,?\s*(\d{4})\s*$"
)
_ISO_DATE_RE = re.compile(r"^\s*(\d{4})-(\d{2})-(\d{2})")


def normalize_date(raw) -> str:
    """Normalize an eventDate to 'YYYY-MM-DD', or '' if it can't be parsed.

    For multi-day ranges the start day is used. Never raises.
    """
    if not raw:
        return ""
    s = str(raw).strip()
    if not s:
        return ""
    m = _ISO_DATE_RE.match(s)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    m = _HUMAN_DATE_RE.match(s)
    if m:
        month = _MONTHS.get(m.group(1).strip().lower())
        if not month:
            return ""
        try:
            day = int(m.group(2))
            year = int(m.group(3))
        except ValueError:
            return ""
        if not (1 <= day <= 31):
            return ""
        return f"{year:04d}-{month:02d}-{day:02d}"
    return ""


# ── Small helpers ─────────────────────────────────────────────────────────────

def clean(v) -> str:
    return str(v).strip() if v is not None else ""


def clean_handle(v) -> str:
    """Bare Instagram handle: stripped, no leading '@'."""
    h = clean(v)
    return h[1:].strip() if h.startswith("@") else h


# ── Email discovery (best-effort, defensive, robots-aware, capped) ────────────

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
# Addresses that are almost never a human contact address.
_EMAIL_SKIP_SUBSTR = (
    "example.com", "example.org", "sentry.io", "wixpress.com",
    "domain.com", "yourdomain", "email.com", "@2x", "@3x",
)
_EMAIL_SKIP_EXT = (".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".css", ".js")

CONTACT_PATHS = ["/contact", "/contact-us", "/contact/", "/about", "/about-us", "/"]

USER_AGENT = "KnoxPulseBot/1.0 (+https://www.theknoxpulse.com)"
HTTP_TIMEOUT = 6          # seconds per request
MAX_BYTES = 600_000       # cap each response body
MAX_PAGES = 4             # cap pages fetched per venue


def _plausible_email(addr: str) -> bool:
    a = addr.strip().lower()
    if not a or len(a) > 254:
        return False
    if any(sub in a for sub in _EMAIL_SKIP_SUBSTR):
        return False
    if any(a.endswith(ext) for ext in _EMAIL_SKIP_EXT):
        return False
    # guard against a filename that happens to contain '@' before an ext token
    local, _, dom = a.partition("@")
    if not local or not dom or "." not in dom:
        return False
    return True


def _extract_email(html: str) -> str:
    """Return the first plainly-published email in the HTML, or ''.

    Prefers explicit mailto: links, then falls back to visible text matches.
    Only returns what is literally present — never constructs an address.
    """
    if not html:
        return ""
    # 1) mailto: links are an unambiguous, published contact address.
    for m in re.finditer(r"mailto:([^\"'?>\s]+)", html, re.IGNORECASE):
        addr = m.group(1).strip()
        if _plausible_email(addr) and EMAIL_RE.fullmatch(addr):
            return addr
    # 2) a plain email in the page text.
    for m in EMAIL_RE.finditer(html):
        addr = m.group(0)
        if _plausible_email(addr):
            return addr
    return ""


def fetch_contact_email(website: str) -> str:
    """Best-effort fetch of a published contact email. Never raises; '' on any
    failure, block, or absence. Respects robots.txt and caps work done."""
    website = clean(website)
    if not website:
        return ""
    # Offline/disabled switch for CI or local testing.
    if os.environ.get("KP_SKIP_EMAIL_FETCH"):
        return ""

    try:
        from urllib.parse import urljoin, urlparse
        from urllib import request as urlrequest, robotparser
        from urllib.error import URLError, HTTPError  # noqa: F401 (defensive)
    except Exception:
        return ""

    try:
        parsed = urlparse(website if "://" in website else "https://" + website)
    except Exception:
        return ""
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return ""
    base = f"{parsed.scheme}://{parsed.netloc}"

    # robots.txt — if it disallows us, respect it; if it can't be read, proceed.
    rp = None
    try:
        rp = robotparser.RobotFileParser()
        rp.set_url(urljoin(base, "/robots.txt"))
        rp.read()
    except Exception:
        rp = None

    def allowed(url: str) -> bool:
        if rp is None:
            return True
        try:
            return rp.can_fetch(USER_AGENT, url)
        except Exception:
            return True

    def get(url: str) -> str:
        try:
            req = urlrequest.Request(url, headers={"User-Agent": USER_AGENT})
            with urlrequest.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
                ctype = (resp.headers.get("Content-Type") or "").lower()
                if "html" not in ctype and "text" not in ctype and ctype:
                    return ""
                raw = resp.read(MAX_BYTES)
            charset = "utf-8"
            m = re.search(r"charset=([\w\-]+)", ctype)
            if m:
                charset = m.group(1)
            return raw.decode(charset, errors="replace")
        except Exception:
            return ""

    # Build candidate URLs: the website itself first, then common contact paths.
    candidates = []
    seen = set()
    for u in [website if "://" in website else base] + [urljoin(base, p) for p in CONTACT_PATHS]:
        if u not in seen:
            seen.add(u)
            candidates.append(u)

    pages = 0
    for url in candidates:
        if pages >= MAX_PAGES:
            break
        if not allowed(url):
            continue
        pages += 1
        try:
            html = get(url)
        except Exception:
            html = ""
        email = _extract_email(html)
        if email:
            return email
    return ""


# ── Build ─────────────────────────────────────────────────────────────────────

def load_json(path: Path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def build_rows(listings, venues):
    groups = defaultdict(list)
    for l in listings:
        name = clean(l.get("venueName"))
        if not name:
            continue
        groups[name].append(l)

    rows = []
    for name in sorted(groups, key=lambda s: s.lower()):
        items = groups[name]
        vmeta = venues.get(name, {}) if isinstance(venues, dict) else {}

        # instagram / website: first non-empty listing value, else venues.json.
        instagram = ""
        website = ""
        for l in items:
            if not instagram:
                instagram = clean_handle(l.get("instagram"))
            if not website:
                website = clean(l.get("website"))
        if not instagram:
            instagram = clean_handle(vmeta.get("instagram"))
        if not website:
            website = clean(vmeta.get("website"))

        # most common neighborhood (ties broken alphabetically → deterministic).
        nbhds = Counter(clean(l.get("neighborhood")) for l in items if clean(l.get("neighborhood")))
        neighborhood = ""
        if nbhds:
            top_count = max(nbhds.values())
            neighborhood = sorted(n for n, c in nbhds.items() if c == top_count)[0]

        # last_event_date among one-time listings.
        dates = []
        for l in items:
            if l.get("eventType") == "one-time":
                iso = normalize_date(l.get("eventDate"))
                if iso:
                    dates.append(iso)
        last_event_date = max(dates) if dates else ""

        rows.append({
            "name": name,
            "instagram": instagram,
            "website": website,
            "neighborhood": neighborhood,
            "num_listings": len(items),
            "last_event_date": last_event_date,
            "website_for_email": website,  # internal; not written
        })
    return rows


def main():
    listings = load_json(LISTINGS_PATH)
    try:
        venues = load_json(VENUES_PATH)
    except Exception:
        venues = {}

    rows = build_rows(listings, venues)

    # Email fetch (best-effort). Any failure leaves the cell blank.
    for r in rows:
        try:
            r["email"] = fetch_contact_email(r.pop("website_for_email", ""))
        except Exception:
            r["email"] = ""

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=COLUMNS, extrasaction="ignore")
        writer.writeheader()
        for r in rows:
            writer.writerow({c: r.get(c, "") for c in COLUMNS})

    with_email = sum(1 for r in rows if r.get("email"))
    print(f"Wrote {OUT_PATH.relative_to(REPO_ROOT)}: {len(rows)} venues, "
          f"{with_email} with a published email.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
