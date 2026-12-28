#!/usr/bin/env python3
"""
Knox Pulse — Weekly Event Crawler
Scrapes 17 Knoxville event sources and merges new events into
data/listings.json — the single source of truth the site loads at runtime.
The CI workflow commits the updated file every Wednesday at 3pm ET.

Each source crawler is robots.txt-aware and wrapped so one source failing (or
being disallowed) never breaks the run. Crawlers reach ≥60 days ahead where the
source allows. After merging, it refreshes the venue photo library
(data/venues.json — seeded from listings, missing photos filled from each venue
website's og:image) and writes a weekly quality report
(data/reports/quality-YYYY-MM-DD.md). All Package 7 steps are fully defensive.

It also reads the PUBLIC Firestore `communityEvents` collection (the public
"Submit Event" queue) via the Firestore REST API using the public web API key
and merges upcoming, non-duplicate submissions into data/listings.json for
permanence/SEO. It never deletes anything from Firestore. Finally it prunes
expired one-time events from data/listings.json.

Run: python3 crawler/crawl.py
Env: LISTINGS_FILE=/path/to/data/listings.json  (default: ../data/listings.json)
     STATE_FILE=/path/to/scrape-state.json       (default: /tmp/scrape-state.json)
     TICKETMASTER_API_KEY=<key>                  (free key from developer.ticketmaster.com)
     FIREBASE_PROJECT_ID=<id>                     (default: knox-pulse)
     FIREBASE_API_KEY=<public web key>            (default: the site's public web
                                                   apiKey; public-by-design, used
                                                   only to read communityEvents)
"""

import os
import re
import glob
import json
import struct
import hashlib
import datetime
import urllib.parse
import urllib.robotparser
import time
import sys

import requests
from bs4 import BeautifulSoup

# Playwright drives the JS-heavy source crawlers. It is installed in CI, but the
# sitemap / slug utilities and the Firestore + inbox merges don't need it, so a
# missing install must not stop those (e.g. a one-off `write_sitemap` regen).
try:
    from playwright.sync_api import sync_playwright, TimeoutError as PWTimeout
except ImportError:
    sync_playwright = None

    class PWTimeout(Exception):
        """Placeholder so crawler `except PWTimeout` clauses still parse when
        Playwright isn't installed; the live crawl requires the real package."""
        pass

# ── Configuration ─────────────────────────────────────────────────────────────

# data/listings.json is the single source of truth for the site (curated
# listings + dated events). New crawled events are merged into it; the CI
# workflow then commits the updated file.
LISTINGS_FILE = os.environ.get(
    "LISTINGS_FILE",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "listings.json"),
)
STATE_FILE = os.environ.get("STATE_FILE", "/tmp/scrape-state.json")

# Public Firestore read config (the "Submit Event" queue). The web apiKey is
# public-by-design (it also ships in index.html) and is used only to READ the
# public communityEvents collection over the REST API.
FIREBASE_PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "knox-pulse")
FIREBASE_API_KEY = os.environ.get(
    "FIREBASE_API_KEY", "AIzaSyBCb7L2HgVzhPlh_xSQCxuBipuEyZdpjF8"
)

# data/inbox/ is a drop folder for events that can't be scraped from CI
# (Instagram, the Honky Tonk Google Calendar, etc.). The weekly Cowork task
# writes JSON-array files here; the crawler merges and deletes them on each run.
INBOX_DIR = os.environ.get(
    "INBOX_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "inbox"),
)

CATEGORY_IMAGES = {
    "Live Music": "https://wsrv.nl/?url=https%3A%2F%2Fupload.wikimedia.org%2Fwikipedia%2Fcommons%2Fthumb%2Fb%2Fb8%2FGuitar_1.jpg%2F800px-Guitar_1.jpg&w=800&q=80",
    "Sports & Recreation": "https://wsrv.nl/?url=https%3A%2F%2Fupload.wikimedia.org%2Fwikipedia%2Fcommons%2Fthumb%2F0%2F05%2FFootball_game_-_panoramic.jpg%2F800px-Football_game_-_panoramic.jpg&w=800&q=80",
    "Outdoor & Nature": "https://wsrv.nl/?url=https%3A%2F%2Fupload.wikimedia.org%2Fwikipedia%2Fcommons%2Fthumb%2F0%2F05%2FHouse-mountain-outcrop-tn1.jpg%2F800px-House-mountain-outcrop-tn1.jpg&w=800&q=80",
    "Festivals & Events": "https://wsrv.nl/?url=https%3A%2F%2Fupload.wikimedia.org%2Fwikipedia%2Fcommons%2Fthumb%2F0%2F0f%2FMarket_Square_SA2.JPG%2F800px-Market_Square_SA2.JPG&w=800&q=80",
    "Arts & Museums": "https://wsrv.nl/?url=https%3A%2F%2Fupload.wikimedia.org%2Fwikipedia%2Fcommons%2Fthumb%2F7%2F7b%2FClingmans_Dome_from_Andrews_Bald.jpg%2F800px-Clingmans_Dome_from_Andrews_Bald.jpg&w=800&q=80",
}
DEFAULT_IMAGE = "https://wsrv.nl/?url=https%3A%2F%2Fupload.wikimedia.org%2Fwikipedia%2Fcommons%2Fthumb%2Fb%2Fb2%2FKnoxville_TN_skyline.jpg%2F800px-Knoxville_TN_skyline.jpg&w=800&q=80"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}

# How far ahead crawlers should try to reach. Listing pages are capped by card
# count rather than a date; LOOKAHEAD_DAYS documents the ≥60-day target and is
# used by the ticketmaster date window and the quality-report buckets.
LOOKAHEAD_DAYS = 90

# Known logo / tour-art image hosts (NOT real venue photos). Kept byte-identical
# to social/render.py SKIP_IMAGE_HOSTS so the site, the social renderer and the
# venue library all agree on what counts as a logo.
LOGO_IMAGE_HOSTS = ("mlbstatic", "ticketm.net")

# Venue photo library (Package 7). venue name → {photo, photo_source,
# instagram, website, is_logo}. Seeded from listings; missing photos are filled
# from each venue website's og:image on later runs.
VENUES_FILE = os.environ.get(
    "VENUES_FILE",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "venues.json"),
)

# Weekly quality report (Package 7) → data/reports/quality-YYYY-MM-DD.md
REPORTS_DIR = os.environ.get(
    "REPORTS_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "reports"),
)


# ── robots.txt gate ─────────────────────────────────────────────────────────
#
# Every crawler that reaches a new source calls robots_allowed() first and skips
# (logging) when the site disallows our user-agent. Fully defensive: a robots
# file that can't be fetched/parsed defaults to ALLOWED (sites that block
# automation publish an explicit Disallow), and nothing here ever raises.

_ROBOTS_CACHE = {}


def robots_allowed(url, user_agent="*"):
    """True if `url` may be fetched per the site's robots.txt. Cached per host.
    Any error → True (fail open) so a flaky robots fetch never silently drops a
    source that actually permits crawling; an explicit Disallow → False."""
    try:
        parts = urllib.parse.urlparse(url)
        if not parts.scheme or not parts.netloc:
            return True
        root = f"{parts.scheme}://{parts.netloc}"
        rp = _ROBOTS_CACHE.get(root)
        if rp is None:
            rp = urllib.robotparser.RobotFileParser()
            rp.set_url(root + "/robots.txt")
            try:
                resp = requests.get(root + "/robots.txt", headers=HEADERS, timeout=15)
                if resp.status_code >= 400:
                    rp.parse([])  # no robots.txt published → allow all
                else:
                    rp.parse(resp.text.splitlines())
            except Exception:
                rp.parse([])  # unreachable robots → allow
            _ROBOTS_CACHE[root] = rp
        allowed = rp.can_fetch(user_agent, url)
        if not allowed:
            print(f"    robots.txt disallows {url} — skipping source")
        return allowed
    except Exception as e:
        print(f"    robots check error for {url}: {e} — allowing")
        return True

# ── Local data store (single source of truth) ────────────────────────────────

_listings = []        # full list currently in data/listings.json
_existing_ids = set()  # ids already present, for dedup
_new_count = 0         # number of new events added this run

# clean_catalog() breakdown for the weekly quality report (set each run).
_last_clean_junk = 0
_last_clean_dups = 0
_last_clean_renamed = 0


def load_listings():
    """Load data/listings.json into memory so we can dedup and append."""
    global _listings, _existing_ids
    try:
        with open(LISTINGS_FILE, encoding="utf-8") as f:
            _listings = json.load(f)
    except FileNotFoundError:
        _listings = []
    _existing_ids = {l.get("id") for l in _listings if l.get("id")}
    print(f"Loaded {len(_listings)} entries from {LISTINGS_FILE}")


def write_listings():
    """Write the merged list back to data/listings.json."""
    with open(LISTINGS_FILE, "w", encoding="utf-8") as f:
        json.dump(_listings, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"Wrote {len(_listings)} entries to {LISTINGS_FILE} (+{_new_count} new this run)")


# ── State management (incremental scraping) ───────────────────────────────────

def load_state():
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE) as f:
                return json.load(f)
        except Exception:
            pass
    return {}


def save_state(state):
    with open(STATE_FILE, "w") as f:
        json.dump(state, f, indent=2)


def content_hash(text):
    return hashlib.md5(text.encode("utf-8", errors="replace")).hexdigest()


# ── ID / dedup ─────────────────────────────────────────────────────────────────

# Backstop: known-bad event IDs that must never be (re)added — e.g. out-of-town
# events a source mislabeled as Knoxville. Even if a crawler regresses, these
# are blocked at save time.
BLOCKLIST_IDS = {
    "crawled_dd5da89cba66", "crawled_ea17cc2aec4d",  # Don Toliver (LA)
    "crawled_cdcb76316a32", "crawled_7aeba4c42c2d", "crawled_95fc1e685087",
    "crawled_cb871f2fb139", "crawled_3904e64e42c9", "crawled_5e1df5dae9dc",
    "crawled_c9dfe7f15fec", "crawled_9d8634feed1b",  # LA Sparks x8
    "crawled_c0a73fa4bfcc",  # Diljit Dosanjh (LA)
    "crawled_431d7764fdb0",  # Summer Walker (LA)
    "crawled_1fdedd340a20",  # Kid Cudi (LA)
    "crawled_df466ac50eab", "crawled_856b9c9e4ad2",  # Olivia Dean (LA)
    "crawled_cbb2e482c330", "crawled_b3274658d6eb", "crawled_5958f8c3c3ef",  # Monster Jam (LA)
    "crawled_d291eb2e919d", "crawled_7717152503af",  # Megan Moroney (LA)
    "crawled_4dca891d2cfa",  # Benson Boone (LA)
}


def event_id(title, date_str=""):
    """Stable dedup ID: crawled_ + first 12 chars of MD5(title+date)."""
    raw = title.lower().strip() + date_str
    return "crawled_" + hashlib.md5(raw.encode()).hexdigest()[:12]


def already_exists(eid):
    return eid in _existing_ids


def save_event(evt):
    global _new_count
    eid = evt.get("id") or event_id(evt.get("title", ""), evt.get("eventDate", ""))
    if eid in BLOCKLIST_IDS:
        print(f"    skip (blocklisted): {evt.get('title', '')[:55]}")
        return False
    if already_exists(eid):
        print(f"    skip (exists): {evt.get('title', '')[:55]}")
        return False
    evt["id"] = eid
    _listings.append(evt)
    _existing_ids.add(eid)
    _new_count += 1
    print(f"    saved: {evt.get('title', '')[:60]}")
    return True


# ── Inbox (hand-prepared events dropped in data/inbox/) ─────────────────────────

def process_inbox():
    """Merge any hand-prepared event files in data/inbox/ into the catalog, then
    delete each merged file. Each file is a JSON array of listing records in the
    same shape as data/listings.json. Dedup/state go through the same
    already_exists()/save_event() helpers the crawlers use, so behavior is
    consistent. Defensive: a file that isn't valid JSON or isn't a top-level
    array is logged, left in place, and skipped — it never crashes the crawl.
    Returns the number of records added."""
    added = 0
    files = sorted(glob.glob(os.path.join(INBOX_DIR, "*.json")))
    if not files:
        print("\n=== Inbox: no files to process ===")
        return 0
    print(f"\n=== Processing inbox ({len(files)} file(s)) ===")
    for path in files:
        name = os.path.basename(path)
        try:
            with open(path, encoding="utf-8") as f:
                records = json.load(f)
        except Exception as e:
            print(f"  {name}: SKIP — invalid JSON ({e}); left in place")
            continue
        if not isinstance(records, list):
            print(f"  {name}: SKIP — not a JSON array; left in place")
            continue
        file_added = 0
        for rec in records:
            if not isinstance(rec, dict):
                print(f"  {name}: skip non-object record")
                continue
            if save_event(dict(rec)):
                file_added += 1
        added += file_added
        try:
            os.remove(path)
            print(f"  {name}: merged {file_added}/{len(records)} record(s); file removed")
        except OSError as e:
            print(f"  {name}: merged {file_added} record(s) but could not remove file ({e})")
    return added


# ── Community submissions bridge (public Firestore → listings.json) ─────────────

def _today_iso():
    return datetime.date.today().isoformat()


def _event_is_upcoming(rec, today=None):
    """Should this record still be displayed/merged today?
    venue + recurring → always; one-time → only when its eventEndDate (or
    eventDate if no end) is today or later. Unknown types require a future date."""
    today = today or _today_iso()
    et = rec.get("eventType")
    if et in ("venue", "recurring"):
        return True
    end = (rec.get("eventEndDate") or "").strip() or (rec.get("eventDate") or "").strip()
    if et == "one-time":
        return bool(end) and end >= today
    return bool(end) and end >= today


def content_key(rec):
    """Content-level dedup key (matches the inbox dedup philosophy):
    title|eventDate|startTime|venue."""
    return "|".join([
        str(rec.get("title", "") or "").strip().lower(),
        str(rec.get("eventDate", "") or "").strip(),
        str(rec.get("startTime", "") or "").strip(),
        str(rec.get("venueName") or rec.get("venue") or "").strip().lower(),
    ])


def _fs_value(v):
    """Convert one typed Firestore REST value to a plain Python value."""
    if not isinstance(v, dict):
        return v
    if "stringValue" in v:
        return v["stringValue"]
    if "integerValue" in v:
        try:
            return int(v["integerValue"])
        except (TypeError, ValueError):
            return v["integerValue"]
    if "doubleValue" in v:
        return v["doubleValue"]
    if "booleanValue" in v:
        return v["booleanValue"]
    if "nullValue" in v:
        return None
    if "timestampValue" in v:
        return v["timestampValue"]
    if "arrayValue" in v:
        return [_fs_value(x) for x in v["arrayValue"].get("values", [])]
    if "mapValue" in v:
        return {k: _fs_value(x) for k, x in v["mapValue"].get("fields", {}).items()}
    return None


def _fs_doc_to_record(doc):
    """Typed Firestore document → plain listing-shaped record with an
    effective id (prefer the doc's own `id` field, else the Firestore doc id)."""
    rec = {k: _fs_value(v) for k, v in doc.get("fields", {}).items()}
    doc_id = doc.get("name", "").rsplit("/", 1)[-1]
    rec["id"] = rec.get("id") or doc_id
    return rec


def merge_community_submissions():
    """Read the PUBLIC Firestore `communityEvents` collection over the REST API
    (public web key) and merge UPCOMING, non-duplicate submissions into
    data/listings.json via the same already_exists()/save_event() helpers the
    crawlers use. Dedup is by effective id AND by content_key(); de-dup (not
    deletion) prevents double-display, so nothing is ever removed from Firestore.
    Fully defensive — any network/parse error is logged and skipped, never
    crashing the crawl. Returns the number of records added."""
    print("\n=== Merging public Firestore communityEvents ===")
    try:
        base = (
            "https://firestore.googleapis.com/v1/projects/"
            f"{FIREBASE_PROJECT_ID}/databases/(default)/documents/communityEvents"
        )
        docs = []
        token = None
        pages = 0
        while True:
            params = {"key": FIREBASE_API_KEY, "pageSize": "300"}
            if token:
                params["pageToken"] = token
            resp = requests.get(base, params=params, headers=HEADERS, timeout=30)
            resp.raise_for_status()
            data = resp.json()
            docs.extend(data.get("documents", []))
            token = data.get("nextPageToken")
            pages += 1
            if not token or pages > 50:
                break
        print(f"  fetched {len(docs)} communityEvents doc(s)")
    except Exception as e:
        print(f"  SKIP — could not read communityEvents ({e})")
        return 0

    try:
        existing_keys = {content_key(l) for l in _listings}
    except Exception:
        existing_keys = set()

    today = _today_iso()
    added = skipped_past = skipped_dup = 0
    for doc in docs:
        try:
            rec = _fs_doc_to_record(doc)
        except Exception as e:
            print(f"  skip — unparseable doc ({e})")
            continue
        rec.pop("submittedAt", None)  # Firestore server timestamp, not a listing field
        if not _event_is_upcoming(rec, today):
            skipped_past += 1
            continue
        ck = content_key(rec)
        if already_exists(rec.get("id")) or ck in existing_keys:
            skipped_dup += 1
            continue
        if save_event(rec):
            existing_keys.add(ck)
            added += 1
    print(
        f"  merged {added} upcoming submission(s) "
        f"(skipped {skipped_past} past, {skipped_dup} duplicate)"
    )
    return added


# ── Prune expired one-time events ───────────────────────────────────────────────


# ── Catalog hygiene (junk rows, duplicates, category names) ────────────────────

# Scraped page chrome that is not an event (section headers, nav, 404 pages).
JUNK_TITLE_RE = re.compile(
    r"^\s*(events?|all upcoming events|upcoming events?|event views navigation|"
    r"events search and views navigation|theater|theatre|community events|"
    r"submit an event|upcoming events at .*|calendar|load more|view all|"
    r"page not found|404)\s*[:!.]?\s*$",
    re.I,
)
JUNK_TEXT_RE = re.compile(r"gone on an adventure|page you.re looking for|page not found", re.I)

# One spelling per category, matching the site's filter menu.
CATEGORY_ALIASES = {
    "Community & Civic": "Community & Social",
}


def _is_junk(rec):
    title = str(rec.get("title", "") or "")
    desc = str(rec.get("description", "") or "")
    if not title.strip() or JUNK_TITLE_RE.match(title):
        return True
    if JUNK_TEXT_RE.search(title) or (len(desc) < 200 and JUNK_TEXT_RE.search(desc)):
        return True
    return False


def _richness(rec):
    """Higher = better record to keep when collapsing duplicates."""
    d = str(rec.get("eventDate", "") or "")
    return (
        bool(rec.get("image")),
        bool(re.match(r"^\d{4}-\d{2}-\d{2}$", d)) or not d,
        len(str(rec.get("description", "") or "")),
        bool(rec.get("instagram")),
        bool(rec.get("lat")),
    )


def clean_catalog():
    """Drop junk rows, collapse duplicates, normalize category names.
    - exact duplicate ids: keep the richest copy
    - recurring/venue listings with the same title at the same place: keep one
      (one-time events on different dates are NOT duplicates)
    Returns the number of records removed or changed."""
    global _listings, _existing_ids
    before = len(_listings)
    changed = 0
    for r in _listings:
        c = r.get("category")
        if c in CATEGORY_ALIASES:
            r["category"] = CATEGORY_ALIASES[c]
            changed += 1

    kept = [r for r in _listings if not _is_junk(r)]
    junk = before - len(kept)

    def place(r):
        loc = str(r.get("venueName") or r.get("location") or "").lower()
        return re.sub(r"[^a-z0-9]", "", loc)[:40]

    best = {}
    order = []
    for r in kept:
        et = r.get("eventType")
        if et in ("recurring", "venue"):
            key = ("R", str(r.get("title", "")).strip().lower(), place(r))
        else:
            key = ("ID", r.get("id"), content_key(r))
        if key not in best:
            best[key] = r
            order.append(key)
        elif _richness(r) > _richness(best[key]):
            best[key] = r
    deduped = [best[k] for k in order]

    # A one-time copy of something already listed as recurring at the same
    # place is redundant (scrapes re-add each week's instance).
    recurring_keys = {k[1:] for k in order if k[0] == "R"}
    deduped = [
        r for r in deduped
        if r.get("eventType") in ("recurring", "venue")
        or (str(r.get("title", "")).strip().lower(), place(r)) not in recurring_keys
    ]

    # Any id still shared after that (e.g. reused import ids) keeps one copy.
    seen, final = set(), []
    for r in deduped:
        if r.get("id") in seen:
            continue
        seen.add(r.get("id"))
        final.append(r)

    removed = before - len(final)
    # Expose the breakdown for the weekly quality report (does not change the
    # return value, which stays removed+changed for existing callers).
    global _last_clean_junk, _last_clean_dups, _last_clean_renamed
    _last_clean_junk = junk
    _last_clean_dups = removed - junk
    _last_clean_renamed = changed
    print(f"\n=== Catalog cleanup: removed {junk} junk + {removed - junk} duplicates; "
          f"renamed {changed} categories ===")
    _listings = final
    _existing_ids = {l.get("id") for l in _listings if l.get("id")}
    return removed + changed

def prune_expired_events():
    """Remove one-time events whose eventEndDate (or eventDate if no end) is
    before today. NEVER removes recurring or venue events (no single expiry)."""
    global _listings, _existing_ids
    today = _today_iso()
    before = len(_listings)
    kept = []
    removed = 0
    for l in _listings:
        if l.get("eventType") == "one-time":
            end = (l.get("eventEndDate") or "").strip() or (l.get("eventDate") or "").strip()
            if end and end < today:
                removed += 1
                continue
        kept.append(l)
    _listings = kept
    _existing_ids = {l.get("id") for l in _listings if l.get("id")}
    print(
        f"\n=== Pruned {removed} expired one-time event(s) "
        f"({before} -> {len(_listings)}) ==="
    )
    return removed


# ── Field-derivation helpers ───────────────────────────────────────────────────

def derive_cost_scale(text):
    """Free / $ / $$ / $$$ from price string."""
    if not text:
        return "Free"
    t = text.lower()
    if "free" in t or "no cost" in t or "no charge" in t:
        return "Free"
    numbers = re.findall(r"\$?\s*(\d+(?:\.\d+)?)", t)
    if not numbers:
        return "Free"
    try:
        price = max(float(n) for n in numbers)
        if price <= 15:
            return "$"
        if price <= 40:
            return "$$"
        return "$$$"
    except ValueError:
        return "$"


def derive_time_of_day(time_str):
    """Morning / Afternoon / Evening from time string."""
    if not time_str:
        return "Evening"
    t = time_str.lower()
    # Look for explicit am/pm patterns
    match = re.search(r"(\d{1,2})(?::(\d{2}))?\s*(am|pm)", t)
    if match:
        hour = int(match.group(1))
        meridiem = match.group(3)
        if meridiem == "pm" and hour != 12:
            hour += 12
        if meridiem == "am" and hour == 12:
            hour = 0
        if hour < 12:
            return "Morning"
        if hour < 17:
            return "Afternoon"
        return "Evening"
    if "morning" in t or "breakfast" in t or "brunch" in t:
        return "Morning"
    if "afternoon" in t or "lunch" in t or "noon" in t:
        return "Afternoon"
    return "Evening"


NEIGHBORHOOD_KEYWORDS = {
    # Outlying Knox-area cities first, so a specific city match wins over the
    # generic "Downtown" default below. Values match the areas-filter option
    # values in index.html (Pigeon Forge groups under "Sevierville", Alcoa under
    # "Maryville"), so crawled events in these towns are filterable.
    "Gatlinburg": ["gatlinburg"],
    "Lenoir City": ["lenoir city"],
    "Sevierville": ["sevierville", "pigeon forge"],
    "Maryville": ["maryville", "alcoa"],
    "Oak Ridge": ["oak ridge"],
    "Clinton": ["clinton"],
    "Kodak": ["kodak"],
    # NOTE: deliberately NO "kingston" keyword here — it would false-match
    # "Kingston Pike", a major Knoxville street. Kingston-town events are tagged
    # via AREA_FOR_CITY (keyed on the parsed venue city, not free text).
    "Downtown": [
        "market square", "gay street", "old city", "world's fair", "convention center",
        "civic auditorium", "main street", "summit", "henley", "clinch", "downtown",
        "mill & mine", "mill and mine", "bijou", "tennessee theatre", "barley",
        "jackson avenue", "jackson ave",
    ],
    "Old City": ["old city", "jackson avenue", "jackson ave"],
    "North Knoxville": [
      "north knoxville", "north knox", "broadway", "central avenue", "fountain city",
      "k-town", "dutch valley",
    ],
    "South Knoxville": [
        "south knoxville", "south knox", "ijams", "island home", "sevier avenue",
        "sevier ave", "suttree",
    ],
    "Fort Sanders": ["fort sanders", "the strip", "cumberland avenue", "cumberland ave", "university"],
    "West Knoxville": ["west knoxville", "west knox", "cedar bluff", "farragut", "turkey creek"],
    "East Knoxville": ["east knoxville", "east knox", "magnolia avenue", "magnolia ave"],
    "Bearden": ["bearden", "kingston pike", "homberg"],
    "Karns": ["karns"],
}


def derive_neighborhood(text):
    t = text.lower()
    for neighborhood, keywords in NEIGHBORHOOD_KEYWORDS.items():
        for kw in keywords:
            if kw in t:
                return neighborhood
    return "Downtown"  # default for Knoxville events


CATEGORY_KEYWORDS = {
    "Live Music": [
        "concert", "live music", "band", "musician", "singer", "guitar", "jazz",
        "bluegrass", "orchestra", "symphony", "choir", "opera", "folk", "blues",
        "rap", "hip hop", "country music", "open mic", "karaoke",
    ],
    "Sports & Recreation": [
        "game", "match", "tournament", "race", "run", "marathon", "5k", "10k",
        "triathlon", "yoga", "fitness", "workout", "sport", "baseball", "basketball",
        "soccer", "football", "hockey", "ice skating", "cycling", "bike",
        "smokies", "icebears", "tennis", "golf",
    ],
    "Outdoor & Nature": [
        "hike", "hiking", "trail", "nature", "outdoor", "kayak", "canoe", "camping",
        "birding", "birdwatch", "botanic", "garden", "park", "river",
        "great smoky", "ijams", "appalachian",
    ],
    "Arts & Museums": [
        "art", "gallery", "museum", "exhibit", "exhibition", "theater", "theatre",
        "film", "movie", "cinema", "photography", "sculpture", "dance", "ballet",
        "play", "performance", "improv", "comedy", "stand-up", "standup",
    ],
    "Food & Drink": [
        "food", "drink", "beer", "wine", "cocktail", "tasting", "brewery", "distillery",
        "restaurant", "dinner", "brunch", "breakfast", "lunch", "culinary", "chef",
        "farm to table", "market", "farmer",
    ],
    "Family & Kids": [
        "family", "kids", "children", "child", "toddler", "baby", "storytime",
        "puppet", "youth", "teen", "school",
    ],
    "Community & Social": [
        "community", "volunteer", "charity", "nonprofit", "benefit", "fundraiser",
        "social", "networking", "meetup", "club",
    ],
    "Festivals & Events": [
        "festival", "fair", "parade", "celebration", "holiday", "carnival",
        "expo", "market", "street party",
    ],
}


def derive_category(title, description=""):
    combined = (title + " " + description).lower()
    for category, keywords in CATEGORY_KEYWORDS.items():
        for kw in keywords:
            if kw in combined:
                return category
    return "Festivals & Events"


def derive_indoor_outdoor(title, description="", venue=""):
    combined = (title + " " + description + " " + venue).lower()
    outdoor_kw = [
        "outdoor", "outside", "park", "trail", "river", "lake", "field", "stadium",
        "amphitheater", "amphitheatre", "hike", "hiking", "kayak", "canoe", "garden",
        "patio", "rooftop", "open air", "open-air",
    ]
    indoor_kw = [
        "indoor", "inside", "theatre", "theater", "museum", "gallery", "bar",
        "restaurant", "auditorium", "ballroom", "arena",
    ]
    out_score = sum(1 for kw in outdoor_kw if kw in combined)
    in_score = sum(1 for kw in indoor_kw if kw in combined)
    if out_score > in_score:
        return "Outdoor"
    if in_score > out_score:
        return "Indoor"
    return "Both"


def derive_age_restrictions(text):
    t = text.lower()
    if "21+" in t or "21 and over" in t or "21 &amp; over" in t:
        return "21+"
    if "18+" in t or "18 and over" in t:
        return "18+"
    return "All Ages"


def derive_stroller_friendly(category, indoor_outdoor, title="", description=""):
    combined = (title + " " + description).lower()
    bar_kw = ["bar", "brewery", "distillery", "21+", "alcohol", "beer", "wine", "cocktail"]
    if any(kw in combined for kw in bar_kw):
        return False
    if category in ("Outdoor & Nature", "Family & Kids"):
        return True
    if indoor_outdoor == "Indoor" and category in ("Arts & Museums", "Community & Social"):
        return True
    return False


def derive_days_of_week(text):
    """Return [0-6] array for recurring events (Mon=0), [] for one-time."""
    t = text.lower()
    day_map = {
        "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3,
        "friday": 4, "saturday": 5, "sunday": 6,
    }
    days = []
    for day, num in day_map.items():
        if day in t:
            days.append(num)
    if "weekday" in t or "weekdays" in t:
        days = [0, 1, 2, 3, 4]
    if "weekend" in t or "weekends" in t:
        days = list(set(days + [5, 6]))
    return sorted(set(days))


def derive_season(text, date_str=""):
    t = (text + " " + date_str).lower()
    if "year-round" in t or "year round" in t or "monthly" in t or "weekly" in t:
        return "Year-round"
    if "summer" in t or "june" in t or "july" in t or "august" in t:
        return "Summer"
    if "spring" in t or "march" in t or "april" in t or "may" in t:
        return "Spring"
    if "fall" in t or "autumn" in t or "october" in t or "november" in t or "september" in t:
        return "Fall"
    if "winter" in t or "december" in t or "january" in t or "february" in t:
        return "Winter"
    # Try to infer from current date if no clues
    month = datetime.datetime.utcnow().month
    if month in (6, 7, 8):
        return "Summer"
    if month in (3, 4, 5):
        return "Spring"
    if month in (9, 10, 11):
        return "Fall"
    return "Winter"


def wrap_image(url):
    """Wrap an image URL with wsrv.nl proxy."""
    if not url:
        return ""
    if "wsrv.nl" in url:
        return url
    return "https://wsrv.nl/?url=" + urllib.parse.quote(url, safe="") + "&w=800&q=80"


def category_image(category):
    return CATEGORY_IMAGES.get(category, DEFAULT_IMAGE)


def build_event(title, date_str="", description="", location="Knoxville, TN",
                venue="", source="", source_url="", image="", price_text="",
                time_str=""):
    """Build a fully normalized event dict."""
    category = derive_category(title, description)
    indoor_outdoor = derive_indoor_outdoor(title, description, venue)
    cost_scale = derive_cost_scale(price_text)
    time_of_day = derive_time_of_day(time_str or date_str)
    neighborhood = derive_neighborhood(venue + " " + location + " " + source_url)
    age_restrictions = derive_age_restrictions(title + " " + description)
    stroller_friendly = derive_stroller_friendly(category, indoor_outdoor, title, description)
    days_of_week = derive_days_of_week(title + " " + description)
    event_type = "recurring" if days_of_week else "one-time"
    season = derive_season(title + " " + description, date_str)

    # Image: use source image if available, else category default
    if image:
        final_image = wrap_image(image)
    else:
        final_image = category_image(category)

    # Normalize to ISO so schema.org/Event.startDate is always valid ISO 8601
    # and string-compare pruning works (a human date like "July12, 2026" never
    # compares < today, so such events would never expire).
    iso_date, iso_end = normalize_event_date(date_str)
    eid = event_id(title, iso_date or date_str)
    recurrence_rule = {"type": "weekly", "days": days_of_week} if event_type == "recurring" and days_of_week else None

    # Shape matches the unified data/listings.json event schema so crawled
    # events render identically to curated ones.
    return {
        "id": eid,
        "title": title,
        "category": category,
        "location": location or "Knoxville, TN",
        "venueName": venue or "",
        "description": description[:500] if description else "",
        "indoorOutdoor": indoor_outdoor,
        "ageRestrictions": age_restrictions,
        "timeOfDay": time_of_day,
        "costScale": cost_scale,
        "price": price_text or "",
        "season": season,
        "emoji": "📍",
        "eventType": event_type,
        "eventDate": iso_date,
        "eventEndDate": iso_end,
        "daysOfWeek": days_of_week,
        "startTime": time_str or "",
        "endTime": "",
        "recurrenceRule": recurrence_rule,
        "tags": [],
        "neighborhood": neighborhood,
        "lat": None,
        "lng": None,
        "image": final_image,
        "strollerFriendly": stroller_friendly,
        "phone": "",
        "website": source_url or "",
        "email": "",
        "instagram": "",
    }


# ── requests-based helper ──────────────────────────────────────────────────────

def soup_get(url, timeout=20):
    """Fetch URL with requests and return BeautifulSoup, or None on error."""
    try:
        resp = requests.get(url, headers=HEADERS, timeout=timeout)
        resp.raise_for_status()
        return BeautifulSoup(resp.text, "lxml")
    except Exception as e:
        print(f"    requests error {url}: {e}")
        return None


def first_img(tag, base_url=""):
    """Extract first usable image src from a BeautifulSoup tag."""
    if not tag:
        return ""
    img = tag.find("img")
    if not img:
        return ""
    src = img.get("src") or img.get("data-src") or img.get("data-lazy-src") or ""
    if src and not src.startswith("http") and base_url:
        src = urllib.parse.urljoin(base_url, src)
    return src if src.startswith("http") else ""


# ── Source crawlers ────────────────────────────────────────────────────────────

# 1. visitknoxville.com
def crawl_visitknoxville(page, state):
    source = "visitknoxville.com"
    print(f"\n── {source} ──")
    urls = [
        "https://www.visitknoxville.com/events/",
        "https://www.visitknoxville.com/events/concerts-live-music/",
        "https://www.visitknoxville.com/events/community-events/",
        "https://www.visitknoxville.com/events/outdoor-recreation/",
    ]
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    for url in urls:
        try:
            page.goto(url, wait_until="networkidle", timeout=45000)
            page.wait_for_timeout(3000)
            cards = page.query_selector_all(
                "article, .listing-card, [class*='event-card'], [class*='listing']"
            )
            print(f"  {url.split('/')[-2] or 'events'}: {len(cards)} cards")
            for card in cards[:60]:
                try:
                    title_el = card.query_selector("h2,h3,h4,[class*=title]")
                    title = title_el.inner_text().strip() if title_el else ""
                    if not title or len(title) < 4:
                        continue

                    link_el = card.query_selector("a")
                    link = link_el.get_attribute("href") if link_el else ""
                    if link and not link.startswith("http"):
                        link = "https://www.visitknoxville.com" + link

                    date_el = card.query_selector("[class*=date],[class*=Date],time")
                    date_str = date_el.inner_text().strip() if date_el else ""

                    desc_el = card.query_selector("p,[class*=desc],[class*=excerpt]")
                    desc = desc_el.inner_text().strip() if desc_el else ""

                    img_el = card.query_selector("img")
                    img = img_el.get_attribute("src") or "" if img_el else ""

                    chash = content_hash(title + date_str)
                    if chash in seen_hashes:
                        continue
                    seen_hashes.append(chash)

                    evt = build_event(
                        title=title, date_str=date_str, description=desc,
                        source=source, source_url=link, image=img,
                    )
                    if save_event(evt):
                        saved += 1
                except Exception as e:
                    print(f"    card error: {e}")
        except PWTimeout:
            print(f"  timeout: {url}")
        except Exception as e:
            print(f"  page error {url}: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 2. everythingknoxville.com
def crawl_everythingknoxville(state):
    source = "everythingknoxville.com"
    print(f"\n── {source} ──")
    base = "https://www.everythingknoxville.com"
    urls = [
        f"{base}/events/",
        f"{base}/events/concerts/",
        f"{base}/events/community/",
    ]
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    for url in urls:
        soup = soup_get(url)
        if not soup:
            continue
        cards = soup.select("article, .eventlist-event, .event-card, [class*='event']")
        print(f"  {url}: {len(cards)} cards")
        for card in cards[:60]:
            try:
                title_el = card.find(["h1", "h2", "h3", "h4"], class_=re.compile(r"title|heading|name", re.I))
                if not title_el:
                    title_el = card.find(["h2", "h3"])
                if not title_el:
                    continue
                title = title_el.get_text(strip=True)
                if not title or len(title) < 4:
                    continue

                link_el = card.find("a", href=True)
                link = link_el["href"] if link_el else ""
                if link and not link.startswith("http"):
                    link = base + link

                date_el = card.find(["time", "span", "div"], class_=re.compile(r"date|time", re.I))
                date_str = date_el.get_text(strip=True) if date_el else ""

                desc_el = card.find(["p", "div"], class_=re.compile(r"desc|excerpt|summary", re.I))
                desc = desc_el.get_text(strip=True) if desc_el else ""

                img = first_img(card, base)

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str, description=desc,
                    source=source, source_url=link, image=img,
                )
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 3. legacyparks.org/calendar
def crawl_legacyparks(page, state):
    source = "legacyparks.org"
    print(f"\n── {source} ──")
    url = "https://www.legacyparks.org/calendar/"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    try:
        page.goto(url, wait_until="networkidle", timeout=45000)
        page.wait_for_timeout(4000)
        cards = page.query_selector_all(
            ".tribe-events-calendar-list__event, .tribe-event, article, [class*='event']"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.query_selector("h2,h3,[class*=title]")
                title = title_el.inner_text().strip() if title_el else ""
                if not title or len(title) < 4:
                    continue

                link_el = card.query_selector("a")
                link = link_el.get_attribute("href") if link_el else ""

                date_el = card.query_selector("time,[class*=date],[class*=start]")
                date_str = date_el.inner_text().strip() if date_el else ""

                desc_el = card.query_selector("p,[class*=description],[class*=excerpt]")
                desc = desc_el.inner_text().strip() if desc_el else ""

                img_el = card.query_selector("img")
                img = img_el.get_attribute("src") or "" if img_el else ""

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str, description=desc,
                    venue="Legacy Parks", location="Knoxville, TN",
                    source=source, source_url=link, image=img,
                )
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    except PWTimeout:
        print(f"  timeout: {url}")
    except Exception as e:
        print(f"  page error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 4. 865running.com
def crawl_865running(state):
    source = "865running.com"
    print(f"\n── {source} ──")
    base = "https://www.865running.com"
    urls = [f"{base}/races/", f"{base}/events/"]
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    for url in urls:
        soup = soup_get(url)
        if not soup:
            continue
        cards = soup.select(
            ".race-item, .event-item, article, .entry, [class*='race'], [class*='event']"
        )
        print(f"  {url}: {len(cards)} items")
        for card in cards[:60]:
            try:
                title_el = card.find(["h1", "h2", "h3", "h4"])
                if not title_el:
                    continue
                title = title_el.get_text(strip=True)
                if not title or len(title) < 4:
                    continue

                link_el = card.find("a", href=True)
                link = link_el["href"] if link_el else ""
                if link and not link.startswith("http"):
                    link = base + link

                date_el = card.find(["time", "span", "div"], class_=re.compile(r"date|when", re.I))
                date_str = date_el.get_text(strip=True) if date_el else ""

                price_el = card.find(["span", "div", "p"], class_=re.compile(r"price|cost|fee|reg", re.I))
                price_text = price_el.get_text(strip=True) if price_el else ""

                img = first_img(card, base)

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    description=f"Running event in Knoxville, TN. {title}",
                    source=source, source_url=link, image=img,
                    price_text=price_text,
                )
                # Override category for running events
                evt["category"] = "Sports & Recreation"
                evt["indoorOutdoor"] = "Outdoor"
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Sports & Recreation"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    item error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 5. milb.com/knoxville (HOME games only)
def crawl_smokies_baseball(page, state):
    source = "milb.com/knoxville"
    print(f"\n── {source} (HOME games only) ──")
    url = "https://www.milb.com/knoxville/schedule"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    try:
        page.goto(url, wait_until="networkidle", timeout=45000)
        page.wait_for_timeout(5000)
        # Games with "vs" are home games; "@" means away
        game_els = page.query_selector_all(
            ".schedule-game, [class*='schedule-item'], [class*='game'], tr.schedule"
        )
        print(f"  found {len(game_els)} game elements")
        home_count = 0
        for el in game_els[:60]:
            try:
                text = el.inner_text()
                # Home games contain "vs" not "@"
                if " vs " not in text.lower() and "vs." not in text.lower():
                    continue
                home_count += 1

                # Extract date
                date_el = el.query_selector("time,[class*=date],[class*=Date]")
                date_str = date_el.inner_text().strip() if date_el else ""
                if not date_str:
                    # Try to extract from text
                    date_match = re.search(r"(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+\d{1,2}", text)
                    date_str = date_match.group(0) if date_match else ""

                # Extract opponent
                opp_match = re.search(r"vs\.?\s+(.+?)(?:\n|$|\|)", text, re.I)
                opponent = opp_match.group(1).strip() if opp_match else "Visiting Team"

                title = f"Tennessee Smokies vs {opponent}"

                # Extract time
                time_match = re.search(r"\d{1,2}:\d{2}\s*[ap]m", text, re.I)
                time_str = time_match.group(0) if time_match else "7:00 pm"

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    description=f"Tennessee Smokies Double-A baseball home game at Smokies Stadium. {title}.",
                    venue="Smokies Stadium", location="3540 Line Dr, Kodak, TN 37764",
                    source=source, source_url=url,
                    time_str=time_str, price_text="$10-$20",
                )
                evt["category"] = "Sports & Recreation"
                evt["image"] = CATEGORY_IMAGES["Sports & Recreation"]
                evt["neighborhood"] = "Downtown"  # closest major area
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    game error: {e}")
        print(f"  found {home_count} home games")
    except PWTimeout:
        print(f"  timeout: {url}")
    except Exception as e:
        print(f"  page error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 6. knoxvillecoliseum.com/events
def crawl_knoxville_coliseum(page, state):
    source = "knoxvillecoliseum.com"
    print(f"\n── {source} ──")
    url = "https://www.knoxvillecoliseum.com/events"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    try:
        page.goto(url, wait_until="networkidle", timeout=45000)
        page.wait_for_timeout(4000)
        cards = page.query_selector_all(
            ".event-card, .event-listing, article, [class*='event'], [class*='show']"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.query_selector("h2,h3,h4,[class*=title],[class*=name]")
                title = title_el.inner_text().strip() if title_el else ""
                if not title or len(title) < 4:
                    continue

                link_el = card.query_selector("a")
                link = link_el.get_attribute("href") if link_el else ""
                if link and not link.startswith("http"):
                    link = "https://www.knoxvillecoliseum.com" + link

                date_el = card.query_selector("time,[class*=date],[class*=Date]")
                date_str = date_el.inner_text().strip() if date_el else ""

                img_el = card.query_selector("img")
                img = img_el.get_attribute("src") or "" if img_el else ""

                price_el = card.query_selector("[class*=price],[class*=ticket],[class*=cost]")
                price_text = price_el.inner_text().strip() if price_el else ""

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    venue="Knoxville Civic Coliseum", location="500 Howard Baker Jr Ave, Knoxville, TN",
                    source=source, source_url=link, image=img, price_text=price_text,
                )
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    except PWTimeout:
        print(f"  timeout: {url}")
    except Exception as e:
        print(f"  page error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 7. themillandmine.com/events
def crawl_mill_and_mine(page, state):
    source = "themillandmine.com"
    print(f"\n── {source} ──")
    url = "https://www.themillandmine.com/events"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    try:
        page.goto(url, wait_until="networkidle", timeout=45000)
        page.wait_for_timeout(4000)
        cards = page.query_selector_all(
            ".event, .event-card, article, [class*='show'], [class*='event']"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.query_selector("h2,h3,h4,[class*=title]")
                title = title_el.inner_text().strip() if title_el else ""
                if not title or len(title) < 4:
                    continue

                link_el = card.query_selector("a")
                link = link_el.get_attribute("href") if link_el else ""
                if link and not link.startswith("http"):
                    link = "https://www.themillandmine.com" + link

                date_el = card.query_selector("time,[class*=date]")
                date_str = date_el.inner_text().strip() if date_el else ""

                img_el = card.query_selector("img")
                img = img_el.get_attribute("src") or "" if img_el else ""

                price_el = card.query_selector("[class*=price],[class*=ticket]")
                price_text = price_el.inner_text().strip() if price_el else ""

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    venue="The Mill & Mine", location="227 W Depot Ave, Knoxville, TN",
                    source=source, source_url=link, image=img, price_text=price_text,
                )
                evt["category"] = "Live Music"
                evt["neighborhood"] = "Downtown"
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Live Music"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    except PWTimeout:
        print(f"  timeout: {url}")
    except Exception as e:
        print(f"  page error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 8. barleysknoxville.com/events
def crawl_barleys(page, state):
    source = "barleysknoxville.com"
    print(f"\n── {source} ──")
    url = "https://www.barleysknoxville.com/events"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    try:
        page.goto(url, wait_until="networkidle", timeout=45000)
        page.wait_for_timeout(4000)
        cards = page.query_selector_all(
            ".event, article, [class*='event'], [class*='show'], li.event"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.query_selector("h2,h3,h4,[class*=title]")
                title = title_el.inner_text().strip() if title_el else ""
                if not title or len(title) < 4:
                    continue

                link_el = card.query_selector("a")
                link = link_el.get_attribute("href") if link_el else ""
                if link and not link.startswith("http"):
                    link = "https://www.barleysknoxville.com" + link

                date_el = card.query_selector("time,[class*=date]")
                date_str = date_el.inner_text().strip() if date_el else ""

                img_el = card.query_selector("img")
                img = img_el.get_attribute("src") or "" if img_el else ""

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    venue="Barley's Taproom & Pizzeria", location="200 E Jackson Ave, Knoxville, TN",
                    source=source, source_url=link, image=img,
                )
                evt["category"] = "Live Music"
                evt["neighborhood"] = "Old City"
                evt["ageRestrictions"] = "21+"
                evt["strollerFriendly"] = False
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Live Music"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    except PWTimeout:
        print(f"  timeout: {url}")
    except Exception as e:
        print(f"  page error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 9. knoxbijou.org/events
def crawl_bijou(state):
    source = "knoxbijou.org"
    print(f"\n── {source} ──")
    base = "https://www.knoxbijou.org"
    url = f"{base}/events"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    if not robots_allowed(url):
        state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
        print("  → 0 new events saved (blocked by robots.txt)")
        return 0

    soup = soup_get(url)
    if soup:
        cards = soup.select(
            "article, .event-card, .tribe-events-calendar-list__event, [class*='event'], .show"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.find(["h1", "h2", "h3", "h4"])
                if not title_el:
                    continue
                title = title_el.get_text(strip=True)
                if not title or len(title) < 4:
                    continue

                link_el = card.find("a", href=True)
                link = link_el["href"] if link_el else ""
                if link and not link.startswith("http"):
                    link = base + link

                date_el = card.find(["time", "span", "div"], class_=re.compile(r"date|time", re.I))
                date_str = date_el.get_text(strip=True) if date_el else ""

                price_el = card.find(class_=re.compile(r"price|ticket|cost", re.I))
                price_text = price_el.get_text(strip=True) if price_el else ""

                img = first_img(card, base)

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    venue="Bijou Theatre", location="803 S Gay St, Knoxville, TN",
                    source=source, source_url=link, image=img, price_text=price_text,
                )
                evt["category"] = "Live Music"
                evt["neighborhood"] = "Downtown"
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Live Music"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    else:
        print(f"  failed to fetch {url}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 10. tennesseetheatre.com/events
def crawl_tennessee_theatre(state):
    source = "tennesseetheatre.com"
    print(f"\n── {source} ──")
    base = "https://www.tennesseetheatre.com"
    url = f"{base}/events"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    if not robots_allowed(url):
        state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
        print("  → 0 new events saved (blocked by robots.txt)")
        return 0

    soup = soup_get(url)
    if soup:
        cards = soup.select(
            "article, .event-card, .eventlist-event, [class*='event'], .show-item"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.find(["h1", "h2", "h3", "h4"])
                if not title_el:
                    continue
                title = title_el.get_text(strip=True)
                if not title or len(title) < 4:
                    continue

                link_el = card.find("a", href=True)
                link = link_el["href"] if link_el else ""
                if link and not link.startswith("http"):
                    link = base + link

                date_el = card.find(["time", "span", "div"], class_=re.compile(r"date|time|when", re.I))
                date_str = date_el.get_text(strip=True) if date_el else ""

                price_el = card.find(class_=re.compile(r"price|ticket|cost", re.I))
                price_text = price_el.get_text(strip=True) if price_el else ""

                img = first_img(card, base)

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    venue="Tennessee Theatre", location="604 S Gay St, Knoxville, TN",
                    source=source, source_url=link, image=img, price_text=price_text,
                )
                evt["neighborhood"] = "Downtown"
                if not img:
                    evt["image"] = CATEGORY_IMAGES.get(evt["category"], DEFAULT_IMAGE)
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    else:
        print(f"  failed to fetch {url}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 11. ijams.org/programs-events
def crawl_ijams(state):
    source = "ijams.org"
    print(f"\n── {source} ──")
    base = "https://www.ijams.org"
    url = f"{base}/programs-events/"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    if not robots_allowed(url):
        state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
        print("  → 0 new events saved (blocked by robots.txt)")
        return 0

    soup = soup_get(url)
    if soup:
        cards = soup.select(
            "article, .tribe-events-calendar-list__event, .event-card, [class*='event'], .program-item"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.find(["h1", "h2", "h3", "h4"])
                if not title_el:
                    continue
                title = title_el.get_text(strip=True)
                if not title or len(title) < 4:
                    continue

                link_el = card.find("a", href=True)
                link = link_el["href"] if link_el else ""
                if link and not link.startswith("http"):
                    link = base + link

                date_el = card.find(["time", "span", "div"], class_=re.compile(r"date|time|when|start", re.I))
                date_str = date_el.get_text(strip=True) if date_el else ""

                desc_el = card.find(["p", "div"], class_=re.compile(r"desc|excerpt|summary", re.I))
                desc = desc_el.get_text(strip=True) if desc_el else ""

                price_el = card.find(class_=re.compile(r"price|ticket|cost|fee", re.I))
                price_text = price_el.get_text(strip=True) if price_el else ""

                img = first_img(card, base)

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str, description=desc,
                    venue="Ijams Nature Centre", location="2915 Island Home Ave, Knoxville, TN",
                    source=source, source_url=link, image=img, price_text=price_text,
                )
                evt["category"] = derive_category(title, desc) or "Outdoor & Nature"
                evt["neighborhood"] = "South Knoxville"
                evt["indoorOutdoor"] = "Outdoor"
                evt["strollerFriendly"] = True
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Outdoor & Nature"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    else:
        print(f"  failed to fetch {url}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 12. oneknoxsc.com/schedule
def crawl_oneknox(page, state):
    source = "oneknoxsc.com"
    print(f"\n── {source} ──")
    url = "https://oneknoxsc.com/schedule/"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    try:
        page.goto(url, wait_until="networkidle", timeout=45000)
        page.wait_for_timeout(4000)
        cards = page.query_selector_all(
            ".tribe-events-calendar-list__event, .tribe-event, article, [class*='event'], [class*='game'], tr"
        )
        print(f"  found {len(cards)} items")
        for card in cards[:60]:
            try:
                title_el = card.query_selector("h2,h3,h4,[class*=title],[class*=name]")
                title = title_el.inner_text().strip() if title_el else ""
                if not title or len(title) < 4:
                    continue

                link_el = card.query_selector("a")
                link = link_el.get_attribute("href") if link_el else url

                date_el = card.query_selector("time,[class*=date],[class*=start]")
                date_str = date_el.inner_text().strip() if date_el else ""

                time_el = card.query_selector("[class*=time],[class*=start-time]")
                time_str = time_el.inner_text().strip() if time_el else ""

                img_el = card.query_selector("img")
                img = img_el.get_attribute("src") or "" if img_el else ""

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    description=f"One Knox Soccer Club event. {title}.",
                    venue="One Knox SC", location="Knoxville, TN",
                    source=source, source_url=link or url, image=img, time_str=time_str,
                )
                evt["category"] = "Sports & Recreation"
                evt["indoorOutdoor"] = "Outdoor"
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Sports & Recreation"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    except PWTimeout:
        print(f"  timeout: {url}")
    except Exception as e:
        print(f"  page error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 13. utsports.com — Football home games
def crawl_utsports_football(state):
    source = "utsports.com/football"
    print(f"\n── {source} ──")
    url = "https://utsports.com/sports/football/schedule"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    soup = soup_get(url)
    if soup:
        rows = soup.select(
            ".sidearm-schedule-game, tr.schedule__game, [class*='schedule-game'], li[class*='game']"
        )
        print(f"  found {len(rows)} games")
        for row in rows[:30]:
            try:
                text = row.get_text(" ", strip=True)
                # Home games: don't contain "at " before opponent or marked as neutral
                if re.search(r'\bat\s+[A-Z]', text):
                    continue  # away game

                title_el = row.find(class_=re.compile(r"opponent|school|team", re.I))
                if not title_el:
                    title_el = row.find(["h3", "h4", "span", "td"], string=re.compile(r"vs|home", re.I))
                opponent_text = title_el.get_text(strip=True) if title_el else ""
                title = f"Tennessee Volunteers Football vs {opponent_text}" if opponent_text else ""
                if not title or len(title) < 10:
                    continue

                date_el = row.find(["time", "span", "td"], class_=re.compile(r"date|when", re.I))
                date_str = date_el.get_text(strip=True) if date_el else ""

                time_el = row.find(["span", "td"], class_=re.compile(r"time|kickoff", re.I))
                time_str = time_el.get_text(strip=True) if time_el else "12:00 pm"

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    description=f"Tennessee Volunteers home football game at Neyland Stadium. {title}.",
                    venue="Neyland Stadium", location="1600 Stadium Dr, Knoxville, TN 37916",
                    source=source, source_url=url, price_text="$30-$150", time_str=time_str,
                )
                evt["category"] = "Sports & Recreation"
                evt["neighborhood"] = "Fort Sanders"
                evt["indoorOutdoor"] = "Outdoor"
                evt["image"] = CATEGORY_IMAGES["Sports & Recreation"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    row error: {e}")
    else:
        print(f"  failed to fetch {url}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 14. scruffycity.com/scruffy-city-hall — grabs show title + flyer image
def crawl_scruffycity(page, state):
    source = "scruffycity.com"
    print(f"\n── {source} ──")
    url = "https://scruffycity.com/scruffy-city-hall/"
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    try:
        page.goto(url, wait_until="networkidle", timeout=45000)
        page.wait_for_timeout(4000)
        cards = page.query_selector_all(
            ".event, article, [class*='show'], [class*='event'], [class*='concert'], .wp-block-group"
        )
        print(f"  found {len(cards)} items")
        for card in cards[:60]:
            try:
                title_el = card.query_selector("h2,h3,h4,[class*=title]")
                title = title_el.inner_text().strip() if title_el else ""
                if not title or len(title) < 4:
                    continue

                link_el = card.query_selector("a")
                link = link_el.get_attribute("href") if link_el else url

                date_el = card.query_selector("time,[class*=date]")
                date_str = date_el.inner_text().strip() if date_el else ""

                # Grab flyer image specifically
                img_el = card.query_selector("img")
                img = img_el.get_attribute("src") or img_el.get_attribute("data-src") or "" if img_el else ""
                if img and not img.startswith("http"):
                    img = urllib.parse.urljoin("https://scruffycity.com", img)

                price_el = card.query_selector("[class*=price],[class*=ticket],[class*=cost]")
                price_text = price_el.inner_text().strip() if price_el else ""

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    venue="Scruffy City Hall", location="32 Market Square, Knoxville, TN 37902",
                    source=source, source_url=link or url, image=img, price_text=price_text,
                )
                evt["category"] = "Live Music"
                evt["neighborhood"] = "Market Square"
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Live Music"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    except PWTimeout:
        print(f"  timeout: {url}")
    except Exception as e:
        print(f"  page error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 15. ticketmaster.com — Thompson-Boling Arena
# Knoxville-area TN cities considered "local" — an event whose real venue city
# isn't in this set is rejected (prevents out-of-town events leaking in).
KNOXVILLE_AREA_CITIES = {
    "knoxville", "farragut", "alcoa", "maryville", "oak ridge", "powell",
    "kodak", "sevierville", "pigeon forge", "clinton", "lenoir city",
    "kingston", "halls", "hardin valley", "gatlinburg",
}

# Incorporated cities queried against the Ticketmaster Discovery API (one query
# each, proven city+stateCode pattern). Knoxville first; the rest are the
# outlying Knox-area towns so their ticketed events are pulled in too. Every
# city here must also appear in KNOXVILLE_AREA_CITIES (the venue-city gate).
TICKETMASTER_CITIES = [
    "Knoxville", "Maryville", "Alcoa", "Oak Ridge", "Sevierville",
    "Pigeon Forge", "Gatlinburg", "Lenoir City", "Clinton", "Kodak", "Kingston",
]

# Venue-city → areas-filter neighborhood value. Keeps crawled outlying-town
# events filterable (Pigeon Forge groups under "Sevierville", Alcoa under
# "Maryville", matching the index.html <select id="f-nbhd"> option values).
AREA_FOR_CITY = {
    "pigeon forge": "Sevierville", "sevierville": "Sevierville",
    "gatlinburg": "Gatlinburg", "maryville": "Maryville", "alcoa": "Maryville",
    "oak ridge": "Oak Ridge", "lenoir city": "Lenoir City",
    "clinton": "Clinton", "kodak": "Kodak", "kingston": "Kingston",
}

# WordPress sites running "The Events Calendar" plugin, which exposes a clean,
# public, structured REST feed at /wp-json/tribe/events/v1/events. One generic
# crawler (crawl_tribe_site) reads them all; add a town by appending a tuple:
#   (source_label, base_url, default_area)
# default_area is the areas-filter value used when a venue has no city. Each
# entry below was confirmed live to serve that REST route and to allow it in
# robots.txt. Reconfirm before adding a new one.
TRIBE_SOURCES = [
    ("pigeonforgechamber.com", "https://pigeonforgechamber.com", "Sevierville"),
]

# Sites whose event DETAIL pages embed schema.org Event data as JSON-LD in the
# server HTML (common on Simpleview-built CVB sites). crawl_jsonld_site() reads
# the listing page, follows each event-detail link, and parses the Event
# JSON-LD — standards-based, so one crawler covers them all. Add a town with a
# tuple: (source_label, listing_url, detail_link_regex, default_area). Each was
# confirmed live to serve server-rendered Event JSON-LD and to allow crawling
# in robots.txt. Reconfirm before adding a new one.
JSONLD_SOURCES = [
    ("gatlinburg.com", "https://www.gatlinburg.com/events/all-events/",
     r'/event/[^"\s]+?/\d+/?', "Gatlinburg"),
]


def crawl_ticketmaster_thompson_boling(state):
    source = "ticketmaster.com/knoxville"
    print(f"\n── {source} ──")
    # Ticketmaster Discovery API — query by city/state, NOT a hardcoded venueId.
    # A venueId can collide across markets; city+stateCode keeps results local.
    # One query per city in TICKETMASTER_CITIES (Knoxville + the outlying towns),
    # so regional ticketed events are covered, not just Knoxville's.
    # Lookahead window: now → now+LOOKAHEAD_DAYS (≥60) so further-out shows come
    # in, not just the next few weeks. size=100 per city.
    _now = datetime.datetime.utcnow()
    _start = _now.strftime("%Y-%m-%dT%H:%M:%SZ")
    _end = (_now + datetime.timedelta(days=LOOKAHEAD_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    api_key = os.environ.get("TICKETMASTER_API_KEY", "")
    if not api_key:
        print("  TICKETMASTER_API_KEY not set — skipping")
        return 0

    # Query each Knoxville-area city with the proven city+stateCode pattern so
    # events in the outlying towns (Maryville, Oak Ridge, Lenoir City,
    # Sevierville, Pigeon Forge, Gatlinburg) come in alongside Knoxville's.
    # Results are pooled; seen_hashes + save_event() dedup any overlap, and the
    # KNOXVILLE_AREA_CITIES venue-city gate below still rejects anything that
    # isn't genuinely local.
    events = []
    for _city in TICKETMASTER_CITIES:
        url = (
            "https://app.ticketmaster.com/discovery/v2/events.json"
            f"?apikey={api_key}"
            f"&city={urllib.parse.quote(_city)}"
            "&stateCode=TN"
            "&countryCode=US"
            "&size=100"
            "&sort=date,asc"
            f"&startDateTime={_start}"
            f"&endDateTime={_end}"
        )
        try:
            resp = requests.get(url, timeout=20)
            resp.raise_for_status()
            _evs = resp.json().get("_embedded", {}).get("events", [])
            print(f"  {_city}: found {len(_evs)} events")
            events.extend(_evs)
        except Exception as e:
            print(f"  API error ({_city}): {e}")

    try:
        for ev in events:
            try:
                title = ev.get("name", "")
                if not title:
                    continue

                # Verify the event's REAL venue is in a Knoxville-area TN city
                # before trusting/saving it. Skip anything that isn't local.
                venues = ev.get("_embedded", {}).get("venues", [])
                if not venues:
                    print(f"    skip (no venue data): {title[:45]}")
                    continue
                v = venues[0]
                v_city = (v.get("city", {}) or {}).get("name", "").strip()
                v_state = (v.get("state", {}) or {}).get("stateCode", "").strip()
                if v_city.lower() not in KNOXVILLE_AREA_CITIES or v_state.upper() != "TN":
                    print(f"    skip (not Knoxville: {v_city}, {v_state}): {title[:45]}")
                    continue

                # Use the REAL venue name / address / coordinates from the API.
                venue_name = v.get("name", "") or "Knoxville Venue"
                addr = (v.get("address", {}) or {}).get("line1", "")
                postal = v.get("postalCode", "")
                location = ", ".join(p for p in [addr, f"{v_city}, {v_state} {postal}".strip()] if p)
                loc = v.get("location", {}) or {}
                lat = loc.get("latitude")
                lng = loc.get("longitude")

                dates = ev.get("dates", {}).get("start", {})
                date_str = dates.get("localDate", "")
                time_str = dates.get("localTime", "")

                # Price range
                price_ranges = ev.get("priceRanges", [])
                price_text = ""
                if price_ranges:
                    mn = price_ranges[0].get("min", "")
                    mx = price_ranges[0].get("max", "")
                    price_text = f"${mn}-${mx}" if mn and mx else f"${mn or mx}"

                # Image — prefer 16:9 ratio
                images = ev.get("images", [])
                img = ""
                for im in images:
                    if im.get("ratio") == "16_9" and im.get("width", 0) >= 640:
                        img = im.get("url", "")
                        break
                if not img and images:
                    img = images[0].get("url", "")

                url_detail = ev.get("url", "https://www.ticketmaster.com")

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    venue=venue_name, location=location or f"{v_city}, {v_state}",
                    source=source, source_url=url_detail, image=img,
                    price_text=price_text, time_str=time_str,
                )
                if lat and lng:
                    try:
                        evt["lat"] = float(lat)
                        evt["lng"] = float(lng)
                    except (TypeError, ValueError):
                        pass
                if not img:
                    evt["image"] = CATEGORY_IMAGES.get(evt["category"], DEFAULT_IMAGE)
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    event error: {e}")
    except Exception as e:
        print(f"  API error: {e}")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 16. thepilotlight.com — The Pilot Light (Old City DIY music venue)
def crawl_pilot_light(state):
    source = "thepilotlight.com"
    print(f"\n── {source} ──")
    # The site has moved paths over the years; try a few likely calendar URLs
    # and use the first that returns markup. Each is robots-gated.
    base = "https://thepilotlight.com"
    candidates = [f"{base}/calendar", f"{base}/shows", f"{base}/events", base + "/"]
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    soup = None
    used_url = base
    for url in candidates:
        if not robots_allowed(url):
            continue
        soup = soup_get(url)
        if soup:
            used_url = url
            break

    if soup:
        cards = soup.select(
            "article, .event, .event-card, .eventlist-event, "
            ".tribe-events-calendar-list__event, [class*='event'], [class*='show']"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.find(["h1", "h2", "h3", "h4"])
                if not title_el:
                    continue
                title = title_el.get_text(strip=True)
                if not title or len(title) < 4:
                    continue

                link_el = card.find("a", href=True)
                link = link_el["href"] if link_el else ""
                if link and not link.startswith("http"):
                    link = urllib.parse.urljoin(base, link)

                date_el = card.find(["time", "span", "div"], class_=re.compile(r"date|time|when", re.I))
                date_str = date_el.get_text(strip=True) if date_el else ""

                price_el = card.find(class_=re.compile(r"price|ticket|cost", re.I))
                price_text = price_el.get_text(strip=True) if price_el else ""

                img = first_img(card, base)

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str,
                    venue="The Pilot Light", location="106 E Jackson Ave, Knoxville, TN 37915",
                    source=source, source_url=link or used_url, image=img, price_text=price_text,
                )
                evt["category"] = "Live Music"
                evt["neighborhood"] = "Old City"
                evt["ageRestrictions"] = "18+"
                evt["strollerFriendly"] = False
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Live Music"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    else:
        print(f"  failed to fetch any {source} calendar URL")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# 17. knoxart.org — Knoxville Museum of Art events
def crawl_kma(state):
    source = "knoxart.org"
    print(f"\n── {source} ──")
    base = "https://knoxart.org"
    candidates = [f"{base}/events/", f"{base}/calendar/", f"{base}/events"]
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    soup = None
    used_url = base
    for url in candidates:
        if not robots_allowed(url):
            continue
        soup = soup_get(url)
        if soup:
            used_url = url
            break

    if soup:
        cards = soup.select(
            "article, .event, .event-card, .eventlist-event, "
            ".tribe-events-calendar-list__event, [class*='event'], [class*='program']"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:60]:
            try:
                title_el = card.find(["h1", "h2", "h3", "h4"])
                if not title_el:
                    continue
                title = title_el.get_text(strip=True)
                if not title or len(title) < 4:
                    continue

                link_el = card.find("a", href=True)
                link = link_el["href"] if link_el else ""
                if link and not link.startswith("http"):
                    link = urllib.parse.urljoin(base, link)

                date_el = card.find(["time", "span", "div"], class_=re.compile(r"date|time|when|start", re.I))
                date_str = date_el.get_text(strip=True) if date_el else ""

                desc_el = card.find(["p", "div"], class_=re.compile(r"desc|excerpt|summary", re.I))
                desc = desc_el.get_text(strip=True) if desc_el else ""

                price_el = card.find(class_=re.compile(r"price|ticket|cost|fee", re.I))
                price_text = price_el.get_text(strip=True) if price_el else ""

                img = first_img(card, base)

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str, description=desc,
                    venue="Knoxville Museum of Art",
                    location="1050 World's Fair Park Dr, Knoxville, TN 37916",
                    source=source, source_url=link or used_url, image=img, price_text=price_text,
                )
                evt["category"] = "Arts & Museums"
                evt["neighborhood"] = "Downtown"
                evt["indoorOutdoor"] = "Indoor"
                if not img:
                    evt["image"] = CATEGORY_IMAGES["Arts & Museums"]
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    card error: {e}")
    else:
        print(f"  failed to fetch any {source} events URL")

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# ── Venue photo library (Package 7) ─────────────────────────────────────────────
#
# data/venues.json maps a venue name → {photo, photo_source, instagram,
# website, is_logo}. It is SEEDED from data/listings.json (no network): each
# distinct non-empty venueName gets the best real photo among its listings
# (logo-only hosts like mlbstatic/ticketm.net are flagged is_logo). On later CI
# runs, fill_venue_photos() fills any still-missing photo from the venue
# website's og:image (best-effort, robots-aware, never crashes). The site and
# social/render.py read it as the fallback image.


def _photo_host(url):
    """Effective host of an image URL, unwrapping the wsrv.nl proxy so the
    original host (which is what tells us 'logo vs photo') is visible."""
    try:
        p = urllib.parse.urlparse(url or "")
        if "wsrv.nl" in (p.netloc or ""):
            inner = urllib.parse.parse_qs(p.query).get("url", [""])[0]
            if inner:
                return urllib.parse.urlparse(inner).netloc or inner
        return p.netloc or (url or "")
    except Exception:
        return ""


def _is_logo_url(url):
    """True if the image lives on a known logo / tour-art host."""
    low = (url or "").lower()
    return any(h in low for h in LOGO_IMAGE_HOSTS)


def _choose_venue_photo(candidate_urls):
    """Pick the best image for a venue from its listing images.
    Prefer the first non-logo image; if every candidate is a logo host, fall
    back to the first logo image and flag it. Returns (url, is_logo)."""
    non_logo = [u for u in candidate_urls if u and not _is_logo_url(u)]
    if non_logo:
        return non_logo[0], False
    logos = [u for u in candidate_urls if u]
    if logos:
        return logos[0], True
    return "", False


def seed_venues_from_listings(listings):
    """Build the venue library from listings only (no network). Returns a dict
    venue name → {photo, photo_source, instagram, website, is_logo}."""
    acc = {}
    for l in listings:
        name = str(l.get("venueName") or "").strip()
        if not name:
            continue
        v = acc.setdefault(name, {"imgs": [], "instagram": "", "website": ""})
        img = str(l.get("image") or "").strip()
        if img:
            v["imgs"].append(img)
        if not v["instagram"] and l.get("instagram"):
            v["instagram"] = str(l.get("instagram")).strip()
        if not v["website"] and l.get("website"):
            v["website"] = str(l.get("website")).strip()

    venues = {}
    for name, v in acc.items():
        photo, is_logo = _choose_venue_photo(v["imgs"])
        if photo:
            host = _photo_host(photo)
            photo_source = f"{host} (logo)" if is_logo else f"listing ({host})" if host else "listing"
        else:
            photo_source = ""
        venues[name] = {
            "photo": photo,
            "photo_source": photo_source,
            "instagram": v["instagram"],
            "website": v["website"],
            "is_logo": is_logo,
        }
    return venues


def load_venues_file(path=None):
    """Load data/venues.json (venue overrides persist across runs). Defensive:
    a missing/invalid file yields an empty dict."""
    path = path or VENUES_FILE
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}
    except Exception as e:
        print(f"  venues.json unreadable ({e}) — starting fresh")
        return {}


def write_venues_file(venues, path=None):
    path = path or VENUES_FILE
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(venues, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write("\n")
    with_photo = sum(1 for v in venues.values() if v.get("photo") and not v.get("is_logo"))
    print(f"Wrote {len(venues)} venues to {path} ({with_photo} with a real photo)")


def build_venue_library(listings, existing=None):
    """Merge a fresh seed from listings onto any existing venues.json, keeping
    existing non-empty fields (so hand/og:image-filled photos survive). New
    venues are added; nothing is removed. No network — safe to run anywhere."""
    existing = existing or {}
    seed = seed_venues_from_listings(listings)
    out = {}
    for name, s in seed.items():
        cur = existing.get(name) or {}
        merged = {
            "photo": cur.get("photo") or s.get("photo", ""),
            "photo_source": cur.get("photo_source") or s.get("photo_source", ""),
            "instagram": cur.get("instagram") or s.get("instagram", ""),
            "website": cur.get("website") or s.get("website", ""),
            # is_logo tracks whichever photo we ended up keeping.
            "is_logo": bool(cur.get("photo")) and bool(cur.get("is_logo"))
            if cur.get("photo")
            else s.get("is_logo", False),
        }
        out[name] = merged
    # Preserve any existing venues that no longer appear in listings.
    for name, cur in existing.items():
        if name not in out:
            out[name] = {
                "photo": cur.get("photo", ""),
                "photo_source": cur.get("photo_source", ""),
                "instagram": cur.get("instagram", ""),
                "website": cur.get("website", ""),
                "is_logo": bool(cur.get("is_logo", False)),
            }
    return out


def _fetch_og_image(url):
    """Return the og:image (or twitter:image) URL from a page, or '' — never
    raises. robots-gated by the caller."""
    try:
        resp = requests.get(url, headers=HEADERS, timeout=20)
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "lxml")
        for sel in [
            ("meta", {"property": "og:image"}),
            ("meta", {"name": "og:image"}),
            ("meta", {"property": "og:image:url"}),
            ("meta", {"name": "twitter:image"}),
            ("meta", {"property": "twitter:image"}),
        ]:
            tag = soup.find(*sel[:1], attrs=sel[1])
            if tag and tag.get("content"):
                src = tag["content"].strip()
                if src and not src.startswith("http"):
                    src = urllib.parse.urljoin(url, src)
                if src.startswith("http"):
                    return src
        return ""
    except Exception as e:
        print(f"    og:image fetch error {url}: {e}")
        return ""


def fill_venue_photos(venues, max_fetch=60):
    """For venues with no photo but a known website, fetch the site's og:image
    and store it (wrapped through the image proxy). Best-effort, robots-aware,
    capped per run, fully defensive. Mutates `venues`; returns count filled."""
    filled = 0
    attempts = 0
    for name, v in venues.items():
        if v.get("photo"):
            continue
        site = (v.get("website") or "").strip()
        if not site or not site.startswith("http"):
            continue
        if attempts >= max_fetch:
            break
        attempts += 1
        if not robots_allowed(site):
            continue
        og = _fetch_og_image(site)
        if not og or _is_logo_url(og):
            continue
        v["photo"] = wrap_image(og)
        v["photo_source"] = f"og:image ({_photo_host(og)})"
        v["is_logo"] = False
        filled += 1
        print(f"    filled venue photo: {name}")
    print(f"  og:image fill: {filled} venue photo(s) added "
          f"({attempts} site(s) checked)")
    return filled


# ── Weekly quality report (Package 7) ───────────────────────────────────────────

def _parse_iso_date(s):
    """Parse a 'YYYY-MM-DD' (or ISO datetime) string to a date, else None."""
    s = str(s or "").strip()
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})", s)
    if not m:
        return None
    try:
        return datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


_MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9, "oct": 10,
    "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}


def normalize_event_date(date_str):
    """Normalize a one-time event's date to an ISO ('YYYY-MM-DD', 'YYYY-MM-DD')
    (start, end) tuple so schema.org/Event.startDate is always valid ISO 8601.

    Accepts an ISO date/datetime (passed through), and human forms the scrapers
    sometimes surface, e.g. 'July12, 2026', 'Jul 12, 2026', 'Aug4-9, 2026',
    'Dec15-20, 2026'. A day range returns the first day as start and the last
    as end. Returns ('', '') when nothing parseable (caller then treats the
    event as dateless rather than emitting a malformed date)."""
    s = str(date_str or "").strip()
    if not s:
        return "", ""
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        return "%s-%s-%s" % (m.group(1), m.group(2), m.group(3)), ""
    m = re.match(
        r"^([A-Za-z]{3,9})\.?\s*(\d{1,2})(?:\s*[-\u2013]\s*(\d{1,2}))?,?\s*(\d{4})$",
        s,
    )
    if not m:
        return "", ""
    mon = _MONTHS.get(m.group(1).lower())
    if not mon:
        return "", ""
    year, day1 = int(m.group(4)), int(m.group(2))
    try:
        start = datetime.date(year, mon, day1)
    except ValueError:
        return "", ""
    end = ""
    if m.group(3):
        try:
            end = datetime.date(year, mon, int(m.group(3))).strftime("%Y-%m-%d")
        except ValueError:
            end = ""
    return start.strftime("%Y-%m-%d"), end


def write_quality_report(per_source=None, removed_junk=0, removed_dups=0,
                         listings=None, path=None, crawled=True):
    """Write data/reports/quality-YYYY-MM-DD.md summarizing this run's health:
      • events added per source (and which sources returned 0)
      • junk + duplicates removed
      • upcoming one-time counts for 0–7 / 8–30 / 31–60 days
      • listings missing a photo or with descriptions under 40 chars
    `per_source` is {source: added}. When `crawled` is False it's a catalog
    snapshot (no crawl ran). Returns the report path."""
    listings = listings if listings is not None else _listings
    per_source = per_source or {}
    path = path or os.path.join(REPORTS_DIR, f"quality-{_today_iso()}.md")
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)

    today = datetime.date.today()
    b0_7 = b8_30 = b31_60 = 0
    beyond_60 = 0
    for l in listings:
        if l.get("eventType") != "one-time":
            continue
        d = _parse_iso_date(l.get("eventDate"))
        if not d:
            continue
        delta = (d - today).days
        if delta < 0:
            continue
        if delta <= 7:
            b0_7 += 1
        elif delta <= 30:
            b8_30 += 1
        elif delta <= 60:
            b31_60 += 1
        else:
            beyond_60 += 1

    missing_photo = [l for l in listings if not str(l.get("image") or "").strip()]
    short_desc = [l for l in listings
                  if len(str(l.get("description") or "").strip()) < 40]

    total_added = sum(per_source.values())
    zero_sources = sorted(s for s, n in per_source.items() if n == 0)
    nonzero = sorted(per_source.items(), key=lambda kv: (-kv[1], kv[0]))

    lines = []
    lines.append(f"# Knox Pulse — weekly quality report ({_today_iso()})")
    lines.append("")
    if not crawled:
        lines.append("_Catalog snapshot — no crawl ran this report; "
                     "per-source counts reflect the next CI crawl._")
        lines.append("")
    lines.append(f"- Catalog size: **{len(listings)}** listings")
    lines.append(f"- New events added this run: **{total_added}**")
    lines.append(f"- Junk rows removed: **{removed_junk}**")
    lines.append(f"- Duplicates removed / categories renamed: **{removed_dups}**")
    lines.append("")

    lines.append("## Events added per source this run")
    lines.append("")
    if nonzero:
        lines.append("| Source | Added |")
        lines.append("| --- | ---: |")
        for s, n in nonzero:
            lines.append(f"| {s} | {n} |")
    else:
        lines.append("_No crawl this run (catalog snapshot)._")
    lines.append("")

    lines.append("## Sources that returned 0")
    lines.append("")
    if zero_sources:
        for s in zero_sources:
            lines.append(f"- {s}")
    else:
        lines.append("_None — every source returned at least one event "
                     "(or no crawl ran)._")
    lines.append("")

    lines.append("## Upcoming one-time events by window")
    lines.append("")
    lines.append("| Window | Count |")
    lines.append("| --- | ---: |")
    lines.append(f"| 0–7 days | {b0_7} |")
    lines.append(f"| 8–30 days | {b8_30} |")
    lines.append(f"| 31–60 days | {b31_60} |")
    lines.append(f"| 61+ days | {beyond_60} |")
    lines.append("")
    lines.append("_(one-time events with a parseable YYYY-MM-DD eventDate; "
                 "recurring/venue listings are excluded)_")
    lines.append("")

    lines.append("## Data gaps")
    lines.append("")
    lines.append(f"- Listings missing a photo: **{len(missing_photo)}**")
    lines.append(f"- Listings with a description under 40 characters: "
                 f"**{len(short_desc)}**")
    lines.append("")
    if missing_photo:
        lines.append("<details><summary>Missing photo "
                     f"({len(missing_photo)})</summary>")
        lines.append("")
        for l in missing_photo[:100]:
            lines.append(f"- {l.get('title','(untitled)')} "
                         f"— {l.get('venueName') or l.get('location') or ''}")
        lines.append("")
        lines.append("</details>")
        lines.append("")

    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
        f.write("\n")
    print(f"Wrote quality report → {path} "
          f"(0–7={b0_7}, 8–30={b8_30}, 31–60={b31_60})")
    return path


# ── Sitemap generation (Package 3) ─────────────────────────────────────────────
#
# The crawler owns sitemap.xml now (the hand-made one was removed). write_sitemap
# is called from main() after the catalog is merged/pruned/written, so the
# sitemap lists only CURRENT listings (expired one-time events are gone).
#
# CRITICAL: the slug helpers below must stay BYTE-IDENTICAL to the real site
# code, or a sitemap URL won't resolve:
#   - slug_for      ↔ functions/_shared/slug.js  slugFor()  (FNV-1a 32-bit)
#   - slugify_name  ↔ functions/_shared/page.js  slugifyName()
# Parity is proven against Node (importing the real modules) in the test harness.

# Public site host — www, matching _redirects (apex→www) and robots.txt.
SITE_URL = "https://www.theknoxpulse.com"

SITEMAP_FILE = os.environ.get(
    "SITEMAP_FILE",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sitemap.xml"),
)

# Fixed collection routes (Package 2) — keep in sync with page.js COLLECTIONS.
COLLECTION_ROUTES = [
    "/this-weekend", "/today", "/tonight", "/free",
    "/live-music", "/date-night", "/with-kids",
]
NEIGHBORHOOD_MIN_LISTINGS = 3  # functions/neighborhoods/[slug].js
VENUE_MIN_LISTINGS = 2         # functions/venues/[slug].js


def _utf16_units(s):
    """UTF-16 code units of a string, matching JS String.prototype.charCodeAt
    (which iterates UTF-16 code units, not Unicode code points)."""
    data = str(s).encode("utf-16-le")
    return struct.unpack("<%dH" % (len(data) // 2), data) if data else ()


def fnv1a_hex(s):
    """FNV-1a 32-bit hash → 8 lowercase hex chars. Byte-identical to
    functions/_shared/slug.js fnv1aHex: Math.imul(h, 0x01000193) then (h >>> 0),
    reproduced here by masking to 32 bits (& 0xffffffff) after each multiply."""
    h = 0x811c9dc5
    for c in _utf16_units(s):
        h ^= c
        h = (h * 0x01000193) & 0xffffffff
    return format(h, "08x")


def _kebab(s):
    """lowercase, non-alphanumerics collapsed to a single '-', ends trimmed.
    Matches slug.js kebab() and page.js slugifyName()."""
    s = ("" if s is None else str(s)).lower()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    s = re.sub(r"^-+|-+$", "", s)
    return s


def slug_for(listing):
    """Deterministic event slug, byte-identical to slug.js slugFor():
    kebab(title)[:60] (trailing '-' trimmed) + '-' + fnv1a_hex(id)[:6]."""
    _id = listing.get("id")
    _id = "" if _id is None else str(_id)
    base = _kebab(listing.get("title"))[:60]
    base = re.sub(r"-+$", "", base)
    if not base:
        base = "event"
    return "%s-%s" % (base, fnv1a_hex(_id)[:6])


def slugify_name(s):
    """Neighborhood / venue name → URL slug. Byte-identical to page.js
    slugifyName()."""
    return _kebab(s)


def _xml_escape(s):
    return (str(s)
            .replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;").replace("'", "&apos;"))


def build_sitemap_urls(listings):
    """Ordered list of (path, changefreq, priority) for the sitemap:
    home, every CURRENT event page, the 6 fixed collection routes, every
    neighborhood with ≥3 listings and every venue with ≥2 listings. Thresholds
    and grouping mirror the collection route files so every URL resolves to 200.
    Paths are deduped (stable order) in case two names slugify the same."""
    urls = [("/", "daily", "1.0")]
    seen = {"/"}

    def add(path, changefreq, priority):
        if path and path not in seen:
            seen.add(path)
            urls.append((path, changefreq, priority))

    for l in listings:
        add("/events/%s" % slug_for(l), "weekly", "0.7")

    for path in COLLECTION_ROUTES:
        add(path, "daily", "0.8")

    # Neighborhoods with ≥3 listings (route groups ALL listings by slug).
    nb_counts = {}
    for l in listings:
        n = str(l.get("neighborhood") or "").strip()
        if not n:
            continue
        s = slugify_name(n)
        if s:
            nb_counts[s] = nb_counts.get(s, 0) + 1
    for s in sorted(k for k, c in nb_counts.items() if c >= NEIGHBORHOOD_MIN_LISTINGS):
        add("/neighborhoods/%s" % s, "daily", "0.6")

    # Venues with ≥2 listings.
    v_counts = {}
    for l in listings:
        v = str(l.get("venueName") or "").strip()
        if not v:
            continue
        s = slugify_name(v)
        if s:
            v_counts[s] = v_counts.get(s, 0) + 1
    for s in sorted(k for k, c in v_counts.items() if c >= VENUE_MIN_LISTINGS):
        add("/venues/%s" % s, "daily", "0.6")

    return urls


def write_sitemap(listings=None, path=None):
    """Write sitemap.xml for the current catalog. Expired one-time events must
    already be pruned from `listings` (main() calls this after
    prune_expired_events). Returns the number of URLs written."""
    if listings is None:
        listings = _listings
    path = path or SITEMAP_FILE
    today = _today_iso()
    urls = build_sitemap_urls(listings)
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ]
    for loc_path, changefreq, priority in urls:
        lines.append("  <url>")
        lines.append("    <loc>%s</loc>" % _xml_escape(SITE_URL + loc_path))
        lines.append("    <lastmod>%s</lastmod>" % today)
        lines.append("    <changefreq>%s</changefreq>" % changefreq)
        lines.append("    <priority>%s</priority>" % priority)
        lines.append("  </url>")
    lines.append("</urlset>")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
        f.write("\n")
    print("Wrote sitemap.xml: %d URLs → %s" % (len(urls), path))
    return len(urls)


# ── Generic "The Events Calendar" (WordPress/Tribe) REST crawler ────────────────

def crawl_tribe_site(source, base_url, default_area, state):
    """Crawl any WordPress site running "The Events Calendar" via its public
    REST feed (/wp-json/tribe/events/v1/events). Returns clean structured JSON,
    so no HTML scraping. Robots-gated; one source failing never affects others
    (main() wraps it in _run()). Returns the number of new events saved."""
    print(f"\n── {source} (The Events Calendar) ──")
    api = base_url.rstrip("/") + "/wp-json/tribe/events/v1/events"
    if not robots_allowed(api):
        return 0

    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])
    _now = datetime.datetime.utcnow()
    start_date = _now.strftime("%Y-%m-%d")
    end_date = (_now + datetime.timedelta(days=LOOKAHEAD_DAYS)).strftime("%Y-%m-%d")

    page = 1
    while page <= 6:  # safety cap: 6 × 50 = 300 events max per site per run
        url = (f"{api}?per_page=50&page={page}"
               f"&start_date={start_date}&end_date={end_date}")
        try:
            resp = requests.get(url, headers=HEADERS, timeout=25)
            # Tribe returns 400 once `page` exceeds the available pages.
            if resp.status_code == 400:
                break
            resp.raise_for_status()
            events = resp.json().get("events", []) or []
        except Exception as e:
            print(f"  API error (page {page}): {e}")
            break
        if not events:
            break
        print(f"  page {page}: {len(events)} events")
        for ev in events:
            try:
                title = (ev.get("title") or "").strip()
                if not title:
                    continue
                raw_start = ev.get("start_date") or ""   # "YYYY-MM-DD HH:MM:SS"
                date_str = raw_start[:10]
                time_str = raw_start[11:16]
                desc = ev.get("description") or ev.get("excerpt") or ""
                desc = re.sub(r"<[^>]+>", " ", desc)
                desc = re.sub(r"\s+", " ", desc).strip()
                venue = ev.get("venue") or {}
                venue_name = venue.get("venue") or ""
                city = (venue.get("city") or "").strip()
                stateprov = (venue.get("stateprovince") or venue.get("state") or "TN").strip()
                addr = (venue.get("address") or "").strip()
                city_line = f"{city}, {stateprov}".strip().strip(",").strip() if city else ""
                location = ", ".join(p for p in [addr, city_line] if p) or f"{default_area}, TN"
                cost = ev.get("cost") or ""
                image = ev.get("image")
                img = (image.get("url") if isinstance(image, dict) else image) or ""
                url_detail = ev.get("url") or base_url

                chash = content_hash(title + date_str)
                if chash in seen_hashes:
                    continue
                seen_hashes.append(chash)

                evt = build_event(
                    title=title, date_str=date_str, description=desc,
                    location=location, venue=venue_name, source=source,
                    source_url=url_detail, image=img, price_text=cost,
                    time_str=time_str,
                )
                # Force the areas-filter neighborhood by venue city so the event
                # is filterable (build_event's derive_neighborhood would default
                # an unrecognized location to "Downtown").
                evt["neighborhood"] = AREA_FOR_CITY.get(city.lower(), default_area)
                lat, lng = venue.get("geo_lat"), venue.get("geo_lng")
                try:
                    if lat and lng:
                        evt["lat"], evt["lng"] = float(lat), float(lng)
                except (TypeError, ValueError):
                    pass
                if save_event(evt):
                    saved += 1
            except Exception as e:
                print(f"    event error: {e}")

        if len(events) < 50:
            break
        page += 1

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# ── Generic schema.org JSON-LD Event crawler ────────────────────────────────────

def _jsonld_events(html):
    """Yield every schema.org Event object found in a page's JSON-LD blocks
    (handles top-level objects, arrays, and @graph)."""
    for m in re.finditer(
        r'<script[^>]*type="application/ld\+json"[^>]*>(.*?)</script>',
        html, re.S | re.I,
    ):
        try:
            data = json.loads(m.group(1).strip())
        except Exception:
            continue
        stack = data if isinstance(data, list) else [data]
        while stack:
            node = stack.pop()
            if not isinstance(node, dict):
                continue
            if isinstance(node.get("@graph"), list):
                stack.extend(node["@graph"])
            t = node.get("@type")
            types = t if isinstance(t, list) else [t]
            if any(isinstance(x, str) and "Event" in x for x in types):
                yield node


def _jsonld_field(ev, key):
    """Safe string getter for a possibly-nested JSON-LD field."""
    v = ev.get(key)
    return v if isinstance(v, str) else ""


def crawl_jsonld_site(source, listing_url, link_re, default_area, state):
    """Crawl a site that publishes server-rendered schema.org Event JSON-LD on
    its event detail pages. Reads the listing, follows each detail link, parses
    the Event JSON-LD. Robots-gated; _run()-wrapped by main(). Returns count."""
    print(f"\n── {source} (schema.org JSON-LD) ──")
    if not robots_allowed(listing_url):
        return 0

    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])
    today = datetime.date.today().isoformat()

    try:
        resp = requests.get(listing_url, headers=HEADERS, timeout=25)
        resp.raise_for_status()
        listing_html = resp.text
    except Exception as e:
        print(f"  listing fetch error: {e}")
        return 0

    # Collect unique event-detail URLs from the listing.
    detail_urls = []
    seen_urls = set()
    for m in re.finditer(r'href="([^"]*?' + link_re + r')"', listing_html):
        href = urllib.parse.urljoin(listing_url, m.group(1))
        if href not in seen_urls:
            seen_urls.add(href)
            detail_urls.append(href)
    print(f"  found {len(detail_urls)} event links")

    for url in detail_urls[:50]:  # safety cap
        if not robots_allowed(url):
            continue
        try:
            r = requests.get(url, headers=HEADERS, timeout=25)
            r.raise_for_status()
        except Exception as e:
            print(f"    detail error {url[:60]}: {e}")
            continue

        ev = next(iter(_jsonld_events(r.text)), None)
        if not ev:
            continue
        try:
            title = _jsonld_field(ev, "name").strip()
            if not title:
                continue
            start = _jsonld_field(ev, "startDate")
            end = _jsonld_field(ev, "endDate")
            date_str = start[:10]
            time_str = start[11:16] if "T" in start else ""
            # Skip events already finished (listing may include ongoing/past).
            latest = (end[:10] or date_str)
            if latest and latest < today:
                continue

            desc = _jsonld_field(ev, "description")
            desc = re.sub(r"<[^>]+>", " ", desc)
            desc = re.sub(r"\s+", " ", desc).strip()

            venue_name, city, region = "", "", "TN"
            loc = ev.get("location")
            if isinstance(loc, list):
                loc = loc[0] if loc else None
            if isinstance(loc, dict):
                venue_name = loc.get("name") or ""
                addr = loc.get("address")
                if isinstance(addr, dict):
                    city = addr.get("addressLocality") or ""
                    region = addr.get("addressRegion") or "TN"
                elif isinstance(addr, str):
                    venue_name = venue_name or addr
            elif isinstance(loc, str):
                venue_name = loc
            city_line = f"{city}, {region}".strip().strip(",").strip() if city else ""
            location = ", ".join(p for p in [venue_name, city_line] if p) or f"{default_area}, TN"

            img = ev.get("image")
            if isinstance(img, list):
                img = img[0] if img else ""
            if isinstance(img, dict):
                img = img.get("url") or ""
            img = img if isinstance(img, str) else ""

            price_text = ""
            offers = ev.get("offers")
            if isinstance(offers, list):
                offers = offers[0] if offers else None
            if isinstance(offers, dict):
                price_text = str(offers.get("price") or offers.get("lowPrice") or "")

            detail_url = _jsonld_field(ev, "url") or url
            chash = content_hash(title + date_str)
            if chash in seen_hashes:
                continue
            seen_hashes.append(chash)

            evt = build_event(
                title=title, date_str=date_str, description=desc,
                location=location, venue=venue_name, source=source,
                source_url=detail_url, image=img, price_text=price_text,
                time_str=time_str,
            )
            evt["neighborhood"] = AREA_FOR_CITY.get(city.lower(), default_area)
            if end[:10] and end[:10] != date_str:
                evt["eventEndDate"] = end[:10]
            if save_event(evt):
                saved += 1
        except Exception as e:
            print(f"    parse error {url[:60]}: {e}")
        time.sleep(1)  # politeness between detail fetches

    state[source] = {"hashes": seen_hashes[-500:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


# ── Main ───────────────────────────────────────────────────────────────────────

# ── Honky Tonk Events (public Google Calendar iCal feed) ────────────────────
#
# Ported from the weekly Cowork task on Daz's Mac, which read this calendar
# through the Google Calendar connector. The calendar is PUBLISHED PUBLICLY, so
# CI can read it directly as an iCal (.ics) subscription feed — no OAuth, no
# logged-in browser. This is an owner-published data feed (like the Firestore
# and Ticketmaster API sources), not web crawling, so it is not robots-gated.
HONKY_TONK_ICS = os.environ.get(
    "HONKY_TONK_ICS",
    "https://calendar.google.com/calendar/ical/"
    "9f2bc8a8f524cb28d9b971497a976d155319d07b565400255015c3f23b2924ab"
    "%40group.calendar.google.com/public/basic.ics",
)
# How far ahead to pull calendar events (the Cowork task used ~5 weeks). Kept
# modest so a bar calendar with 1000+ future entries doesn't flood listings;
# expired entries are pruned automatically by prune_expired_events().
HONKY_TONK_WINDOW_DAYS = 42
# Clearly out-of-area cities that occasionally appear on the calendar — skipped.
_HT_FAR_CITIES = (
    "nashville", "bristol", "newport", "chattanooga", "asheville",
    "atlanta", "memphis", "cookeville",
)


def _ical_unfold(text):
    """Un-fold RFC 5545 content lines: a CRLF (or LF) followed by a space or tab
    is a line continuation and the break + leading whitespace is removed."""
    return re.sub(r"\r?\n[ \t]", "", text)


def _ical_unescape(value):
    """Decode iCal TEXT escaping (\\n, \\,, \\;, \\\\)."""
    out = []
    i = 0
    while i < len(value):
        ch = value[i]
        if ch == "\\" and i + 1 < len(value):
            nxt = value[i + 1]
            out.append({"n": "\n", "N": "\n"}.get(nxt, nxt))
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _ical_parse_dt(raw, params):
    """Parse an iCal DTSTART/DTEND value into (date_str 'YYYY-MM-DD',
    time_str 'HH:MM' or '') in America/New_York. Handles UTC ('...Z'), TZID
    params, and all-day (VALUE=DATE) values. Returns (None, '') on failure."""
    try:
        from zoneinfo import ZoneInfo
        et = ZoneInfo("America/New_York")
    except Exception:
        et = None
    raw = raw.strip()
    # All-day: VALUE=DATE or an 8-digit date with no time component.
    if params.get("VALUE") == "DATE" or re.fullmatch(r"\d{8}", raw):
        try:
            d = datetime.datetime.strptime(raw[:8], "%Y%m%d")
            return d.strftime("%Y-%m-%d"), ""
        except ValueError:
            return None, ""
    m = re.match(r"(\d{8})T(\d{6})(Z?)", raw)
    if not m:
        return None, ""
    date_part, time_part, zulu = m.groups()
    try:
        dt = datetime.datetime.strptime(date_part + time_part, "%Y%m%d%H%M%S")
    except ValueError:
        return None, ""
    tzid = params.get("TZID")
    if et is not None:
        try:
            if zulu == "Z":
                dt = dt.replace(tzinfo=ZoneInfo("UTC")).astimezone(et)
            elif tzid:
                dt = dt.replace(tzinfo=ZoneInfo(tzid)).astimezone(et)
            # naive/floating: assume already local, leave as-is
        except Exception:
            pass
    return dt.strftime("%Y-%m-%d"), dt.strftime("%H:%M")


def _ical_events(ics_text):
    """Yield dicts of the properties of each VEVENT in an iCal document.
    Each property becomes {name: value}; name-with-params also stored raw so
    _ical_parse_dt can read TZID/VALUE. Robust to folding and unknown props."""
    text = _ical_unfold(ics_text)
    in_event = False
    cur = None
    for line in text.split("\n"):
        line = line.rstrip("\r")
        if line == "BEGIN:VEVENT":
            in_event, cur = True, {"_params": {}}
            continue
        if line == "END:VEVENT":
            if cur:
                yield cur
            in_event, cur = False, None
            continue
        if not in_event or ":" not in line:
            continue
        key, _, value = line.partition(":")
        name, _, param_str = key.partition(";")
        name = name.upper()
        params = {}
        for p in param_str.split(";"):
            if "=" in p:
                pk, _, pv = p.partition("=")
                params[pk.upper()] = pv
        cur[name] = value
        if params:
            cur["_params"][name] = params
    return


def crawl_honky_tonk_calendar(state):
    source = "honky-tonk-calendar"
    print(f"\n── {source} (public Google Calendar iCal) ──")
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])
    try:
        resp = requests.get(HONKY_TONK_ICS, headers=HEADERS, timeout=30)
        if resp.status_code != 200 or "BEGIN:VCALENDAR" not in resp.text:
            print(f"  feed unavailable (HTTP {resp.status_code}) — skipping")
            return 0
    except Exception as e:
        print(f"  fetch error: {e} — skipping")
        return 0

    today = datetime.date.today()
    window_end = today + datetime.timedelta(days=HONKY_TONK_WINDOW_DAYS)

    for ev in _ical_events(resp.text):
        try:
            title = _ical_unescape(ev.get("SUMMARY", "")).strip()
            if not title or len(title) < 3:
                continue
            # Skip personal/non-public entries (asterisk-wrapped) and birthdays.
            if title.startswith("*") and title.endswith("*"):
                continue
            low_title = title.lower()
            if "birthday" in low_title or "b-day" in low_title:
                continue

            date_str, time_str = _ical_parse_dt(
                ev.get("DTSTART", ""), ev.get("_params", {}).get("DTSTART", {})
            )
            if not date_str:
                continue
            d = datetime.datetime.strptime(date_str, "%Y-%m-%d").date()
            if d < today or d > window_end:
                continue

            _end_str, end_time = _ical_parse_dt(
                ev.get("DTEND", ""), ev.get("_params", {}).get("DTEND", {})
            )

            location = _ical_unescape(ev.get("LOCATION", "")).strip()
            if any(c in location.lower() for c in _HT_FAR_CITIES):
                continue
            venue = location.split(",")[0].strip() if location else ""
            description = _ical_unescape(ev.get("DESCRIPTION", "")).strip()

            uid = ev.get("UID", "")
            chash = content_hash(uid + date_str) if uid else content_hash(title + date_str)
            if chash in seen_hashes:
                continue
            seen_hashes.append(chash)

            # Light price parse from the description (the Cowork task did this);
            # a bare "$NN" token, else Free when the text says so, else unknown.
            pm = re.search(r"\$\s?\d+(?:\.\d{2})?", description)
            if pm:
                price_text = pm.group(0).replace(" ", "")
            elif re.search(r"\b(free|no cover)\b", description, re.I) or re.search(r"\bfree\b", title, re.I):
                price_text = "Free"
            else:
                price_text = ""

            evt = build_event(
                title=title,
                date_str=date_str,
                description=description,
                location=location or "Knoxville, TN",
                venue=venue,
                source=source,
                source_url="",
                time_str=time_str,
                price_text=price_text,
            )
            # Calendar entries are concrete dated one-offs: override build_event's
            # text-based recurring heuristic so days/type match the real date.
            py_wd = d.weekday()  # Mon=0..Sun=6
            evt["eventType"] = "one-time"
            evt["daysOfWeek"] = [(py_wd + 1) % 7]  # site: Sun=0..Sat=6
            evt["recurrenceRule"] = None
            evt["endTime"] = end_time or ""
            if save_event(evt):
                saved += 1
        except Exception as e:
            print(f"    event error: {e}")

    state[source] = {"hashes": seen_hashes[-1000:], "lastRun": datetime.datetime.utcnow().isoformat()}
    print(f"  → {saved} new events saved")
    return saved


def main():
    start_time = time.time()
    print(f"Knox Pulse Crawler — {datetime.datetime.utcnow().strftime('%Y-%m-%d %H:%M')} UTC")
    print(f"Listings file: {LISTINGS_FILE}")

    load_listings()
    state = load_state()
    total_saved = 0
    # events added per source this run → feeds the weekly quality report.
    per_source = {}

    def _run(source, fn, *args):
        """Run a crawler, record its count per source, add to the total, and
        make sure one source failing can NEVER crash the run."""
        nonlocal total_saved
        try:
            n = fn(*args)
        except Exception as e:
            print(f"  !! {source} crawler crashed: {e}")
            n = 0
        per_source[source] = per_source.get(source, 0) + (n or 0)
        total_saved += (n or 0)
        return n

    # Merge hand-prepared events dropped in data/inbox/ FIRST, so they dedup
    # against the existing catalog and against this run's freshly crawled events.
    _run("inbox", process_inbox)

    # Playwright-based crawlers (JS-heavy sites)
    print("\n=== Starting Playwright crawlers ===")
    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-blink-features=AutomationControlled"],
        )
        ctx = browser.new_context(
            user_agent=(
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/124.0.0.0 Safari/537.36"
            ),
            locale="en-US",
            timezone_id="America/New_York",
            viewport={"width": 1280, "height": 900},
        )
        page = ctx.new_page()
        # Mask automation signals
        page.add_init_script(
            "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})"
        )

        _run("visitknoxville.com", crawl_visitknoxville, page, state)
        _run("legacyparks.org", crawl_legacyparks, page, state)
        _run("milb.com/knoxville", crawl_smokies_baseball, page, state)
        _run("knoxvillecoliseum.com", crawl_knoxville_coliseum, page, state)
        _run("themillandmine.com", crawl_mill_and_mine, page, state)
        _run("barleysknoxville.com", crawl_barleys, page, state)
        _run("oneknoxsc.com", crawl_oneknox, page, state)
        _run("scruffycity.com", crawl_scruffycity, page, state)

        browser.close()

    # requests + BeautifulSoup crawlers (simpler/static sites). Each new source
    # is robots-gated inside its crawler and wrapped here so a failure or an
    # empty site never breaks main().
    print("\n=== Starting requests crawlers ===")
    _run("everythingknoxville.com", crawl_everythingknoxville, state)
    _run("865running.com", crawl_865running, state)
    _run("knoxbijou.org", crawl_bijou, state)
    _run("tennesseetheatre.com", crawl_tennessee_theatre, state)
    _run("thepilotlight.com", crawl_pilot_light, state)
    _run("ijams.org", crawl_ijams, state)
    _run("knoxart.org", crawl_kma, state)
    _run("utsports.com/football", crawl_utsports_football, state)
    _run("ticketmaster.com/knoxville", crawl_ticketmaster_thompson_boling, state)
    _run("honky-tonk-calendar", crawl_honky_tonk_calendar, state)

    # Outlying-town "The Events Calendar" REST feeds (Pigeon Forge Chamber, etc.)
    for _src, _base, _area in TRIBE_SOURCES:
        _run(_src, crawl_tribe_site, _src, _base, _area, state)

    # Sites with server-rendered schema.org Event JSON-LD (Gatlinburg, etc.)
    for _src, _listing, _re, _area in JSONLD_SOURCES:
        _run(_src, crawl_jsonld_site, _src, _listing, _re, _area, state)

    # Mirror upcoming public event submissions (Firestore communityEvents) into
    # the catalog for permanence/SEO. Defensive: never crashes the crawl.
    _run("communityEvents", merge_community_submissions)

    # Prune expired one-time events AFTER all merging, BEFORE writing. Recurring
    # and venue listings are never pruned.
    pruned = prune_expired_events()
    pruned += clean_catalog()

    # Persist the merged/pruned listings + incremental state
    if total_saved or pruned:
        write_listings()
    else:
        print("No new events and nothing pruned — data/listings.json unchanged.")

    # Regenerate sitemap.xml from the pruned/merged in-memory catalog (Package 3).
    # Always rewritten so <lastmod> stays fresh even when listings are unchanged.
    write_sitemap(_listings)

    # ── Package 7: venue photo library ──────────────────────────────────────
    # Seed/refresh venues.json from the catalog, then best-effort fill any
    # still-missing photos from each venue website's og:image. Fully defensive.
    try:
        venues = build_venue_library(_listings, load_venues_file())
        try:
            fill_venue_photos(venues)
        except Exception as e:
            print(f"  og:image fill skipped ({e})")
        write_venues_file(venues)
    except Exception as e:
        print(f"  venue library step failed ({e}) — continuing")

    # ── Package 7: weekly quality report ────────────────────────────────────
    try:
        write_quality_report(
            per_source=per_source,
            removed_junk=_last_clean_junk,
            removed_dups=_last_clean_dups + _last_clean_renamed,
            listings=_listings,
            crawled=True,
        )
    except Exception as e:
        print(f"  quality report step failed ({e}) — continuing")

    save_state(state)

    elapsed = time.time() - start_time
    print(f"\n{'='*60}")
    print(f"Crawler complete — {total_saved} new events merged in {elapsed:.1f}s")


if __name__ == "__main__":
    main()
