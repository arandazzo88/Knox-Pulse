#!/usr/bin/env python3
"""
Knox Pulse — "This Weekend in Knoxville" Thursday email builder (Package 6).

Reads data/listings.json and builds a mobile-first, all-inline-CSS HTML email
with 8–10 upcoming picks for the coming Thursday–Sunday window, including one
clearly-marked FREE pick, one "New on Knox Pulse" venue, a "Got an event?
Submit it" link, and a Kit-compatible footer ({{ unsubscribe_url }} /
{{ address }}). Saves to newsletter/out/YYYY-MM-DD.html.

Self-contained: no third-party imports (stdlib only). The slug and
next-occurrence helpers are reimplemented here to stay byte-identical to
functions/_shared/slug.js (slugFor) and functions/_shared/occurrence.js
(getNextOccurrenceDate). Parity against the real JS module is proven by
newsletter/test_slug_parity.py.

Usage:
    python3 newsletter/build.py [--date YYYY-MM-DD] [--out DIR]

`--date` overrides "today" (useful for testing / manual weekend builds).
"""

from __future__ import annotations

import argparse
import html as _html
import json
import os
import re
import struct
from datetime import date, datetime, timedelta
from pathlib import Path

# --------------------------------------------------------------------------- #
# Paths
# --------------------------------------------------------------------------- #
HERE = Path(__file__).resolve().parent
REPO = HERE.parent
LISTINGS = REPO / "data" / "listings.json"
DEFAULT_OUT = HERE / "out"

SITE = "https://www.theknoxpulse.com"
UTM = "utm_source=newsletter"

# Brand
ORANGE = "#FF8200"
NAVY = "#1F3A5F"
DARK = "#0D0D0D"
YELLOW = "#FFEB50"
INK = "#1a1a1a"
MUTE = "#6b7280"
BG = "#f4f5f7"
CARD = "#ffffff"
FONT = "'Poppins','Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,Helvetica,sans-serif"

# Image hosts that serve tour art / logos, never real photos (mirrors
# social/render.py SKIP_IMAGE_HOSTS).
SKIP_IMAGE_HOSTS = ("mlbstatic", "ticketm.net")

NUM_PICKS = 9  # within the required 8–10 range (top event + 8 more)


# --------------------------------------------------------------------------- #
# Slug — byte-identical to functions/_shared/slug.js (proven in test_slug_parity.py)
# --------------------------------------------------------------------------- #
def _utf16_units(s):
    """String → tuple of UTF-16 code units, matching JS charCodeAt()."""
    data = str(s).encode("utf-16-le")
    return struct.unpack("<%dH" % (len(data) // 2), data) if data else ()


def fnv1a_hex(s):
    """FNV-1a 32-bit → 8 lowercase hex chars. Math.imul semantics reproduced
    by masking to 32 bits (& 0xffffffff) after each multiply."""
    h = 0x811C9DC5
    for c in _utf16_units(s):
        h ^= c
        h = (h * 0x01000193) & 0xFFFFFFFF
    return format(h, "08x")


def _kebab(s):
    """lowercase, non-alphanumerics collapsed to a single '-', ends trimmed."""
    s = ("" if s is None else str(s)).lower()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    s = re.sub(r"^-+|-+$", "", s)
    return s


def slug_for(listing):
    """kebab(title)[:60] (trailing '-' trimmed) + '-' + fnv1a_hex(id)[:6]."""
    _id = listing.get("id")
    _id = "" if _id is None else str(_id)
    base = _kebab(listing.get("title"))[:60]
    base = re.sub(r"-+$", "", base)
    if not base:
        base = "event"
    return "%s-%s" % (base, fnv1a_hex(_id)[:6])


def event_url(listing):
    return "%s/events/%s?%s" % (SITE, slug_for(listing), UTM)


# --------------------------------------------------------------------------- #
# Next-occurrence — mirrors functions/_shared/occurrence.js getNextOccurrenceDate
# (same port as social/render.py)
# --------------------------------------------------------------------------- #
_MONTHS = {m.lower(): i for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], start=1)}


def _parse_event_date(s):
    if not s:
        return None
    s = str(s).strip()
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})$", s)
    if m:
        try:
            return date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            return None
    m = re.match(r"^([A-Za-z]{3,9})\s*(\d{1,2})(?:-\d{1,2})?,?\s*(\d{4})$", s)
    if m:
        mon = _MONTHS.get(m.group(1)[:3].lower())
        if mon:
            try:
                return date(int(m.group(3)), mon, int(m.group(2)))
            except ValueError:
                return None
    return None


def _combine(d, start_time, default="12:00"):
    t = (start_time or default or default).strip() if (start_time or default) else default
    m = re.match(r"^(\d{1,2}):(\d{2})", t or default)
    hh, mm = (int(m.group(1)), int(m.group(2))) if m else (12, 0)
    return datetime(d.year, d.month, d.day, hh, mm)


def next_occurrence(listing, today):
    """Datetime of the next occurrence on/after `today`, or None."""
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
        dow = (d.weekday() + 1) % 7      # JS getDay(): Sun=0..Sat=6
        dom = d.day
        month = d.month - 1              # JS getMonth(): 0-indexed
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


def occurrence_in_window(listing, start_d, end_d):
    """First occurrence datetime within [start_d, end_d] inclusive, or None."""
    occ = next_occurrence(listing, start_d)
    if occ is None:
        return None
    if start_d <= occ.date() <= end_d:
        return occ
    return None


# --------------------------------------------------------------------------- #
# Formatting helpers
# --------------------------------------------------------------------------- #
def esc(s):
    return _html.escape("" if s is None else str(s), quote=True)


def is_free(listing):
    cs = (listing.get("costScale") or "").strip().lower()
    price = (listing.get("price") or "").strip().lower()
    if cs == "free":
        return True
    if "free" in price or price in ("$0", "0", "$0.00"):
        return True
    return False


def real_photo(listing):
    """Return the event image URL if it's a usable photo, else ''."""
    url = (listing.get("image") or "").strip()
    if not url:
        return ""
    low = url.lower()
    if any(h in low for h in SKIP_IMAGE_HOSTS):
        return ""
    return url


def day_time_label(occ):
    """'Fri, Dec 19 · 8:00 PM' (time dropped when unknown)."""
    day = occ.strftime("%a, %b %-d")
    # 10:00 default used by venues / missing times → treat as "all day"-ish.
    if occ.hour == 0 and occ.minute == 0:
        return day
    t = occ.strftime("%-I:%M %p") if occ.minute else occ.strftime("%-I %p")
    return "%s · %s" % (day, t)


_SENT_RE = re.compile(r"^(.+?[.!?])(\s|$)")


def one_liner(listing, limit=120):
    """A single clean sentence/line describing the event."""
    desc = (listing.get("description") or "").strip()
    desc = re.sub(r"\s+", " ", desc)
    if desc:
        m = _SENT_RE.match(desc)
        line = m.group(1) if m and len(m.group(1)) <= limit else desc
        if len(line) > limit:
            line = line[:limit - 1].rstrip() + "\u2026"
        return line
    # Fallback from structured fields.
    bits = []
    cat = listing.get("category")
    if cat:
        bits.append(str(cat))
    nb = listing.get("neighborhood")
    if nb:
        bits.append("in %s" % nb)
    return " ".join(bits) or "An event worth your weekend."


def venue_of(listing):
    return (listing.get("venueName") or listing.get("neighborhood") or "Knoxville").strip()


# --------------------------------------------------------------------------- #
# Selection
# --------------------------------------------------------------------------- #
def weekend_window(today):
    """(thursday, sunday) for the weekend covered by the Thursday email."""
    days_to_thu = (3 - today.weekday()) % 7  # Mon=0..Sun=6; Thu=3
    thu = today + timedelta(days=days_to_thu)
    return thu, thu + timedelta(days=3)


def _day_pools(rows, start_d):
    """Group (occ, listing) rows into day-keyed lists, chronological within a
    day, ordered Thu, Fri, Sat, Sun (relative to the weekend start)."""
    pools = {}
    for occ, l in rows:
        pools.setdefault((occ.date() - start_d).days, []).append((occ, l))
    for k in pools:
        # Photos first (prettier email), then chronological within the day.
        pools[k].sort(key=lambda t: (0 if real_photo(t[1]) else 1, t[0],
                                     str(t[1].get("title", ""))))
    return pools


def _round_robin(pools, want, used_ids, used_venue):
    """Pull up to `want` picks, cycling days 0..3 for an even Thu→Sun spread,
    skipping already-used ids and repeat venues."""
    picks = []
    progressed = True
    while len(picks) < want and progressed:
        progressed = False
        for day in (0, 1, 2, 3):
            if len(picks) >= want:
                break
            pool = pools.get(day) or []
            while pool:
                occ, l = pool.pop(0)
                if l.get("id") in used_ids:
                    continue
                v = venue_of(l).lower()
                if v in used_venue:
                    continue
                picks.append({"listing": l, "occ": occ})
                used_ids.add(l.get("id"))
                used_venue.add(v)
                progressed = True
                break
    return picks


def select_picks(listings, today):
    """Return (picks, start_d, end_d).

    picks is 8–10 cards: real dated happenings in the weekend window, spread
    Thu→Sun and led by one-time events (concerts, shows, markets) over
    recurring daily specials, with exactly one flagged `free`; then a single
    `new` venue spotlight ("New on Knox Pulse") last. Distinct venues
    preferred."""
    start_d, end_d = weekend_window(today)

    onetime, recurring, venues = [], [], []
    for l in listings:
        occ = occurrence_in_window(l, start_d, end_d)
        if occ is None:
            continue
        et = l.get("eventType")
        if et == "venue":
            venues.append((occ, l))
        elif et == "one-time":
            onetime.append((occ, l))
        else:
            recurring.append((occ, l))
    venues.sort(key=lambda t: (t[0], str(t[1].get("title", ""))))

    target_dated = NUM_PICKS - 1  # reserve one slot for the venue spotlight
    used_ids, used_venue = set(), set()

    # 1) Prefer one-time events, spread evenly across the four days.
    picks = _round_robin(_day_pools(onetime, start_d), target_dated, used_ids, used_venue)

    # 2) Fill any shortfall from recurring events (also spread by day).
    if len(picks) < target_dated:
        picks += _round_robin(_day_pools(recurring, start_d),
                              target_dated - len(picks), used_ids, used_venue)

    # 3) Last resort: allow repeat venues to reach the minimum of 8.
    if len(picks) < min(8, target_dated):
        for occ, l in sorted(onetime + recurring, key=lambda t: (t[0], str(t[1].get("title", "")))):
            if len(picks) >= target_dated or l.get("id") in used_ids:
                continue
            picks.append({"listing": l, "occ": occ})
            used_ids.add(l.get("id"))

    # 4) Guarantee a FREE pick (swap one in if none selected, keeping the spread).
    if not any(is_free(p["listing"]) for p in picks):
        pool = sorted((r for r in (onetime + recurring) if is_free(r[1])
                       and r[1].get("id") not in used_ids),
                      key=lambda t: (t[0], str(t[1].get("title", ""))))
        if pool:
            occ, l = pool[0]
            if picks:
                dropped = picks.pop()
                used_ids.discard(dropped["listing"].get("id"))
            picks.append({"listing": l, "occ": occ})
            used_ids.add(l.get("id"))
    for p in picks:
        if is_free(p["listing"]):
            p["free"] = True
            break  # mark exactly one

    # Chronological order for a natural Thu→Sun read.
    picks.sort(key=lambda p: (p["occ"], str(p["listing"].get("title", ""))))

    # 5) One "New on Knox Pulse" venue spotlight, appended last (prefer a photo).
    spotlight = next(((o, l) for o, l in venues
                      if l.get("id") not in used_ids and real_photo(l)), None)
    if spotlight is None:
        spotlight = next(((o, l) for o, l in venues
                          if l.get("id") not in used_ids), None)
    if spotlight is not None:
        occ, l = spotlight
        picks.append({"listing": l, "occ": occ, "new": True})
        used_ids.add(l.get("id"))

    return picks, start_d, end_d


# --------------------------------------------------------------------------- #
# HTML rendering (tables + inline CSS for email clients)
# --------------------------------------------------------------------------- #
def _badge(text, bg, fg="#ffffff"):
    return (
        '<span style="display:inline-block;background:%s;color:%s;'
        'font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;'
        'padding:3px 8px;border-radius:999px;margin:0 6px 6px 0;">%s</span>'
        % (bg, fg, esc(text))
    )


def render_card(pick):
    l = pick["listing"]
    occ = pick["occ"]
    url = event_url(l)
    img = real_photo(l)
    emoji = (l.get("emoji") or "").strip()

    badges = ""
    if pick.get("free"):
        badges += _badge("\U0001F3AB Free pick", "#15803d")
    if pick.get("new"):
        badges += _badge("\u2728 New on Knox Pulse", ORANGE, DARK)

    # Photo (full-bleed within the card) or a brand gradient fallback.
    if img:
        photo = (
            '<a href="%s" style="text-decoration:none;">'
            '<img src="%s" width="600" alt="%s" '
            'style="display:block;width:100%%;max-width:600px;height:auto;'
            'border-radius:12px 12px 0 0;border:0;outline:none;" /></a>'
            % (url, esc(img), esc(l.get("title")))
        )
    else:
        photo = (
            '<a href="%s" style="text-decoration:none;">'
            '<div style="background:%s;border-radius:12px 12px 0 0;height:120px;'
            'line-height:120px;text-align:center;color:%s;font-size:44px;">%s</div></a>'
            % (url, NAVY, YELLOW, esc(emoji or "\U0001F39F"))
        )

    venue = esc(venue_of(l))
    if pick.get("new") and l.get("eventType") == "venue":
        when = "Open this weekend"
    else:
        when = esc(day_time_label(occ))
    desc = esc(one_liner(l))
    cost = ""
    price = (l.get("price") or "").strip()
    if is_free(l):
        cost = " &middot; <span style=\"color:#15803d;font-weight:700;\">Free</span>"
    elif price:
        cost = " &middot; %s" % esc(price)

    return (
        '<table role="presentation" width="100%%" cellpadding="0" cellspacing="0" '
        'style="background:%s;border-radius:12px;overflow:hidden;'
        'box-shadow:0 1px 3px rgba(15,23,42,.10);margin:0 0 18px 0;">'
        '<tr><td style="padding:0;">%s</td></tr>'
        '<tr><td style="padding:16px 18px 18px 18px;font-family:%s;">'
        '%s'
        '<div style="font-size:12px;font-weight:700;color:%s;text-transform:uppercase;'
        'letter-spacing:.05em;margin:0 0 6px 0;">%s%s</div>'
        '<a href="%s" style="color:%s;font-size:19px;font-weight:700;line-height:1.25;'
        'text-decoration:none;display:block;margin:0 0 4px 0;">%s</a>'
        '<div style="font-size:14px;color:%s;font-weight:600;margin:0 0 8px 0;">%s</div>'
        '<div style="font-size:14px;color:#374151;line-height:1.5;margin:0 0 12px 0;">%s</div>'
        '<a href="%s" style="display:inline-block;background:%s;color:%s;font-size:13px;'
        'font-weight:700;text-decoration:none;padding:9px 16px;border-radius:999px;">'
        'See details &rarr;</a>'
        '</td></tr></table>'
        % (CARD, photo, FONT,
           badges,
           ORANGE, when, cost,
           url, NAVY, esc(l.get("title")),
           MUTE, venue,
           desc,
           url, ORANGE, DARK)
    )


def render_html(picks, start_d, end_d, today):
    range_label = "%s \u2013 %s" % (start_d.strftime("%a, %b %-d"), end_d.strftime("%a, %b %-d"))
    top = picks[0]["listing"].get("title") if picks else "Knoxville"
    preview = "%d things to do in Knoxville this weekend \u2014 %s." % (len(picks), range_label)
    submit_url = "%s/?%s#submit" % (SITE, UTM)
    year = today.year

    cards = "".join(render_card(p) for p in picks)

    return """<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="color-scheme" content="light only" />
<meta name="x-apple-disable-message-reformatting" />
<title>This Weekend in Knoxville</title>
</head>
<body style="margin:0;padding:0;background:{BG};">
<!-- preview text -->
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:{BG};font-size:1px;line-height:1px;">{PREVIEW}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:{BG};">
<tr><td align="center" style="padding:0 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;margin:0 auto;">

  <!-- Header -->
  <tr><td style="padding:24px 4px 8px 4px;font-family:{FONT};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      <td style="font-size:24px;font-weight:800;color:{NAVY};letter-spacing:-.01em;">
        Knox<span style="color:{ORANGE};">Pulse</span>
      </td>
      <td align="right" style="font-size:12px;color:{MUTE};font-weight:600;">Your guide to Knoxville&rsquo;s rhythm</td>
    </tr></table>
  </td></tr>

  <!-- Hero -->
  <tr><td style="padding:12px 4px 6px 4px;font-family:{FONT};">
    <div style="background:{NAVY};border-radius:14px;padding:22px 20px;">
      <div style="color:{YELLOW};font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;margin:0 0 6px 0;">This Weekend in Knoxville</div>
      <div style="color:#ffffff;font-size:26px;font-weight:800;line-height:1.2;margin:0 0 6px 0;">{RANGE}</div>
      <div style="color:#cbd5e1;font-size:14px;line-height:1.5;">{COUNT} handpicked things to do, Thursday through Sunday. Grab a friend and go.</div>
    </div>
  </td></tr>

  <!-- Picks -->
  <tr><td style="padding:18px 4px 0 4px;">
    {CARDS}
  </td></tr>

  <!-- Submit CTA -->
  <tr><td style="padding:6px 4px 10px 4px;font-family:{FONT};">
    <div style="background:{YELLOW};border-radius:14px;padding:20px;text-align:center;">
      <div style="color:{DARK};font-size:18px;font-weight:800;margin:0 0 4px 0;">Got an event?</div>
      <div style="color:#3f3f46;font-size:14px;line-height:1.5;margin:0 0 14px 0;">Running a show, market, or meetup? Get it in front of Knoxville &mdash; it&rsquo;s free.</div>
      <a href="{SUBMIT}" style="display:inline-block;background:{DARK};color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:999px;">Submit it &rarr;</a>
    </div>
  </td></tr>

  <!-- Footer -->
  <tr><td style="padding:22px 16px 40px 16px;font-family:{FONT};text-align:center;">
    <div style="font-size:16px;font-weight:800;color:{NAVY};margin:0 0 4px 0;">Knox<span style="color:{ORANGE};">Pulse</span></div>
    <div style="font-size:13px;color:{MUTE};line-height:1.6;margin:0 0 10px 0;">
      <a href="{SITE}/?{UTM}" style="color:{MUTE};text-decoration:underline;">theknoxpulse.com</a>
      &nbsp;&bull;&nbsp;
      <a href="{SITE}/this-weekend?{UTM}" style="color:{MUTE};text-decoration:underline;">This weekend</a>
      &nbsp;&bull;&nbsp;
      <a href="{SITE}/free?{UTM}" style="color:{MUTE};text-decoration:underline;">Free</a>
    </div>
    <div style="font-size:12px;color:#9ca3af;line-height:1.6;">
      You&rsquo;re getting this because you signed up for the Knox Pulse weekend email.<br/>
      <a href="{{{{ unsubscribe_url }}}}" style="color:#9ca3af;text-decoration:underline;">Unsubscribe</a> anytime.<br/>
      {{{{ address }}}}<br/>
      &copy; {YEAR} Knox Pulse
    </div>
  </td></tr>

</table>
</td></tr>
</table>
</body>
</html>
""".format(
        BG=BG, PREVIEW=esc(preview), FONT=FONT, NAVY=NAVY, ORANGE=ORANGE,
        YELLOW=YELLOW, DARK=DARK, MUTE=MUTE, RANGE=esc(range_label),
        COUNT=len(picks), CARDS=cards, SUBMIT=esc(submit_url), SITE=SITE,
        UTM=UTM, YEAR=year,
    )


# --------------------------------------------------------------------------- #
# Public API
# --------------------------------------------------------------------------- #
def load_listings(path=LISTINGS):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def build_newsletter(today=None, listings=None):
    """Build the email. Returns dict with date_str, html, subject,
    preview_text, picks, window. Pure — does not write to disk."""
    if today is None:
        today = date.today()
    if listings is None:
        listings = load_listings()

    picks, start_d, end_d = select_picks(listings, today)
    if not picks:
        raise RuntimeError("No upcoming events found for the weekend window "
                           "%s..%s" % (start_d, end_d))

    html = render_html(picks, start_d, end_d, today)
    # Headline: prefer an eye-catching one-time event with a real photo; else
    # the first non-venue pick; else the first pick.
    non_venue = [p for p in picks if not p.get("new")]
    headline = next((p for p in non_venue
                     if p["listing"].get("eventType") == "one-time" and real_photo(p["listing"])),
                    non_venue[0] if non_venue else picks[0])
    top_title = headline["listing"].get("title", "Knoxville")
    more = max(len(picks) - 1, 0)
    subject = "Your Knoxville weekend: %s + %d more" % (top_title, more)
    range_label = "%s \u2013 %s" % (start_d.strftime("%a, %b %-d"),
                                    end_d.strftime("%a, %b %-d"))
    preview_text = "%d things to do in Knoxville this weekend \u2014 %s." % (
        len(picks), range_label)

    # send_at / published anchor: the coming Thursday (start of window) at 07:00.
    return {
        "date_str": start_d.strftime("%Y-%m-%d"),
        "weekend_start": start_d,
        "weekend_end": end_d,
        "html": html,
        "subject": subject,
        "preview_text": preview_text,
        "picks": picks,
    }


def save_newsletter(result, out_dir=DEFAULT_OUT):
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / ("%s.html" % result["date_str"])
    path.write_text(result["html"], encoding="utf-8")
    return path


def main(argv=None):
    ap = argparse.ArgumentParser(description="Build the Thursday Knox Pulse email.")
    ap.add_argument("--date", help="Override 'today' (YYYY-MM-DD) for the build.")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="Output directory.")
    args = ap.parse_args(argv)

    today = date.today()
    if args.date:
        today = datetime.strptime(args.date, "%Y-%m-%d").date()

    result = build_newsletter(today=today)
    path = save_newsletter(result, args.out)
    print("Built newsletter for weekend %s \u2013 %s" % (
        result["weekend_start"], result["weekend_end"]))
    print("  picks:    %d" % len(result["picks"]))
    print("  subject:  %s" % result["subject"])
    print("  preview:  %s" % result["preview_text"])
    print("  saved to: %s" % path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
