/**
 * /tonight — upcoming events occurring today (ET).
 */
import {
  loadListings, renderCollectionPage, upcomingSorted,
  etParts, firstOccInRange,
} from './_shared/page.js';

export async function onRequest(context) {
  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  const todayISO = etParts().iso;
  const occFor = l => firstOccInRange(l, todayISO, todayISO);
  // Scheduled events first, then ongoing venues/places open tonight.
  const dated = upcomingSorted(listings, todayISO, l => l.eventType !== 'venue', occFor);
  const venues = upcomingSorted(listings, todayISO, l => l.eventType === 'venue', occFor);
  const sorted = [...dated, ...venues];

  const html = renderCollectionPage({
    title: 'Things to do in Knoxville tonight — Knox Pulse',
    description: 'What\u2019s happening in Knoxville tonight: live music, trivia, shows, and places to go right now. Updated every week by Knox Pulse.',
    intro: 'Looking for something to do in Knoxville tonight? Here\u2019s everything on the calendar today \u2014 shows, live music, trivia and open venues \u2014 sorted by start time.',
    canonicalPath: '/tonight',
    activePath: '/tonight',
    source: 'tonight',
    listings: sorted,
    occFor,
    image: sorted.find(l => l.image)?.image,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
