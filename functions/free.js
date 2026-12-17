/**
 * /free — upcoming free Knoxville events (costScale === "Free").
 */
import {
  loadListings, renderCollectionPage, upcomingSorted, etParts,
} from './_shared/page.js';

export async function onRequest(context) {
  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  const todayISO = etParts().iso;
  const sorted = upcomingSorted(listings, todayISO, l => l.costScale === 'Free');

  const html = renderCollectionPage({
    title: 'Free events in Knoxville — Knox Pulse',
    description: 'Free things to do in Knoxville: free concerts, festivals, markets, museums and outdoor events. No-cost picks, updated weekly by Knox Pulse.',
    intro: 'Free things to do in Knoxville \u2014 concerts, festivals, markets, gallery openings and outdoor events that don\u2019t cost a thing, sorted by what\u2019s coming up next.',
    canonicalPath: '/free',
    activePath: '/free',
    source: 'free',
    listings: sorted,
    image: sorted[0] && sorted[0].image ? sorted[0].image : undefined,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
