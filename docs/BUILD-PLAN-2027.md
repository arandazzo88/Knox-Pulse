# Knox Pulse — 2027 build plan (for Claude Code)

Owner: Andrew. Written Dec 17, 2026. Goal: build everything below today, in this order.
Already done (don't redo): weekly email signup (`functions/api/subscribe.js` → Kit form 10347192),
catalog cleanup (`clean_catalog()` in `crawler/crawl.py`), filter categories, footer admin button removed.

## Ground rules

- Static site on **Cloudflare Pages**, deployed automatically from `main`. Server code lives in `functions/`.
- `data/listings.json` is the single source of truth. Keep its record shape. Never hand-edit it in bulk; change the crawler.
- `functions/_middleware.js` injects SSR HTML by replacing the exact string `<div class="grid" id="main-grid"></div>` — keep that string in `index.html` (or update the middleware in the same commit).
- Keep `_headers` CSP working. If you add a new external host, add it to the CSP in the same commit.
- Never commit secrets. Secrets go in GitHub Actions secrets or Cloudflare Pages environment variables.
- Test locally before each push: `npx wrangler pages dev .` and click through the homepage, an event, a filter, the submit form and the email signup (mock `/api/subscribe` if needed — don't create fake Kit subscribers).
- One commit per work package, pushed to `main` once it passes its checks. If a package needs something from Andrew (a secret, a dashboard click), build it so it runs safely without it, then list the step at the end.
- Brand: orange `#FF8200`, navy `#1F3A5F`, dark `#0D0D0D`, yellow `#FFEB50`; font Poppins (cards) / Inter (site). Tagline "Your guide to Knoxville's rhythm".

---

## Package 1 — Real pages for every event (highest priority)

1. Add `functions/_shared/slug.js` with one `slugFor(listing)` used everywhere: kebab-case title (max 60 chars) + `-` + first 6 chars of a hash of the id. Deterministic.
2. `functions/events/[slug].js` — server-render a full page per listing: `<title>`, meta description, canonical, Open Graph/Twitter tags with the **event's own image**, schema.org `Event` JSON-LD (reuse the next-occurrence logic from `_middleware.js`; use the listing image, not `og-image.jpg`), H1 title, date/next occurrence, time, price, venue + address + Google Maps link, description, website/Instagram links, **Add to calendar** (`/events/<slug>.ics` returning a valid iCalendar file), share button, a "More this weekend" list of 6 related upcoming events, and the email signup block (copy the `.kp-signup` markup/CSS/JS from `index.html`). Unknown slug → 404 page with links back.
3. In `_middleware.js`, 301-redirect `/?event=<id>` to `/events/<slug>`. Update the homepage SSR list and the in-app share links to use `/events/<slug>`.
4. Cards in `index.html` keep opening the modal, but the modal gets a "Open full page" link and updates the URL with `history.pushState` to `/events/<slug>` (back button closes it).

Check: every listing in `listings.json` resolves to a 200 page; Google's Rich Results Test passes on 3 sample events (paste the HTML); `.ics` imports into Apple/Google Calendar.

## Package 2 — Collection, neighborhood and venue pages

1. Same template style as Package 1, server-rendered lists, sorted by next occurrence, upcoming only:
   - `/this-weekend` (Fri–Sun of the current week; on Sun after 6pm, next weekend), `/tonight`, `/free`, `/live-music`, `/date-night` (Live Music, Comedy, Theater, Arts, Food & Drink, evening, 21+ or all ages), `/with-kids` (Family & Kids or `strollerFriendly`), `/neighborhoods/<slug>` for each neighborhood with 3+ listings.
   - `/venues/<slug>` for every venue name with 2+ listings: venue name, address, map link, Instagram/website, everything upcoming there.
   Each page: unique title + description targeting the real search ("Things to do in Knoxville this weekend"), a one-paragraph intro, the list, the signup block.
2. Homepage: add a chip row under the search bar linking to those collection pages, and make the default homepage view open on upcoming events in date order (this weekend first).

Check: each page returns 200, has a unique `<title>`, and lists only future events.

## Package 3 — Sitemap, robots, speed

1. The crawler writes `sitemap.xml` on every run: home, every event page, every collection/neighborhood/venue page, with `lastmod`. Drop expired events. Remove the hand-made one.
2. `robots.txt` points to `https://www.theknoxpulse.com/sitemap.xml`.
3. Split the inline CSS and JS out of `index.html` into `/assets/app.css` and `/assets/app.js` (cache-busted filenames or query strings, long cache headers in `_headers`). Add `loading="lazy"` and width/height to card images.

Check: Lighthouse mobile performance ≥ 85 on the homepage and an event page; no console errors.

## Package 4 — Page-view counter (so we know traffic)

1. Cloudflare D1 database `knoxpulse_stats` (create with `npx wrangler d1 create knoxpulse_stats`), table:
   `views(day TEXT, path TEXT, event_id TEXT, ref TEXT, count INTEGER, PRIMARY KEY(day,path,ref))`.
2. In `_middleware.js`, for HTML page requests only (skip bots by user-agent, skip `/api/`, assets, `?admin`), upsert `count = count + 1` using `context.waitUntil` so it never slows the page. `ref` = referrer hostname or `direct`. Bind the database as `STATS` (add `wrangler.toml` with `pages_build_output_dir = "."` and the D1 binding, or document the dashboard binding).
3. If the `STATS` binding is missing, skip silently.

Check: after deploy, visiting 3 pages adds rows (`npx wrangler d1 execute knoxpulse_stats --remote --command "select * from views order by day desc limit 10"`).

## Package 5 — Social cards built in the cloud (posting off Andrew's Mac)

Today a Claude task drives Metricool's website on Andrew's Mac. Replace the image-making part with a GitHub Action so images live at public URLs; Claude then schedules them through the Metricool connector.

1. `social/render.py` (Pillow + requests, Poppins TTFs committed under `social/fonts/`, logo from `brand/` or a copy in `social/`): picks content from `listings.json` with the same rules as today —
   - Roundup (1080×1350): 6–8 events in the next 7 days, 2–4 of them local recurring venues with a real Instagram handle; at most 3 events overlapping the previous day's roundup (read yesterday's manifest).
   - 3 stories (1080×1920): one big, one mid, one small event 1–2 days out, different venues.
   - Fridays also build Saturday (weekend roundup + 2 stories) and Sunday (Sunday + next-week roundup + 1 story).
   - Real photo backgrounds: event image if it's a real photo (skip tour art/logos — skip `mlbstatic`, `ticketm.net`, and anything the venue library marks as a logo), else the venue photo (Package 7), else a Knoxville landmark from `social/landmarks.json` (Wikimedia Commons URLs with license noted). Dark/navy scrim, logo badge top-right, no emoji in image text.
   - Writes `social/out/YYYY-MM-DD/*.png` and `manifest.json`: for each item `{date, time (America/New_York), network_type: "post"|"story"|"reel", image_url (https://www.theknoxpulse.com/social/out/...), caption}`. Captions follow today's rules: roundup hook line, one line per event with @handles from the `instagram` field only (never aggregator handles like knoxooze/knox.edm), "Full calendar + more events at the link in bio 🔗", exactly 5 hashtags: #Knoxville #KnoxvilleTN #KnoxvilleEvents #865 #KnoxPulse. Times: weekdays story 11:30, roundup 12:00, stories 15:00 and 19:00; Sat story 10:30, roundup 11:00, story 16:00; Sun story 10:30, roundup 11:00.
2. Thursdays: `social/reel.py` builds a 15-second 1080×1920 H.264 MP4 "Your Knoxville weekend" (6–8 events, 2s each, kinetic text over photos, no music) with ffmpeg; add it to the manifest as a reel at 12:30 Thursday.
3. `.github/workflows/social-cards.yml`: runs daily at 6:00 AM ET (`0 11 * * *` UTC), commits `social/out/` and deletes folders older than 14 days.

Check: run the workflow manually; open each image URL on the live site; captions have exactly 5 hashtags.

## Package 6 — Thursday email (fully automatic)

1. `newsletter/build.py`: builds "This Weekend in Knoxville" HTML from `listings.json` — 8–10 picks for Thu–Sun with photo, day/time, venue, one-line description and a link to the event page (UTM `?utm_source=newsletter`), one "free pick", one "new on Knox Pulse" venue, a "Got an event? Submit it" link, and a footer. Simple, mobile-first, inline CSS. Saves to `newsletter/out/YYYY-MM-DD.html`.
2. `newsletter/send.py`: creates a Kit broadcast with the Kit v4 API (`POST https://api.kit.com/v4/broadcasts`, header `X-Kit-Api-Key: $KIT_API_KEY`), subject like "Your Knoxville weekend: <top event> + 8 more", preview text, the HTML as content, `send_at` = Thursday 7:00 AM ET, public = true. Verify field names against Kit's current API docs before coding. If `KIT_API_KEY` is missing, build the HTML only and exit 0.
3. `.github/workflows/newsletter.yml`: Wednesdays 6:00 PM ET. Also allow manual run with a `dry_run` input.

Check: dry run produces good HTML (open it); with the key set, a scheduled broadcast appears in Kit.

## Package 7 — Better data: further ahead, real photos, quality report

1. Look further ahead: make every crawler fetch at least 60 days out where the source allows. Add crawlers (respect robots.txt and terms; skip any that block automated access) for: Bijou Theatre and Tennessee Theatre calendars, The Pilot Light, Ijams Nature Center events, Knoxville Museum of Art events. Use `save_event()` and the existing category/neighborhood helpers.
2. Venue photo library `data/venues.json`: `{venue name → {photo, photo_source, instagram, website, is_logo}}`. Seed from listings; for missing photos fetch the venue website's `og:image`. The site and `social/render.py` use it as the fallback image instead of stock photos.
3. Weekly quality report: the crawler writes `data/reports/quality-YYYY-MM-DD.md` (events added per source, junk/duplicates removed, upcoming counts for 0–7 / 8–30 / 31–60 days, listings missing photo or with descriptions under 40 characters, sources that returned 0).

Check: upcoming one-time events 8–30 days out goes well above today's 16.

## Package 8 — Organizer list for outreach

1. `scripts/organizers.py` writes `data/organizers.csv`: one row per venue/organizer with name, Instagram handle, website, neighborhood, number of listings, last event date, and a blank `email` column. Pull a contact email from the venue website's contact page when one is plainly published; leave blank otherwise. Don't guess emails.
2. Add a "Verified venue" badge to venue pages for venues listed in `data/verified-venues.json` (start empty).

## Package 9 — Submissions and security

1. After a public submission succeeds, show a thank-you panel with the future event link, a "Share it" button, and a copy-paste "Find us on Knox Pulse" badge snippet.
2. If Firebase CLI is logged in, run `firebase deploy --only firestore:rules`. Otherwise list it for Andrew.
3. Move the edit-requests admin read behind a server function (e.g. `functions/api/admin-edits.js` using the existing admin auth) and set Firestore `editRequests` read to false, so submitter contact info isn't public. Deploy rules again.

---

## What to report back to Andrew when finished

A short list: what shipped (with live URLs to try), anything skipped and why, and these remaining manual steps with exact clicks:
- Add GitHub Actions secret `KIT_API_KEY` (Kit → Settings → Developer → API key, v4).
- Cloudflare D1 binding `STATS`, if it couldn't be done from the CLI.
- Google Search Console: add `theknoxpulse.com` as a Domain property, add the TXT record in Cloudflare DNS, submit `sitemap.xml`.
- `firebase deploy --only firestore:rules`, if not done.
- Tell Claude in the Knox Pulse project chat: "the build is done" — it will switch the daily Instagram task to post from `social/out/.../manifest.json` through Metricool, and set up the monthly scorecard and outreach tasks.
