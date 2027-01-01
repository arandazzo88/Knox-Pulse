/**
 * Shared renderer for Knox Pulse collection / neighborhood / venue pages
 * (Package 2). Builds a full server-rendered list page in the same visual
 * style as functions/events/[slug].js: page <head> + OG/Twitter + canonical,
 * a one-paragraph intro, a sorted list of upcoming events (each linking to
 * /events/<slug>), the Kit email signup block, and a footer.
 *
 * Pure JS — runs in the Cloudflare Workers runtime and in plain Node (test
 * harness). No Node-only or Worker-only APIs.
 *
 * "Upcoming only, sorted by next occurrence ascending":
 *   - venue  → always upcoming (open/available), occurrence = today
 *   - recurring → upcoming when it has an occurrence within the next 60 days
 *   - one-time → upcoming unless its end (or date) is before today (ET)
 * Date boundaries use America/New_York.
 */

import { slugFor } from './slug.js';
import { getNextOccurrenceDate, esc } from './occurrence.js';

const SITE = 'https://www.theknoxpulse.com';
const FALLBACK_IMAGE = `${SITE}/og-image.jpg`;

/** kebab-case a neighborhood / venue name for URLs (same rules as slug.js). */
export function slugifyName(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// ── America/New_York date helpers ─────────────────────────────────────────────

/** Current date parts in America/New_York: {iso, dow (0=Sun), hour}. */
export function etParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hour12: false, weekday: 'short',
  });
  const p = {};
  for (const part of fmt.formatToParts(date)) p[part.type] = part.value;
  let hour = parseInt(p.hour, 10);
  if (hour === 24) hour = 0; // some runtimes emit "24" at midnight
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { iso: `${p.year}-${p.month}-${p.day}`, dow: dowMap[p.weekday], hour };
}

/** Add n days to a "YYYY-MM-DD" string, returning a "YYYY-MM-DD" string. */
export function addDaysISO(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${mm}-${dd}`;
}

/** This weekend's Fri–Sun range (ET). Sunday after 18:00 ET → next weekend. */
export function weekendRange(now = new Date()) {
  const { iso, dow, hour } = etParts(now);
  let friOffset;
  if (dow === 0) friOffset = -2;        // Sunday → Friday two days back
  else if (dow === 6) friOffset = -1;   // Saturday → Friday one day back
  else friOffset = 5 - dow;             // Mon–Fri → this/upcoming Friday
  if (dow === 0 && hour >= 18) friOffset = 5; // Sun evening → next weekend
  const start = addDaysISO(iso, friOffset);
  return { start, end: addDaysISO(start, 2) };
}

/** Does a recurrence rule fire on a given "YYYY-MM-DD" date? */
function dateMatchesRule(iso, r) {
  if (!r) return false;
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  const dom = d;
  const month = m - 1;
  switch (r.type) {
    case 'weekly':
      return Array.isArray(r.days) && r.days.includes(dow);
    case 'weekly-seasonal':
      return Array.isArray(r.days) && r.days.includes(dow)
        && (!r.months || !r.months.length || r.months.includes(month))
        && (!r.seasonStart || iso >= r.seasonStart)
        && (!r.seasonEnd || iso <= r.seasonEnd);
    case 'monthly-weekday':
      return dow === r.day && Math.ceil(dom / 7) === r.weekNum;
    case 'annual':
      return month === r.month && dom <= 7;
  }
  return false;
}

/** True if the listing has an occurrence within [startISO, endISO] inclusive. */
export function occursInRange(l, startISO, endISO) {
  if (!l) return false;
  if (l.eventType === 'venue') return true; // open/available daily
  if (l.eventType === 'one-time') {
    if (!l.eventDate) return false;
    const s = l.eventDate;
    const e = l.eventEndDate || l.eventDate;
    return s <= endISO && e >= startISO; // date spans overlap
  }
  // recurring — scan the (small) window
  for (let iso = startISO; iso <= endISO; iso = addDaysISO(iso, 1)) {
    if (dateMatchesRule(iso, l.recurrenceRule)) return true;
  }
  return false;
}

/** First occurrence ISO (date+time) within [startISO,endISO], or null. */
export function firstOccInRange(l, startISO, endISO) {
  if (!l) return null;
  if (l.eventType === 'venue') {
    return `${startISO}T${l.startTime || '10:00'}`;
  }
  if (l.eventType === 'one-time') {
    if (!l.eventDate) return null;
    const s = l.eventDate;
    const e = l.eventEndDate || l.eventDate;
    if (!(s <= endISO && e >= startISO)) return null;
    const day = s >= startISO ? s : startISO; // already running → window start
    return `${day}T${l.startTime || '12:00'}`;
  }
  for (let iso = startISO; iso <= endISO; iso = addDaysISO(iso, 1)) {
    if (dateMatchesRule(iso, l.recurrenceRule)) return `${iso}T${l.startTime || '12:00'}`;
  }
  return null;
}

/** Next-occurrence ISO for sorting/upcoming, or null if not upcoming. */
export function nextOccISO(l, todayISO) {
  if (!l) return null;
  if (l.eventType === 'one-time') {
    if (!l.eventDate) return null;
    const end = l.eventEndDate || l.eventDate;
    if (end < todayISO) return null; // already ended
    return getNextOccurrenceDate(l);
  }
  // venue → today; recurring → next in 60 days or null
  return getNextOccurrenceDate(l);
}

/**
 * Filter to upcoming listings, sorted by occurrence ascending.
 *   extra(l)  → optional membership predicate (default: all upcoming).
 *   keyFn(l)  → optional sort/filter key; when it returns null the item is
 *               dropped. Defaults to the global next occurrence. Window pages
 *               pass firstOccInRange so items sort by their in-window day.
 */
export function upcomingSorted(listings, todayISO, extra, keyFn) {
  const key = keyFn || (l => nextOccISO(l, todayISO));
  const out = [];
  for (const l of listings) {
    if (nextOccISO(l, todayISO) === null) continue; // must be upcoming
    if (extra && !extra(l)) continue;
    const occ = key(l);
    if (!occ) continue;
    out.push({ l, occ });
  }
  out.sort((a, b) => (a.occ < b.occ ? -1 : a.occ > b.occ ? 1 : 0));
  return out.map(x => x.l);
}

// ── Formatting ─────────────────────────────────────────────────────────────

function formatTime(t) {
  if (!t) return '';
  const [hh, mm] = t.split(':').map(Number);
  if (isNaN(hh)) return '';
  const ampm = hh >= 12 ? 'PM' : 'AM';
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${String(mm || 0).padStart(2, '0')} ${ampm}`;
}

/** "YYYY-MM-DDTHH:MM" → { date: "Fri, Dec 19", time: "7:00 PM" } (relative-aware). */
function formatOccurrence(occ, todayISO) {
  if (!occ) return { date: '', time: '' };
  const [datePart, timePart] = occ.split('T');
  let dateStr = datePart || '';
  const [y, m, d] = (datePart || '').split('-').map(Number);
  if (y && m && d) {
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (datePart === todayISO) dateStr = 'Today';
    else if (todayISO && datePart === addDaysISO(todayISO, 1)) dateStr = 'Tomorrow';
    else {
      dateStr = dt.toLocaleDateString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
      });
    }
  }
  return { date: dateStr, time: formatTime(timePart) };
}

function priceDisplay(l) {
  if (l.price) return l.price;
  if (l.costScale === 'Free') return 'Free';
  if (l.costScale) return l.costScale;
  return '';
}

function venueOf(l) {
  if (l.venueName) return l.venueName;
  const first = (l.location || '').split(',')[0].trim();
  return /^\d/.test(first) ? '' : first;
}

function mapsUrl(l) {
  if (l.lat && l.lng) return `https://www.google.com/maps/search/?api=1&query=${l.lat},${l.lng}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(l.location || 'Knoxville, TN')}`;
}

// ── Shared CSS / signup block (matches functions/events/[slug].js style) ───────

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
h1{font-family:'Poppins',sans-serif;font-size:2rem;line-height:1.15;letter-spacing:-.02em;margin:26px 0 4px;}
.sub{color:var(--text-2);font-size:.82rem;text-transform:uppercase;letter-spacing:.06em;margin:0 0 10px;}
.intro{font-size:1.02rem;color:var(--text);margin:0 0 18px;max-width:680px;}
.venue-meta{margin:2px 0 18px;font-size:.95rem;}
.venue-meta p{margin:5px 0;}
.venue-meta .label{color:var(--muted);font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;display:block;margin-bottom:1px;}
.verified-badge-row{margin:4px 0 12px;}
.verified-badge{display:inline-flex;align-items:center;gap:6px;background:var(--navy);color:#fff;border:1px solid var(--accent);border-radius:999px;padding:4px 12px;font-family:'Poppins',sans-serif;font-weight:700;font-size:.72rem;text-transform:uppercase;letter-spacing:.05em;}
.verified-badge .vb-check{color:var(--yellow);font-weight:800;}
.collnav{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 20px;}
.collnav a{background:var(--surface-2);border:1px solid var(--border);border-radius:999px;padding:5px 13px;font-size:.78rem;color:var(--text-2);text-decoration:none;white-space:nowrap;}
.collnav a:hover{border-color:var(--accent);color:var(--text);}
.collnav a.on{background:var(--accent);color:#fff;border-color:transparent;font-weight:700;}
.count{color:var(--muted);font-size:.85rem;margin:0 0 14px;}
.list{list-style:none;padding:0;margin:0;display:grid;gap:12px;}
.row{display:flex;gap:14px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden;text-decoration:none;color:var(--text);}
.row:hover{background:var(--surface-2);}
.row .thumb{width:104px;min-width:104px;height:104px;object-fit:cover;background:var(--surface-3);}
.row .thumb-ph{width:104px;min-width:104px;height:104px;display:flex;align-items:center;justify-content:center;font-size:2rem;background:var(--surface-3);}
.row .body{padding:11px 14px 11px 0;flex:1;min-width:0;}
.row .r-when{color:var(--accent);font-size:.76rem;font-weight:700;text-transform:uppercase;letter-spacing:.03em;}
.row .r-title{font-family:'Poppins',sans-serif;font-weight:700;font-size:1.02rem;margin:2px 0 3px;line-height:1.2;}
.row .r-sub{color:var(--text-2);font-size:.82rem;}
.row .r-tags{margin-top:6px;display:flex;flex-wrap:wrap;gap:6px;}
.row .tag{background:var(--surface-3);border-radius:999px;padding:2px 9px;font-size:.68rem;color:var(--text-2);}
.row .tag.cat{background:var(--accent);color:#fff;font-weight:700;}
.empty{background:var(--surface-2);border:1px solid var(--border);border-left:4px solid var(--accent);border-radius:var(--radius);padding:20px 22px;margin:8px 0 10px;}
.empty h2{font-family:'Poppins',sans-serif;font-size:1.1rem;margin:0 0 6px;}
.empty p{color:var(--text-2);margin:0 0 12px;}
.empty .links a{display:inline-block;margin:0 14px 6px 0;}
.foot{margin-top:40px;padding-top:18px;border-top:1px solid var(--border);color:var(--muted);font-size:.82rem;}
.foot a{color:var(--text-2);}
.notfound{text-align:center;padding:80px 18px;}
.notfound .big{font-size:3.6rem;margin-bottom:8px;}
.btn{display:inline-flex;align-items:center;gap:7px;background:var(--accent);color:#fff;text-decoration:none;
  border:none;border-radius:var(--radius-sm);padding:11px 18px;font-weight:700;font-size:.9rem;cursor:pointer;font-family:inherit;}
.btn.secondary{background:var(--surface-2);color:var(--text);border:1px solid var(--border);}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin:18px 0 8px;}
/* ── AUTO WRITE-UP / TOP PICKS DIGEST ── */
.digest{background:var(--surface-2);border:1px solid var(--border);border-left:4px solid var(--accent);border-radius:var(--radius);padding:16px 18px 10px;margin:0 0 20px;}
.digest .digest-sum{font-size:1rem;color:var(--text);margin:0 0 12px;}
.digest .picks{list-style:none;padding:0;margin:0 0 6px;display:grid;gap:12px;}
.digest .pick{border-top:1px solid var(--border);padding-top:11px;}
.digest .pick:first-child{border-top:none;padding-top:0;}
.digest .pick-title{font-family:'Poppins',sans-serif;font-weight:700;font-size:1.02rem;color:var(--text);text-decoration:none;}
.digest .pick-title:hover{color:var(--accent);}
.digest .pick-sponsored{display:inline-block;margin-left:8px;background:var(--yellow);color:#111;border-radius:999px;padding:1px 9px;font-family:'Poppins',sans-serif;font-weight:800;font-size:.62rem;text-transform:uppercase;letter-spacing:.04em;vertical-align:middle;}
.digest .pick-meta{color:var(--accent);font-size:.76rem;font-weight:700;text-transform:uppercase;letter-spacing:.03em;margin:3px 0 0;}
.digest .pick-desc{color:var(--text-2);font-size:.88rem;margin:4px 0 0;}
.digest .digest-hi{color:var(--text-2);font-size:.86rem;margin:10px 0 2px;}
.digest .digest-hi a{color:var(--text);font-weight:600;}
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
@media (max-width:560px){.kp-signup form{flex-direction:column;}.kp-signup button{width:100%;}h1{font-size:1.55rem;}
  .row .thumb,.row .thumb-ph{width:84px;min-width:84px;height:84px;}}
`;

function signupHtml(source) {
  return `
<section class="kp-signup" data-source="${esc(source || 'collection-page')}" aria-label="Weekly email signup">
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
}

// kpSubscribe copied verbatim from index.html / event page so the POST to
// /api/subscribe behaves identically on collection pages.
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
}`;

// Fixed collection routes, for the in-page nav row.
const COLLECTIONS = [
  { path: '/this-weekend', label: 'This weekend' },
  { path: '/today', label: 'Today' },
  { path: '/tonight', label: 'Tonight' },
  { path: '/free', label: 'Free' },
  { path: '/live-music', label: 'Live music' },
  { path: '/date-night', label: 'Date night' },
  { path: '/with-kids', label: 'With kids' },
];

function collNav(activePath) {
  const links = COLLECTIONS.map(c =>
    `<a href="${c.path}"${c.path === activePath ? ' class="on"' : ''}>${esc(c.label)}</a>`
  ).join('');
  return `<nav class="collnav" aria-label="Event collections">${links}</nav>`;
}

function pageHead(title, desc, canonical, image) {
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
<meta property="og:image" content="${esc(image || FALLBACK_IMAGE)}"/>
<meta property="og:site_name" content="Knox Pulse"/>
<meta property="og:locale" content="en_US"/>
<meta name="twitter:card" content="summary_large_image"/>
<meta name="twitter:title" content="${t}"/>
<meta name="twitter:description" content="${d}"/>
<meta name="twitter:image" content="${esc(image || FALLBACK_IMAGE)}"/>
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&family=Poppins:wght@700;800&display=swap"/>
<style>${PAGE_CSS}</style>
</head>`;
}

function topbar() {
  return `<header class="topbar"><div class="wrap">
    <a class="brand" href="/">Knox<span>Pulse</span></a>
    <span class="tagline">Your guide to Knoxville's rhythm</span>
  </div></header>`;
}

/** Human "when" label for a listing (venue → open status; else next occ). */
function whenLabel(l, todayISO, occFor) {
  if (l.eventType === 'venue') {
    return l.startTime ? `Opens ${formatTime(l.startTime)}` : 'Open daily';
  }
  const occ = occFor ? occFor(l) : getNextOccurrenceDate(l);
  const { date, time } = formatOccurrence(occ, todayISO);
  return [date, time].filter(Boolean).join(' · ');
}

// ── Auto-generated write-up (digest) ────────────────────────────────────────
// A short, self-refreshing editorial block for the time-based collection pages.
// It is rebuilt from the live listings on every request, so it never goes
// stale and needs no scheduled job. Sponsored (featured) events are always
// pinned to the top of the picks and carry a visible "Sponsored" label.

/**
 * Featured/sponsored test — mirrors assets/app.js isFeatured(): a listing is
 * featured when `featured` is truthy and any `featuredUntil` date (YYYY-MM-DD)
 * has not passed. NOTE: this reads the flag off the listing record, so for a
 * Stripe-paid sponsorship to appear here the `featured`/`featuredUntil` fields
 * must be present in data/listings.json for that listing.
 */
export function isFeatured(l, todayISO) {
  if (!l || !l.featured) return false;
  if (l.featuredUntil && String(l.featuredUntil) < todayISO) return false;
  return true;
}

/** Collapse whitespace and truncate to ~n chars on a word boundary. */
function clip(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  const sp = cut.lastIndexOf(' ');
  return (sp > 40 ? cut.slice(0, sp) : cut).replace(/[\s,;:.–-]+$/, '') + '…';
}

const DIGEST_FREE = l => l.costScale === 'Free';
const DIGEST_FAMILY = l => l.category === 'Family & Kids' || !!l.strollerFriendly;
const DIGEST_MUSIC = l => l.category === 'Live Music';

/**
 * Choose up to `max` top picks. Sponsored events come first (always), then a
 * spread across distinct categories, richest first (description + image).
 */
function selectPicks(listings, todayISO, max) {
  const picks = [];
  const add = l => { if (picks.length < max && !picks.includes(l)) picks.push(l); };

  // 1) Sponsored first, always.
  for (const l of listings) if (isFeatured(l, todayISO)) add(l);

  // 2) Spread across distinct categories, richest content first.
  const rest = listings.filter(l => !isFeatured(l, todayISO));
  const score = l => (l.description ? 2 : 0) + (l.image ? 1 : 0);
  const ranked = [...rest].sort((a, b) => score(b) - score(a));
  const seenCat = new Set();
  for (const l of ranked) {
    if (picks.length >= max) break;
    const c = l.category || '';
    if (seenCat.has(c)) continue;
    seenCat.add(c); add(l);
  }
  // 3) Backfill (ignore category spread) if still short.
  for (const l of ranked) { if (picks.length >= max) break; add(l); }
  return picks;
}

/**
 * Build the auto write-up for a time-based collection page. Returns '' when
 * there are no listings. `scopeLabel` is a natural phrase ("this weekend",
 * "today", "tonight") woven into the summary and highlight lines.
 */
export function renderDigest(listings, todayISO, occFor, scopeLabel, activePath) {
  if (!Array.isArray(listings) || !listings.length) return '';
  const scope = scopeLabel || 'coming up';

  // Dynamic summary: count + top 3 categories by frequency.
  const counts = {};
  for (const l of listings) {
    const c = (l.category || '').trim();
    if (c) counts[c] = (counts[c] || 0) + 1;
  }
  const topCats = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0]);
  let catsPhrase = '';
  if (topCats.length === 1) catsPhrase = `, including ${topCats[0].toLowerCase()}`;
  else if (topCats.length > 1) {
    const last = topCats[topCats.length - 1].toLowerCase();
    const head = topCats.slice(0, -1).map(c => c.toLowerCase()).join(', ');
    catsPhrase = `, from ${head} to ${last}`;
  }
  const n = listings.length;
  const summary = `There ${n === 1 ? 'is' : 'are'} <strong>${n}</strong> ${n === 1 ? 'thing' : 'things'} to do in Knoxville ${esc(scope)}${esc(catsPhrase)}. Here are our top picks, refreshed automatically as new events are added.`;

  // Top picks (sponsored pinned first, labeled).
  const picks = selectPicks(listings, todayISO, 4);
  const picksHtml = picks.map(l => {
    const when = whenLabel(l, todayISO, occFor);
    const venue = venueOf(l);
    const meta = [when, venue].filter(Boolean).join(' · ');
    const badge = isFeatured(l, todayISO) ? ' <span class="pick-sponsored">✦ Sponsored</span>' : '';
    const desc = l.description ? `<p class="pick-desc">${esc(clip(l.description, 160))}</p>` : '';
    return `<li class="pick">
      <a class="pick-title" href="/events/${slugFor(l)}">${esc(l.title)}</a>${badge}
      ${meta ? `<div class="pick-meta">${esc(meta)}</div>` : ''}
      ${desc}
    </li>`;
  }).join('');

  // Highlight links (skip the one matching the current page).
  const hi = [];
  const push = (pred, path, label) => {
    if (path === activePath) return;
    const c = listings.filter(pred).length;
    if (c) hi.push(`<a href="${path}">${c} ${label}</a>`);
  };
  push(DIGEST_FREE, '/free', 'free');
  push(DIGEST_FAMILY, '/with-kids', 'family-friendly');
  push(DIGEST_MUSIC, '/live-music', 'live music');
  const hiHtml = hi.length ? `<p class="digest-hi">Also ${esc(scope)}: ${hi.join(' · ')}.</p>` : '';

  return `<section class="digest" aria-label="Top picks">
    <p class="digest-sum">${summary}</p>
    <ol class="picks">${picksHtml}</ol>
    ${hiHtml}
  </section>`;
}

function listRow(l, todayISO, occFor) {
  const venue = venueOf(l);
  const sub = [venue, l.neighborhood].filter(Boolean).join(' · ');
  const price = priceDisplay(l);
  const when = whenLabel(l, todayISO, occFor);
  const tags = [
    l.category ? `<span class="tag cat">${esc(l.category)}</span>` : '',
    price ? `<span class="tag">${esc(price)}</span>` : '',
    l.ageRestrictions ? `<span class="tag">${esc(l.ageRestrictions)}</span>` : '',
  ].filter(Boolean).join('');
  const thumb = l.image
    ? `<img class="thumb" src="${esc(l.image)}" alt="" loading="lazy" width="104" height="104"/>`
    : `<div class="thumb-ph">${esc(l.emoji || '📍')}</div>`;
  return `<li><a class="row" href="/events/${slugFor(l)}">
    ${thumb}
    <div class="body">
      ${when ? `<div class="r-when">${esc(when)}</div>` : ''}
      <div class="r-title">${esc(l.title)}</div>
      ${sub ? `<div class="r-sub">${esc(sub)}</div>` : ''}
      ${tags ? `<div class="r-tags">${tags}</div>` : ''}
    </div>
  </a></li>`;
}

function emptyBlock(exceptPath) {
  const others = COLLECTIONS.filter(c => c.path !== exceptPath)
    .map(c => `<a href="${c.path}">${esc(c.label)}</a>`).join('');
  return `<div class="empty">
    <h2>Nothing upcoming right now</h2>
    <p>We don't have anything on the calendar here at the moment — check back soon, or try another collection:</p>
    <div class="links"><a href="/">All events</a>${others}</div>
  </div>`;
}

// ── Public page builders ───────────────────────────────────────────────────

/**
 * Build a full collection page.
 * opts: { title, description, intro, canonicalPath, activePath, source,
 *         listings (already sorted upcoming), image, metaHtml }
 */
export function renderCollectionPage(opts) {
  const {
    title, description, intro, canonicalPath, activePath,
    source, listings = [], image, metaHtml = '', occFor, badgeHtml = '',
    digest = false, scopeLabel = '',
  } = opts;
  const canonical = `${SITE}${canonicalPath}`;
  const todayISO = etParts().iso;

  const digestHtml = digest
    ? renderDigest(listings, todayISO, occFor, scopeLabel, activePath)
    : '';

  const count = listings.length;
  const listHtml = count
    ? `<p class="count">${count} upcoming ${count === 1 ? 'event' : 'events'}, soonest first.</p>
       <ul class="list">${listings.map(l => listRow(l, todayISO, occFor)).join('')}</ul>`
    : emptyBlock(activePath);

  const sub = title.split(' — ')[0];

  const body = `<body>
${topbar()}
<main class="wrap">
  <h1>${esc(sub)}</h1>
  ${badgeHtml || ''}
  <p class="sub">Knoxville, TN</p>
  ${collNav(activePath)}
  ${metaHtml}
  ${intro ? `<p class="intro">${esc(intro)}</p>` : ''}
  ${digestHtml}
  ${listHtml}
  ${signupHtml(source)}
  <div class="foot">
    <p><a href="/">← All Knoxville events</a> · <a href="/this-weekend">This weekend</a> · <a href="/today">Today</a> · <a href="/tonight">Tonight</a></p>
    <p>Knox Pulse — your guide to Knoxville's rhythm.</p>
  </div>
</main>
<script>${SIGNUP_JS}</script>
</body>
</html>`;

  return pageHead(title, description, canonical, image) + body;
}

/** Styled 404 (HTTP 404) for unknown / below-threshold neighborhood & venue. */
export function render404(what) {
  const head = pageHead(
    `${what || 'Page'} not found — Knox Pulse`,
    `This Knox Pulse page could not be found. Browse all Knoxville events instead.`,
    `${SITE}/`,
    FALLBACK_IMAGE
  );
  const others = COLLECTIONS.map(c => `<a href="${c.path}">${esc(c.label)}</a>`).join(' · ');
  return head + `<body>
${topbar()}
<main class="wrap notfound">
  <div class="big">🧭</div>
  <h1>We couldn't find that page</h1>
  <p style="color:var(--text-2);max-width:520px;margin:10px auto 24px;">It may have moved, or the link is out of date. Here's where to go next:</p>
  <div class="actions" style="justify-content:center;">
    <a class="btn" href="/">Browse all events</a>
    <a class="btn secondary" href="/this-weekend">This weekend in Knoxville</a>
  </div>
  <p style="color:var(--text-2);margin-top:22px;">${others}</p>
</main>
</body>
</html>`;
}

const HTML_HEADERS = {
  'Content-Type': 'text/html;charset=UTF-8',
  'Cache-Control': 'public, max-age=300, s-maxage=3600',
};

/** Load listings.json via env.ASSETS (same pattern as the event page). */
export async function loadListings(context) {
  const url = new URL(context.request.url);
  const resp = await context.env.ASSETS.fetch(
    new Request(new URL('/data/listings.json', url.origin).toString())
  );
  return resp.json();
}

/**
 * Load data/verified-venues.json via env.ASSETS and return a Set of normalized
 * tokens (lowercased name + slug for each entry) for membership checks.
 *
 * Fully defensive: a missing/empty/invalid file or any fetch error yields an
 * empty Set, so callers render no badge and behave exactly as before.
 * Accepts either {"verified": [...]} or a bare array; entries may be strings or
 * objects with a `name`/`slug`.
 */
export async function loadVerifiedVenues(context) {
  try {
    const url = new URL(context.request.url);
    const resp = await context.env.ASSETS.fetch(
      new Request(new URL('/data/verified-venues.json', url.origin).toString())
    );
    if (!resp || !resp.ok) return new Set();
    const data = await resp.json();
    const list = Array.isArray(data)
      ? data
      : (data && Array.isArray(data.verified) ? data.verified : []);
    const set = new Set();
    for (const entry of list) {
      const s = String(
        entry == null ? ''
          : (typeof entry === 'object' ? (entry.name || entry.slug || '') : entry)
      ).trim();
      if (!s) continue;
      set.add(s.toLowerCase());
      set.add(slugifyName(s));
    }
    return set;
  } catch {
    return new Set();
  }
}

/** True when the venue (by name or slug) is present in the verified Set. */
export function isVerifiedVenue(set, name, slug) {
  if (!set || !set.size) return false;
  const n = String(name || '').trim().toLowerCase();
  const sl = String(slug || '').trim().toLowerCase();
  if (n && set.has(n)) return true;
  if (sl && set.has(sl)) return true;
  if (name && set.has(slugifyName(name))) return true;
  return false;
}

/** Venue metadata (address/map/links) picked from the richest matching listing. */
export function venueMetaHtml(listing) {
  const rows = [];
  const venue = listing.venueName || venueOf(listing);
  if (listing.location) {
    rows.push(`<p><span class="label">Address</span>📍 <a href="${esc(mapsUrl(listing))}" target="_blank" rel="noopener">${esc(listing.location)}</a></p>`);
  } else {
    rows.push(`<p><span class="label">Find it</span>📍 <a href="${esc(mapsUrl(listing))}" target="_blank" rel="noopener">${esc(venue || 'Knoxville, TN')} on Google Maps</a></p>`);
  }
  const links = [];
  if (listing.website) links.push(`<a href="${esc(listing.website)}" target="_blank" rel="noopener">🌐 Website</a>`);
  if (listing.instagram) links.push(`<a href="https://instagram.com/${esc(listing.instagram)}" target="_blank" rel="noopener">📷 @${esc(listing.instagram)}</a>`);
  if (links.length) rows.push(`<p><span class="label">Links</span>${links.join(' &nbsp; ')}</p>`);
  return `<div class="venue-meta">${rows.join('')}</div>`;
}

export { SITE, venueOf, mapsUrl };
