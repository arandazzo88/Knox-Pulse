/**
 * /live-music — upcoming Live Music events in Knoxville.
 */
import {
  loadListings, renderCollectionPage, upcomingSorted, etParts,
} from './_shared/page.js';

export async function onRequest(context) {
  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  const todayISO = etParts().iso;
  const sorted = upcomingSorted(listings, todayISO, l => l.category === 'Live Music');

  const html = renderCollectionPage({
    title: 'Live music in Knoxville — shows & concerts — Knox Pulse',
    description: 'Live music in Knoxville: upcoming concerts, bands, open mics and shows across downtown, the Old City and beyond. Updated weekly by Knox Pulse.',
    intro: 'Where to hear live music in Knoxville \u2014 upcoming concerts, local bands, open mics and touring acts across the city, sorted by the next show.',
    canonicalPath: '/live-music',
    activePath: '/live-music',
    source: 'live-music',
    listings: sorted,
    image: sorted[0] && sorted[0].image ? sorted[0].image : undefined,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
