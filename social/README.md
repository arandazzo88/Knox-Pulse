# social/ — cloud-built social cards (Package 5)

A GitHub Action (`.github/workflows/social-cards.yml`) runs daily at **06:00 ET**
and builds Instagram-ready images + captions from `data/listings.json`, writing
them to `social/out/<YYYY-MM-DD>/` with a `manifest.json`. Claude then schedules
them through the Metricool connector.

## Scripts

- **`render.py`** — one roundup post (1080×1350) + story cards (1080×1920).
  - weekdays: story 11:30, roundup 12:00, stories 15:00 & 19:00
  - Saturday: story 10:30, roundup 11:00, story 16:00
  - Sunday: story 10:30, roundup 11:00
  - Run on a **Friday** it also builds the Saturday and Sunday folders.
  - `python3 social/render.py [--date YYYY-MM-DD] [--out-dir DIR]`
- **`reel.py`** — Thursday 15s 1080×1920 H.264 reel at 12:30.
  - `python3 social/reel.py [--date YYYY-MM-DD] [--out-dir DIR] [--force]`

Each `manifest.json` item: `{date, time (America/New_York), network_type
("post"|"story"|"reel"), image_url (https://www.theknoxpulse.com/social/out/…),
caption}`. Captions carry a hook line, one line per event with the real
`@instagram` handle (aggregator handles excluded), the "Full calendar…" line, and
exactly 5 hashtags: `#Knoxville #KnoxvilleTN #KnoxvilleEvents #865 #KnoxPulse`.

Backgrounds use the event photo when it's a real photo (tour-art/logo hosts such
as `mlbstatic` and `ticketm.net` are skipped), else a venue photo
(`data/venues.json`, Package 7), else a Knoxville landmark (`landmarks.json`). A
navy scrim, logo badge, and the "no emoji in image text" rule keep cards legible.

## Owner to-do (optional polish)

1. **Add `social/logo.png`** — a transparent PNG logo. Until then a clean
   "KNOX PULSE" wordmark badge is drawn top-right.
2. **Fonts** — real Poppins TTFs are committed under `social/fonts/`. If they're
   ever missing, rendering falls back to a system font and prints a warning.
3. **`landmarks.json`** — Wikimedia Commons URLs are fetched at runtime; swap any
   you prefer. A failed fetch degrades to a navy gradient, never a crash.
4. `data/venues.json` (Package 7) is used automatically for venue photos once it
   exists.
