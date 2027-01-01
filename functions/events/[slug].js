/**
 * Per-event pages for Knox Pulse.
 *
 *   /events/<slug>        → full server-rendered HTML page for one listing
 *   /events/<slug>.ics    → iCalendar (text/calendar) download for that listing
 *   unknown slug          → styled 404 page (HTTP 404) with links back
 *
 * The [slug] dynamic segment captures the whole final path segment, so a
 * request for "foo.ics" arrives as slug="foo.ics"; we strip the extension,
 * resolve the listing and branch on it.
 *
 * Static assets (listings data) are read through env.ASSETS.fetch, exactly as
 * functions/_middleware.js does — Pages Functions have no filesystem access.
 */

import { slugFor, findListingBySlug } from '../_shared/slug.js';
import { getNextOccurrenceDate, getEndDate, isoDate, esc } from '../_shared/occurrence.js';

const SITE = 'https://www.theknoxpulse.com';
const FALLBACK_IMAGE = `${SITE}/og-image.jpg`;

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);

  let slug = (context.params && context.params.slug) || '';
  if (Array.isArray(slug)) slug = slug[slug.length - 1] || '';
  slug = decodeURIComponent(slug);

  const wantsIcs = /\.ics$/i.test(slug);
  if (wantsIcs) slug = slug.replace(/\.ics$/i, '');

  let listings;
  try {
    const dataResp = await env.ASSETS.fetch(
      new Request(new URL('/data/listings.json', url.origin).toString())
    );
    listings = await dataResp.json();
  } catch {
    // If we cannot even load the data, hand off rather than hard-fail.
    return next();
  }

  const listing = findListingBySlug(listings, slug);

  if (!listing) {
    if (wantsIcs) return new Response('Not found', { status: 404 });
    return new Response(render404(), {
      status: 404,
      headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300' },
    });
  }

  const canonical = `${SITE}/events/${slugFor(listing)}`;

  if (wantsIcs) {
    return new Response(buildIcs(listing, canonical), {
      status: 200,
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': `attachment; filename="${icsFileName(listing)}.ics"`,
        'Cache-Control': 'public, max-age=300, s-maxage=3600',
        // .ics is a download, not an indexable page. Keep it out of search
        // indexes so these ~1-per-event URLs don't pile up in Search Console's
        // "Crawled - currently not indexed" bucket and waste crawl budget.
        'X-Robots-Tag': 'noindex',
      },
    });
  }

  return new Response(renderEventPage(listing, listings, canonical), {
    status: 200,
    headers: {
      'Content-Type': 'text/html;charset=UTF-8',
      'Cache-Control': 'public, max-age=300, s-maxage=3600',
    },
  });
}

// ── Helpers shared with the client ────────────────────────────────────────────

function priceDisplay(l) {
  if (l.price) return l.price;
  if (l.costScale === 'Free') return 'Free';
  if (l.costScale) return l.costScale;
  return '';
}

function eventImage(l) {
  return (l && l.image) || FALLBACK_IMAGE;
}

function mapsUrl(l) {
  if (l.lat && l.lng) return `https://www.google.com/maps/search/?api=1&query=${l.lat},${l.lng}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(l.location || 'Knoxville, TN')}`;
}

/** Human date + time from a "YYYY-MM-DDTHH:MM" occurrence string. */
function formatOccurrence(occ) {
  if (!occ) return { date: '', time: '' };
  const [datePart, timePart] = occ.split('T');
  const [y, m, d] = (datePart || '').split('-').map(Number);
  let dateStr = datePart || '';
  if (y && m && d) {
    const dt = new Date(y, m - 1, d);
    dateStr = dt.toLocaleDateString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });
  }
  return { date: dateStr, time: formatTime(timePart) };
}

function formatTime(t) {
  if (!t) return '';
  const [hh, mm] = t.split(':').map(Number);
  if (isNaN(hh)) return '';
  const ampm = hh >= 12 ? 'PM' : 'AM';
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${String(mm || 0).padStart(2, '0')} ${ampm}`;
}

// ── iCalendar (.ics) ────────────────────────────────────────────────────────

function icsFileName(l) {
  return (l.title || 'event').replace(/[^a-z0-9]/gi, '_').slice(0, 60) || 'event';
}

/** Escape a text value for an iCalendar property (RFC 5545 §3.3.11). */
function icsEscape(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\n|\r/g, '\\n');
}

/** Fold a single "NAME:value" content line to ≤75 octets per RFC 5545 §3.1. */
function icsFold(line) {
  if (line.length <= 75) return line;
  const chunks = [];
  let rest = line;
  chunks.push(rest.slice(0, 75));
  rest = rest.slice(75);
  while (rest.length > 74) {
    chunks.push(' ' + rest.slice(0, 74));
    rest = rest.slice(74);
  }
  if (rest.length) chunks.push(' ' + rest);
  return chunks.join('\r\n');
}

/** Local floating datetime: "YYYY-MM-DDTHH:MM" → "YYYYMMDDTHHMMSS". */
function icsLocal(occ) {
  if (!occ) return null;
  const [datePart, timePart] = occ.split('T');
  const d = (datePart || '').replace(/-/g, '');
  const t = (timePart || '00:00').replace(/:/g, '');
  if (d.length !== 8) return null;
  return `${d}T${t.padEnd(6, '0').slice(0, 6)}`;
}

function icsUtcStamp(date) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}T` +
    `${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
}

function buildIcs(listing, pageUrl) {
  const start = getNextOccurrenceDate(listing);
  const end = getEndDate(listing, start);
  const dtStart = icsLocal(start);
  const dtEnd = icsLocal(end) || dtStart;

  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Knox Pulse//Events//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT'];
  lines.push(`UID:${slugFor(listing)}@theknoxpulse.com`);
  lines.push(`DTSTAMP:${icsUtcStamp(new Date())}`);
  if (dtStart) lines.push(`DTSTART:${dtStart}`);
  if (dtEnd) lines.push(`DTEND:${dtEnd}`);
  lines.push(`SUMMARY:${icsEscape(listing.title)}`);
  if (listing.description) lines.push(`DESCRIPTION:${icsEscape(listing.description)}`);
  const loc = [listing.venueName, listing.location].filter(Boolean).join(', ');
  if (loc) lines.push(`LOCATION:${icsEscape(loc)}`);
  lines.push(`URL:${pageUrl}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');

  return lines.map(icsFold).join('\r\n') + '\r\n';
}

// ── Event JSON-LD (reuses occurrence helpers; image = listing image) ───────────

/** Default endDate = startDate + 2h, clamped to the same calendar day. */
function defaultEndDate(startDate) {
  const [datePart, timePart] = String(startDate).split('T');
  const [hh, mm] = (timePart || '12:00').split(':').map(Number);
  let eh = (isNaN(hh) ? 12 : hh) + 2;
  let em = isNaN(mm) ? 0 : mm;
  if (eh >= 24) { eh = 23; em = 59; }
  return `${datePart}T${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`;
}

/**
 * Lowest numeric price as a bare schema.org-valid string ("25", "12.5", "0"),
 * or null when no price can be determined (so offers is omitted entirely).
 */
function offerPrice(listing, isFree) {
  if (isFree) return '0';
  const nums = String(listing.price || '').replace(/[,$]/g, '').match(/\d+(?:\.\d+)?/g);
  if (nums && nums.length) return String(Math.min(...nums.map(Number)));
  if (listing.costScale === '$') return '5';
  if (listing.costScale === '$$') return '15';
  if (listing.costScale === '$$$') return '40';
  return null;
}

// Categories where a schema.org/Event "performer" is meaningful (mirrors the
// client-side generator in assets/app.js).
const PERFORMANCE_CATEGORIES = new Set([
  'Live Music', 'Comedy', 'Theater & Performance', 'Dancing',
]);

function buildEventLd(listing, pageUrl) {
  const startDate = getNextOccurrenceDate(listing);
  // schema.org/Event requires startDate. Listings with no determinable
  // upcoming date (dateless venues/attractions, or recurring/annual events
  // with no occurrence in the search window) must NOT be marked up as an
  // Event — doing so triggers Google's "Missing field startDate" error.
  if (!startDate) return null;
  const endDate = getEndDate(listing, startDate) || defaultEndDate(startDate);
  const isFree = listing.costScale === 'Free' || /free|no cover/i.test(listing.price || '');
  // schema.org/Offer requires price to be a bare number — "$25", "$10–$15",
  // "See website" etc. all trigger Google's "Invalid price format" warning.
  // Parse the lowest numeric value as the "from" price; omit offers when the
  // price is genuinely unknown rather than emit an invalid string.
  const price = offerPrice(listing, isFree);
  const offers = price !== null ? {
    '@type': 'Offer',
    price,
    priceCurrency: 'USD',
    availability: 'https://schema.org/InStock',
    url: pageUrl,
    validFrom: isoDate(new Date()),
  } : undefined;

  return {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: listing.title,
    // Always non-empty so Google doesn't flag "Missing field description".
    description: (listing.description || '').trim() || `${listing.title} in Knoxville, TN.`,
    url: pageUrl,
    image: eventImage(listing),
    eventStatus: 'https://schema.org/EventScheduled',
    eventAttendanceMode: listing.indoorOutdoor === 'Online'
      ? 'https://schema.org/OnlineEventAttendanceMode'
      : 'https://schema.org/OfflineEventAttendanceMode',
    startDate,
    endDate,
    ...(offers ? { offers } : {}),
    // performer only where it is meaningful (a show/act), matching the
    // client-side generator; forcing one on a market or hike would be false.
    ...(PERFORMANCE_CATEGORIES.has(listing.category)
      ? { performer: { '@type': 'PerformingGroup', name: listing.venueName || listing.title } }
      : {}),
    isAccessibleForFree: isFree,
    organizer: { '@type': 'Organization', name: 'Knox Pulse', url: SITE },
    location: {
      '@type': 'Place',
      name: listing.venueName || listing.location || 'Knoxville, TN',
      address: {
        '@type': 'PostalAddress',
        streetAddress: listing.location || '',
        addressLocality: 'Knoxville',
        addressRegion: 'TN',
        addressCountry: 'US',
      },
      ...(listing.lat && listing.lng ? {
        geo: { '@type': 'GeoCoordinates', latitude: listing.lat, longitude: listing.lng },
      } : {}),
    },
  };
}

// ── Neighborhood / venue hub links ────────────────────────────────────────────
// The /neighborhoods/<slug> and /venues/<slug> hub pages only exist once a
// neighborhood has >=3 listings (venue >=2) — the same thresholds those routes
// enforce. We link an event page to its hubs ONLY when the hub exists, so every
// qualifying hub gets inbound internal links from its member events (otherwise
// those pages are orphaned — reachable only via the sitemap) without ever
// linking to a slug that would 404.

/** kebab-case a neighborhood / venue name (same rules as _shared/page.js). */
function slugifyName(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** { nbhd: slug|null, venue: slug|null } — slugs of hubs that actually exist. */
function hubSlugs(listing, listings) {
  const nbName = (listing.neighborhood || '').trim();
  const vName = (listing.venueName || '').trim();
  const nbSlug = slugifyName(nbName);
  const vSlug = slugifyName(vName);
  let nbCount = 0, vCount = 0;
  for (const l of listings) {
    if (nbName && (l.neighborhood || '').trim() === nbName) nbCount++;
    if (vName && (l.venueName || '').trim() === vName) vCount++;
  }
  return {
    nbhd: nbName && nbCount >= 3 ? nbSlug : null,
    venue: vName && vCount >= 2 ? vSlug : null,
  };
}

// ── "More upcoming events" — up to 6 other upcoming events ──────────────────────

function moreUpcoming(listing, listings, limit = 6) {
  const out = [];
  for (const l of listings) {
    if (l.id === listing.id) continue;
    const occ = getNextOccurrenceDate(l);
    if (!occ) continue;
    out.push({ l, occ });
  }
  out.sort((a, b) => (a.occ < b.occ ? -1 : a.occ > b.occ ? 1 : 0));
  return out.slice(0, limit).map(x => x.l);
}

// ── Shared chrome (CSS + signup markup/JS copied from index.html) ──────────────

const PAGE_CSS = `
:root{--accent:#FF8200;--navy:#1F3A5F;--dark:#0D0D0D;--yellow:#FFEB50;
  --surface:#161616;--surface-2:#1e1e1e;--surface-3:#262626;--border:#ffffff1f;
  --text:#f4f4f4;--text-2:#b7b7b7;--muted:#8a8a8a;--radius:14px;--radius-sm:9px;}
*{box-sizing:border-box;}
body{margin:0;background:var(--dark);color:var(--text);
  font-family:'Inter',system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.55;}
a{color:var(--accent);}
.wrap{max-width:860px;margin:0 auto;padding:0 18px 64px;}
.topbar{border-bottom:1px solid var(--border);background:#111;}
.topbar .wrap{padding:14px 18px;display:flex;align-items:center;gap:12px;}
.brand{font-family:'Poppins',sans-serif;font-weight:800;font-size:1.15rem;color:var(--text);text-decoration:none;letter-spacing:-.02em;}
.brand span{color:var(--accent);}
.tagline{color:var(--text-2);font-size:.8rem;margin-left:auto;}
.hero-img{width:100%;max-height:420px;object-fit:cover;border-radius:0 0 var(--radius) var(--radius);background:var(--surface-2);}
.hero-ph{width:100%;height:240px;display:flex;align-items:center;justify-content:center;font-size:4rem;background:var(--surface-2);border-radius:0 0 var(--radius) var(--radius);}
h1{font-family:'Poppins',sans-serif;font-size:2rem;line-height:1.15;letter-spacing:-.02em;margin:22px 0 6px;}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 18px;}
.chip{background:var(--surface-2);border:1px solid var(--border);border-radius:999px;padding:4px 11px;font-size:.72rem;color:var(--text-2);}
a.chip{text-decoration:none;}
a.chip:hover{border-color:var(--accent);color:var(--text);}
.chip-cat{background:var(--accent);color:#fff;border-color:transparent;font-weight:700;}
.meta p{margin:6px 0;font-size:.95rem;}
.meta .label{color:var(--muted);font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;display:block;margin-bottom:1px;}
.desc{font-size:1rem;color:var(--text);margin:20px 0;white-space:pre-line;}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin:18px 0 8px;}
.btn{display:inline-flex;align-items:center;gap:7px;background:var(--accent);color:#fff;text-decoration:none;
  border:none;border-radius:var(--radius-sm);padding:11px 18px;font-weight:700;font-size:.9rem;cursor:pointer;font-family:inherit;}
.btn.secondary{background:var(--surface-2);color:var(--text);border:1px solid var(--border);}
.links a{display:inline-block;margin-right:16px;font-size:.9rem;}
h2.sec{font-family:'Poppins',sans-serif;font-size:1.2rem;margin:34px 0 12px;letter-spacing:-.01em;}
.more{list-style:none;padding:0;margin:0;display:grid;gap:10px;}
.more a{display:block;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-sm);
  padding:12px 14px;text-decoration:none;color:var(--text);}
.more a:hover{background:var(--surface-2);}
.more .m-title{font-weight:700;}
.more .m-sub{color:var(--text-2);font-size:.8rem;margin-top:2px;}
.foot{margin-top:40px;padding-top:18px;border-top:1px solid var(--border);color:var(--muted);font-size:.82rem;}
.foot a{color:var(--text-2);}
.notfound{text-align:center;padding:90px 18px;}
.notfound .big{font-size:3.6rem;margin-bottom:8px;}
.notfound h1{border:none;}
/* ── EMAIL SIGNUP (Kit via /api/subscribe) — copied from index.html ── */
.kp-signup{background:var(--surface-2);border:1px solid var(--border);border-left:4px solid var(--accent);border-radius:var(--radius);padding:16px 18px;margin:28px 0 16px;display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;}
.kp-signup .kp-copy{flex:1 1 260px;min-width:0;}
.kp-signup h2{font-size:1.02rem;font-weight:700;margin:0 0 2px;color:var(--text);letter-spacing:-.01em;font-family:'Poppins',sans-serif;}
.kp-signup p{font-size:.82rem;color:var(--text-2);margin:0;}
.kp-signup form{display:flex;gap:8px;flex:1 1 300px;}
.kp-signup input[type=email]{flex:1;min-width:0;padding:10px 14px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:.9rem;font-family:inherit;}
.kp-signup button{background:var(--accent);color:#fff;border:none;border-radius:var(--radius-sm);padding:10px 16px;font-weight:700;font-size:.85rem;cursor:pointer;white-space:nowrap;font-family:inherit;}
.kp-signup button:disabled{opacity:.6;cursor:default;}
.kp-signup .kp-hp{position:absolute;left:-9999px;width:1px;height:1px;opacity:0;}
.kp-signup .kp-msg{flex-basis:100%;font-size:.82rem;margin:0;color:var(--text-2);}
.kp-signup .kp-msg.err{color:#ff6b6b;}
@media (max-width:520px){.kp-signup form{flex-direction:column;}.kp-signup button{width:100%;}h1{font-size:1.6rem;}}
`;

const SIGNUP_HTML = `
<section class="kp-signup" data-source="event-page" aria-label="Weekly email signup">
  <div class="kp-copy">
    <h2>This weekend in Knoxville, in your inbox</h2>
    <p>The best Knoxville events, every Thursday morning. Free, no spam, unsubscribe anytime.</p>
  </div>
  <form onsubmit="return kpSubscribe(event,this)" novalidate>
    <input type="email" name="email" placeholder="you@email.com" autocomplete="email" aria-label="Email address" required/>
    <input type="text" name="website" class="kp-hp" tabindex="-1" autocomplete="off" aria-hidden="true"/>
    <button type="submit">Send me the picks</button>
  </form>
  <p class="kp-msg" role="status" aria-live="polite"></p>
</section>`;

// kpSubscribe copied from index.html so the POST to /api/subscribe behaves
// identically on event pages.
const SIGNUP_JS = `
async function kpSubscribe(ev, form){
  ev.preventDefault();
  var box=form.closest('.kp-signup'), msg=box.querySelector('.kp-msg'), btn=form.querySelector('button');
  var email=(form.email.value||'').trim();
  msg.classList.remove('err');
  if(!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(email)){ msg.textContent='Please enter a valid email address.'; msg.classList.add('err'); return false; }
  btn.disabled=true; msg.textContent='Signing you up\\u2026';
  try{
    var r=await fetch('/api/subscribe',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email:email,source:box.dataset.source||'',website:form.website.value})});
    var d=await r.json().catch(function(){return {};});
    if(r.ok && d.ok){
      form.style.display='none';
      msg.textContent='You\\u2019re in! Check your inbox to confirm, then look for us Thursday morning.';
      try{ localStorage.setItem('kp_subscribed','1'); }catch(e){}
    }else{
      msg.textContent = d.error==='invalid_email' ? 'Please enter a valid email address.' : 'Something went wrong. Please try again in a minute.';
      msg.classList.add('err'); btn.disabled=false;
    }
  }catch(e){ msg.textContent='Something went wrong. Please try again in a minute.'; msg.classList.add('err'); btn.disabled=false; }
  return false;
}
function kpShare(){
  var url=window.location.href.split('?')[0].split('#')[0];
  var title=document.title;
  if(navigator.share){ navigator.share({title:title,url:url}).catch(function(){}); }
  else if(navigator.clipboard){ navigator.clipboard.writeText(url).then(function(){ var b=document.getElementById('share-btn'); if(b){ b.textContent='\\u2705 Link copied!'; } }).catch(function(){ prompt('Copy this link:',url); }); }
  else { prompt('Copy this link:',url); }
}`;

function pageHead(title, desc, canonical, image, extraHead = '') {
  const t = esc(title);
  const d = esc(desc);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<link rel="icon" href="/favicon.ico" sizes="any"/>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png"/>
<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png"/>
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"/>
<link rel="manifest" href="/manifest.json"/>
<title>${t}</title>
<meta name="description" content="${d}"/>
<meta name="robots" content="index, follow"/>
<link rel="canonical" href="${esc(canonical)}"/>
<meta property="og:type" content="website"/>
<meta property="og:url" content="${esc(canonical)}"/>
<meta property="og:title" content="${t}"/>
<meta property="og:description" content="${d}"/>
<meta property="og:image" content="${esc(image)}"/>
<meta property="og:site_name" content="Knox Pulse"/>
<meta property="og:locale" content="en_US"/>
<meta name="twitter:card" content="summary_large_image"/>
<meta name="twitter:title" content="${t}"/>
<meta name="twitter:description" content="${d}"/>
<meta name="twitter:image" content="${esc(image)}"/>
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&family=Poppins:wght@700;800&display=swap"/>
<style>${PAGE_CSS}</style>
${extraHead}
</head>`;
}

function topbar() {
  return `<header class="topbar"><div class="wrap">
    <a class="brand" href="/">Knox<span>Pulse</span></a>
    <span class="tagline">Your guide to Knoxville's rhythm</span>
  </div></header>`;
}

function renderEventPage(listing, listings, canonical) {
  const slug = slugFor(listing);
  const title = `${listing.title} — Knox Pulse Knoxville`;
  const desc = (listing.description || `${listing.title} in Knoxville, TN.`).slice(0, 200);
  const image = eventImage(listing);
  const occ = getNextOccurrenceDate(listing);
  const { date, time } = formatOccurrence(occ);
  const price = priceDisplay(listing);
  const venue = listing.venueName
    || (!/^\d/.test((listing.location || '').split(',')[0].trim()) ? (listing.location || '').split(',')[0].trim() : '');

  const ld = buildEventLd(listing, canonical);
  const ldScript = ld
    ? `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}<\/script>`
    : '';

  const heroHtml = listing.image
    ? `<img class="hero-img" src="${esc(listing.image)}" alt="${esc(listing.title)}"/>`
    : `<div class="hero-ph">${esc(listing.emoji || '📍')}</div>`;

  const hub = hubSlugs(listing, listings);
  const nbhdChip = listing.neighborhood
    ? (hub.nbhd
      ? `<a class="chip" href="/neighborhoods/${hub.nbhd}">📍 ${esc(listing.neighborhood)}</a>`
      : `<span class="chip">📍 ${esc(listing.neighborhood)}</span>`)
    : '';
  const chips = [
    `<span class="chip chip-cat">${esc(listing.category)}</span>`,
    listing.indoorOutdoor ? `<span class="chip">${esc(listing.indoorOutdoor)}</span>` : '',
    listing.ageRestrictions ? `<span class="chip">${esc(listing.ageRestrictions)}</span>` : '',
    nbhdChip,
    listing.underground ? `<span class="chip">🔒 Underground</span>` : '',
  ].filter(Boolean).join('');

  const metaRows = [];
  if (date) metaRows.push(`<p><span class="label">Next occurrence</span>🗓 ${esc(date)}${time ? ` · ${esc(time)}` : ''}</p>`);
  if (price) metaRows.push(`<p><span class="label">Price</span>💰 ${esc(price)}</p>`);
  if (venue) {
    metaRows.push(hub.venue
      ? `<p><span class="label">Venue</span>🏠 <a href="/venues/${hub.venue}">${esc(venue)}</a></p>`
      : `<p><span class="label">Venue</span>🏠 ${esc(venue)}</p>`);
  }
  if (listing.location) {
    metaRows.push(`<p><span class="label">Address</span>📍 <a href="${esc(mapsUrl(listing))}" target="_blank" rel="noopener">${esc(listing.location)}</a></p>`);
  }

  const links = [];
  if (listing.website) links.push(`<a href="${esc(listing.website)}" target="_blank" rel="noopener">🌐 Website</a>`);
  if (listing.instagram) links.push(`<a href="https://instagram.com/${esc(listing.instagram)}" target="_blank" rel="noopener">📷 @${esc(listing.instagram)}</a>`);
  if (listing.phone) links.push(`<a href="tel:${esc(listing.phone.replace(/[^\d+]/g, ''))}">📞 ${esc(listing.phone)}</a>`);

  const more = moreUpcoming(listing, listings, 6);
  const moreHtml = more.map(l => {
    const o = formatOccurrence(getNextOccurrenceDate(l));
    const sub = [o.date, o.time, l.neighborhood].filter(Boolean).join(' · ');
    return `<li><a href="/events/${slugFor(l)}">
      <div class="m-title">${esc(l.title)}</div>
      ${sub ? `<div class="m-sub">${esc(sub)}</div>` : ''}
    </a></li>`;
  }).join('');

  const body = `<body>
${topbar()}
${heroHtml}
<main class="wrap">
  <h1>${esc(listing.title)}</h1>
  <div class="chips">${chips}</div>
  <div class="actions">
    <a class="btn" href="/events/${esc(slug)}.ics" rel="nofollow">📅 Add to calendar</a>
    <button class="btn secondary" id="share-btn" onclick="kpShare()">📤 Share</button>
  </div>
  <div class="meta">${metaRows.join('')}</div>
  ${listing.description ? `<p class="desc">${esc(listing.description)}</p>` : ''}
  ${links.length ? `<p class="links">${links.join('')}</p>` : ''}
  ${moreHtml ? `<h2 class="sec">More upcoming events</h2><ul class="more">${moreHtml}</ul>` : ''}
  ${SIGNUP_HTML}
  <div class="foot">
    <p>${[
      hub.nbhd ? `<a href="/neighborhoods/${hub.nbhd}">More in ${esc(listing.neighborhood)}</a>` : '',
      hub.venue ? `<a href="/venues/${hub.venue}">More at ${esc(venue)}</a>` : '',
      `<a href="/this-weekend">This weekend in Knoxville</a>`,
      `<a href="/">All Knoxville events</a>`,
    ].filter(Boolean).join(' · ')}</p>
    <p>Knox Pulse — your guide to Knoxville's rhythm.</p>
  </div>
</main>
<script>${SIGNUP_JS}</script>
</body>
</html>`;

  return pageHead(title, desc, canonical, image, ldScript) + body;
}

function render404() {
  const head = pageHead(
    'Event not found — Knox Pulse',
    'This Knox Pulse event could not be found. Browse all Knoxville events instead.',
    `${SITE}/events/`,
    FALLBACK_IMAGE
  );
  return head + `<body>
${topbar()}
<main class="wrap notfound">
  <div class="big">🧭</div>
  <h1>We couldn't find that event</h1>
  <p style="color:var(--text-2);max-width:520px;margin:10px auto 26px;">It may have ended, moved, or the link is out of date. Here's where to go next:</p>
  <div class="actions" style="justify-content:center;">
    <a class="btn" href="/">Browse all events</a>
    <a class="btn secondary" href="/this-weekend">This weekend in Knoxville</a>
  </div>
</main>
</body>
</html>`;
}
