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

  if (listing.eventType === 'one-time' && listing.eventDate) {
    const t = listing.startTime || '12:00';
    return `${listing.eventDate}T${t}`;
  }

  if (listing.eventType === 'venue') {
    const t = listing.startTime || '10:00';
    return `${isoDate(now)}T${t}`;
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
      const t = listing.startTime || '12:00';
      return `${isoDate(d)}T${t}`;
    }
  }
  return null;
}

/** Returns end date-time for schema.org/Event endDate. */
export function getEndDate(listing, startDate) {
  // Multi-day one-time event: end is last day at endTime (or 23:59)
  if (listing.eventType === 'one-time' && listing.eventEndDate) {
    const t = listing.endTime || '23:59';
    return `${listing.eventEndDate}T${t}`;
  }
  // Seasonal window: use seasonEnd date if available
  if (listing.recurrenceRule?.seasonEnd) {
    const t = listing.endTime || listing.startTime || '23:59';
    return `${listing.recurrenceRule.seasonEnd}T${t}`;
  }
  if (!startDate || !listing.endTime) return null;
  return startDate.replace(/T[\d:]+$/, `T${listing.endTime}`);
}

export function isoDate(d) {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function esc(str) {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
