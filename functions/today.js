/**
 * /today — everything happening in Knoxville TODAY (ET): all of today's
 * events, daytime through evening, plus venues open today. This is the
 * comprehensive all-day view; /tonight narrows to the evening.
 */
import {
  loadListings, renderCollectionPage, upcomingSorted,
  etParts, firstOccInRange,
} from './_shared/page.js';
import { loadFeaturedOverlay, applyFeaturedOverlay } from './_shared/featured.js';

export async function onRequest(context) {
  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  // Merge the public Firestore sponsor overlay so paid/admin-featured events
  // are pinned to the top of the write-up. Defensive: a no-op on any failure.
  try { applyFeaturedOverlay(listings, await loadFeaturedOverlay(context)); } catch { /* ignore */ }

  const todayISO = etParts().iso;
  const occFor = l => firstOccInRange(l, todayISO, todayISO);
  // Scheduled events first (soonest), then ongoing venues/places open today.
  const dated = upcomingSorted(listings, todayISO, l => l.eventType !== 'venue', occFor);
  const venues = upcomingSorted(listings, todayISO, l => l.eventType === 'venue', occFor);
  const sorted = [...dated, ...venues];

  const html = renderCollectionPage({
    title: 'Things to do in Knoxville today — Knox Pulse',
    description: 'Everything happening in Knoxville today: live music, festivals, markets, family fun and places to go, from morning to night. Updated every week by Knox Pulse.',
    intro: 'Everything happening in Knoxville today \u2014 daytime markets and festivals through evening shows and live music, all in one place and sorted by start time.',
    canonicalPath: '/today',
    activePath: '/today',
    source: 'today',
    digest: true,
    scopeLabel: 'today',
    listings: sorted,
    occFor,
    image: sorted.find(l => l.image)?.image,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
