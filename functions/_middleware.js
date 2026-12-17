/**
 * Cloudflare Pages middleware.
 *
 *  - Homepage (no ?event=): injects a server-rendered <noscript> event list so
 *    non-JS crawlers, scrapers and AI agents can read every listing as plain
 *    HTML. Links point at the per-event pages (/events/<slug>).
 *  - Legacy ?event=<id> links: 301-redirect to the canonical /events/<slug>
 *    page. If the id is unknown (or anything throws) we fall through to the
 *    normal response so old shared links never break.
 */
import { slugFor } from './_shared/slug.js';
import { esc } from './_shared/occurrence.js';

export async function onRequest(context) {
  const { request, next, env } = context;
  const url = new URL(request.url);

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
