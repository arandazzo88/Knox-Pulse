#!/usr/bin/env python3
"""
social/render.py — Knox Pulse daily social-card generator (Package 5).

Builds Instagram-ready images + captions from data/listings.json and writes them
to social/out/<YYYY-MM-DD>/ with a manifest.json that the Metricool connector
reads to schedule posts.

Per day it produces:
  * one roundup post  (1080x1350) — 6-8 events in the next 7 days
  * N story cards     (1080x1920) — one event each, 1-2 days out, distinct venues

The number of stories and the posting times depend on the weekday:
  * weekdays : story 11:30, roundup 12:00, stories 15:00 and 19:00   (3 stories)
  * Saturday : story 10:30, roundup 11:00, story 16:00               (2 stories)
  * Sunday   : story 10:30, roundup 11:00                            (1 story)

When run on a Friday it ALSO builds the Saturday and Sunday folders so the
weekend can be scheduled ahead of time (the Thursday reel is added by reel.py).

Content / caption / image rules follow docs/BUILD-PLAN-2027.md "Package 5".

Usage:
    python3 render.py                      # today in America/New_York -> social/out
    python3 render.py --date 2026-12-18    # a specific day
    python3 render.py --out-dir /tmp/x     # write somewhere else (tests)

Nothing here needs the network at import time; background photos are fetched at
render time and every failure degrades to a navy gradient, never a crash.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import hashlib
from datetime import datetime, date, timedelta
from pathlib import Path

try:
    from zoneinfo import ZoneInfo
    ET = ZoneInfo("America/New_York")
except Exception:  # pragma: no cover - zoneinfo is stdlib on 3.9+
    ET = None

from PIL import Image, ImageDraw, ImageFont, ImageFilter

try:
    import requests
except Exception:  # pragma: no cover
    requests = None

# --------------------------------------------------------------------------- #
# Paths / constants
# --------------------------------------------------------------------------- #
SOCIAL = Path(__file__).resolve().parent
ROOT = SOCIAL.parent
DATA = ROOT / "data" / "listings.json"
VENUES = ROOT / "data" / "venues.json"          # Package 7 (optional, may be absent)
FONTS_DIR = SOCIAL / "fonts"
LANDMARKS_FILE = SOCIAL / "landmarks.json"
DEFAULT_OUT = SOCIAL / "out"

PUBLIC_BASE = "https://www.theknoxpulse.com/social/out"

# Brand palette
ORANGE = (255, 130, 0)
NAVY = (31, 58, 95)
DARK = (13, 13, 13)
YELLOW = (255, 235, 80)
WHITE = (255, 255, 255)
TAGLINE = "Your guide to Knoxville's rhythm"

# Caption boilerplate — EXACTLY 5 hashtags (do not add more '#' anywhere else)
HASHTAGS = "#Knoxville #KnoxvilleTN #KnoxvilleEvents #865 #KnoxPulse"
BOILERPLATE = "Full calendar + more events at the link in bio \U0001F517"  # 🔗

# IG handles that are aggregators (event feeds, not the venue itself), never
# credited on a card. Kept in sync with the daily-posting task's skip list.
AGGREGATOR_HANDLES = {"knoxooze", "knox.edm", "new2knox", "connecting_knox", "knoxvillemoms"}


def _load_venue_handles() -> dict:
    """Verified venueName -> official IG handle, from social/venue_handles.json.
    A fallback for listings with no `instagram` field so events the crawler adds
    later at a known venue still get @mentioned. Never raises."""
    try:
        data = json.loads((SOCIAL / "venue_handles.json").read_text())
        v = data.get("venues", {}) if isinstance(data, dict) else {}
        return {str(k): str(val) for k, val in v.items()} if isinstance(v, dict) else {}
    except Exception:
        return {}


VENUE_HANDLES = _load_venue_handles()

# Image hosts that serve tour art / logos, never used as a photo background
SKIP_IMAGE_HOSTS = ("mlbstatic", "ticketm.net")

# Posting schedule per day-type. weekday() : Mon=0 .. Sun=6
SCHEDULE = {
    "weekday": {"stories": ["11:30", "15:00", "19:00"], "roundup": "12:00"},
    "sat": {"stories": ["10:30", "16:00"], "roundup": "11:00"},
    "sun": {"stories": ["10:30"], "roundup": "11:00"},
}

ROUNDUP_SIZE = (1080, 1350)
STORY_SIZE = (1080, 1920)

# Emoji / symbol ranges stripped from any text drawn *into* an image.
EMOJI_RE = re.compile(
    "[" 
    "\U0001F000-\U0001FAFF"
    "\U00002600-\U000027BF"
    "\U0001F1E6-\U0001F1FF"
    "\U00002190-\U000021FF"
    "\U00002B00-\U00002BFF"
    "\U00002300-\U000023FF"
    "\U0000FE00-\U0000FE0F"
    "\U00002000-\U0000206F"  # general punctuation (incl. zero-width joiners)
    "]+",
    flags=re.UNICODE,
)

# --------------------------------------------------------------------------- #
# Fonts (real Poppins committed under social/fonts/; graceful fallback)
# --------------------------------------------------------------------------- #
FONT_FALLBACK = False  # set True if real Poppins TTFs are missing

_DEJAVU = {
    "Regular": "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "SemiBold": "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "Bold": "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
}
_POPPINS_URLS = {
    "Regular": "https://raw.githubusercontent.com/google/fonts/main/ofl/poppins/Poppins-Regular.ttf",
    "SemiBold": "https://raw.githubusercontent.com/google/fonts/main/ofl/poppins/Poppins-SemiBold.ttf",
    "Bold": "https://raw.githubusercontent.com/google/fonts/main/ofl/poppins/Poppins-Bold.ttf",
}


def _ensure_fonts() -> dict:
    """Return {weight: path}. Prefer committed Poppins; try a one-off download;
    fall back to DejaVu so rendering never crashes on a missing font."""
    global FONT_FALLBACK
    paths = {}
    FONTS_DIR.mkdir(parents=True, exist_ok=True)
    for weight in ("Regular", "SemiBold", "Bold"):
        local = FONTS_DIR / f"Poppins-{weight}.ttf"
        if local.exists() and local.stat().st_size > 20000:
            paths[weight] = str(local)
            continue
        # Try to fetch the real font once (works in CI / unrestricted networks)
        if requests is not None:
            try:
                r = requests.get(_POPPINS_URLS[weight], timeout=30)
                if r.ok and len(r.content) > 20000 and r.content[:4] in (b"\x00\x01\x00\x00", b"OTTO", b"true", b"ttcf"):
                    local.write_bytes(r.content)
                    paths[weight] = str(local)
                    continue
            except Exception:
                pass
        # Fall back to a bundled system TTF
        dj = _DEJAVU.get(weight)
        if dj and os.path.exists(dj):
            paths[weight] = dj
            FONT_FALLBACK = True
        else:
            # last resort: whatever Pillow can find
            paths[weight] = None
            FONT_FALLBACK = True
    return paths


_FONT_PATHS = None
_FONT_CACHE: dict = {}


def font(weight: str, size: int) -> ImageFont.FreeTypeFont:
    global _FONT_PATHS
    if _FONT_PATHS is None:
        _FONT_PATHS = _ensure_fonts()
    key = (weight, size)
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    path = _FONT_PATHS.get(weight)
    try:
        f = ImageFont.truetype(path, size) if path else ImageFont.load_default()
    except Exception:
        f = ImageFont.load_default()
    _FONT_CACHE[key] = f
    return f


# --------------------------------------------------------------------------- #
# Date / occurrence logic — ported verbatim from functions/_shared/occurrence.js
# --------------------------------------------------------------------------- #
_MONTHS = {m.lower(): i for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], start=1)}


def _parse_event_date(s: str):
    """Parse an eventDate string to a date. Handles ISO 'YYYY-MM-DD' and the
    crawler's loose 'Mon12, 2026' / 'Mon17-18, 2026' forms. Returns date|None."""
    if not s:
        return None
    s = s.strip()
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})$", s)
    if m:
        try:
            return date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            return None
    # 'July12, 2026' / 'Aug4-9, 2026' / 'Sep17-18, 2026'
    m = re.match(r"^([A-Za-z]{3,9})\s*(\d{1,2})(?:-\d{1,2})?,?\s*(\d{4})$", s)
    if m:
        mon = _MONTHS.get(m.group(1)[:3].lower())
        if mon:
            try:
                return date(int(m.group(3)), mon, int(m.group(2)))
            except ValueError:
                return None
    return None


def _combine(d: date, start_time: str, default: str = "12:00") -> datetime:
    t = (start_time or default).strip()
    m = re.match(r"^(\d{1,2}):(\d{2})", t)
    hh, mm = (int(m.group(1)), int(m.group(2))) if m else (12, 0)
    return datetime(d.year, d.month, d.day, hh, mm)


def next_occurrence(listing: dict, today: date):
    """Return the datetime of the next occurrence on/after `today`, or None.
    Mirrors getNextOccurrenceDate() in functions/_shared/occurrence.js."""
    et = listing.get("eventType")

    if et == "one-time" and listing.get("eventDate"):
        d = _parse_event_date(listing["eventDate"])
        if not d:
            return None
        return _combine(d, listing.get("startTime"), "12:00")

    if et == "venue":
        return _combine(today, listing.get("startTime"), "10:00")

    rule = listing.get("recurrenceRule")
    if not rule:
        return None

    for i in range(60):
        d = today + timedelta(days=i)
        ds = d.strftime("%Y-%m-%d")
        dow = (d.weekday() + 1) % 7          # JS getDay(): Sun=0 .. Sat=6
        dom = d.day
        month = d.month - 1                   # JS getMonth(): 0-indexed
        matches = False
        rtype = rule.get("type")
        if rtype == "weekly":
            matches = dow in (rule.get("days") or [])
        elif rtype == "weekly-seasonal":
            months = rule.get("months") or []
            matches = (
                dow in (rule.get("days") or [])
                and (not months or month in months)
                and (not rule.get("seasonStart") or ds >= rule["seasonStart"])
                and (not rule.get("seasonEnd") or ds <= rule["seasonEnd"])
            )
        elif rtype == "monthly-weekday":
            matches = dow == rule.get("day") and ((dom + 6) // 7) == rule.get("weekNum")
        elif rtype == "annual":
            matches = month == rule.get("month")
        if matches:
            return _combine(d, listing.get("startTime"), "12:00")
    return None


# --------------------------------------------------------------------------- #
# Text / caption helpers
# --------------------------------------------------------------------------- #
def strip_emoji(text: str) -> str:
    if not text:
        return ""
    return EMOJI_RE.sub("", text).replace("  ", " ").strip()


def clean_caption_text(text: str) -> str:
    """Remove stray '#' so the only hashtags are the 5 canonical ones."""
    if not text:
        return ""
    return text.replace("#", "").strip()


def _normalize_handle(raw):
    """Pull a bare IG handle out of a raw value or URL; drop aggregators.
    Returns the handle without '@', or None."""
    if not raw or not str(raw).strip():
        return None
    h = str(raw).strip()
    m = re.search(r"instagram\.com/([^/?#\s]+)", h, re.I)
    if m:
        h = m.group(1)
    h = h.lstrip("@").strip().strip("/").split("?")[0]
    if not h:
        return None
    if h.lower() in AGGREGATOR_HANDLES:
        return None
    return h


def handle_for(listing: dict):
    """'@handle' for a listing, or None. Prefers the listing's own `instagram`
    field; falls back to the verified venue->handle map so events the crawler
    adds later at a known venue still get credited. Aggregators are dropped."""
    h = _normalize_handle(listing.get("instagram"))
    if h:
        return "@" + h
    v = listing.get("venueName")
    if v:
        vh = VENUE_HANDLES.get(v) or VENUE_HANDLES.get(str(v).strip())
        h = _normalize_handle(vh)
        if h:
            return "@" + h
    return None


def _day_label(dt: datetime, today: date) -> str:
    d = dt.date()
    if d == today:
        return "Today"
    if d == today + timedelta(days=1):
        return "Tomorrow"
    return dt.strftime("%a")


def _time_label(dt: datetime) -> str:
    return dt.strftime("%-I:%M %p") if dt.minute else dt.strftime("%-I %p")


def build_caption(kind: str, events: list, occ: dict, today: date, weekend: bool) -> str:
    """Assemble a caption: hook, one line per event (with @handle when real),
    boilerplate line, then EXACTLY the 5 canonical hashtags."""
    if kind == "roundup":
        hook = "Your Knoxville weekend \U0001F3B6" if weekend else "Your Knoxville week ahead \U0001F3B6"
    else:
        hook = "On deck in Knoxville \U0001F3B6"

    lines = [hook, ""]
    for e in events:
        dt = occ[e["id"]]
        label = _day_label(dt, today)
        title = clean_caption_text(e.get("title", ""))
        line = f"{label}: {title}"
        tl = _time_label(dt)
        if tl:
            line += f" \u00b7 {tl}"
        handle = handle_for(e)
        venue = clean_caption_text(e.get("venueName") or "")
        if handle:
            line += f" {handle}"
        elif venue and venue.lower() not in title.lower():
            line += f" at {venue}"
        lines.append(line)
    lines += ["", BOILERPLATE, "", HASHTAGS]
    return "\n".join(lines)


# --------------------------------------------------------------------------- #
# Image sourcing
# --------------------------------------------------------------------------- #
def _load_venues() -> dict:
    if VENUES.exists():
        try:
            return json.loads(VENUES.read_text())
        except Exception:
            return {}
    return {}


def _load_landmarks() -> list:
    try:
        data = json.loads(LANDMARKS_FILE.read_text())
        return data.get("landmarks", [])
    except Exception:
        return []


def is_real_photo(url: str, listing: dict, venues: dict) -> bool:
    """A usable photo background: not a known tour-art/logo host, and not an
    image the venue library marks as a logo."""
    if not url:
        return False
    low = url.lower()
    if any(h in low for h in SKIP_IMAGE_HOSTS):
        return False
    vname = listing.get("venueName")
    if vname and vname in venues:
        v = venues[vname]
        if v.get("is_logo") and v.get("photo") == url:
            return False
    return True


def choose_background_url(listing: dict, venues: dict, landmarks: list):
    """event photo -> venue photo (Package 7) -> Knoxville landmark."""
    img = listing.get("image")
    if img and is_real_photo(img, listing, venues):
        return img, "event"
    vname = listing.get("venueName")
    if vname and vname in venues:
        v = venues[vname]
        if v.get("photo") and not v.get("is_logo"):
            return v["photo"], "venue"
    if landmarks:
        idx = int(hashlib.md5(listing.get("id", "x").encode()).hexdigest(), 16) % len(landmarks)
        return landmarks[idx].get("url"), "landmark"
    return None, None


_IMG_CACHE: dict = {}


def fetch_image(url: str):
    """Download + decode an image; validate it's a real raster of decent size.
    Returns a PIL.Image (RGB) or None. Never raises."""
    if not url or requests is None:
        return None
    if url in _IMG_CACHE:
        return _IMG_CACHE[url]
    img = None
    try:
        r = requests.get(url, timeout=25, headers={"User-Agent": "KnoxPulse-social/1.0"})
        if r.ok and r.content:
            from io import BytesIO
            im = Image.open(BytesIO(r.content))
            im.load()
            if im.width >= 400 and im.height >= 400:
                img = im.convert("RGB")
    except Exception:
        img = None
    _IMG_CACHE[url] = img
    return img


# --------------------------------------------------------------------------- #
# Drawing primitives
# --------------------------------------------------------------------------- #
def _cover(img: Image.Image, w: int, h: int) -> Image.Image:
    """Scale + center-crop to fill w x h."""
    src_ratio = img.width / img.height
    dst_ratio = w / h
    if src_ratio > dst_ratio:
        nh = h
        nw = int(h * src_ratio)
    else:
        nw = w
        nh = int(w / src_ratio)
    img = img.resize((max(nw, 1), max(nh, 1)), Image.LANCZOS)
    left = (img.width - w) // 2
    top = (img.height - h) // 2
    return img.crop((left, top, left + w, top + h))


def _gradient(w: int, h: int, top=(37, 66, 105), bot=(9, 12, 20)) -> Image.Image:
    base = Image.new("RGB", (w, h), top)
    draw = ImageDraw.Draw(base)
    for y in range(h):
        t = y / max(h - 1, 1)
        draw.line([(0, y), (w, y)], fill=tuple(int(top[i] + (bot[i] - top[i]) * t) for i in range(3)))
    return base


def _background(url, w, h):
    img = fetch_image(url) if url else None
    if img is None:
        return _gradient(w, h), False
    return _cover(img, w, h), True


def _scrim(canvas: Image.Image, strong_bottom=True):
    """Dark/navy scrim for legible white text over any photo."""
    w, h = canvas.size
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    # even navy wash
    od.rectangle([0, 0, w, h], fill=(13, 20, 33, 150))
    # heavier gradient at the bottom for the text block
    grad_top = int(h * (0.45 if strong_bottom else 0.6))
    for y in range(grad_top, h):
        t = (y - grad_top) / max(h - grad_top, 1)
        a = int(60 + t * 190)
        od.line([(0, y), (w, y)], fill=(9, 14, 24, min(a, 250)))
    return Image.alpha_composite(canvas.convert("RGBA"), overlay)


def _rounded(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)


def _logo_badge(canvas: Image.Image):
    """Paste social/logo.png or brand/logo.png top-right if present; else draw a
    clean 'KNOX PULSE' wordmark pill (orange/navy)."""
    w, _ = canvas.size
    draw = ImageDraw.Draw(canvas)
    for cand in (SOCIAL / "logo.png", ROOT / "brand" / "logo.png", SOCIAL / "logo.jpg"):
        if cand.exists():
            try:
                logo = Image.open(cand).convert("RGBA")
                target_w = 230
                ratio = target_w / logo.width
                logo = logo.resize((target_w, int(logo.height * ratio)), Image.LANCZOS)
                canvas.alpha_composite(logo, (w - target_w - 48, 48))
                return
            except Exception:
                break
    # Text wordmark fallback
    f = font("Bold", 34)
    pad_x, pad_y = 26, 16
    knox, pulse = "KNOX ", "PULSE"
    wk = draw.textlength(knox, font=f)
    wp = draw.textlength(pulse, font=f)
    bw = int(wk + wp + pad_x * 2)
    bh = 34 + pad_y * 2
    x0 = w - bw - 48
    y0 = 48
    _rounded(draw, [x0, y0, x0 + bw, y0 + bh], radius=bh // 2, fill=WHITE)
    tx = x0 + pad_x
    ty = y0 + pad_y - 4
    draw.text((tx, ty), knox, font=f, fill=ORANGE)
    draw.text((tx + wk, ty), pulse, font=f, fill=NAVY)


def _wrap(draw, text, fnt, max_w):
    words = text.split()
    lines, cur = [], ""
    for wd in words:
        trial = (cur + " " + wd).strip()
        if draw.textlength(trial, font=fnt) <= max_w or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = wd
    if cur:
        lines.append(cur)
    return lines


# --------------------------------------------------------------------------- #
# Card renderers
# --------------------------------------------------------------------------- #
def render_roundup(path: Path, events: list, occ: dict, today: date, weekend: bool,
                   venues: dict, landmarks: list):
    w, h = ROUNDUP_SIZE
    # background from the first event that has a usable image
    bg_url = None
    for e in events:
        u, _ = choose_background_url(e, venues, landmarks)
        if u:
            bg_url = u
            break
    canvas, _ = _background(bg_url, w, h)
    canvas = _scrim(canvas)
    draw = ImageDraw.Draw(canvas)

    # tagline top-left
    draw.text((48, 56), strip_emoji(TAGLINE), font=font("SemiBold", 28), fill=YELLOW)
    _logo_badge(canvas)

    # headline
    headline = "THIS WEEKEND" if weekend else "THIS WEEK"
    draw.text((48, 150), headline, font=font("Bold", 92), fill=WHITE)
    sub = "in Knoxville"
    draw.text((52, 258), sub, font=font("SemiBold", 44), fill=ORANGE)

    # event list
    y = 380
    list_font = font("SemiBold", 38)
    meta_font = font("Regular", 30)
    for e in events[:7]:
        dt = occ[e["id"]]
        label = strip_emoji(_day_label(dt, today)).upper()
        title = strip_emoji(e.get("title", ""))
        # orange day chip
        chip = f"{label}"
        cw = draw.textlength(chip, font=meta_font) + 28
        _rounded(draw, [48, y + 4, 48 + cw, y + 44], radius=20, fill=ORANGE)
        draw.text((62, y + 8), chip, font=meta_font, fill=DARK)
        # title (one line, truncated)
        tx = 48 + cw + 20
        max_w = w - tx - 48
        t = title
        while draw.textlength(t, font=list_font) > max_w and len(t) > 4:
            t = t[:-2]
        if t != title:
            t = t.rstrip() + "\u2026"
        draw.text((tx, y), t, font=list_font, fill=WHITE)
        venue = strip_emoji(e.get("venueName") or "")
        tl = _time_label(dt)
        sub = " \u00b7 ".join(x for x in (tl, venue) if x)
        while sub and draw.textlength(sub, font=meta_font) > max_w and len(sub) > 4:
            sub = sub[:-2]
        if sub:
            draw.text((tx, y + 50), sub, font=meta_font, fill=(214, 222, 235))
        y += 108
        if y > h - 200:
            break

    draw.text((48, h - 86), strip_emoji("theknoxpulse.com"), font=font("SemiBold", 34), fill=WHITE)
    canvas.convert("RGB").save(path, "PNG")


def render_story(path: Path, event: dict, dt: datetime, today: date, size_tier: str,
                 venues: dict, landmarks: list):
    w, h = STORY_SIZE
    url, _ = choose_background_url(event, venues, landmarks)
    canvas, _ = _background(url, w, h)
    canvas = _scrim(canvas)
    draw = ImageDraw.Draw(canvas)

    draw.text((56, 70), strip_emoji(TAGLINE), font=font("SemiBold", 30), fill=YELLOW)
    _logo_badge(canvas)

    # kicker
    label = strip_emoji(_day_label(dt, today)).upper()
    kicker = f"{label} \u00b7 {_time_label(dt)}"
    ky = h - 640
    draw.text((56, ky), kicker, font=font("Bold", 40), fill=ORANGE)

    # title — size by tier
    title_size = {"big": 110, "mid": 88, "small": 72}.get(size_tier, 88)
    tf = font("Bold", title_size)
    lines = _wrap(draw, strip_emoji(event.get("title", "")), tf, w - 112)[:4]
    ty = ky + 70
    for ln in lines:
        draw.text((56, ty), ln, font=tf, fill=WHITE)
        ty += int(title_size * 1.05)

    # venue + neighborhood
    meta_bits = [b for b in (event.get("venueName"), event.get("neighborhood")) if b]
    if meta_bits:
        draw.text((56, ty + 10), strip_emoji(" \u00b7 ".join(meta_bits)),
                  font=font("SemiBold", 40), fill=WHITE)
        ty += 60
    # Credit the venue's IG handle on the card. Instagram's publishing API does
    # not allow a tappable @mention on an auto-posted story, so this is a visible
    # credit (and a ready-made tag if a story is ever posted by hand).
    shandle = handle_for(event)
    if shandle:
        draw.text((56, ty + 8), strip_emoji(shandle), font=font("SemiBold", 36), fill=ORANGE)
        ty += 54
    price = event.get("price") or (event.get("costScale") if event.get("costScale") == "Free" else None)
    if price:
        draw.text((56, ty + 14), strip_emoji(str(price)), font=font("Regular", 36), fill=YELLOW)

    draw.text((56, h - 96), strip_emoji("theknoxpulse.com"), font=font("SemiBold", 36), fill=WHITE)
    canvas.convert("RGB").save(path, "PNG")


# --------------------------------------------------------------------------- #
# Selection
# --------------------------------------------------------------------------- #
def _slug_id(listing):
    return listing.get("id", "")


JUNK_TITLE = re.compile(
    r"^\s*(events?|all upcoming events|upcoming events?|this weekend|this week|"
    r"event views navigation|events search and views navigation|theater|theatre|"
    r"community events|submit an event|calendar|tbd|tba)\s*[:!.]?\s*$", re.I)


def _eligible(l) -> bool:
    """Real, dated or recurring events only. Evergreen 'venue' listings (the
    zoo, a museum, a trail) are always 'open today' and would flood the picks."""
    if l.get("eventType") == "venue":
        return False
    t = str(l.get("title", "") or "").strip()
    if len(t) < 4 or JUNK_TITLE.match(t) or "gone on an adventure" in t.lower():
        return False
    return True


def _is_big(l) -> bool:
    return l.get("eventType") == "one-time" and l.get("costScale") in ("$$", "$$$")


def upcoming(listings, today, lo=0, hi=7):
    """Eligible listings whose next occurrence is `lo`..`hi` days out (inclusive
    lo, exclusive hi). Returns list of (listing, occ_datetime) sorted by soonest."""
    out = []
    for l in listings:
        if not _eligible(l):
            continue
        occ = next_occurrence(l, today)
        if not occ:
            continue
        delta = (occ.date() - today).days
        if lo <= delta < hi:
            out.append((l, occ))
    out.sort(key=lambda t: t[1])
    return out


def _is_anchor(l) -> bool:
    """A 'local recurring venue with a real Instagram handle'."""
    return l.get("eventType") == "recurring" and handle_for(l) is not None


def select_roundup(listings, today, yesterday_ids):
    """6-8 events in the next 7 days; 2-4 of them local recurring/venue with a
    real IG handle; at most 3 overlapping yesterday's roundup."""
    cands = upcoming(listings, today, 0, 7)
    anchors = [(l, o) for (l, o) in cands if _is_anchor(l)]
    others = [(l, o) for (l, o) in cands if not _is_anchor(l)]

    chosen, seen_ids, seen_venues, overlap = [], set(), set(), 0

    def _try_add(l, o, allow_overlap, distinct_venue):
        nonlocal overlap
        lid = _slug_id(l)
        if lid in seen_ids:
            return False
        v = l.get("venueName")
        if distinct_venue and v and v in seen_venues:
            return False
        if lid in yesterday_ids:
            if overlap >= 3 or not allow_overlap:
                return False
            overlap += 1
        chosen.append((l, o))
        seen_ids.add(lid)
        if v:
            seen_venues.add(v)
        return True

    one_time = [(l, o) for (l, o) in others if l.get("eventType") == "one-time"]
    # standouts: ticketed/bigger one-time events first, then other one-time
    standouts = sorted(one_time, key=lambda t: (not _is_big(t[0]), t[1]))

    # 1) 3-4 standout one-time events, distinct venues
    for allow_overlap in (False, True):
        for l, o in standouts:
            if len(chosen) >= 4:
                break
            _try_add(l, o, allow_overlap=allow_overlap, distinct_venue=True)

    # 2) 2-4 local recurring anchors with a real IG handle (the tagging vehicle)
    MAX_TOTAL_AFTER_ANCHORS = len(chosen) + 4
    for allow_overlap in (False, True):
        for l, o in anchors:
            if len(chosen) >= min(8, MAX_TOTAL_AFTER_ANCHORS):
                break
            _try_add(l, o, allow_overlap=allow_overlap, distinct_venue=True)

    # 2b) fill to 8 with remaining one-time, then other recurring
    for pool in (standouts, others):
        for distinct_venue in (True, False):
            for allow_overlap in (False, True):
                for l, o in pool:
                    if len(chosen) >= 8:
                        break
                    _try_add(l, o, allow_overlap=allow_overlap, distinct_venue=distinct_venue)
        if len(chosen) >= 6:
            break

    # 3) last resort if still short of 6: top up with any remaining upcoming
    if len(chosen) < 6:
        for l, o in cands:
            if len(chosen) >= 6:
                break
            _try_add(l, o, allow_overlap=True, distinct_venue=False)

    # lead with the standout one-time events, then the local nights, each by date
    chosen.sort(key=lambda t: (t[0].get("eventType") != "one-time", t[1]))
    return chosen[:8]


def select_stories(listings, today, n, used_ids):
    """`n` events 1-2 days out spanning the scale: one big ticketed show, one
    mid (other one-time event), one small (recurring local night). Distinct
    venues. Widens to 7 days out for any tier that comes up empty."""
    picks, seen_v, seen_ids = [], set(), set(used_ids)

    def _take(pool, test):
        for l, o in pool:
            lid = _slug_id(l)
            v = l.get("venueName")
            if lid in seen_ids or (v and v in seen_v) or not test(l):
                continue
            picks.append((l, o))
            seen_ids.add(lid)
            if v:
                seen_v.add(v)
            return True
        return False

    near = upcoming(listings, today, 1, 3)
    wide = upcoming(listings, today, 0, 7)
    tiers = [
        _is_big,
        lambda l: l.get("eventType") == "one-time" and not _is_big(l),
        lambda l: l.get("eventType") == "recurring",
    ]
    for test in tiers[:n]:
        if not _take(near, test):
            _take(wide, test)
    # top up if a tier had nothing anywhere
    for pool in (near, wide):
        while len(picks) < n and _take(pool, lambda l: True):
            pass
    picks.sort(key=lambda t: t[1])
    return picks[:n]


# --------------------------------------------------------------------------- #
# Per-day build
# --------------------------------------------------------------------------- #
def _day_type(d: date) -> str:
    wd = d.weekday()
    if wd == 5:
        return "sat"
    if wd == 6:
        return "sun"
    return "weekday"


def _read_yesterday_ids(out_dir: Path, d: date) -> set:
    mf = out_dir / (d - timedelta(days=1)).strftime("%Y-%m-%d") / "manifest.json"
    if not mf.exists():
        return set()
    try:
        data = json.loads(mf.read_text())
        ids = set()
        for item in data.get("items", []):
            if item.get("network_type") == "post":
                ids.update(item.get("event_ids", []))
        return ids
    except Exception:
        return set()


def build_day(listings, d: date, out_dir: Path) -> dict:
    day_type = _day_type(d)
    weekend = day_type in ("sat", "sun")
    sched = SCHEDULE[day_type]
    n_stories = len(sched["stories"])
    venues = _load_venues()
    landmarks = _load_landmarks()

    day_dir = out_dir / d.strftime("%Y-%m-%d")
    day_dir.mkdir(parents=True, exist_ok=True)

    yesterday_ids = _read_yesterday_ids(out_dir, d)

    # --- roundup ---
    roundup = select_roundup(listings, d, yesterday_ids)
    occ = {l["id"]: o for l, o in roundup}
    items = []

    if roundup:
        fname = "roundup.png"
        render_roundup(day_dir / fname, [l for l, _ in roundup], occ, d, weekend, venues, landmarks)
        items.append({
            "date": d.strftime("%Y-%m-%d"),
            "time": sched["roundup"],
            "network_type": "post",
            "image_url": f"{PUBLIC_BASE}/{d.strftime('%Y-%m-%d')}/{fname}",
            "caption": build_caption("roundup", [l for l, _ in roundup], occ, d, weekend),
            "title": "This weekend in Knoxville" if weekend else "This week in Knoxville",
            "event_ids": [l["id"] for l, _ in roundup],
            "file": fname,
        })

    # --- stories ---
    used = set(occ.keys())
    stories = select_stories(listings, d, n_stories, used)
    tiers = ["big", "mid", "small"]
    for i, (l, o) in enumerate(stories):
        tier = tiers[i] if i < len(tiers) else "small"
        fname = f"story-{i + 1}.png"
        render_story(day_dir / fname, l, o, d, tier, venues, landmarks)
        story_item = {
            "date": d.strftime("%Y-%m-%d"),
            "time": sched["stories"][i],
            "network_type": "story",
            "image_url": f"{PUBLIC_BASE}/{d.strftime('%Y-%m-%d')}/{fname}",
            "caption": build_caption("story", [l], {l["id"]: o}, d, weekend),
            "title": strip_emoji(l.get("title", "")),
            "event_ids": [l["id"]],
            "file": fname,
        }
        # Verified venue handle (no '@') for the posting task to pass as an
        # Instagram user tag on the story (instagramData.carouselTags). Meta
        # supports user_tags on stories for Business accounts on a FB Page, so
        # the venue gets @mentioned + notified. Absent when there's no handle.
        sh = handle_for(l)
        if sh:
            story_item["ig_user_tags"] = [sh.lstrip("@")]
        items.append(story_item)

    manifest = {
        "generated_at": datetime.now(ET).isoformat() if ET else datetime.now().isoformat(),
        "date": d.strftime("%Y-%m-%d"),
        "timezone": "America/New_York",
        "day_type": day_type,
        "items": items,
    }
    (day_dir / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    return manifest


def build(listings, target: date, out_dir: Path) -> list:
    """Build the target day; on a Friday also build Saturday & Sunday."""
    days = [target]
    if target.weekday() == 4:  # Friday
        days += [target + timedelta(days=1), target + timedelta(days=2)]
    manifests = []
    for d in days:
        manifests.append(build_day(listings, d, out_dir))
    return manifests


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def _today_et() -> date:
    now = datetime.now(ET) if ET else datetime.now()
    return now.date()


def main(argv=None):
    ap = argparse.ArgumentParser(description="Knox Pulse social-card generator")
    ap.add_argument("--date", help="YYYY-MM-DD (default: today in America/New_York)")
    ap.add_argument("--out-dir", default=str(DEFAULT_OUT), help="output root (default social/out)")
    args = ap.parse_args(argv)

    target = datetime.strptime(args.date, "%Y-%m-%d").date() if args.date else _today_et()
    out_dir = Path(args.out_dir)
    listings = json.loads(DATA.read_text())

    manifests = build(listings, target, out_dir)
    if FONT_FALLBACK:
        print("WARNING: real Poppins TTFs missing — used a fallback font. "
              "Add social/fonts/Poppins-{Regular,SemiBold,Bold}.ttf.", file=sys.stderr)
    total = sum(len(m["items"]) for m in manifests)
    for m in manifests:
        print(f"{m['date']} ({m['day_type']}): {len(m['items'])} items -> "
              f"{out_dir / m['date']}")
    print(f"Done. {len(manifests)} day(s), {total} item(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
