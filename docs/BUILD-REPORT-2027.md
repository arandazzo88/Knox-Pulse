# Knox Pulse 2027 build — report

Built from `docs/BUILD-PLAN-2027.md`. All nine packages are on `main`, plus a
legacy-URL redirect fix. Each package was a single commit, tested before push.
One piece (the asset split) is held in **PR #30** for browser/Lighthouse
verification before merge.

Commit range: `685d954` → `e7a0b2b` (10 commits).

---

## What shipped (live after deploy)

1. **Real page for every event** — `https://www.theknoxpulse.com/events/<slug>`
   (359 pages), each with Open Graph/Twitter tags, schema.org `Event` JSON-LD,
   and an **Add-to-calendar** `.ics` at `/events/<slug>.ics`. Legacy
   `?event=<id>` links 301 to them.
2. **Collection / venue / neighborhood pages** — `/this-weekend`, `/tonight`,
   `/free`, `/live-music`, `/date-night`, `/with-kids`, `/venues/<slug>` (venues
   with ≥2 listings), `/neighborhoods/<slug>` (≥3). Homepage gained a chip row.
3. **Sitemap + robots + speed** — the crawler writes `sitemap.xml` (425 URLs)
   every run; `robots.txt` points to it; card images are lazy-loaded with
   explicit width/height; `/assets/*` gets a long cache header.
4. **Page-view counter** — D1-backed, in `functions/_middleware.js` via
   `context.waitUntil`. A complete no-op until the `STATS` binding exists.
5. **Social cards** — `social/render.py` + `social/reel.py` + daily 06:00 ET
   workflow (`.github/workflows/social-cards.yml`). Real Poppins fonts committed;
   a text "KNOX PULSE" wordmark stands in until a real logo is added.
6. **Thursday email** — `newsletter/build.py` + `newsletter/send.py` + Wed 18:00
   ET workflow. Builds the HTML with or without the Kit API key (no key = no
   send).
7. **Better data** — every crawler reaches ≥60 days out; new crawlers for The
   Pilot Light and Knoxville Museum of Art; `data/venues.json` (123 venues) used
   as a fallback image on the site and in social cards; a weekly quality report
   at `data/reports/quality-<date>.md`.
8. **Organizer outreach** — `data/organizers.csv` (123 venues; emails blank
   unless plainly published, never guessed) + a "Verified venue" badge driven by
   `data/verified-venues.json`.
9. **Submissions + security** — a thank-you panel after a public submission
   (future event link, Share button, copy-paste "Featured on Knox Pulse" badge
   snippet); edit-request submitter PII moved behind an admin-only
   `/api/admin-edits` endpoint and `editRequests` Firestore read set to `false`.

**Plus — legacy `?event=` redirect fix:** Google has ~576 indexed `/?event=<id>`
URLs. Expired events were pruned from the catalog, so those links were falling
through to the homepage SPA (a soft-404 to Google). Now every `?event=` 301s to
a live page — resolved events to `/events/<slug>`, expired/unknown ones to the
closest live page inferred from the id (its venue page, else a neighborhood
page, else a collection page, else `/this-weekend`). No redirect lands on a 404.

---

## Review before it goes live

- **PR #30** (`claude/pkg3-asset-split`) splits the ~92 KB inline JS and ~25 KB
  inline CSS out of `index.html` into `/assets/app.js` and `/assets/app.css`
  (content-hash cache-busted, long cache). It could not be browser-tested in the
  build environment, so it is a PR, not merged. **Open the homepage in a browser,
  run Lighthouse (target ≥85 mobile on the homepage and an event page), then
  merge.**

---

## Manual steps (exact clicks)

### Turn the new features on
1. **Kit email key** — Kit → Settings → Developer → create a **v4 API key**.
   Repo → **Settings → Secrets and variables → Actions → New repository secret**
   → name `KIT_API_KEY`, value = the key. Until then the Thursday workflow builds
   the email but sends nothing.
2. **Page-view database (D1)** — follow `docs/STATS-SETUP.md`:
   `npx wrangler d1 create knoxpulse_stats`, create the `views` table (SQL in that
   doc), then Cloudflare → the Pages project → **Settings → Functions → D1
   database bindings → Add binding** → variable `STATS` → database
   `knoxpulse_stats` (Production) → redeploy.
3. **Lock submitter PII (two steps, in this order):**
   a. Firebase console → **Project settings → Service accounts → Generate new
      private key**. Cloudflare → Pages project → **Settings → Environment
      variables** → add `FIREBASE_SERVICE_ACCOUNT` (Production) = the JSON →
      redeploy (so `/api/admin-edits` can read edit requests).
   b. Then run `firebase deploy --only firestore:rules` to lock the
      `editRequests` read. Doing (a) first keeps the admin Edit-Requests tab
      working the moment the collection is locked.
4. **Social logo** — add a transparent `social/logo.png` to the repo to replace
   the text wordmark on social cards.

### SEO
5. **Google Search Console** — add `theknoxpulse.com` as a **Domain** property →
   add the TXT record it gives you in **Cloudflare → DNS** → then **Sitemaps →
   submit** `https://www.theknoxpulse.com/sitemap.xml`.

### Verify (a few minutes)
6. Paste one event page into **Google's Rich Results Test**; import one
   `/events/<slug>.ics` into Apple/Google Calendar to confirm it adds cleanly.
7. Actions → **Social Cards** and **Newsletter** → **Run workflow** once
   (newsletter as a dry run); confirm the social image URLs open on the live site
   and the email HTML looks right.

### Handoff
8. In the **Knox Pulse project chat**, tell Claude **"the build is done"** — it
   will switch the daily Instagram task to post from
   `social/out/<date>/manifest.json` through Metricool, and set up the monthly
   scorecard and outreach tasks.

### Optional / ongoing
- Populate `data/verified-venues.json` as venues get verified (add the venue name
  or its slug to the `verified` array; the badge appears automatically).
- The `email` column in `data/organizers.csv` fills in on CI runs where venue
  sites are reachable (`python3 scripts/organizers.py`).
- `developers.kit.com` was added to the Default cloud environment's allowlist (to
  read Kit's API docs during the build). Harmless; removable in environment
  settings.

---

## Could not be tested in the build environment
No browser, no `wrangler`, and the crawl sources / image hosts are firewalled
there. So these were built-and-structurally-verified and validate live:
- Lighthouse / visual check of the asset split (PR #30).
- The two new crawlers (Pilot Light, KMA) and the venue `og:image` fetch —
  validate on the next scheduled crawl (Wednesday 3pm ET).
- Google Rich Results and `.ics` calendar import (step 6).

## Safety note
Nothing on `main` needs a secret to be *safe*: the view counter no-ops without
D1, the newsletter sends nothing without `KIT_API_KEY`, `/api/admin-edits`
returns a clean 503 without the service account, and the `editRequests` rules
change only takes effect on a manual `firebase deploy`. The steps above turn
features on; they are not required to keep the site working.
