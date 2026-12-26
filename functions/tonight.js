/**
 * /tonight — events happening in Knoxville TONIGHT (evening/late-night today,
 * ET) plus venues open tonight. The all-day view lives at /today; keeping
 * /tonight to the evening gives the two pages distinct content and intent.
 */
import {
  loadListings, renderCollectionPage, upcomingSorted,
  etParts, firstOccInRange,
} from './_shared/page.js';
import { loadFeaturedOverlay, applyFeaturedOverlay } from './_shared/featured.js';

/**
 * Is this a tonight (evening/late-night) event? Venues are always "open
 * tonight". Otherwise prefer the explicit timeOfDay; fall back to startTime
 * (>= 4pm ET); when there's no time info at all, include it rather than hide
 * a real evening show that just lacks the field.
 */
function eveningToday(l) {
  if (l.eventType === 'venue') return true;
  const tod = (l.timeOfDay || '').trim();
  if (tod === 'Evening' || tod === 'Late Night') return true;
  if (tod === 'Morning' || tod === 'Afternoon') return false;
  const st = l.startTime;
  if (st) {
    const h = parseInt(String(st).split(':')[0], 10);
    return isNaN(h) ? true : h >= 16;
  }
  return true;
}

export async function onRequest(context) {
  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  // Merge the public Firestore sponsor overlay so paid/admin-featured events
  // are pinned to the top of the write-up. Defensive: a no-op on any failure.
  try { applyFeaturedOverlay(listings, await loadFeaturedOverlay(context)); } catch { /* ignore */ }

  const todayISO = etParts().iso;
  const occFor = l => firstOccInRange(l, todayISO, todayISO);
  // Evening scheduled events first, then ongoing venues/places open tonight.
  const dated = upcomingSorted(listings, todayISO, l => l.eventType !== 'venue' && eveningToday(l), occFor);
  const venues = upcomingSorted(listings, todayISO, l => l.eventType === 'venue', occFor);
  const sorted = [...dated, ...venues];

  const html = renderCollectionPage({
    title: 'Things to do in Knoxville tonight — Knox Pulse',
    description: 'What\u2019s happening in Knoxville tonight: live music, trivia, shows, and places to go right now. Updated every week by Knox Pulse.',
    intro: 'Looking for something to do in Knoxville tonight? Here\u2019s everything on the calendar today \u2014 shows, live music, trivia and open venues \u2014 sorted by start time.',
    canonicalPath: '/tonight',
    activePath: '/tonight',
    source: 'tonight',
    digest: true,
    scopeLabel: 'tonight',
    listings: sorted,
    occFor,
    image: sorted.find(l => l.image)?.image,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
