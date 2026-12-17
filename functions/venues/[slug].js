/**
 * /venues/<slug> — one page per venue name with ≥2 listings. Shows the venue
 * name, address, Google Maps link, Instagram/website, and everything upcoming
 * there. Unknown venue or below the 2-listing threshold → styled 404 (HTTP 404).
 */
import {
  loadListings, renderCollectionPage, render404, upcomingSorted,
  venueMetaHtml, etParts, slugifyName,
  loadVerifiedVenues, isVerifiedVenue,
} from '../_shared/page.js';

const MIN_LISTINGS = 2;

export async function onRequest(context) {
  let slug = (context.params && context.params.slug) || '';
  if (Array.isArray(slug)) slug = slug[slug.length - 1] || '';
  slug = decodeURIComponent(slug);

  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  // Group by venueName, resolve slug → canonical name.
  const groups = new Map();
  for (const l of listings) {
    const v = (l.venueName || '').trim();
    if (!v) continue;
    const s = slugifyName(v);
    if (!groups.has(s)) groups.set(s, { name: v, items: [] });
    groups.get(s).items.push(l);
  }

  const match = groups.get(slug);
  if (!match || match.items.length < MIN_LISTINGS) {
    return new Response(render404('Venue'), {
      status: 404,
      headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300' },
    });
  }

  const name = match.name;

  // Build a representative metadata record from the richest matching listings.
  const meta = { venueName: name };
  for (const l of match.items) {
    if (!meta.location && l.location) meta.location = l.location;
    if (!meta.lat && l.lat) { meta.lat = l.lat; meta.lng = l.lng; }
    if (!meta.website && l.website) meta.website = l.website;
    if (!meta.instagram && l.instagram) meta.instagram = l.instagram;
  }

  const todayISO = etParts().iso;
  const sorted = upcomingSorted(
    listings, todayISO,
    l => (l.venueName || '').trim() === name
  );

  // "✓ Verified venue" badge — only when this venue (by name or slug) is listed
  // in data/verified-venues.json. Fully guarded: any miss/error → no badge.
  let badgeHtml = '';
  try {
    const verified = await loadVerifiedVenues(context);
    if (isVerifiedVenue(verified, name, slug)) {
      badgeHtml = '<p class="verified-badge-row">'
        + '<span class="verified-badge" title="Verified venue">'
        + '<span class="vb-check" aria-hidden="true">\u2713</span> Verified venue'
        + '</span></p>';
    }
  } catch { badgeHtml = ''; }

  const html = renderCollectionPage({
    title: `${name} — events, shows & schedule — Knox Pulse`,
    description: `Upcoming events and shows at ${name} in Knoxville, TN \u2014 schedule, address and tickets. Updated weekly by Knox Pulse.`,
    intro: `Everything coming up at ${name} in Knoxville \u2014 shows, concerts and events, sorted by date. Here\u2019s where to find it and what\u2019s next.`,
    canonicalPath: `/venues/${slug}`,
    activePath: '',
    source: `venue-${slug}`,
    listings: sorted,
    metaHtml: venueMetaHtml(meta),
    image: sorted.find(l => l.image)?.image,
    badgeHtml,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
