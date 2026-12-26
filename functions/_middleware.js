/**
 * Cloudflare Pages middleware.
 *
 *  - Homepage (no ?event=): injects a server-rendered <noscript> event list so
 *    non-JS crawlers, scrapers and AI agents can read every listing as plain
 *    HTML. Links point at the per-event pages (/events/<slug>).
 *  - Legacy ?event=<id> links: 301-redirect to the canonical /events/<slug>
 *    page. If the id is unknown (or anything throws) we fall through to the
 *    normal response so old shared links never break.
 *  - Page-view counter: a pure additive side-effect. For HTML page requests it
 *    upserts a row into the D1 database bound as `env.STATS`, using
 *    `context.waitUntil` so it NEVER blocks or delays the response. If the
 *    binding is absent it is a complete no-op (no fetch, no throw). It does not
 *    touch, consume or alter the response in any way — see countView().
 */
import { slugFor, findListingBySlug } from './_shared/slug.js';
import { esc } from './_shared/occurrence.js';
import { slugifyName } from './_shared/page.js';

// ── Legacy ?event=<id> → closest live page ────────────────────────────────────
// Google has ~576 indexed /?event=<id> URLs, many for events that have since
// expired and been pruned from the catalog. Every one must 301 to a real page
// (never fall through to the 200 SPA, which Google reads as a soft-404). When
// the id still resolves we send it to /events/<slug>; otherwise we infer the
// closest live page from the id string itself (the import_* ids carry the
// venue/title) and only ever target pages that exist.

// Generic words that shouldn't drive a venue/neighborhood/category match.
const REDIR_STOP = new Set([
  'the','and','for','with','featuring','feat','presents','vs','plus','at','of','a','an','in','on','to',
  'knoxville','knox','event','events','live','night','nights','day','days','show','shows','tour','cal',
]);
// Category keyword → collection page (all collection routes always return 200).
const REDIR_CATEGORY = [
  [/\b(music|concert|band|dj|jazz|blues|bluegrass|symphony|orchestra|songwriter|acoustic|rock|indie|punk|metal|rap|hiphop|hip-hop|karaoke|open-mic|open mic)\b/, '/live-music'],
  [/\b(kid|kids|family|families|toddler|stroller|storytime|child|children|puppet)\b/, '/with-kids'],
  [/\b(comedy|standup|stand-up|improv|date|romantic|wine|cocktail|dinner|brunch|tasting|drag)\b/, '/date-night'],
  [/\bfree\b/, '/free'],
];

/** Turn a legacy event id into lowercase keyword text (strip prefixes/dates/hashes). */
function redirTokensText(id) {
  let t = String(id || '').toLowerCase();
  t = t.replace(/^(import|crawled|org|custom)[_-]/, '');     // id prefixes
  t = t.replace(/[_-]cal$/, '');                             // trailing _cal
  t = t.replace(/\b\d{4}[_-]?\d{2}[_-]?\d{2}\b/g, ' ');      // YYYYMMDD / YYYY-MM-DD
  t = t.replace(/\b[0-9a-f]{8,}\b/g, ' ');                   // hex hashes / long numbers
  t = t.replace(/[^a-z0-9]+/g, ' ').trim();
  return t;
}
function redirSignificantTokens(text) {
  return new Set(String(text).split(' ').filter(w => w.length >= 4 && !REDIR_STOP.has(w)));
}

/**
 * Closest existing page for an unknown/expired event id. Only returns paths that
 * resolve: a venue page (needs ≥2 listings), a neighborhood page (≥3), a
 * collection page (always 200), or /this-weekend as the topical default.
 */
function closestPageForUnknownEvent(eventId, listings) {
  const idText = redirTokensText(eventId);
  const idTokens = redirSignificantTokens(idText);

  // Qualifying venues (≥2 listings) and neighborhoods (≥3) — mirrors the routes.
  const venues = new Map(), nbhds = new Map();
  for (const l of listings) {
    const v = (l.venueName || '').trim();
    if (v) { const s = slugifyName(v); const g = venues.get(s) || { name: v, slug: s, n: 0 }; g.n++; venues.set(s, g); }
    const n = (l.neighborhood || '').trim();
    if (n) { const s = slugifyName(n); const g = nbhds.get(s) || { name: n, slug: s, n: 0 }; g.n++; nbhds.set(s, g); }
  }

  const bestMatch = (groups, minN) => {
    let best = null, bestScore = 0;
    for (const g of groups.values()) {
      if (g.n < minN) continue;
      const nameTokens = redirSignificantTokens(g.slug.replace(/-/g, ' '));
      let score = 0;
      for (const w of nameTokens) if (idTokens.has(w)) score += w.length;
      if (score > bestScore) { bestScore = score; best = g; }
    }
    return bestScore >= 4 ? best : null;   // require a real (≥4-char) token hit
  };

  const venueHit = bestMatch(venues, 2);
  if (venueHit) return `/venues/${venueHit.slug}`;
  const nbhdHit = bestMatch(nbhds, 3);
  if (nbhdHit) return `/neighborhoods/${nbhdHit.slug}`;
  for (const [re, path] of REDIR_CATEGORY) if (re.test(idText)) return path;
  return '/this-weekend';                  // topical catch-all (always 200)
}

// Static-asset extensions we never count as HTML page views (includes .ics).
const ASSET_EXT_RE = /\.(?:js|css|json|png|jpg|jpeg|webp|svg|ico|xml|txt|webmanifest|map|ics)$/i;

// Bot / crawler / link-preview user agents we skip (case-insensitive).
const BOT_UA_RE = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|quora link preview|pinterest|vkshare|w3c_validator|whatsapp|telegrambot|discordbot|preview/i;

// The 6 collection routes that render full HTML pages.
const COLLECTION_PATHS = new Set([
  '/this-weekend', '/today', '/tonight', '/free', '/live-music', '/date-night', '/with-kids',
]);

/** True if `pathname` is one of our server-rendered HTML pages. */
function isHtmlPagePath(pathname) {
  if (pathname === '/' || pathname === '/index.html') return true;
  if (COLLECTION_PATHS.has(pathname)) return true;
  if (/^\/events\/[^/]+$/.test(pathname)) return true;
  if (/^\/neighborhoods\/[^/]+$/.test(pathname)) return true;
  if (/^\/venues\/[^/]+$/.test(pathname)) return true;
  return false;
}

/** True if this request is a GET to an HTML page we should count. */
function shouldCount(request, url) {
  if (request.method !== 'GET') return false;
  const pathname = url.pathname;
  if (pathname.startsWith('/api/')) return false;      // skip API routes
  if (ASSET_EXT_RE.test(pathname)) return false;       // skip static assets + .ics
  if (url.searchParams.has('admin')) return false;     // skip ?admin
  const ua = request.headers.get('user-agent') || '';
  if (BOT_UA_RE.test(ua)) return false;                // skip bots/crawlers
  return isHtmlPagePath(pathname);                     // only our HTML pages
}

/** Today in America/New_York as "YYYY-MM-DD". */
function etDayISO(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const p = {};
  for (const part of fmt.formatToParts(date)) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * Record one page view into the D1 `views` table. Completely additive: it never
 * reads/consumes/alters the response, and all its work runs inside
 * context.waitUntil so it can never block or delay the page. Any DB/fetch error
 * is swallowed so it can never surface to the user. A no-op when env.STATS is
 * undefined (no fetch, no throw) or when the request isn't a countable HTML page.
 */
function countView(context, url) {
  const { request, env } = context;
  if (!env || !env.STATS) return;            // no binding → silent no-op, no fetch
  if (!shouldCount(request, url)) return;

  const path = url.pathname;

  // Referer hostname, or 'direct' when absent/unparseable.
  let ref = 'direct';
  const referer = request.headers.get('referer');
  if (referer) {
    try {
      const h = new URL(referer).hostname;
      if (h) ref = h;
    } catch { /* keep 'direct' */ }
  }

  const eventSlugMatch = path.match(/^\/events\/([^/]+)$/);

  context.waitUntil((async () => {
    try {
      const day = etDayISO();

      // event_id: resolve the slug → listing id for /events/<slug>; else null.
      let eventId = null;
      if (eventSlugMatch) {
        const resp = await env.ASSETS.fetch(
          new Request(new URL('/data/listings.json', url.origin).toString())
        );
        const listings = await resp.json();
        const listing = findListingBySlug(listings, eventSlugMatch[1]);
        if (listing) eventId = listing.id;
      }

      const sql = 'INSERT INTO views (day, path, event_id, ref, count) VALUES (?, ?, ?, ?, 1) ' +
        'ON CONFLICT(day, path, ref) DO UPDATE SET count = count + 1';
      await env.STATS.prepare(sql).bind(day, path, eventId, ref).run();
    } catch { /* never surface DB/fetch errors to the user */ }
  })());
}

export async function onRequest(context) {
  const { request, next, env } = context;
  const url = new URL(request.url);

  // Page-view counter: a pure additive side-effect. It uses context.waitUntil
  // internally and never touches the response, so the existing SSR-injection,
  // ?event redirect and next() fallthrough below behave exactly as before.
  countView(context, url);

  // Only handle requests for the root HTML page — skip all static assets
  // (JSON, images, JS, CSS) so fetch('/data/listings.json') gets real JSON.
  const pathname = url.pathname;
  if (pathname !== '/' && pathname !== '/index.html') return next();

  const eventId = url.searchParams.get('event');

  // Main page (no ?event=): inject a server-rendered event list so non-JS
  // crawlers, scrapers, and AI agents can read all listings as plain HTML.
  if (!eventId) {
    try {
      const [indexResp, dataResp] = await Promise.all([
        env.ASSETS.fetch(new Request(new URL('/', url.origin).toString())),
        env.ASSETS.fetch(new Request(new URL('/data/listings.json', url.origin).toString())),
      ]);
      const listings = await dataResp.json();
      let html = await indexResp.text();

      const items = listings.map(l => {
        const evUrl = `https://www.theknoxpulse.com/events/${slugFor(l)}`;
        return `<li><a href="${evUrl}"><strong>${esc(l.title)}</strong></a> — ${esc(l.category)}` +
          (l.neighborhood ? ` · ${esc(l.neighborhood)}` : '') +
          (l.location ? ` · ${esc(l.location)}` : '') +
          (l.description ? `<br>${esc(l.description.slice(0,200))}` : '') +
          `</li>`;
      }).join('\n');

      const ssrBlock = `<noscript><section id="ssr-listings" style="max-width:860px;margin:2rem auto;padding:1rem;font-family:sans-serif;">` +
        `<h1>Knox Pulse — Knoxville Events</h1>` +
        `<p>${listings.length} Knoxville events, weekly nights out and places to go \u2014 updated every week.</p>` +
        `<p>Browse: <a href="/this-weekend">Things to do this weekend</a> · <a href="/today">Today</a> · <a href="/tonight">Tonight</a> · <a href="/free">Free</a> · <a href="/live-music">Live music</a> · <a href="/with-kids">With kids</a> · <a href="/date-night">Date night</a></p>` +
        `<ul style="line-height:2;">${items}</ul>` +
        `</section></noscript>`;

      html = html.replace('<div class="grid" id="main-grid"></div>',
        `<div class="grid" id="main-grid"></div>${ssrBlock}`);

      return new Response(html, {
        headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' }
      });
    } catch {
      return next();
    }
  }

  // Legacy ?event=<id>: 301-redirect to the canonical /events/<slug> page when
  // the id still resolves, otherwise to the closest live page (never fall
  // through to the 200 SPA, which Google treats as a soft-404).
  try {
    const dataResp = await env.ASSETS.fetch(
      new Request(new URL('/data/listings.json', url.origin).toString())
    );
    const listings = await dataResp.json();
    const listing = listings.find(l => l.id === eventId);

    const location = listing
      ? `/events/${slugFor(listing)}`
      : closestPageForUnknownEvent(eventId, listings);

    return new Response(null, {
      status: 301,
      headers: { 'Location': location, 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
    });
  } catch {
    // Last-resort safety only: if the data fetch itself throws, don't error.
    return next();
  }
}
