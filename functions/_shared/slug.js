/**
 * Deterministic, URL-safe slugs for Knox Pulse listings.
 *
 * slugFor(listing) = kebab-case(title, max 60 chars) + '-' + first 6 hex chars
 * of an FNV-1a hash of listing.id. The id hash guarantees uniqueness even when
 * two listings share a title; it is deterministic and depends only on the id.
 *
 * Pure JS — no Node-only or Worker-only APIs. Runs in the Cloudflare Workers
 * runtime and in plain Node (test harness).
 *
 * NOTE: index.html carries a byte-for-byte copy of slugFor()/kebab()/fnv1aHex()
 * (search "slugFor") so client-side links match these server-side slugs. The
 * two copies MUST stay in sync — change both together.
 */

/** FNV-1a 32-bit hash of a string, returned as 8 lowercase hex chars. */
export function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** kebab-case: lowercase, non-alphanumerics collapsed to single hyphens, trimmed. */
function kebab(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Deterministic slug for a listing: kebab title (≤60) + '-' + 6-char id hash. */
export function slugFor(listing) {
  const id = String((listing && listing.id) != null ? listing.id : '');
  let base = kebab(listing && listing.title).slice(0, 60).replace(/-+$/, '');
  if (!base) base = 'event';
  return `${base}-${fnv1aHex(id).slice(0, 6)}`;
}

/** Find the listing in `listings` whose slug equals `slug`, or null. */
export function findListingBySlug(listings, slug) {
  if (!Array.isArray(listings) || !slug) return null;
  for (const l of listings) {
    if (slugFor(l) === slug) return l;
  }
  return null;
}
