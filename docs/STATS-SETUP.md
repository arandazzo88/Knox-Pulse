# Stats setup — Package 4 page-view counter

The page-view counter in `functions/_middleware.js` records one row per HTML page
view into a Cloudflare **D1** database bound to the Pages project as `STATS`.

**It is a complete no-op until you create and bind that database.** If the `STATS`
binding is absent the middleware skips the counter silently — no fetch, no write,
no error — and the homepage SSR injection and `?event` redirect keep working
exactly as before. So the code is already safe to deploy; the steps below just
turn the counter on.

All commands run from the repo root. They need Cloudflare credentials
(`npx wrangler login`, or `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`).

## 1. Create the D1 database

```sh
npx wrangler d1 create knoxpulse_stats
```

Note the `database_id` it prints — you'll paste it into the dashboard in step 3
(or into `wrangler.toml.example` if you go the config-file route).

## 2. Create the `views` table

```sh
npx wrangler d1 execute knoxpulse_stats --remote --command "CREATE TABLE IF NOT EXISTS views (day TEXT, path TEXT, event_id TEXT, ref TEXT, count INTEGER, PRIMARY KEY (day, path, ref));"
```

Or, equivalently, put the SQL in a file and run it:

```sh
# schema.sql
CREATE TABLE IF NOT EXISTS views (
  day      TEXT,
  path     TEXT,
  event_id TEXT,
  ref      TEXT,
  count    INTEGER,
  PRIMARY KEY (day, path, ref)
);
```

```sh
npx wrangler d1 execute knoxpulse_stats --remote --file schema.sql
```

Columns: `day` = date in America/New_York (`YYYY-MM-DD`), `path` = `url.pathname`,
`event_id` = the listing id for `/events/<slug>` pages (else `NULL`), `ref` =
the Referer header's hostname or `direct`, `count` = views that day for
`(day, path, ref)`.

## 3. Bind it to the Pages project as `STATS` (recommended: dashboard)

Cloudflare dashboard → the **Knox Pulse Pages project** → **Settings** →
**Functions** → **D1 database bindings** → **Add binding**:

- **Variable name:** `STATS`
- **D1 database:** `knoxpulse_stats`

Add it to **Production** (and Preview if you want counting on preview deploys),
then redeploy (push to `main`, or "Retry deployment"). The binding appears on
`env.STATS` and the counter starts recording.

> **Do the binding in the dashboard.** Do **not** commit a `wrangler.toml` with a
> real `database_id` to this repo — a Pages build that picks up a `wrangler.toml`
> referencing a database that isn't bound can break the live deploy. If you
> prefer config-as-code, copy `wrangler.toml.example` → `wrangler.toml`, fill in
> your real `database_id`, and treat it as a deliberate, tested change (it is
> `.gitignore`-safe to keep it local). The build does not use the `.example` file.

## 4. Verify

After a deploy, visit 3 pages on the live site, then:

```sh
npx wrangler d1 execute knoxpulse_stats --remote --command "SELECT * FROM views ORDER BY day DESC, count DESC LIMIT 10;"
```

You should see rows for `/`, the event/collection pages you visited, etc.

## What is and isn't counted

- **Counted:** GET requests to `/`, `/index.html`, `/events/<slug>`, the 6
  collection routes (`/this-weekend`, `/tonight`, `/free`, `/live-music`,
  `/date-night`, `/with-kids`), `/neighborhoods/<slug>`, `/venues/<slug>`.
- **Skipped:** anything under `/api/`, static assets (`.js .css .json .png .jpg
  .jpeg .webp .svg .ico .xml .txt .webmanifest .map .ics`), requests with
  `?admin`, non-GET methods, and bot/crawler/link-preview user agents.

The write runs inside `context.waitUntil(...)` so it never blocks or delays the
response, and is wrapped in try/catch so a DB error can never surface to the user.
