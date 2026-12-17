/**
 * /neighborhoods/<slug> — one page per Knoxville neighborhood with ≥3 listings.
 * Unknown neighborhood or below the 3-listing threshold → styled 404 (HTTP 404).
 */
import {
  loadListings, renderCollectionPage, render404, upcomingSorted,
  etParts, slugifyName,
} from '../_shared/page.js';

const MIN_LISTINGS = 3;

export async function onRequest(context) {
  let slug = (context.params && context.params.slug) || '';
  if (Array.isArray(slug)) slug = slug[slug.length - 1] || '';
  slug = decodeURIComponent(slug);

  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  // Group listings by neighborhood, resolve slug → canonical name.
  const counts = new Map();
  for (const l of listings) {
    const n = (l.neighborhood || '').trim();
    if (!n) continue;
    const s = slugifyName(n);
    if (!counts.has(s)) counts.set(s, { name: n, n: 0 });
    counts.get(s).n += 1;
  }

  const match = counts.get(slug);
  if (!match || match.n < MIN_LISTINGS) {
    return new Response(render404('Neighborhood'), {
      status: 404,
      headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300' },
    });
  }

  const name = match.name;
  const todayISO = etParts().iso;
  const sorted = upcomingSorted(
    listings, todayISO,
    l => (l.neighborhood || '').trim() === name
  );

  const html = renderCollectionPage({
    title: `${name} events — things to do in ${name}, Knoxville — Knox Pulse`,
    description: `Upcoming events in ${name}, Knoxville: live music, food & drink, festivals and more happening in the neighborhood. Updated weekly by Knox Pulse.`,
    intro: `Everything coming up in ${name}, one of Knoxville\u2019s neighborhoods \u2014 shows, food & drink, markets and more, sorted by what\u2019s happening next.`,
    canonicalPath: `/neighborhoods/${slug}`,
    activePath: '',
    source: `neighborhood-${slug}`,
    listings: sorted,
    image: sorted[0] && sorted[0].image ? sorted[0].image : undefined,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
