/**
 * /date-night — upcoming date-night-friendly events: certain categories,
 * in the evening / late night, that are 21+ or all ages.
 */
import {
  loadListings, renderCollectionPage, upcomingSorted, etParts,
} from './_shared/page.js';

const CATS = new Set([
  'Live Music', 'Comedy', 'Theater & Performance', 'Arts & Museums', 'Food & Drink',
]);
const TIMES = new Set(['Evening', 'Late Night']);

function dateNightOk(l) {
  if (!CATS.has(l.category)) return false;
  if (!TIMES.has(l.timeOfDay)) return false;
  const age = (l.ageRestrictions || '').trim().toLowerCase();
  return age === '21+' || age === 'all ages' || age === '';
}

export async function onRequest(context) {
  let listings;
  try { listings = await loadListings(context); }
  catch { return context.next(); }

  const todayISO = etParts().iso;
  const sorted = upcomingSorted(listings, todayISO, dateNightOk);

  const html = renderCollectionPage({
    title: 'Date night ideas in Knoxville — Knox Pulse',
    description: 'Date night in Knoxville: evening live music, comedy, theater, art and food & drink for couples. Hand-picked ideas, updated weekly by Knox Pulse.',
    intro: 'Plan the perfect night out in Knoxville \u2014 evening live music, comedy, theater, art openings and food & drink, sorted by what\u2019s coming up next.',
    canonicalPath: '/date-night',
    activePath: '/date-night',
    source: 'date-night',
    listings: sorted,
    image: sorted[0] && sorted[0].image ? sorted[0].image : undefined,
  });

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
}
