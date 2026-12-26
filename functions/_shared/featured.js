/**
 * Server-side featured / sponsor overlay.
 *
 * Paid sponsorships (the Stripe webhook, functions/api/stripe-webhook.js) and
 * the admin "Sponsor" toggle write {featured, featuredUntil} to the PUBLIC
 * Firestore `listings` collection, keyed by listing id — NOT to
 * data/listings.json. The browser reads that overlay in assets/app.js
 * (initFromFirestore). The server-rendered pages have to read it too, or a
 * paying sponsor would never be pinned to the top of the write-ups.
 *
 * This mirrors the crawler's public-REST read of `communityEvents`
 * (crawler/crawl.py) and app.js's overlay logic. It is FULLY DEFENSIVE: any
 * network error, timeout, non-OK response or malformed payload yields an empty
 * overlay, so the pages render exactly as if nothing were featured. The Firestore
 * web API key is public (shipped in the client firebaseConfig); an env override
 * is used when present.
 */

const FS_PROJECT = 'knox-pulse';
// Public web API key (same one committed in assets/app.js firebaseConfig).
const FS_PUBLIC_KEY = 'AIzaSyBCb7L2HgVzhPlh_xSQCxuBipuEyZdpjF8';

function fsUrl(key) {
  return `https://firestore.googleapis.com/v1/projects/${FS_PROJECT}` +
    `/databases/(default)/documents/listings`;
}

/**
 * Fetch the featured overlay: { [listingId]: { featured, featuredUntil } }.
 * Only docs carrying a `featured` field are included. Bounded by `timeoutMs`
 * so a slow Firestore can never delay the page meaningfully.
 */
export async function loadFeaturedOverlay(context, timeoutMs = 1500) {
  const overlay = {};
  const key = (context && context.env && context.env.FIREBASE_API_KEY) || FS_PUBLIC_KEY;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    let token = null, pages = 0;
    do {
      const url = new URL(fsUrl(key));
      url.searchParams.set('key', key);
      url.searchParams.set('pageSize', '300');
      url.searchParams.append('mask.fieldPaths', 'featured');
      url.searchParams.append('mask.fieldPaths', 'featuredUntil');
      if (token) url.searchParams.set('pageToken', token);

      const resp = await fetch(url.toString(), {
        signal: ctrl ? ctrl.signal : undefined,
        headers: { accept: 'application/json' },
      });
      if (!resp || !resp.ok) break;
      const data = await resp.json();
      for (const doc of (data.documents || [])) {
        const id = String(doc.name || '').split('/').pop();
        const f = doc.fields || {};
        if (!id || !('featured' in f)) continue;
        overlay[id] = {
          featured: f.featured.booleanValue === true,
          featuredUntil: (f.featuredUntil && f.featuredUntil.stringValue) || null,
        };
      }
      token = data.nextPageToken || null;
      pages += 1;
    } while (token && pages < 20);
  } catch {
    /* defensive: return whatever we have (possibly empty) */
  } finally {
    if (timer) clearTimeout(timer);
  }
  return overlay;
}

/**
 * Merge the overlay onto a per-request listings array (mutates the objects,
 * which are freshly parsed each request). The overlay's boolean `featured` wins
 * over the listing's own flag, matching app.js isFeatured(). No-op when the
 * overlay is empty, so behavior is unchanged when there are no sponsors.
 */
export function applyFeaturedOverlay(listings, overlay) {
  if (!overlay || !listings) return listings;
  for (const l of listings) {
    const o = l && overlay[l.id];
    if (o && typeof o.featured === 'boolean') {
      l.featured = o.featured;
      l.featuredUntil = o.featuredUntil || null;
    }
  }
  return listings;
}
