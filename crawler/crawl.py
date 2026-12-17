#!/usr/bin/env python3
"""
Knox Pulse — Weekly Event Crawler
Scrapes 15 Knoxville event sources and merges new events into
data/listings.json — the single source of truth the site loads at runtime.
The CI workflow commits the updated file every Wednesday at 3pm ET.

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

# ── Local data store (single source of truth) ────────────────────────────────

_listings = []        # full list currently in data/listings.json
_existing_ids = set()  # ids already present, for dedup
_new_count = 0         # number of new events added this run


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

    eid = event_id(title, date_str)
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
        "eventDate": date_str,
        "eventEndDate": "",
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
            for card in cards[:20]:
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
        for card in cards[:20]:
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
        for card in cards[:25]:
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
        for card in cards[:20]:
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
        for card in cards[:25]:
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
        for card in cards[:25]:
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
        for card in cards[:25]:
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

    soup = soup_get(url)
    if soup:
        cards = soup.select(
            "article, .event-card, .tribe-events-calendar-list__event, [class*='event'], .show"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:25]:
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

    soup = soup_get(url)
    if soup:
        cards = soup.select(
            "article, .event-card, .eventlist-event, [class*='event'], .show-item"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:25]:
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

    soup = soup_get(url)
    if soup:
        cards = soup.select(
            "article, .tribe-events-calendar-list__event, .event-card, [class*='event'], .program-item"
        )
        print(f"  found {len(cards)} events")
        for card in cards[:25]:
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
        for card in cards[:40]:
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
        for card in cards[:25]:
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
    "kingston", "halls", "hardin valley",
}


def crawl_ticketmaster_thompson_boling(state):
    source = "ticketmaster.com/knoxville"
    print(f"\n── {source} ──")
    # Ticketmaster Discovery API — query by city/state, NOT a hardcoded venueId.
    # A venueId can collide across markets; city+stateCode keeps results local.
    url = (
        "https://app.ticketmaster.com/discovery/v2/events.json"
        "?apikey=TICKETMASTER_API_KEY"
        "&city=Knoxville"
        "&stateCode=TN"
        "&countryCode=US"
        "&size=50"
        "&sort=date,asc"
    )
    saved = 0
    seen_hashes = state.get(source, {}).get("hashes", [])

    api_key = os.environ.get("TICKETMASTER_API_KEY", "")
    if not api_key:
        print("  TICKETMASTER_API_KEY not set — skipping")
        return 0

    actual_url = url.replace("TICKETMASTER_API_KEY", api_key)
    try:
        resp = requests.get(actual_url, timeout=20)
        resp.raise_for_status()
        data = resp.json()
        events = data.get("_embedded", {}).get("events", [])
        print(f"  found {len(events)} events")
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
    "/this-weekend", "/tonight", "/free",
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


# ── Main ───────────────────────────────────────────────────────────────────────

def main():
    start_time = time.time()
    print(f"Knox Pulse Crawler — {datetime.datetime.utcnow().strftime('%Y-%m-%d %H:%M')} UTC")
    print(f"Listings file: {LISTINGS_FILE}")

    load_listings()
    state = load_state()
    total_saved = 0

    # Merge hand-prepared events dropped in data/inbox/ FIRST, so they dedup
    # against the existing catalog and against this run's freshly crawled events.
    total_saved += process_inbox()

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

        total_saved += crawl_visitknoxville(page, state)
        total_saved += crawl_legacyparks(page, state)
        total_saved += crawl_smokies_baseball(page, state)
        total_saved += crawl_knoxville_coliseum(page, state)
        total_saved += crawl_mill_and_mine(page, state)
        total_saved += crawl_barleys(page, state)
        total_saved += crawl_oneknox(page, state)
        total_saved += crawl_scruffycity(page, state)

        browser.close()

    # requests + BeautifulSoup crawlers (simpler/static sites)
    print("\n=== Starting requests crawlers ===")
    total_saved += crawl_everythingknoxville(state)
    total_saved += crawl_865running(state)
    total_saved += crawl_bijou(state)
    total_saved += crawl_tennessee_theatre(state)
    total_saved += crawl_ijams(state)
    total_saved += crawl_utsports_football(state)
    total_saved += crawl_ticketmaster_thompson_boling(state)

    # Mirror upcoming public event submissions (Firestore communityEvents) into
    # the catalog for permanence/SEO. Defensive: never crashes the crawl.
    total_saved += merge_community_submissions()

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

    save_state(state)

    elapsed = time.time() - start_time
    print(f"\n{'='*60}")
    print(f"Crawler complete — {total_saved} new events merged in {elapsed:.1f}s")


if __name__ == "__main__":
    main()
