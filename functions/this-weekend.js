/**
 * /this-weekend — upcoming events happening Fri–Sun of the current weekend
 * (ET). On Sunday after 6pm ET, shows next weekend instead.
 */
import {
  loadListings, renderCollectionPage, upcomingSorted,
  etParts, weekendRange, firstOccInRange,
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
  const { start, end } = weekendRange();
  const occFor = l => firstOccInRange(l, start, end);
  // Scheduled events first (soonest), then ongoing venues/places.
  const dated = upcomingSorted(listings, todayISO, l => l.eventType !== 'venue', occFor);
  const venues = upcomingSorted(listings, todayISO, l => l.eventType === 'venue', occFor);
  const sorted = [...dated, ...venues];

  const html = renderCollectionPage({
    title: 'Things to do in Knoxville this weekend — Knox Pulse',
    description: 'The best Knoxville events this weekend: live music, festivals, markets, family fun and more. Updated every week by Knox Pulse.',
    intro: 'Everything happening in Knoxville this weekend — concerts, festivals, markets, outdoor adventures and more, all in one place and sorted by when they start.',
    canonicalPath: '/this-weekend',
    activePath: '/this-weekend',
    source: 'this-weekend',
    digest: true,
    scopeLabel: 'this weekend',
    listings: sorted,
    occFor,
    image: sorted.find(l => l.image)?.image,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
