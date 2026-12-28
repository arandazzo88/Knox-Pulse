/**
 * Shared next-occurrence + date helpers for Knox Pulse server rendering.
 *
 * Extracted verbatim from functions/_middleware.js so the middleware and the
 * per-event page function (functions/events/[slug].js) compute dates
 * identically. Pure JS — runs in the Cloudflare Workers runtime and in plain
 * Node (used by the test harness). No Node-only or Worker-only APIs.
 */

/** Returns ISO date-time string for the next occurrence of this listing, or null. */
export function getNextOccurrenceDate(listing) {
  const now = new Date();
  now.setHours(0, 0, 0, 0);

  if (listing.eventType === 'one-time') {
    // Only emit a valid ISO 8601 start. A non-ISO eventDate (e.g. a scraped
    // "July12, 2026") would otherwise produce a malformed startDate that
    // Google rejects — treat it as dateless instead.
    const d = isoDatePart(listing.eventDate);
    if (!d) return null;
    return `${d}T${isoTime(listing.startTime)}`;
  }

  if (listing.eventType === 'venue') {
    return `${isoDate(now)}T${isoTime(listing.startTime, '10:00')}`;
  }

  const rule = listing.recurrenceRule;
  if (!rule) return null;

  // Search up to 60 days out for next occurrence
  for (let i = 0; i < 60; i++) {
    const d = new Date(now); d.setDate(d.getDate() + i);
    const ds = isoDate(d);
    const dow = d.getDay();
    const dom = d.getDate();
    const month = d.getMonth();
    let matches = false;
    switch (rule.type) {
      case 'weekly':
        matches = rule.days.includes(dow); break;
      case 'weekly-seasonal':
        matches = rule.days.includes(dow)
          && (!rule.months || !rule.months.length || rule.months.includes(month))
          && (!rule.seasonStart || ds >= rule.seasonStart)
          && (!rule.seasonEnd || ds <= rule.seasonEnd);
        break;
      case 'monthly-weekday':
        matches = dow === rule.day && Math.ceil(dom / 7) === rule.weekNum; break;
      case 'annual':
        matches = month === rule.month; break;
    }
    if (matches) {
      return `${isoDate(d)}T${isoTime(listing.startTime)}`;
    }
  }
  return null;
}

/** Returns end date-time for schema.org/Event endDate, or null. */
export function getEndDate(listing, startDate) {
  // Multi-day one-time event: end is last day at endTime (or 23:59)
  const endDay = listing.eventType === 'one-time' ? isoDatePart(listing.eventEndDate) : null;
  if (endDay) {
    return `${endDay}T${isoTime(listing.endTime, '23:59')}`;
  }
  // Seasonal window: use seasonEnd date if available
  const seasonEnd = isoDatePart(listing.recurrenceRule?.seasonEnd);
  if (seasonEnd) {
    return `${seasonEnd}T${isoTime(listing.endTime || listing.startTime, '23:59')}`;
  }
  if (!startDate || !listing.endTime) return null;
  return startDate.replace(/T[\d:]+$/, `T${isoTime(listing.endTime, '23:59')}`);
}

export function isoDate(d) {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** The leading 'YYYY-MM-DD' of an ISO date/datetime string, else null. */
export function isoDatePart(s) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s || ''));
  return m ? m[1] : null;
}

/** Normalize a time to 'HH:MM' (trims seconds); falls back to def. */
export function isoTime(s, def = '12:00') {
  const m = /^(\d{2}):(\d{2})/.exec(String(s || ''));
  return m ? `${m[1]}:${m[2]}` : def;
}

export function esc(str) {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
