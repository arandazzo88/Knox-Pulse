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

// Static-asset extensions we never count as HTML page views (includes .ics).
const ASSET_EXT_RE = /\.(?:js|css|json|png|jpg|jpeg|webp|svg|ico|xml|txt|webmanifest|map|ics)$/i;

// Bot / crawler / link-preview user agents we skip (case-insensitive).
const BOT_UA_RE = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|quora link preview|pinterest|vkshare|w3c_validator|whatsapp|telegrambot|discordbot|preview/i;

// The 6 collection routes that render full HTML pages.
const COLLECTION_PATHS = new Set([
  '/this-weekend', '/tonight', '/free', '/live-music', '/date-night', '/with-kids',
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

  // Legacy ?event=<id>: 301-redirect to the canonical /events/<slug> page.
  try {
    const dataResp = await env.ASSETS.fetch(
      new Request(new URL('/data/listings.json', url.origin).toString())
    );
    const listings = await dataResp.json();
    const listing = listings.find(l => l.id === eventId);

    // Unknown id → fall through to normal handling (never break old links).
    if (!listing) return next();

    const location = `/events/${slugFor(listing)}`;
    return new Response(null, {
      status: 301,
      headers: { 'Location': location, 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
    });
  } catch {
    return next();
  }
}
