/**
 * /with-kids — upcoming family-friendly events: category "Family & Kids"
 * or anything marked stroller-friendly.
 */
import {
  loadListings, renderCollectionPage, upcomingSorted, etParts,
} from './_shared/page.js';

export async function onRequest(context) {
  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  const todayISO = etParts().iso;
  const sorted = upcomingSorted(
    listings, todayISO,
    l => l.category === 'Family & Kids' || !!l.strollerFriendly
  );

  const html = renderCollectionPage({
    title: 'Family & kids events in Knoxville — Knox Pulse',
    description: 'Family-friendly things to do in Knoxville with kids: stroller-friendly festivals, markets, nature and more. Updated weekly by Knox Pulse.',
    intro: 'Family-friendly things to do in Knoxville \u2014 kid-approved festivals, markets, nature outings and stroller-friendly events, sorted by what\u2019s coming up next.',
    canonicalPath: '/with-kids',
    activePath: '/with-kids',
    source: 'with-kids',
    listings: sorted,
    image: sorted[0] && sorted[0].image ? sorted[0].image : undefined,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
