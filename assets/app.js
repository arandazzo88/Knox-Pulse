const firebaseConfig = {
  apiKey: "AIzaSyBCb7L2HgVzhPlh_xSQCxuBipuEyZdpjF8",
  authDomain: "knox-pulse.firebaseapp.com",
  projectId: "knox-pulse",
  storageBucket: "knox-pulse.firebasestorage.app",
  messagingSenderId: "512082235444",
  appId: "1:512082235444:web:86b5d56f8d9993cb193a61"
};
let db, storage;
try {
  firebase.initializeApp(firebaseConfig);
  db = firebase.firestore();
  storage = firebase.storage();
} catch(e) {
  console.warn('Firebase init failed — running with static data only.', e);
}

// ============================================================
// ANALYTICS — GA4 event tracking (via the Google tag GTM loads, G-T313LC3KV6)
// kpTrack sends a GA4 event straight to the on-page gtag() the GTM "Google tag"
// installs, so no extra GTM triggers/tags are needed. Fire-and-forget; never
// throws into the caller.
// ============================================================
function kpTrack(name, params){
  try{
    window.dataLayer = window.dataLayer || [];
    if(typeof window.gtag === 'function'){ window.gtag('event', name, params || {}); }
    else { window.dataLayer.push(Object.assign({event:name}, params || {})); }
  }catch(e){ /* analytics must never break the UI */ }
}

// ============================================================
// DATA — loaded asynchronously from /data/listings.json
// ============================================================
// Listings + events are loaded at runtime from /data/listings.json
// (the single source of truth, also consumed by the SSR middleware).
let LISTINGS = [];

// Featured overlay: { listingId: {featured, featuredUntil} }. Decouples the
// Sponsored flag from the listing doc so ANY listing — including catalog ones
// in data/listings.json that are deduped out of allListings() — can be made
// featured. Populated from the `listings` Firestore collection on load.
let featuredOverlay = (function(){ try{ return JSON.parse(localStorage.getItem('kp_featured')||'{}'); }catch(e){ return {}; } })();

// Venue photo library (Package 7) — venue name → {photo, photo_source, ...}.
// Loaded defensively from /data/venues.json; if the file is absent or the
// fetch fails, VENUES stays {} and image behavior is EXACTLY as before.
let VENUES = {};

// ============================================================
// ACTIVITY-BASED IMAGE FALLBACK
// When a listing (built-in without a specific photo, or a
// community-submitted event) has no image, fall back to an
// on-topic photo for its category instead of generic stock.
// If the category isn't mapped, the card shows the listing's
// own emoji placeholder — which is always relevant.
// ============================================================
const ACTIVITY_IMG = {
  'Sports & Recreation': 'https://wsrv.nl/?url=https%3A%2F%2Fassets.simpleviewinc.com%2Fsimpleview%2Fimage%2Fupload%2Fc_limit%2Ch_1200%2Cq_75%2Cw_1200%2Fv1%2Fcrm%2Fknoxville%2FNeyland-Stadium-exterior_ac03670a-5056-a348-3a177605b11a7557.jpg',
  'Live Music': 'https://wsrv.nl/?url=https%3A%2F%2Fthemillandmine.com%2Fwp-content%2Fuploads%2FJaar.slider.jpg',
  'Theater & Performance': 'https://wsrv.nl/?url=https%3A%2F%2Fknoxbijou.org%2Fwp-content%2Fuploads%2FCoraWagoner_tntheatre_BE2019-1-scaled.jpg',
  'Markets': 'https://wsrv.nl/?url=https%3A%2F%2Fwww.nourishknoxville.org%2Fwp-content%2Fuploads%2F2024%2F02%2FFarmersMarket-017-e1712306408621.jpg',
  'Outdoor & Nature': 'https://wsrv.nl/?url=https%3A%2F%2Fstatic.wixstatic.com%2Fmedia%2F80d2f6_9719729837384760b3b3883892d901eb~mv2.jpg',
  'Tours & Experiences': 'https://wsrv.nl/?url=https%3A%2F%2Fassets.simpleviewinc.com%2Fsimpleview%2Fimage%2Fupload%2Fc_limit%2Ch_1200%2Cq_75%2Cw_1200%2Fv1%2Fcrm%2Fknoxville%2F231-3-22515_jpeg-414653520b80e36_4146f273-d984-a375-e354c5aa31a1afaa.jpg',
  'Arts & Museums': 'https://wsrv.nl/?url=https%3A%2F%2Fknoxart.org%2Fwp-content%2Fuploads%2F2025%2F03%2FContact_Header-1800x763-01.jpg',
  'Festivals & Events': 'https://wsrv.nl/?url=https%3A%2F%2Fstatic.wixstatic.com%2Fmedia%2F6aa64a_2e7deb1291634667af77f1db72c63bcf~mv2.jpg%2Fv1%2Ffill%2Fw_2500%2Ch_1666%2Cal_c%2F6aa64a_2e7deb1291634667af77f1db72c63bcf~mv2.jpg',
  'Dancing': 'https://wsrv.nl/?url=https%3A%2F%2Fcommons.wikimedia.org%2Fwiki%2FSpecial%3AFilePath%2FFlurry_Festival_2019_contra_dance.jpg%3Fwidth%3D1000',
  'Film & Cinema': 'https://wsrv.nl/?url=https%3A%2F%2Fwww.tennesseetheatre.com%2Fassets%2Fimg%2Fmeta-image-default-eb90e235fa.jpg',
  'Karaoke': 'https://wsrv.nl/?url=https%3A%2F%2Fcdn.sanity.io%2Fimages%2Fqr2k8uuz%2Fproduction%2F9f3ceceb3c8665f62163f96b0b614bdc2ba345e0-600x400.jpg',
  'Comedy': 'https://wsrv.nl/?url=https%3A%2F%2Fscruffycity.com%2Fapp%2Fuploads%2F2025%2F08%2Fg1112.jpg',
  'Trivia & Games': 'https://wsrv.nl/?url=https%3A%2F%2Fgypsycircuscider.com%2Fwp-content%2Fuploads%2F2024%2F10%2FTO.jpg',
  'Fitness & Wellness': 'https://wsrv.nl/?url=https%3A%2F%2Fcommons.wikimedia.org%2Fwiki%2FSpecial%3AFilePath%2FYoga_Class_at_a_Gym.JPG%3Fwidth%3D1000',
  'Happy Hour & Specials': 'https://wsrv.nl/?url=https%3A%2F%2Fwww.marblecitymarket.com%2Fwp-content%2Fuploads%2FMARB_1518_PHOTO_ANGLE-72.jpg'
  // 'Community & Social' intentionally unmapped -> shows emoji placeholder
};
// Resolve the best image for any listing: explicit photo first,
// then category fallback. Returns '' to signal "use emoji".
// Venue photo fallback: when a listing has no own image, use the venue's photo
// from /data/venues.json (Package 7) before any category stock image. Guarded —
// a missing/empty VENUES map just yields '', so the chain below is unchanged.
function venuePhoto(l){
  try{
    const v = l && l.venueName && VENUES[l.venueName];
    if(v && v.photo) return v.photo;
  }catch(e){}
  return '';
}
function imgSrc(l){ return (l && (l.image || venuePhoto(l) || ACTIVITY_IMG[l.category])) || ''; }

// ============================================================
// SPONSORED / FEATURED LISTINGS (monetization)
// A listing with featured:true is a paid sponsor placement. It gets a
// "Sponsored" badge, a gold-accented card, and is pinned to the top of the
// default browse view. An optional featuredUntil (YYYY-MM-DD) auto-expires it.
// Paid placement is always clearly labeled "Sponsored" per FTC guidance.
// ============================================================
function isFeatured(l){
  if(!l) return false;
  const o = featuredOverlay && featuredOverlay[l.id];
  // The server-managed overlay wins when present; otherwise fall back to a
  // flag on the doc itself (legacy / local).
  let feat = (o && typeof o.featured === 'boolean') ? o.featured : !!l.featured;
  if(!feat) return false;
  const until = (o && o.featuredUntil) || l.featuredUntil;
  if(until){
    try{ if(String(until) < todayStr()) return false; }catch(e){}
  }
  return true;
}
// Stable-pin featured listings to the front, keeping each group's existing order.
function pinFeatured(arr){
  if(!Array.isArray(arr)) return arr;
  const feat=[], rest=[];
  for(const l of arr){ (isFeatured(l)?feat:rest).push(l); }
  return feat.length ? feat.concat(rest) : arr;
}

// ── Event slug (MUST stay byte-for-byte in sync with functions/_shared/slug.js) ──
// This is a duplicate of the server module's algorithm so client links match the
// server-rendered /events/<slug> pages. If you change one copy, change both.
function kpFnv1aHex(str){
  let h=0x811c9dc5;
  for(let i=0;i<str.length;i++){ h^=str.charCodeAt(i); h=Math.imul(h,0x01000193); }
  return (h>>>0).toString(16).padStart(8,'0');
}
function slugFor(listing){
  const id=String((listing&&listing.id)!=null?listing.id:'');
  let base=String((listing&&listing.title)==null?'':listing.title)
    .toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'')
    .slice(0,60).replace(/-+$/,'');
  if(!base) base='event';
  return base+'-'+kpFnv1aHex(id).slice(0,6);
}
function eventPath(listing){ return '/events/'+slugFor(listing); }

// ============================================================
// STATE
// ============================================================
let currentListing = null;
let selectedStar = 0;
let activeCosts = [];
let activeTimes = [];
let activeDows = [];
let localReviews = JSON.parse(localStorage.getItem('kp_reviews')||'{}');
let localPhotos = JSON.parse(localStorage.getItem('kp_photos')||'{}');
let communityEvents = JSON.parse(localStorage.getItem('kp_events')||'[]');
let editRequests = JSON.parse(localStorage.getItem('kp_edits')||'[]');

// ============================================================
// FIRESTORE BOOTSTRAP
// Loads all shared data from Firestore into local state,
// falls back to localStorage cache if offline.
// ============================================================
async function initFromFirestore(){
  if(!db){applyFilters();return;}
  try {
    // ── Custom listings (admin-added) + featured overlay ─────
    const lSnap = await db.collection('listings').get();
    const rawListings = lSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    // Any `listings` doc carrying a `featured` field featureizes the listing
    // with that id (catalog, community, or custom). Stub docs (no title) carry
    // only the flag — they must NOT render as listings, so filter them out of
    // customListings while still reading their flag into the overlay.
    featuredOverlay = {};
    rawListings.forEach(d => {
      if (d && Object.prototype.hasOwnProperty.call(d, 'featured')) {
        featuredOverlay[d.id] = { featured: !!d.featured, featuredUntil: d.featuredUntil || null };
      }
    });
    customListings = rawListings.filter(d => d.title);
    localStorage.setItem(CUSTOM_LISTINGS_KEY, JSON.stringify(customListings));
    localStorage.setItem('kp_featured', JSON.stringify(featuredOverlay));

    // ── Community-submitted events ───────────────────────────
    // No orderBy: imported events may lack submittedAt, causing Firestore to exclude them
    const eSnap = await db.collection('communityEvents').get();
    // Effective id: prefer the doc's own data `id` field if present, else the
    // Firestore doc id. Keep this consistent with the crawler bridge and rescue
    // so de-duplication against listings.json actually works.
    communityEvents = eSnap.docs.map(d => { const data = d.data(); return normalizeEvent({ ...data, id: data.id || d.id }); })
      .sort((a, b) => (b.submittedAt || '') > (a.submittedAt || '') ? 1 : -1);
    localStorage.setItem('kp_events', JSON.stringify(communityEvents));

    // ── Reviews (all listings) ───────────────────────────────
    const rSnap = await db.collection('reviews')
      .orderBy('timestamp', 'desc').get();
    localReviews = {};
    rSnap.docs.forEach(d => {
      const r = d.data();
      if (!localReviews[r.listingId]) localReviews[r.listingId] = [];
      localReviews[r.listingId].push({ stars: r.stars, text: r.text, date: r.date });
    });
    localStorage.setItem('kp_reviews', JSON.stringify(localReviews));

    // ── Photo URLs (grouped by listing) ─────────────────────
    const pSnap = await db.collection('photos').get();
    localPhotos = {};
    pSnap.docs.forEach(d => {
      const p = d.data();
      if (!localPhotos[p.listingId]) localPhotos[p.listingId] = [];
      localPhotos[p.listingId].push(p.url);
    });
    localStorage.setItem('kp_photos', JSON.stringify(localPhotos));

    // ── Edit requests ────────────────────────────────────────
    // No longer read client-side: editRequests carry submitter PII and the
    // collection is locked (firestore rules read:if false). The admin
    // Edit-Requests tab now loads them from GET /api/admin-edits (admin-auth
    // gated, server-side service-account read). See loadAndRenderEdits().

  } catch(err) {
    console.warn('Firestore unavailable — using cached data.', err);
  }
  applyFilters();
  injectListingsJsonLd();
}

// ============================================================
// HELPERS
// ============================================================
function todayStr(){
  const n=new Date();
  return isoDateStr(n);
}
function isoDateStr(d){
  return d.getFullYear()+'-'+(d.getMonth()+1).toString().padStart(2,'0')+'-'+d.getDate().toString().padStart(2,'0');
}

function isHappeningOnDate(listing, dateStr){
  if(listing.eventType==='venue') return true;
  const d=new Date(dateStr+'T12:00:00');
  const dow=d.getDay();
  const dom=d.getDate();
  const month=d.getMonth();
  if(listing.eventType==='one-time'){
    if(listing.eventEndDate) return dateStr>=listing.eventDate && dateStr<=listing.eventEndDate;
    return listing.eventDate===dateStr;
  }
  const rule=listing.recurrenceRule;
  if(!rule) return false;
  switch(rule.type){
    case 'weekly': return rule.days.includes(dow);
    case 'weekly-seasonal': {
      if(!rule.days.includes(dow)) return false;
      if(rule.seasonStart && dateStr<rule.seasonStart) return false;
      if(rule.seasonEnd && dateStr>rule.seasonEnd) return false;
      if(rule.months && rule.months.length && !rule.months.includes(month)) return false;
      return true;
    }
    case 'monthly-weekday':
      if(dow!==rule.day) return false;
      return Math.ceil(dom/7)===rule.weekNum;
    case 'annual': return month===rule.month;
    default: return false;
  }
}

// ── Next occurrence ──────────────────────────────────────────
function getNextOccurrence(l){
  const today=new Date(); today.setHours(0,0,0,0);
  if(l.eventType==='venue') return null;
  if(l.eventType==='one-time'){
    if(!l.eventDate) return null;
    const d=new Date(l.eventDate+'T12:00:00');
    return d>=today?d:null;
  }
  const r=l.recurrenceRule;
  if(!r) return null;
  const max=new Date(today); max.setDate(max.getDate()+90);
  for(const d=new Date(today);d<=max;d.setDate(d.getDate()+1)){
    const dow=d.getDay(),dom=d.getDate(),mo=d.getMonth();
    let hit=false;
    if(r.type==='weekly') hit=r.days.includes(dow);
    else if(r.type==='weekly-seasonal'){
      const ds=isoDateStr(d);
      hit=r.days.includes(dow)
        &&(!r.months||!r.months.length||r.months.includes(mo))
        &&(!r.seasonStart||ds>=r.seasonStart)
        &&(!r.seasonEnd||ds<=r.seasonEnd);
    }
    else if(r.type==='monthly-weekday') hit=dow===r.day&&Math.ceil(dom/7)===r.weekNum;
    else if(r.type==='annual') hit=mo===r.month&&dom<=7;
    if(hit) return new Date(d);
  }
  return null;
}
function fmtNextDate(d){
  if(!d) return '';
  const today=new Date(); today.setHours(0,0,0,0);
  const diff=Math.round((d-today)/(864e5));
  if(diff===0) return 'Today';
  if(diff===1) return 'Tomorrow';
  const mo=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return mo[d.getMonth()]+' '+d.getDate();
}

// ── Haversine distance (miles) ───────────────────────────────
function haversine(lat1,lng1,lat2,lng2){
  const R=3958.8,toRad=x=>x*Math.PI/180;
  const dLat=toRad(lat2-lat1),dLng=toRad(lng2-lng1);
  const a=Math.sin(dLat/2)**2+Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLng/2)**2;
  return R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));
}

// ── Add to Calendar (.ics) ───────────────────────────────────
function addToCalendar(id){
  const l=allListings().find(x=>x.id===id);
  if(!l) return;
  kpTrack('add_to_calendar',{item_id:l.id, item_name:l.title, item_category:l.category});
  const pad=n=>String(n).padStart(2,'0');
  function icsDate(dateStr,timeStr){
    const d=new Date((dateStr||todayStr())+'T'+(timeStr||'09:00')+':00');
    return d.getFullYear()+pad(d.getMonth()+1)+pad(d.getDate())+'T'+pad(d.getHours())+pad(d.getMinutes())+'00';
  }
  let dtStart,dtEnd,rrule='';
  if(l.eventType==='one-time'){
    dtStart=icsDate(l.eventDate,l.startTime);
    dtEnd=icsDate(l.eventDate,l.endTime||l.startTime);
  } else {
    const next=getNextOccurrence(l);
    const base=next?next.getFullYear()+'-'+pad(next.getMonth()+1)+'-'+pad(next.getDate()):todayStr();
    dtStart=icsDate(base,l.startTime);
    dtEnd=icsDate(base,l.endTime||l.startTime);
    const r=l.recurrenceRule;
    if(r){
      const days=['SU','MO','TU','WE','TH','FR','SA'];
      if(r.type==='weekly') rrule='RRULE:FREQ=WEEKLY;BYDAY='+r.days.map(d=>days[d]).join(',');
      else if(r.type==='monthly-weekday'){const nums=['','1','2','3','4'];rrule='RRULE:FREQ=MONTHLY;BYDAY='+nums[r.weekNum]+days[r.day];}
      else if(r.type==='annual') rrule='RRULE:FREQ=YEARLY';
    }
  }
  const ics=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Knox Pulse//EN','BEGIN:VEVENT',
    'SUMMARY:'+(l.title||'').replace(/,/g,'\\,'),
    'DESCRIPTION:'+(l.description||'').replace(/,/g,'\\,').replace(/\n/g,'\\n'),
    'LOCATION:'+(l.location||'').replace(/,/g,'\\,'),
    'DTSTART:'+dtStart,'DTEND:'+dtEnd,
    rrule,'URL:https://www.theknoxpulse.com'+eventPath(l),
    'END:VEVENT','END:VCALENDAR'].filter(Boolean).join('\r\n');
  const a=document.createElement('a');
  a.href='data:text/calendar;charset=utf-8,'+encodeURIComponent(ics);
  a.download=(l.title||'event').replace(/[^a-z0-9]/gi,'_')+'.ics';
  a.click();
}

// ── Directions URL ───────────────────────────────────────────
function directionsUrl(l){
  if(l.lat&&l.lng) return `https://www.google.com/maps/search/?api=1&query=${l.lat},${l.lng}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(l.location)}`;
}

// ── Filter badge ─────────────────────────────────────────────
function updateFilterBadge(){
  try{
    const sortEl=document.getElementById('f-sort');
    const g=id=>{const el=document.getElementById(id);return el?el.value:'';};
    const n=[g('f-cat'),g('f-inout'),g('f-dist'),g('f-season'),g('f-age'),g('f-nbhd'),g('f-date'),sortEl?sortEl.value:'']
      .filter(Boolean).length + activeCosts.length + activeTimes.length + activeDows.length + (document.getElementById('f-stroller')?.checked?1:0);
    const btn=document.getElementById('filter-toggle');
    if(btn){btn.textContent=n>0?`⚙ Filters · ${n}`:'⚙ Filters';btn.classList.toggle('has-filters',n>0);}
  }catch(e){}
}

// ── Near Me ──────────────────────────────────────────────────
let userLat=null,userLng=null;
function requestNearMe(){
  if(userLat!==null){applyFilters();return;}
  if(!navigator.geolocation){showToast('Geolocation not supported');return;}
  navigator.geolocation.getCurrentPosition(pos=>{
    userLat=pos.coords.latitude; userLng=pos.coords.longitude;
    applyFilters();
    showToast('Sorted by distance from you');
  },()=>{
    showToast('Location access denied');
    const s=document.getElementById('f-sort'); if(s) s.value='';
    updateFilterBadge();
  });
}

// ── PWA Install ──────────────────────────────────────────────
let deferredInstallPrompt=null;
window.addEventListener('beforeinstallprompt',e=>{
  e.preventDefault();
  deferredInstallPrompt=e;
  if(!localStorage.getItem('kp_install_dismissed')){
    setTimeout(()=>{
      const b=document.getElementById('install-banner');
      if(b) b.style.display='flex';
    },30000);
  }
});
function installPWA(){
  if(!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  deferredInstallPrompt.userChoice.then(()=>{
    deferredInstallPrompt=null;
    const b=document.getElementById('install-banner');
    if(b) b.style.display='none';
  });
}
function dismissInstallBanner(){
  const b=document.getElementById('install-banner');
  if(b) b.style.display='none';
  localStorage.setItem('kp_install_dismissed','1');
}

function to24h(t){
  if(!t) return '';
  t = t.trim().toLowerCase();
  const pm = t.endsWith('pm'), am = t.endsWith('am');
  if(pm || am){
    const clean = t.replace(/[ap]m/,'').trim();
    let [h,m='00'] = clean.split(':');
    h = parseInt(h,10); m = parseInt(m,10);
    if(pm && h!==12) h+=12;
    if(am && h===12) h=0;
    return String(h).padStart(2,'0')+':'+String(m).padStart(2,'0');
  }
  return t; // already 24h
}

function formatTime(t){
  if(!t) return '';
  const norm = to24h(t);
  const[h,m]=norm.split(':').map(Number);
  const period=h>=12?'pm':'am';
  const h12=h===0?12:h>12?h-12:h;
  return h12+(m?':'+String(m).padStart(2,'0'):'')+period;
}

const DOW_NAMES=['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
function normalizeEvent(e){
  // eventType
  const rawType=(e.eventType||'').toLowerCase().replace(/[^a-z]/g,'-');
  if(rawType.includes('one')) e.eventType='one-time';
  else if(rawType.includes('venue')) e.eventType='venue';
  else if(rawType.includes('recurr')||rawType.includes('weekly')||rawType.includes('monthly')) e.eventType='recurring';
  // times → 24h
  if(e.startTime) e.startTime=to24h(e.startTime);
  if(e.endTime)   e.endTime=to24h(e.endTime);
  // coords
  if(!e.lat && e.latitude)  e.lat=e.latitude;
  if(!e.lng && e.longitude) e.lng=e.longitude;
  // daysOfWeek: string names → ints
  if(e.daysOfWeek && e.daysOfWeek.length && typeof e.daysOfWeek[0]==='string'){
    e.daysOfWeek=e.daysOfWeek.map(d=>{const i=DOW_NAMES.indexOf(d.toLowerCase());return i>=0?i:0;});
  }
  // eventDate from id slug (e.g. "bustie-2026-06-20" → "2026-06-20")
  if(!e.eventDate && e.id){
    const m=e.id.match(/(\d{4}-\d{2}-\d{2})/);
    if(m) e.eventDate=m[1];
  }
  // build recurrenceRule for recurring events that have daysOfWeek but no rule
  if(e.eventType==='recurring' && e.daysOfWeek?.length && !e.recurrenceRule){
    e.recurrenceRule={type:'weekly',days:e.daysOfWeek};
  }
  return e;
}

function getScheduleLabel(l){
  const time=l.startTime?formatTime(l.startTime)+(l.endTime?' – '+formatTime(l.endTime):''):'';
  let freq='';
  if(l.eventType==='venue'){freq='Open regularly';}
  else if(l.eventType==='one-time'){
    freq=l.eventEndDate?`📅 ${l.eventDate} – ${l.eventEndDate}`:`📅 ${l.eventDate}`;
  } else{
    const r=l.recurrenceRule;
    if(r){
      const days=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
      const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const ordinals=['','1st','2nd','3rd','4th'];
      switch(r.type){
        case 'weekly': freq='🔁 Every '+(r.days.map(d=>days[d]).join(', ')); break;
        case 'weekly-seasonal': {
          const dayStr=r.days.map(d=>days[d]).join('/');
          let rangeStr=(r.months&&r.months.length)?r.months.map(m=>months[m]).join('/'):'';
          if(r.seasonStart||r.seasonEnd) rangeStr=(r.seasonStart||'')+(r.seasonEnd?' – '+r.seasonEnd:'');
          freq=`🔁 ${dayStr}s · ${rangeStr}`; break;
        }
        case 'monthly-weekday': freq='📅 '+ordinals[r.weekNum]+' '+days[r.day]+' of each month'; break;
        case 'annual': freq='📅 Annually in '+months[r.month]; break;
      }
    }
  }
  return [time,freq].filter(Boolean).join(' · ');
}

function getAvgRating(id){
  const revs=[...(localReviews[id]||[])];
  if(!revs.length) return null;
  return (revs.reduce((s,r)=>s+r.stars,0)/revs.length).toFixed(1);
}

function starsHtml(n){
  if(!n) return '<span style="color:var(--muted);font-size:.8rem;">No reviews yet</span>';
  const full=Math.round(n);
  let s='';
  for(let i=1;i<=5;i++) s+=i<=full?'★':'☆';
  return s;
}

function priceDisplay(l){
  if(l.price) return l.price;
  if(l.costScale==='Free') return 'Free';
  if(l.costScale) return l.costScale;
  return '';
}

// ============================================================
// STRUCTURED DATA — dynamic Event JSON-LD for AI & search
// Runs after listings load; re-runs when community events arrive.
// Any new listing automatically gets schema without code changes.
// ============================================================
function injectListingsJsonLd(){
  const today=new Date().toISOString().split('T')[0];
  const musicCategories=new Set(['Live Music','Comedy','Theater & Performance','Dancing']);
  const events=allListings().map(l=>{
    // Dates — skip anything without a real upcoming occurrence (past one-time
    // events, recurring series with no occurrence in the next 90 days, and
    // date-less venues) so we never advertise a past/undated event to Google as
    // "happening today" via a new Date() fallback.
    const next=getNextOccurrence(l);
    if(!next) return null;
    const startDt=next;
    const startDate=startDt.toISOString().split('T')[0];
    let endDate=startDate;
    if(l.endTime){
      const[eh,em]=(l.endTime||'0:0').split(':').map(Number);
      const ed=new Date(startDt);
      ed.setHours(eh,em||0,0,0);
      if(ed<=startDt) ed.setDate(ed.getDate()+1);
      endDate=ed.toISOString().split('T')[0];
    } else {
      const ed=new Date(startDt);
      ed.setHours(ed.getHours()+2);
      endDate=ed.toISOString().split('T')[0];
    }

    // Location
    const parts=(l.location||'').split(',');
    const street=parts[0]?.trim()||'';
    const vName=l.venueName||street||'Knoxville, TN';
    const eventUrl='https://www.theknoxpulse.com'+eventPath(l);

    const ev={
      '@type':'Event',
      name:l.title,
      // Always non-empty so Google doesn't flag "Missing field description"
      // on the homepage's client-rendered Event JSON-LD (matches the SSR
      // /events/ pages).
      description:(l.description||'').trim()||`${l.title} in Knoxville, TN.`,
      url:eventUrl,
      startDate,
      endDate,
      eventStatus:'https://schema.org/EventScheduled',
      eventAttendanceMode:'https://schema.org/OfflineEventAttendanceMode',
      location:{
        '@type':'Place',
        name:vName,
        address:{
          '@type':'PostalAddress',
          streetAddress:street,
          addressLocality:'Knoxville',
          addressRegion:'TN',
          addressCountry:'US'
        }
      },
      organizer:{
        '@type':'Organization',
        name:vName,
        url:l.website||eventUrl
      }
    };

    { const _img=imgSrc(l); if(_img) ev.image=_img; }

    if(musicCategories.has(l.category)){
      ev.performer={'@type':'PerformingGroup',name:vName};
    }

    const isFree=l.costScale==='Free'||(l.price||'').toLowerCase().includes('free');
    // Extract lowest numeric price for schema; fall back to costScale estimate
    let priceVal='0';
    if(!isFree){
      const nums=(l.price||'').replace(/[,$+]/g,'').match(/\d+/g);
      if(nums) priceVal=String(Math.min(...nums.map(Number)));
      else if(l.costScale==='$') priceVal='5';
      else if(l.costScale==='$$') priceVal='15';
      else if(l.costScale==='$$$') priceVal='40';
    }
    if(isFree||l.price||l.costScale){
      ev.offers={'@type':'Offer',price:priceVal,priceCurrency:'USD',
        availability:'https://schema.org/InStock',url:eventUrl,validFrom:today};
    }

    return ev;
  });

  const schema={'@context':'https://schema.org','@graph':events.filter(Boolean)};
  let el=document.getElementById('ld-events-dynamic');
  if(!el){
    el=document.createElement('script');
    el.type='application/ld+json';
    el.id='ld-events-dynamic';
    document.head.appendChild(el);
  }
  el.textContent=JSON.stringify(schema);
}

// ============================================================
// FILTER LOGIC
// ============================================================
function closeFilterPanel(instant){
  const fp=document.getElementById('filter-panel');
  // When switching straight to the date panel, collapse instantly so the
  // filters don't linger on-screen during the 300ms max-height transition
  // (which otherwise stacks both panels together on mobile).
  if(instant){ fp.style.transition='none'; }
  fp.classList.remove('open');
  document.getElementById('filter-toggle').classList.remove('active');
  document.getElementById('filter-toggle').setAttribute('aria-expanded','false');
  if(instant){
    void fp.offsetHeight; // force reflow to commit the collapse
    fp.style.transition='';
  }
}
function applyAndClose(){
  applyFilters();
  closeFilterPanel();
  // Wait for panel collapse transition (300ms) before scrolling
  setTimeout(()=>{
    const grid=document.getElementById('main-grid');
    const headerH=document.querySelector('header')?.offsetHeight||60;
    const top=grid.getBoundingClientRect().top+window.scrollY-headerH-8;
    window.scrollTo({top,behavior:'smooth'});
  },320);
}
function closeDatePanel(){
  document.getElementById('date-picker-bar').style.display='none';
  document.getElementById('date-toggle').classList.remove('active');
  document.getElementById('date-toggle').setAttribute('aria-expanded','false');
}
function toggleFilters(){
  const isOpen=document.getElementById('filter-panel').classList.contains('open');
  if(isOpen){ closeFilterPanel(); return; }
  closeDatePanel();
  document.getElementById('filter-panel').classList.add('open');
  document.getElementById('filter-toggle').classList.add('active');
  document.getElementById('filter-toggle').setAttribute('aria-expanded','true');
}

function toggleCost(el){
  el.classList.toggle('active');
  const v=el.dataset.v;
  if(activeCosts.includes(v)) activeCosts=activeCosts.filter(x=>x!==v);
  else activeCosts.push(v);
  applyFilters();
}
function toggleTime(el){
  el.classList.toggle('active');
  const v=el.dataset.v;
  if(activeTimes.includes(v)) activeTimes=activeTimes.filter(x=>x!==v);
  else activeTimes.push(v);
  applyFilters();
}
function toggleDow(el){
  el.classList.toggle('active');
  const v=parseInt(el.dataset.v);
  if(activeDows.includes(v)) activeDows=activeDows.filter(x=>x!==v);
  else activeDows.push(v);
  document.getElementById('f-date').value='';
  document.getElementById('date-toggle').classList.toggle('active', activeDows.length>0);
  applyFilters();
}

function clearFilters(){
  document.getElementById('search-input').value='';
  document.getElementById('f-cat').value='';
  document.getElementById('f-inout').value='';
  document.getElementById('f-dist').value='';
  document.getElementById('f-season').value='';
  document.getElementById('f-age').value='';
  document.getElementById('f-date').value='';
  const stroller=document.getElementById('f-stroller'); if(stroller) stroller.checked=false;
  document.getElementById('f-nbhd').value='';
  const sortEl=document.getElementById('f-sort'); if(sortEl) sortEl.value='';
  document.getElementById('date-picker-bar').style.display='none';
  document.getElementById('date-toggle').classList.remove('active');
  activeCosts=[]; activeTimes=[]; activeDows=[];
  document.querySelectorAll('.tog').forEach(t=>t.classList.remove('active'));
  applyFilters();
  closeFilterPanel();
  setTimeout(()=>{
    const grid=document.getElementById('main-grid');
    const headerH=document.querySelector('header')?.offsetHeight||60;
    const top=grid.getBoundingClientRect().top+window.scrollY-headerH-8;
    window.scrollTo({top,behavior:'smooth'});
  },320);
}

// ── Intent Parser ─────────────────────────────────────────────
const CAT_SIGNALS={
  'Live Music':['music','concert','band','jazz','bluegrass','country','rock','indie','folk','acoustic','singer','songwriter','live music','open mic','jam session','open jam','orchestra','symphony','choir','ensemble','performance night'],
  'Dancing':['dancing','dance floor','nightclub','club','disco','two step','line dance','country bar','honky tonk'],
  'Karaoke':['karaoke','sing','singing','karaoke bar','karaoke night'],
  'Trivia & Games':['trivia','pub quiz','quiz night','bar trivia','singo','music bingo','bingo'],
  'Comedy':['comedy','stand-up','standup','open mic comedy','laugh','comedian'],
  'Festivals & Events':['festival','fair','fest','carnival','parade','celebration','block party','street fair','outdoor festival'],
  'Sports & Recreation':['sports','sport','game','race','run','running','5k','marathon','cycling','biking','bike','swim','swimming','volleyball','basketball','soccer','football','baseball','disc golf','frisbee'],
  'Outdoor & Nature':['outdoor','outside','hike','hiking','trail','nature','park','kayak','canoe','paddleboard','paddle','camping','camp','climb','climbing','bouldering','greenway','river','lake','mountain','scenic','wildlife','birdwatch'],
  'Arts & Museums':['art','museum','gallery','exhibit','exhibition','art show','sculpture','pottery','painting','photography','printmaking','craft','ceramics','drawing','installation'],
  'Markets':['market','farmers market','flea market','artisan','vendor','craft fair','pop-up','shop','shopping','local market','antique','vintage'],
  'Theater & Performance':['theater','theatre','play','musical','opera','improv','improvisation','stage','acting','drama','performance','broadway','drag','drag show','drag brunch'],
  'Fitness & Wellness':['yoga','fitness','workout','gym','meditation','wellness','pilates','aerobics','crossfit','barre','stretching','mindfulness'],
  'Tours & Experiences':['tour','tours','experience','tasting','wine','whiskey','beer','brewery','distillery','food tour','walking tour','ghost tour','history tour','class','workshop','lesson'],
  'Film & Cinema':['film','movie','cinema','screening','documentary','film festival'],
  'Community & Social':['community','volunteer','civic','charity','nonprofit','fundraiser','meetup','networking','neighborhood'],
  'Happy Hour & Specials':['happy hour','happy hours','specials','bottomless','mimosas','brunch buffet','half price','half off','2 for 1','two for one','well drinks','house wine','drink specials','food specials','prix fixe','buffet','unlimited','discounted'],
};
const INTENT_SIGNALS={
  cost:{
    free:['free','no cost','no charge','free admission','free entry','no cover','complimentary'],
    cheap:['cheap','affordable','budget','low cost','inexpensive','discount'],
    paid:['ticketed','ticket','admission','cover charge','rsvp required'],
  },
  time:{
    morning:['morning','breakfast','brunch','early morning'],
    afternoon:['afternoon','lunch','midday','daytime'],
    evening:['evening','tonight','after work','after 5','dinner time'],
    night:['night','nightlife','late night','midnight','late'],
  },
  inout:{
    outdoor:['outdoor','outside','outdoors','open air','open-air','alfresco','al fresco'],
    indoor:['indoor','inside','indoors','covered','enclosed'],
  },
};
const DOW_SHORT_=['sun','mon','tue','wed','thu','fri','sat'];
const STOP_WORDS_=new Set(['a','an','the','is','are','at','in','on','to','for','and','or','of','this','that','with','by','near','from','what','where','when','any','some','all','find','show','me','us','something','want','looking','search','things','thing','stuff','do','going','places','events','happening','tonight','today','weekend','around','here','knoxville','knox','tn','tennessee','tell','about','good','great','best','cool','fun','nice','see','look']);

function parseIntent(q){
  if(!q) return null;
  const raw=q.toLowerCase().trim();
  let rem=raw;
  const intent={cats:[],cost:null,time:null,inout:null,dows:[],terms:[]};

  // DOW detection
  DOW_NAMES.forEach((d,i)=>{if(rem.includes(d)){intent.dows.push(i);rem=rem.replace(new RegExp(d,'g'),'');}});
  DOW_SHORT_.forEach((d,i)=>{const re=new RegExp('\\b'+d+'\\b');if(re.test(rem)&&!intent.dows.includes(i)){intent.dows.push(i);rem=rem.replace(re,'');}});
  if(/this weekend|weekend/.test(rem)){[0,6].forEach(d=>{if(!intent.dows.includes(d))intent.dows.push(d);});rem=rem.replace(/this weekend|weekend/g,'');}

  // Intent signals
  for(const[lv,phrases]of Object.entries(INTENT_SIGNALS.cost)){if(phrases.some(p=>rem.includes(p))){intent.cost=lv;break;}}
  for(const[lv,phrases]of Object.entries(INTENT_SIGNALS.time)){if(phrases.some(p=>rem.includes(p))){intent.time=lv;break;}}
  for(const[lv,phrases]of Object.entries(INTENT_SIGNALS.inout)){if(phrases.some(p=>rem.includes(p))){intent.inout=lv;break;}}

  // Category signals — longer phrases score higher
  const catHits={};
  for(const[cat,phrases]of Object.entries(CAT_SIGNALS)){
    const sorted=[...phrases].sort((a,b)=>b.length-a.length);
    let score=0;
    for(const p of sorted){if(raw.includes(p))score+=p.split(' ').length;}
    if(score>0)catHits[cat]=score;
  }
  const top=Object.entries(catHits).sort((a,b)=>b[1]-a[1]);
  if(top.length){const max=top[0][1];intent.cats=top.filter(([,s])=>s>=max).map(([c])=>c);}

  // Remaining terms for text matching
  intent.terms=raw.split(/\s+/).filter(w=>w.length>2&&!STOP_WORDS_.has(w));

  const hasSig=intent.cats.length||intent.cost||intent.time||intent.inout||intent.dows.length;
  return (hasSig||intent.terms.length)?intent:null;
}

function scoreRelevance(l,terms){
  let s=0;
  const txt=(l.title+' '+(l.description||'')+' '+(l.tags||[]).join(' ')).toLowerCase();
  for(const t of terms){if(l.title.toLowerCase().includes(t))s+=3;else if(txt.includes(t))s+=1;}
  return s;
}

const CAT_EMOJI_={'Live Music':'🎵','Dancing':'💃','Karaoke':'🎤','Trivia & Games':'🧠','Comedy':'😂','Festivals & Events':'🎉','Sports & Recreation':'⚽','Outdoor & Nature':'🌿','Arts & Museums':'🎨','Markets':'🛍','Theater & Performance':'🎭','Fitness & Wellness':'🧘','Tours & Experiences':'🗺','Film & Cinema':'🎬','Community & Social':'🤝','Happy Hour & Specials':'🍹'};

// ─────────────────────────────────────────────────────────────

function applyFilters(){
  const q=(document.getElementById('search-input')||{value:''}).value.trim();
  const cat=(document.getElementById('f-cat')||{value:''}).value;
  const inout=(document.getElementById('f-inout')||{value:''}).value;
  const dist=parseInt((document.getElementById('f-dist')||{value:''}).value)||9999;
  const season=(document.getElementById('f-season')||{value:''}).value;
  const age=(document.getElementById('f-age')||{value:''}).value;
  const dateVal=(document.getElementById('f-date')||{value:''}).value;
  const nbhd=(document.getElementById('f-nbhd')||{value:''}).value;
  const sortBy=(document.getElementById('f-sort')||{}).value||'';
  const strollerOnly=document.getElementById('f-stroller')?.checked||false;
  const NBHD_GROUPS={
    'Downtown':['Downtown','Market Square','Gay Street','Old City','Volunteer Landing',"World's Fair Park"],
    'West Knoxville':['West Knoxville','Bearden','Sequoyah Hills','Northshore','Papermill','West Hills','Cedar Bluff','Turkey Creek','Farragut','Hardin Valley','Karns'],
    'North Knoxville':['North Knoxville','Fountain City','Norwood','Inskip','Halls','Powell','Happy Holler','4th & Gill'],
    'South Knoxville':['South Knoxville','Old Sevier','Island Home','Vestal'],
    'East Knoxville':['East Knoxville','Five Points','Parkridge','Burlington / Oakwood'],
    'Fort Sanders':['Fort Sanders','UT Area'],
  };

  const intent=parseIntent(q);

  // Merge panel DOW toggles + intent DOWs
  const effectiveDows=[...activeDows];
  if(intent&&intent.dows.length)intent.dows.forEach(d=>{if(!effectiveDows.includes(d))effectiveDows.push(d);});

  // Panel-only filter function (no search query applied)
  const passesPanel=(l)=>{
    if(cat && l.category!==cat) return false;
    if(inout && l.indoorOutdoor!==inout) return false;
    if(l.distanceMiles>dist) return false;
    if(season && (l.season||'')!=='Year-round' && !(l.season||'').includes(season)) return false;
    if(age && l.ageRestrictions!==age) return false;
    if(activeCosts.length && !activeCosts.includes(l.costScale)) return false;
    if(activeTimes.length && !activeTimes.includes(l.timeOfDay)) return false;
    if(effectiveDows.length){const dows=l.daysOfWeek||[];if(!effectiveDows.some(d=>dows.includes(d)))return false;}
    if(dateVal && !isHappeningOnDate(l,dateVal)) return false;
    if(strollerOnly && !l.strollerFriendly) return false;
    if(nbhd){const allowed=NBHD_GROUPS[nbhd]||[nbhd];if(!allowed.includes(l.neighborhood||''))return false;}
    return true;
  };

  // Search: strict text match required when query has terms
  const intent_terms=intent&&intent.terms.length?intent.terms:[];
  const filtered=allListings().filter(l=>{
    if(!passesPanel(l)) return false;
    if(!q||!intent_terms.length) return true;
    const txt=(l.title+' '+(l.description||'')+' '+(l.tags||[]).join(' ')).toLowerCase();
    return intent_terms.some(t=>txt.includes(t));
  });

  // Sort: search relevance > near me > chronological (default)
  if(q && intent_terms.length){
    filtered.sort((a,b)=>scoreRelevance(b,intent_terms)-scoreRelevance(a,intent_terms));
  } else if(sortBy==='nearmefirst'){
    if(userLat!==null){
      filtered.sort((a,b)=>{
        const da=a.lat&&a.lng?haversine(userLat,userLng,a.lat,a.lng):999;
        const db=b.lat&&b.lng?haversine(userLat,userLng,b.lat,b.lng):999;
        return da-db;
      });
    } else {
      requestNearMe();
    }
  } else {
    // Default: chronological by next occurrence (soonest first), venues last
    filtered.sort((a,b)=>{
      const na=getNextOccurrence(a);
      const nb=getNextOccurrence(b);
      if(na&&nb) return na-nb;
      if(na) return -1;
      if(nb) return 1;
      return 0;
    });
  }

  // Pin sponsors to the top of the browse view — but never override an active
  // text search (keeps search honest) and never reorder "near me first".
  const pinSponsors = !(q && intent_terms.length) && sortBy!=='nearmefirst';

  updateFilterBadge();

  // No-results fallback: show all panel-filtered listings with a message
  const noMsg=document.getElementById('no-results-msg');
  if(q && filtered.length===0){
    let fallback=allListings().filter(passesPanel);
    fallback.sort((a,b)=>{const na=getNextOccurrence(a),nb=getNextOccurrence(b);if(na&&nb)return na-nb;if(na)return -1;if(nb)return 1;return 0;});
    fallback=pinFeatured(fallback);
    if(noMsg) noMsg.style.display='block';
    if(noMsg) noMsg.textContent=`No results for "${q}" — showing all events`;
    renderGrid(document.getElementById('main-grid'), fallback);
    document.getElementById('empty-state').style.display=fallback.length?'none':'block';
  } else {
    if(noMsg) noMsg.style.display='none';
    renderGrid(document.getElementById('main-grid'), pinSponsors?pinFeatured(filtered):filtered);
    document.getElementById('empty-state').style.display=filtered.length?'none':'block';
  }

  if(document.getElementById('btn-map')&&document.getElementById('btn-map').classList.contains('active')) renderMapMarkers(filtered);
}

// ============================================================
// RENDER
// ============================================================
function buildCard(l){
  const avg=getAvgRating(l.id);
  const sched=getScheduleLabel(l);
  const next=getNextOccurrence(l);
  const nextStr=next?fmtNextDate(next):'';
  const schedLine=sched&&nextStr?`${sched} · Next: ${nextStr}`:sched||'';
  const photos=localPhotos[l.id]||[];
  const _cardImg=imgSrc(l);
  const imgHtml=photos.length
    ? `<img class="card-img" src="${esc(photos[0])}" alt="${esc(l.title)}" loading="lazy" width="400" height="160"/>`
    : _cardImg
      ? `<img class="card-img" src="${esc(_cardImg)}" alt="${esc(l.title)}" loading="lazy" width="400" height="160" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"/><div class="card-img-placeholder" style="display:none">${esc(l.emoji)||'📍'}</div>`
      : `<div class="card-img-placeholder">${esc(l.emoji)||'📍'}</div>`;

  const price=priceDisplay(l);
  const venueDisplay=l.venueName||(!/^\d/.test((l.location||'').split(',')[0].trim())?(l.location||'').split(',')[0].trim():'');
  const happeningToday=isHappeningOnDate(l,todayStr());
  const feat=isFeatured(l);
  return `<div class="card${feat?' kp-featured':''}" role="button" tabindex="0" aria-label="${esc(l.title)} — ${esc(l.category)}. View details." onclick="openDetail('${l.id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openDetail('${l.id}');}">
    ${feat?'<span class="kp-sponsored-badge" title="Paid sponsor placement">✦ Sponsored</span>':''}
    ${imgHtml}
    <div class="card-body">
      <div class="card-chips">
        ${happeningToday?'<span class="chip" style="background:var(--accent);color:#fff;font-weight:700;font-size:.65rem;">Today</span>':''}
        <span class="chip chip-cat">${esc(l.category)}</span>
        <span class="chip ${l.indoorOutdoor==='Indoor'?'chip-indoor':l.indoorOutdoor==='Outdoor'?'chip-outdoor':'chip-indoor'}">${esc(l.indoorOutdoor)}</span>
        ${l.ageRestrictions!=='All Ages'?`<span class="chip chip-age">${esc(l.ageRestrictions)}</span>`:''}
        ${l.underground?`<span class="chip chip-ug">🔒 Underground</span>`:''}
        ${l.strollerFriendly?`<span class="chip" style="background:#ffffff15;color:var(--text-2);font-size:.65rem;">🍼 Stroller OK</span>`:''}
        ${l.neighborhood?`<span class="chip chip-dist" style="font-size:.65rem;">${esc(l.neighborhood)}</span>`:''}
      </div>
      <div class="card-title">${esc(l.title)}</div>
      ${venueDisplay?`<div class="card-venue">🏠 ${esc(venueDisplay)}</div>`:''}
      <div class="card-loc">📍 ${esc(l.location)}</div>
      ${schedLine?`<div class="next-occ">🗓 ${esc(schedLine)}</div>`:''}
      ${price?`<div class="card-price">${esc(price)}</div>`:''}
      <div class="card-desc">${esc(l.description)}</div>
      <div class="rating-row">
        <span class="stars">${starsHtml(avg)}</span>
        ${avg?`<span class="review-count">${avg} · ${(localReviews[l.id]||[]).length} review${(localReviews[l.id]||[]).length!==1?'s':''}</span>`:''}
      </div>
    </div>
  </div>`;
}

let _pageList=[];
let _pageIdx=0;
const PAGE_SIZE=16;

function renderGrid(el, list){
  _pageList=list; _pageIdx=0;
  if(el) el.innerHTML='';
  _renderNextPage();
}
function _updateLoadMoreBtn(){
  const wrap=document.getElementById('load-more-wrap');
  if(wrap) wrap.style.display=(_pageIdx<_pageList.length)?'block':'none';
}
function _renderNextPage(){
  const el=document.getElementById('main-grid');
  if(!el) return;
  const slice=_pageList.slice(_pageIdx,_pageIdx+PAGE_SIZE);
  if(!slice.length){_updateLoadMoreBtn();return;}
  const html=[];
  for(let i=0;i<slice.length;i++){
    try{html.push(buildCard(slice[i]));}catch(e){console.warn('buildCard error:',e);}
  }
  if(html.length) el.insertAdjacentHTML('beforeend',html.join(''));
  _pageIdx+=slice.length;
  _updateLoadMoreBtn();
}

function toggleDatePicker(){
  const isOpen=document.getElementById('date-picker-bar').style.display==='block';
  if(isOpen){
    closeDatePanel();
    return;
  }
  closeFilterPanel(true); // instant collapse so panels never overlap
  document.getElementById('date-picker-bar').style.display='block';
  document.getElementById('date-toggle').classList.add('active');
  document.getElementById('date-toggle').setAttribute('aria-expanded','true');
  // Set min date to today so past dates are greyed out
  if(!document.getElementById('f-date').min){
    document.getElementById('f-date').min=todayStr();
  }
}

function clearDate(){
  document.getElementById('f-date').value='';
  activeDows=[];
  document.querySelectorAll('#f-dow .tog').forEach(t=>t.classList.remove('active'));
  document.getElementById('date-toggle').classList.remove('active');
  applyFilters();
}

function onDatePick(){
  activeDows=[];
  document.querySelectorAll('#f-dow .tog').forEach(t=>t.classList.remove('active'));
  document.getElementById('date-toggle').classList.toggle('active',!!document.getElementById('f-date').value);
  applyFilters();
}

function setDateQuick(mode){
  if(mode==='today'){
    document.getElementById('f-date').value=todayStr();
    activeDows=[];
    document.querySelectorAll('#f-dow .tog').forEach(t=>t.classList.remove('active'));
  } else if(mode==='weekend'){
    document.getElementById('f-date').value='';
    activeDows=[5,6,0];
    document.querySelectorAll('#f-dow .tog').forEach(t=>{
      t.classList.toggle('active',[5,6,0].includes(parseInt(t.dataset.v)));
    });
  }
  document.getElementById('date-toggle').classList.add('active');
  applyFilters();
}


// ============================================================
// DETAIL MODAL
// ============================================================
function openDetail(id){
  const l=allListings().find(x=>x.id===id);
  if(!l) return;
  currentListing=l;
  selectedStar=0;
  kpTrack('view_item',{item_id:l.id, item_name:l.title, item_category:l.category, neighborhood:l.neighborhood});

  const photos=localPhotos[id]||[];
  const imgArea=document.getElementById('modal-img-area');
  const _modalImg=imgSrc(l);
  imgArea.innerHTML=photos.length
    ? `<img class="modal-img" src="${esc(photos[0])}" alt="${esc(l.title)}"/>`
    : _modalImg
      ? `<img class="modal-img" src="${esc(_modalImg)}" alt="${esc(l.title)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"/><div class="modal-img-placeholder" style="display:none">${esc(l.emoji)||'📍'}</div>`
      : `<div class="modal-img-placeholder">${esc(l.emoji)||'📍'}</div>`;

  document.getElementById('modal-title').textContent=l.title;

  // Sponsored label (paid placement) — injected just above the title.
  let sponsorEl=document.getElementById('modal-sponsored');
  if(isFeatured(l)){
    if(!sponsorEl){
      sponsorEl=document.createElement('div');
      sponsorEl.id='modal-sponsored';
      sponsorEl.className='kp-sponsored-label';
      document.getElementById('modal-title').insertAdjacentElement('beforebegin',sponsorEl);
    }
    sponsorEl.textContent='✦ Sponsored';
    sponsorEl.style.display='';
  } else if(sponsorEl){ sponsorEl.style.display='none'; }

  // Venue name: explicit or extracted from location when it reads as a place name
  const venueEl=document.getElementById('modal-venue');
  const locFirst=(l.location||'').split(',')[0].trim();
  const derivedVenue=l.venueName||(!/^\d/.test(locFirst)?locFirst:'');
  if(derivedVenue){venueEl.textContent='🏠 '+derivedVenue;venueEl.style.display='';}
  else{venueEl.textContent='';venueEl.style.display='none';}

  const locEl=document.getElementById('modal-loc');
  locEl.innerHTML=`📍 <a href="${esc(directionsUrl(l))}" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline;text-underline-offset:2px;" onclick="kpTrack('listing_link_click',{link_type:'directions',item_id:'${l.id}'})">${esc(l.location)}</a>`;

  // Quick actions: Add to Calendar + a link to the full server-rendered page
  document.getElementById('modal-quick-actions').innerHTML=`
    <button class="modal-util-btn" onclick="addToCalendar('${l.id}')">📅 Add to Calendar</button>
    <a class="modal-util-btn" href="${eventPath(l)}" style="text-decoration:none;" onclick="kpTrack('listing_link_click',{link_type:'full_page',item_id:'${l.id}'})">🔗 Open full page</a>
  `;

  // Paid "Feature this listing" CTA — any listing, shown only when payments are
  // live and the listing isn't already featured.
  (function(){
    const qa=document.getElementById('modal-quick-actions');
    let host=document.getElementById('modal-feature-cta');
    if(!host){ host=document.createElement('div'); host.id='modal-feature-cta'; host.className='modal-feature-cta'; qa.insertAdjacentElement('afterend',host); }
    host.style.display='none'; host.innerHTML='';
    if(isFeatured(l)) return;
    ensureFeatureCfg().then(cfg=>{
      if(!cfg || !cfg.configured || currentListing!==l) return;
      const plans=cfg.plans||{};
      if(!plans.monthly && !plans.once) return;
      const btns=[];
      if(plans.monthly) btns.push(`<button class="mfc-btn primary" onclick="startFeatureCheckout('monthly','${l.id}')">Feature — monthly</button>`);
      if(plans.once) btns.push(`<button class="mfc-btn" onclick="startFeatureCheckout('once','${l.id}')">One-time (30 days)</button>`);
      host.innerHTML=`<span class="mfc-label">✦ Promote this listing</span><div class="mfc-btns">${btns.join('')}</div>`;
      host.style.display='';
    });
  })();
  document.getElementById('modal-sched').textContent=getScheduleLabel(l);
  const modalPrice=priceDisplay(l);
  // Show price prominently in meta section
  let priceEl=document.getElementById('modal-price');
  if(!priceEl){priceEl=document.createElement('p');priceEl.id='modal-price';document.getElementById('modal-sched').insertAdjacentElement('afterend',priceEl);}
  if(modalPrice){priceEl.innerHTML=`💰 <strong>${modalPrice}</strong>`;priceEl.style.display='';}
  else{priceEl.style.display='none';}
  document.getElementById('modal-desc').textContent=l.description;

  // Contact info section
  const contactSection=document.getElementById('modal-contact-section');
  const contactEl=document.getElementById('modal-contact');
  const links=[];
  if(l.phone) links.push(`<a href="tel:${esc(l.phone.replace(/[^\d+]/g,''))}" style="color:var(--orange);text-decoration:none;font-size:.85rem;">📞 ${esc(l.phone)}</a>`);
  if(l.website){ const _wsafe=/^https?:\/\//i.test(l.website)?l.website:('https://'+l.website.replace(/^\/+/,'')); links.push(`<a href="${esc(_wsafe)}" target="_blank" rel="noopener" style="color:var(--orange);text-decoration:none;font-size:.85rem;" onclick="kpTrack('listing_link_click',{link_type:'website',item_id:'${l.id}'})">🌐 ${esc(l.website.replace(/^https?:\/\//,''))}</a>`); }
  if(l.email) links.push(`<a href="mailto:${esc(l.email)}" style="color:var(--orange);text-decoration:none;font-size:.85rem;">✉️ ${esc(l.email)}</a>`);
  if(l.instagram) links.push(`<a href="https://instagram.com/${esc(String(l.instagram).replace(/[^A-Za-z0-9._]/g,''))}" target="_blank" rel="noopener" style="color:var(--orange);text-decoration:none;font-size:.85rem;display:flex;align-items:center;gap:5px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zM12 0C8.741 0 8.333.014 7.053.072 2.695.272.273 2.69.073 7.052.014 8.333 0 8.741 0 12c0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98C8.333 23.986 8.741 24 12 24c3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98C15.668.014 15.259 0 12 0zm0 5.838a6.162 6.162 0 100 12.324 6.162 6.162 0 000-12.324zM12 16a4 4 0 110-8 4 4 0 010 8zm6.406-11.845a1.44 1.44 0 100 2.881 1.44 1.44 0 000-2.881z"/></svg>@${esc(l.instagram)}</a>`);
  contactEl.innerHTML=links.join('');
  contactSection.style.display=links.length?'':'none';

  const chips=document.getElementById('modal-chips');
  chips.innerHTML=`
    <span class="chip chip-cat">${esc(l.category)}</span>
    <span class="chip ${l.indoorOutdoor==='Indoor'?'chip-indoor':l.indoorOutdoor==='Outdoor'?'chip-outdoor':'chip-indoor'}">${esc(l.indoorOutdoor)}</span>
    <span class="chip chip-age">${esc(l.ageRestrictions)}</span>
    ${l.timeOfDay?`<span class="chip chip-time">${esc(l.timeOfDay)}</span>`:''}
    ${l.underground?`<span class="chip chip-ug">🔒 Underground</span>`:''}
    ${l.strollerFriendly?`<span class="chip" style="background:#ffffff15;color:var(--text-2);">🍼 Stroller OK</span>`:''}
    ${l.season?`<span class="chip" style="background:#ffffff15;color:var(--muted);">🌿 ${esc(l.season)}</span>`:''}
    ${l.neighborhood?`<span class="chip chip-dist">📍 ${esc(l.neighborhood)}</span>`:''}
  `;

  // Map preview
  const mapDiv=document.getElementById('modal-map-preview');
  if(l.lat&&l.lng){
    mapDiv.style.display='block';
    openDetailMap(l.lat,l.lng,l.title);
  } else {
    mapDiv.style.display='none';
    if(modalMap){modalMap.remove();modalMap=null;}
  }

  renderPhotoGrid(id);
  renderReviews(id);
  resetStars();

  buildShareRow(l);

  // Update URL so back button works and links are shareable (canonical /events/<slug>)
  const _evPath=eventPath(l);
  if(window.location.pathname!==_evPath){
    history.pushState({event:id},'',_evPath);
  }

  document.getElementById('detail-modal').classList.add('open');
}

function closeModal(){
  document.getElementById('detail-modal').classList.remove('open');
  currentListing=null;
  if(modalMap){modalMap.remove();modalMap=null;}
  // Restore the homepage URL after closing (we pushed /events/<slug> on open).
  if(window.location.pathname.indexOf('/events/')===0 || window.location.search.includes('event=')){
    history.replaceState({},'','/');
  }
}

// ============================================================
// PHOTOS
// ============================================================
function renderPhotoGrid(id){
  const photos=localPhotos[id]||[];
  const grid=document.getElementById('photo-grid');
  let html=photos.map(p=>`<img class="photo-thumb" src="${esc(p)}" alt="" />`).join('');
  html+=`<label class="photo-upload-label" onclick="document.getElementById('photo-input').click()">+</label>`;
  grid.innerHTML=html;
}

async function uploadPhoto(event){
  const file=event.target.files[0];
  if(!file||!currentListing) return;
  const id=currentListing.id;
  showToast('Uploading…');
  try {
    const storageRef=storage.ref(`photos/${id}/${Date.now()}_${file.name}`);
    await storageRef.put(file);
    const url=await storageRef.getDownloadURL();
    await db.collection('photos').add({
      listingId:id, url,
      uploadedAt:firebase.firestore.FieldValue.serverTimestamp()
    });
    if(!localPhotos[id]) localPhotos[id]=[];
    localPhotos[id].unshift(url);
    localStorage.setItem('kp_photos',JSON.stringify(localPhotos));
    renderPhotoGrid(id);
    showToast('Photo added!');
  } catch(e){
    console.error('Upload failed:',e);
    showToast('Upload failed — try again.');
  }
}

// ============================================================
// REVIEWS
// ============================================================
function renderReviews(id){
  const revs=localReviews[id]||[];
  const el=document.getElementById('review-list');
  if(!revs.length){el.innerHTML='<p style="font-size:.85rem;color:var(--muted);margin-bottom:12px;">No reviews yet. Be the first!</p>';return;}
  el.innerHTML=revs.map(r=>`<div class="review-item">
    <span class="stars" style="font-size:.9rem;">${starsHtml(r.stars)}</span>
    <p style="font-size:.85rem;margin-top:4px;">${esc(r.text)}</p>
    <p class="rv-meta">${esc(r.date)}</p>
  </div>`).join('');
}

function setStar(n){
  selectedStar=n;
  const picks=document.querySelectorAll('#star-pick span');
  picks.forEach((s,i)=>{s.textContent=i<n?'★':'☆';});
}

function resetStars(){
  selectedStar=0;
  document.querySelectorAll('#star-pick span').forEach(s=>s.textContent='☆');
  document.getElementById('review-text').value='';
}

async function submitReview(){
  if(!currentListing) return;
  const text=document.getElementById('review-text').value.trim();
  if(!text){showToast('Please write something!');return;}
  if(!selectedStar){showToast('Please select a star rating!');return;}
  const id=currentListing.id;
  const review={ listingId:id, stars:selectedStar, text,
    date:new Date().toLocaleDateString(),
    timestamp:firebase.firestore.FieldValue.serverTimestamp() };
  // Optimistic local update
  if(!localReviews[id]) localReviews[id]=[];
  localReviews[id].unshift({ stars:selectedStar, text, date:review.date });
  localStorage.setItem('kp_reviews',JSON.stringify(localReviews));
  renderReviews(id);
  resetStars();
  applyFilters();
  showToast('Review posted! Thanks!');
  // Persist to Firestore
  try { await db.collection('reviews').add(review); }
  catch(e){ console.warn('Review not saved to Firestore:', e); }
}

// ============================================================
// ORGANIZER PORTAL
// ============================================================
// ============================================================
// UNIFIED EVENT FORM (DOM move pattern)
// ============================================================
let efVenueAC = null, efLocAC = null;

function openEfForm(slotId, mode, listing) {
  const form = document.getElementById('ef-form');
  const slot = document.getElementById(slotId);
  if (!slot || !form) return;
  slot.appendChild(form);
  form.style.display = 'block';
  // Default: not a community-event edit. adminEditCommunity() sets this after us.
  editingCommunityId = null;
  document.getElementById('ef-btn-public').style.display = mode === 'public' ? 'block' : 'none';
  document.getElementById('ef-btn-admin').style.display  = mode === 'admin'  ? 'flex'  : 'none';
  document.getElementById('ef-admin-fields').style.display = mode === 'admin' ? 'block' : 'none';
  document.getElementById('ef-nbhd-wrap').style.display = mode === 'admin' ? 'flex' : 'none';
  const venueOpt = document.getElementById('ef-etype-venue');
  if (venueOpt) venueOpt.style.display = mode === 'admin' ? '' : 'none';
  resetEfForm();
  if (listing) populateEfForm(listing);
  efShowRecurrence();
  efVenueAC = null; efLocAC = null;
  waitForPlaces(initEfPlaces);
}

function openOrgModal() {
  document.getElementById('org-modal').classList.add('open');
  openEfForm('org-form-slot', 'public');
}

function closeOrgModal() {
  document.getElementById('org-modal').classList.remove('open');
}

// Advertise / sponsorship pitch modal. The CTA opens a prefilled email so an
// interested business lands straight in our inbox — no form backend needed.
function openAdvertiseModal() {
  const link=document.getElementById('advertise-cta-link');
  if(link){
    const subject=encodeURIComponent('Advertising with Knox Pulse');
    const body=encodeURIComponent(
      "Hi Knox Pulse team,\n\nI'd like to learn about advertising options. A bit about us:\n\n"+
      "Business / organization:\nWhat we'd like to promote:\nWebsite or Instagram:\nBudget or timeframe (optional):\n\nThanks!");
    link.href='mailto:support@theknoxpulse.com?subject='+subject+'&body='+body;
  }
  document.getElementById('advertise-modal').classList.add('open');
}

function closeAdvertiseModal() {
  document.getElementById('advertise-modal').classList.remove('open');
}

function resetEfForm() {
  ['ef-edit-id','ef-name','ef-contact-name','ef-emoji','ef-desc','ef-price','ef-phone','ef-website','ef-email',
   'ef-ig','ef-lat','ef-lng','ef-date','ef-enddate','ef-season-start','ef-season-end',
   'ef-lat-display','ef-lng-display','ef-dist','ef-venuename','ef-loc'].forEach(id=>{
    const el=document.getElementById(id); if(el) el.value='';
  });
  const stroller=document.getElementById('ef-stroller'); if(stroller) stroller.checked=false;
  document.querySelectorAll('#ef-form .tog').forEach(t=>t.classList.remove('active'));
  const setDef=(id,val)=>{const el=document.getElementById(id);if(el)el.value=val;};
  setDef('ef-cat','Live Music'); setDef('ef-inout','Indoor');
  setDef('ef-age','All Ages'); setDef('ef-etype','one-time');
  setDef('ef-timeofday','Evening'); setDef('ef-season','Year-round');
  setDef('ef-rectype','weekly');
  const badge=document.getElementById('ef-nbhd-badge'); if(badge) badge.textContent='';
  ['ef-starttime','ef-endtime','ef-rec-starttime','ef-rec-endtime'].forEach(id=>{
    const el=document.getElementById(id); if(el) el.value='';
  });
}

function populateEfForm(l) {
  const set=(id,val)=>{const el=document.getElementById(id);if(el&&val!=null)el.value=val;};
  const chk=(id,val)=>{const el=document.getElementById(id);if(el)el.checked=!!val;};
  const sel=(id,val)=>{const el=document.getElementById(id);if(el&&val)el.value=val;};
  set('ef-edit-id',l.id||''); set('ef-name',l.title||''); set('ef-emoji',l.emoji||'');
  sel('ef-cat',l.category); sel('ef-nbhd',l.neighborhood);
  set('ef-venuename',l.venueName||''); set('ef-loc',l.location||'');
  set('ef-lat',l.lat||''); set('ef-lng',l.lng||'');
  set('ef-lat-display',l.lat||''); set('ef-lng-display',l.lng||'');
  set('ef-desc',l.description||''); set('ef-price',l.price||'');
  set('ef-phone',l.phone||''); set('ef-website',l.website||'');
  set('ef-email',l.email||''); set('ef-ig',l.instagram||'');
  chk('ef-stroller',l.strollerFriendly);
  sel('ef-inout',l.indoorOutdoor); sel('ef-age',l.ageRestrictions);
  sel('ef-timeofday',l.timeOfDay); sel('ef-season',l.season);
  set('ef-dist',l.distanceMiles||'');
  sel('ef-etype',l.eventType||'one-time');
  set('ef-date',l.eventDate||''); set('ef-enddate',l.eventEndDate||'');
  if(l.startTime){set('ef-starttime',l.startTime);set('ef-rec-starttime',l.startTime);}
  if(l.endTime){set('ef-endtime',l.endTime);set('ef-rec-endtime',l.endTime);}
  const r=l.recurrenceRule;
  if(r){
    sel('ef-rectype',r.type);
    if(r.days)r.days.forEach(d=>{const t=document.querySelector(`#ef-dow-pick .tog[data-v="${d}"]`);if(t)t.classList.add('active');});
    if(r.months)r.months.forEach(m=>{const t=document.querySelector(`#ef-month-pick .tog[data-v="${m}"]`);if(t)t.classList.add('active');});
    set('ef-season-start',r.seasonStart||''); set('ef-season-end',r.seasonEnd||'');
    if(r.weekNum)sel('ef-weeknum',String(r.weekNum));
    if(r.day!=null)sel('ef-mday',String(r.day));
    if(r.month!=null)sel('ef-annual-month',String(r.month));
  }
}

function efShowRecurrence(){
  const v=document.getElementById('ef-etype').value;
  document.getElementById('ef-onetime-fields').style.display=v==='one-time'?'block':'none';
  document.getElementById('ef-recurring-fields').style.display=v==='recurring'?'block':'none';
}

function efShowRecurrenceSub(){
  const v=document.getElementById('ef-rectype').value;
  document.getElementById('ef-weekly-days').style.display=(v==='weekly'||v==='weekly-seasonal')?'block':'none';
  document.getElementById('ef-seasonal-months').style.display=v==='weekly-seasonal'?'block':'none';
  document.getElementById('ef-monthly-fields').style.display=v==='monthly-weekday'?'block':'none';
  document.getElementById('ef-annual-fields').style.display=v==='annual'?'block':'none';
}

function efReadForm(){
  const g=id=>(document.getElementById(id)||{}).value||'';
  const chk=id=>!!(document.getElementById(id)||{}).checked;
  const etype=g('ef-etype')||'one-time';
  const lat=parseFloat(g('ef-lat')||g('ef-lat-display'))||null;
  const lng=parseFloat(g('ef-lng')||g('ef-lng-display'))||null;
  const dows=[...document.querySelectorAll('#ef-dow-pick .tog.active')].map(t=>parseInt(t.dataset.v));
  const months=[...document.querySelectorAll('#ef-month-pick .tog.active')].map(t=>parseInt(t.dataset.v));
  const rt=g('ef-rectype');
  let recurrenceRule=null;
  if(etype==='recurring'){
    if(rt==='weekly')recurrenceRule={type:'weekly',days:dows};
    else if(rt==='weekly-seasonal')recurrenceRule={type:'weekly-seasonal',days:dows,months,seasonStart:g('ef-season-start')||undefined,seasonEnd:g('ef-season-end')||undefined};
    else if(rt==='monthly-weekday')recurrenceRule={type:'monthly-weekday',weekNum:parseInt(g('ef-weeknum')),day:parseInt(g('ef-mday'))};
    else if(rt==='annual')recurrenceRule={type:'annual',month:parseInt(g('ef-annual-month'))};
  }
  const startTime=g('ef-rec-starttime')||g('ef-starttime')||'';
  const endTime=g('ef-rec-endtime')||g('ef-endtime')||'';
  const priceText=g('ef-price');
  let costScale='Free';
  if(priceText&&priceText.toLowerCase()!=='free'){
    const num=parseFloat(priceText.replace(/[^0-9.]/g,''));
    if(!isNaN(num)){costScale=num===0?'Free':num<=10?'$':num<=30?'$$':'$$$';}
    else costScale=priceText.includes('$$$')?'$$$':priceText.includes('$$')?'$$':priceText.includes('$')?'$':'Free';
  }
  return{
    id:g('ef-edit-id')||null,title:g('ef-name'),emoji:g('ef-emoji'),
    category:g('ef-cat'),neighborhood:g('ef-nbhd'),
    venueName:g('ef-venuename'),location:g('ef-loc'),lat,lng,
    description:g('ef-desc'),price:priceText,costScale,
    indoorOutdoor:g('ef-inout'),ageRestrictions:g('ef-age'),
    timeOfDay:g('ef-timeofday'),season:g('ef-season'),
    distanceMiles:parseFloat(g('ef-dist'))||null,strollerFriendly:chk('ef-stroller'),
    phone:g('ef-phone'),website:g('ef-website'),email:g('ef-email'),instagram:g('ef-ig'),
    startTime,endTime,eventType:etype,
    eventDate:g('ef-date'),eventEndDate:g('ef-enddate'),
    daysOfWeek:dows,recurrenceRule,
  };
}

async function efHandleAdminSave(){
  const data=efReadForm();
  if(!data.title){showToast('Title is required.');return;}

  // Editing a submitted community event → write back to communityEvents, not
  // the catalog. Preserves fields the editor form doesn't expose (e.g.
  // contactName, submittedAt on the Firestore doc via merge).
  if(editingCommunityId){
    const cid=editingCommunityId; editingCommunityId=null;
    const idx=communityEvents.findIndex(x=>x.id===cid);
    if(idx>=0){
      const updated={...communityEvents[idx],...data,id:cid};
      communityEvents[idx]=updated;
      localStorage.setItem('kp_events',JSON.stringify(communityEvents));
      if(db){try{const {id:_id,...body}=updated; await db.collection('communityEvents').doc(cid).set(body,{merge:true});}catch(e){console.warn('Firestore community update failed:',e);}}
    }
    applyFilters();
    showToast('Submitted event updated!');
    document.getElementById('add-form-title').textContent='Add New Listing';
    resetEfForm();
    adminTab('community');
    return;
  }

  const editId=data.id;
  const id=editId||(data.title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')+'_'+Date.now().toString(36));
  const listing={...data}; delete listing.id;
  if(db){try{await db.collection('listings').doc(id).set(listing);}catch(e){console.warn('Firestore save failed:',e);}}
  const fullListing={...listing,id};
  const idx=customListings.findIndex(x=>x.id===id);
  if(idx>=0)customListings[idx]=fullListing; else customListings.push(fullListing);
  localStorage.setItem(CUSTOM_LISTINGS_KEY,JSON.stringify(customListings));
  const bIdx=LISTINGS.findIndex(x=>x.id===id);
  if(bIdx>=0)LISTINGS[bIdx]=fullListing;
  const photoFile=document.getElementById('ef-photo')?.files?.[0];
  if(photoFile){
    try{
      if(storage){
        const ref=storage.ref(`photos/${id}/${Date.now()}_${photoFile.name}`);
        await ref.put(photoFile);
        const url=await ref.getDownloadURL();
        if(!localPhotos[id])localPhotos[id]=[];
        localPhotos[id].unshift(url);
        localStorage.setItem('kp_photos',JSON.stringify(localPhotos));
        if(db)await db.collection('photos').add({listingId:id,url,uploadedAt:firebase.firestore.FieldValue.serverTimestamp()});
        applyFilters();
      }
    }catch(e){console.warn('Admin photo upload failed:',e);}
  }
  applyFilters();
  try{injectListingsJsonLd();}catch(e){}
  showToast(editId?'Listing updated!':'Listing added!');
  document.getElementById('add-form-title').textContent='Add New Listing';
  resetEfForm();
}

function efHandleAdminCancel(){
  resetEfForm();
  document.getElementById('add-form-title').textContent='Add New Listing';
}

// Add a form submitter's email to the weekly Kit mailing list (same list as the
// newsletter signup, via /api/subscribe). Validated + fire-and-forget, so it can
// never block or break a submission; non-email contacts are ignored.
function kpAddSubmitterToList(email, source){
  try{
    const e = String(email || '').trim().toLowerCase();
    if(e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return;
    fetch('/api/subscribe', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ email: e, source: source || 'submitter' }),
    }).catch(()=>{});
  }catch(_){ }
}

async function efHandlePublicSubmit(){
  const data=efReadForm();
  if(!data.title){showToast('Event name is required.');return;}
  if(!data.location){showToast('Location is required.');return;}
  if(data.eventType==='one-time'&&!data.eventDate){showToast('Please select a start date.');return;}
  // Required contact block: name + phone + email (validated, trimmed).
  const contact=kpReadContact('ef-contact-name','ef-phone','ef-email');
  if(!contact) return;
  data.contactName=contact.name; data.phone=contact.phone; data.email=contact.email;
  const id='org_'+Date.now();
  const event={
    ...data,id,emoji:data.emoji||'🎟️',
    distanceMiles:data.distanceMiles||5,underground:false,tags:['community'],
  };
  delete event.id;
  communityEvents.push({...event,id});
  localStorage.setItem('kp_events',JSON.stringify(communityEvents));
  kpTrack('event_submission',{item_id:id, item_name:data.title, item_category:data.category, neighborhood:data.neighborhood});
  closeOrgModal();
  applyFilters();
  showToast('Event submitted! 🎉');
  const photoFile=document.getElementById('ef-photo')?.files?.[0];
  if(photoFile){
    try{
      if(storage){
        const ref=storage.ref(`photos/${id}/${Date.now()}_${photoFile.name}`);
        await ref.put(photoFile);
        const url=await ref.getDownloadURL();
        if(!localPhotos[id])localPhotos[id]=[];
        localPhotos[id].unshift(url);
        localStorage.setItem('kp_photos',JSON.stringify(localPhotos));
        if(db)await db.collection('photos').add({listingId:id,url,uploadedAt:firebase.firestore.FieldValue.serverTimestamp()});
      }else{
        const reader=new FileReader();
        reader.onload=ev=>{
          if(!localPhotos[id])localPhotos[id]=[];
          localPhotos[id].unshift(ev.target.result);
          localStorage.setItem('kp_photos',JSON.stringify(localPhotos));
          applyFilters();
        };
        reader.readAsDataURL(photoFile);
      }
    }catch(e){console.warn('Photo upload failed:',e);}
  }
  try{
    if(db){
      // Key the doc by the event's own id (not an auto id) so the admin sponsor
      // toggle and the Stripe webhook can address communityEvents/<id> directly.
      await db.collection('communityEvents').doc(id).set({...event,id,submittedAt:firebase.firestore.FieldValue.serverTimestamp()});
      // After the write succeeds, email the owner so submissions aren't missed.
      // Reuses the exact EmailJS integration the Edit-Request flow uses (same
      // service/template/public key → same owner inbox). Wrapped in its own
      // try/catch so a mail failure never blocks or breaks submission.
      try{ await notifyOwnerOfSubmission({...event,id}); }
      catch(mailErr){ console.warn('Submission email notification failed:',mailErr); }
    }
  }catch(e){console.warn('Event not saved to Firestore:',e);}
  // If the submitter left a valid email, add them to the weekly Kit list.
  kpAddSubmitterToList(event.email, 'event-submit');
  // Additive thank-you panel: future event page link + share + copy-paste badge.
  // Runs after the submission is accepted (and the Firestore write attempted);
  // wrapped so it can never disturb the submit flow.
  try{ showSubmissionThankYou({...event, id}); }
  catch(tyErr){ console.warn('Thank-you panel failed:',tyErr); }
}

// ============================================================
// SUBMISSION THANK-YOU PANEL (Package 9)
// Shows the future /events/<slug> link, a Share button, and a copy-paste
// "Find us on Knox Pulse" badge snippet. Purely additive.
// ============================================================
let _tyShareUrl = '';
let _tyShareTitle = '';
let _tyFeatureId = '';   // id of the just-submitted event, for paid featuring
let _featureCfg = null;  // cached { configured, plans:{monthly,once} }

// Fetch (once) whether paid featuring is live and which plans exist.
async function ensureFeatureCfg(){
  if(_featureCfg) return _featureCfg;
  try{
    const r=await fetch('/api/feature-checkout',{credentials:'same-origin'});
    _featureCfg=await r.json().catch(()=>({configured:false}));
  }catch(e){ _featureCfg={configured:false}; }
  return _featureCfg;
}

// Reveal the "Feature it" CTA on the thank-you panel only when payments are set
// up, and only for the configured plans.
async function maybeOfferFeature(eventId){
  _tyFeatureId = eventId || '';
  const wrap=document.getElementById('ty-feature-wrap');
  if(!wrap || !_tyFeatureId) return;
  const d=await ensureFeatureCfg();
  if(!d || !d.configured){ wrap.style.display='none'; return; }
  const mBtn=document.getElementById('ty-feature-monthly');
  const oBtn=document.getElementById('ty-feature-once');
  if(mBtn) mBtn.style.display=(d.plans&&d.plans.monthly)?'':'none';
  if(oBtn) oBtn.style.display=(d.plans&&d.plans.once)?'':'none';
  wrap.style.display=((d.plans&&(d.plans.monthly||d.plans.once)))?'':'none';
}

// Start Stripe Checkout to feature a listing (any id — submitted event, catalog,
// or custom), then redirect to Stripe. `id` defaults to the just-submitted event.
async function startFeatureCheckout(plan, id){
  const listingId = id || _tyFeatureId;
  if(!listingId){ showToast('Pick a listing first.'); return; }
  kpTrack('begin_checkout',{item_id:listingId, plan:plan, currency:'USD', value:(plan==='monthly'?25:35)});
  try{
    const r=await fetch('/api/feature-checkout',{
      method:'POST', headers:{'Content-Type':'application/json'}, credentials:'same-origin',
      body:JSON.stringify({listingId, plan})
    });
    const d=await r.json().catch(()=>({}));
    if(r.ok && d.url){ window.location.href=d.url; return; }
    showToast(d.error||'Featuring isn’t available right now.');
  }catch(e){ showToast('Could not start checkout.'); }
}

function showSubmissionThankYou(listing){
  const path = eventPath(listing);                 // /events/<slug>
  const url  = window.location.origin + path;      // absolute URL for sharing/badge
  _tyShareUrl = url;
  _tyShareTitle = listing.title || 'My event on Knox Pulse';

  const linkEl = document.getElementById('ty-event-link');
  if(linkEl){ linkEl.href = path; linkEl.textContent = '🔗 View your event page'; }
  const pathEl = document.getElementById('ty-event-path');
  if(pathEl){ pathEl.textContent = path; }

  const snip = document.getElementById('ty-badge-snippet');
  if(snip){ snip.value = tyBadgeSnippet(url); }

  const m = document.getElementById('thankyou-modal');
  if(m) m.classList.add('open');

  // Offer paid featuring for this freshly-submitted event (if payments are live).
  try{ maybeOfferFeature(listing.id); }catch(e){}
}

// The copy-paste badge an organizer drops on their own site. Anchor → the
// event's /events/<slug> page with a small "Featured on Knox Pulse" label.
function tyBadgeSnippet(url){
  return '<a href="'+url+'" target="_blank" rel="noopener" '
    + 'style="display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:999px;'
    + 'background:#FF8200;color:#ffffff;font:600 13px/1 Inter,Helvetica,Arial,sans-serif;'
    + 'text-decoration:none;box-shadow:0 2px 8px rgba(0,0,0,.15);">'
    + '\u26A1 Featured on Knox Pulse</a>';
}

function closeThankYouModal(){
  const m = document.getElementById('thankyou-modal');
  if(m) m.classList.remove('open');
}

function thankYouShare(){
  kpTrack('share',{method:navigator.share?'native':'copy_link', item_id:_tyFeatureId, content_type:'submitted_event'});
  if(navigator.share){
    navigator.share({ title:_tyShareTitle, url:_tyShareUrl }).catch(()=>{});
  } else {
    thankYouCopyLink();
  }
}

function thankYouCopyLink(){
  const url=_tyShareUrl;
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(url).then(()=>showToast('Link copied!')).catch(()=>prompt('Copy this link:',url));
  } else {
    prompt('Copy this link:',url);
  }
}

function thankYouCopyBadge(){
  const snip=document.getElementById('ty-badge-snippet');
  const text=snip?snip.value:'';
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(()=>showToast('Badge code copied!')).catch(()=>{ if(snip) snip.select(); prompt('Copy the badge code:',text); });
  } else {
    if(snip) snip.select();
    prompt('Copy the badge code:',text);
  }
}

// Email about a new public event submission. Sends TWO distinct emails — one to
// the owner (full details, "auto-published"), one confirmation to the submitter
// (with their live event-page link). Both pass the new pass-through variables
// (to_email/subject/message) AND the legacy variables so the current template
// keeps rendering until the owner switches it to pass-through. Each emailjs.send
// is in its own try/catch so a mail failure never blocks or breaks submission.
async function notifyOwnerOfSubmission(event){
  if(typeof emailjs==='undefined'||!emailjs.send) return;
  const title=event.title||'(untitled event)';
  const dateLine=event.eventType==='one-time'
    ? ((event.eventDate||'(no date)')+(event.eventEndDate?(' – '+event.eventEndDate):'')+(event.startTime?(' at '+event.startTime):'')+(event.endTime?(' – '+event.endTime):''))
    : (event.eventType==='venue'?'Open regularly (venue)':'Recurring'+(event.startTime?(' at '+event.startTime):''));
  const details=[
    'Title: '+title,
    'Date/Time: '+dateLine,
    'Venue: '+(event.venueName||'—'),
    'Address: '+(event.location||'—'),
    'Category: '+(event.category||'—'),
    'Price: '+(event.price||event.costScale||'—'),
    'Indoor/Outdoor: '+(event.indoorOutdoor||'—'),
    'Age: '+(event.ageRestrictions||'—'),
    'Description: '+(event.description||'—'),
    'Website: '+(event.website||'—'),
    'Instagram: '+(event.instagram||'—'),
  ].join('\n');
  const contactLegacy=[event.email,event.phone,event.contactName,event.instagram,event.website].filter(Boolean).join(' · ')||'Not provided';

  // ── OWNER email ──────────────────────────────────────────────────────────
  const ownerMessage=
    'EVENT SUBMISSION — auto-published (no approval needed)\n\n'+
    details+'\n\n'+
    'Submitter contact:\n'+
    'Name: '+(event.contactName||'—')+'\n'+
    'Phone: '+(event.phone||'—')+'\n'+
    'Email: '+(event.email||'—')+'\n\n'+
    'Manage listings in the admin panel: '+ADMIN_URL;
  try{
    await emailjs.send(EMAILJS_SERVICE, EMAILJS_TEMPLATE, {
      to_email:   OWNER_EMAIL,
      // Reply goes straight to the submitter (falls back to owner inbox).
      reply_to:   event.email || OWNER_EMAIL,
      subject:    '🎟️ Event submission: '+title,
      message:    ownerMessage,
      // legacy variables (template renders these until switched to pass-through)
      listing_title:     title,
      edit_type:         '🎟️ New Event Submission',
      proposed_changes:  details,
      submitter_contact: contactLegacy,
    });
  }catch(err){ console.warn('Owner submission email failed:',err); }

  // ── SUBMITTER confirmation email ─────────────────────────────────────────
  const subEmail=String(event.email||'').trim();
  if(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(subEmail)){
    const url='https://www.theknoxpulse.com'+eventPath(event);   // /events/<slug>
    const subMessage=
      'Thanks for submitting "'+title+'" to Knox Pulse!\n\n'+
      "Good news — it's live now. View your event page:\n"+url+'\n\n'+
      'Need to change something? Open your event page and tap "Suggest an Edit" and we\'ll review it.';
    try{
      await emailjs.send(EMAILJS_SERVICE, EMAILJS_TEMPLATE, {
        to_email:   subEmail,
        reply_to:   OWNER_EMAIL,
        subject:    'Thanks — your event is on Knox Pulse',
        message:    subMessage,
        listing_title:     title,
        edit_type:         'Submission confirmation',
        proposed_changes:  subMessage,
        submitter_contact: subEmail,
      });
    }catch(err){ console.warn('Submitter confirmation email failed:',err); }
  }
}

// ============================================================
// TOAST
// ============================================================
function showToast(msg){
  const t=document.getElementById('toast');
  t.textContent=msg;
  t.style.display='block';
  clearTimeout(t._timer);
  t._timer=setTimeout(()=>{t.style.display='none';},2800);
}

// ============================================================
// INIT
// ============================================================

// ============================================================
// MAP VIEW
// ============================================================
let leafletMap = null;
let modalMap = null;
let mapMarkers = [];

function initMap(){
  if(leafletMap) return;
  leafletMap = L.map('map', {zoomControl:true}).setView([35.9606,-83.9207], 13);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{
    attribution:'© <a href="https://openstreetmap.org">OpenStreetMap</a>',
    maxZoom:19
  }).addTo(leafletMap);
}

function renderMapMarkers(listings){
  mapMarkers.forEach(m=>m.remove());
  mapMarkers=[];
  const knoxIcon = L.divIcon({
    html:'<div style="background:var(--orange,#FF6B35);width:28px;height:28px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;"></div>',
    className:'',iconSize:[28,28],iconAnchor:[14,28],popupAnchor:[0,-30]
  });
  listings.filter(l=>l.lat&&l.lng).forEach(l=>{
    const emoji=l.emoji||'📍';
    const icon=L.divIcon({
      html:`<div style="background:${l.underground?'#3a1a1a':'var(--orange,#FF6B35)'};color:#fff;width:36px;height:36px;border-radius:50%;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;font-size:1rem;">${emoji}</div>`,
      className:'',iconSize:[36,36],iconAnchor:[18,18],popupAnchor:[0,-22]
    });
    const avg=getAvgRating(l.id);
    const m=L.marker([l.lat,l.lng],{icon}).bindPopup(`
      <div class="map-popup">
        <h4>${esc(l.title)}</h4>
        <p>📍 ${esc(l.neighborhood||l.location)}</p>
        <p>${esc(l.costScale)} · ${esc(l.indoorOutdoor)} · ${esc(l.ageRestrictions)}</p>
        ${avg?`<p>⭐ ${esc(String(avg))}</p>`:''}
        <button onclick="document.getElementById('btn-grid').click();openDetail('${l.id}')">View Details →</button>
      </div>`);
    m.addTo(leafletMap);
    mapMarkers.push(m);
  });
}

function openDetailMap(lat,lng,title){
  const container=document.getElementById('modal-map-preview');
  if(!container) return;
  if(modalMap){modalMap.remove();modalMap=null;}
  modalMap=L.map(container,{zoomControl:false,attributionControl:false,dragging:false,scrollWheelZoom:false,doubleClickZoom:false}).setView([lat,lng],15);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:18}).addTo(modalMap);
  L.marker([lat,lng]).addTo(modalMap).bindPopup(title);
  setTimeout(()=>{if(modalMap)modalMap.invalidateSize();},150);
}

function setView(v){
  const isMap=v==='map';
  document.getElementById('map-container').style.display=isMap?'block':'none';
  document.querySelector('main').style.display=isMap?'none':'block';
  document.getElementById('btn-grid').classList.toggle('active',!isMap);
  document.getElementById('btn-map').classList.toggle('active',isMap);
  if(isMap){
    initMap();
    setTimeout(()=>{
      leafletMap.invalidateSize();
      const current=allListings().filter(l=>l.lat&&l.lng);
      renderMapMarkers(current);
      // Refresh again after a short delay in case data was still loading
      setTimeout(()=>{ leafletMap.invalidateSize(); renderMapMarkers(allListings().filter(l=>l.lat&&l.lng)); }, 1500);
    },100);
  } else {
    applyFilters();
  }
}

// ============================================================
// SOCIAL SHARING
// ============================================================
function buildShareRow(listing){
  const el=document.getElementById('share-row');
  if(!el) return;
  el.innerHTML=`<button class="share-btn share-native" onclick="nativeShare('${listing.id}')">📤 Share</button>`;
}

function nativeShare(id){
  const l=allListings().find(x=>x.id===id);
  if(!l) return;
  kpTrack('share',{method:navigator.share?'native':'copy_link', item_id:l.id, item_name:l.title, content_type:'listing'});
  const url=window.location.origin+eventPath(l);
  if(navigator.share){
    navigator.share({title:l.title,text:l.description,url}).catch(()=>{});
  } else {
    copyLink(id);
  }
}

function copyLink(id){
  const l=allListings().find(x=>x.id===id);
  const url=window.location.origin+(l?eventPath(l):'/');
  navigator.clipboard.writeText(url).then(()=>showToast('Link copied!')).catch(()=>{
    prompt('Copy this link:',url);
  });
}


// ============================================================
// ADMIN PANEL
// ============================================================
const CUSTOM_LISTINGS_KEY = 'kp_custom_listings';

// Custom listings stored separately from community events
let customListings = JSON.parse(localStorage.getItem(CUSTOM_LISTINGS_KEY)||'[]');

// When set, the admin editor is editing a submitted community event (by id);
// efHandleAdminSave then writes back to communityEvents instead of the catalog.
let editingCommunityId = null;

// Is this listing/event still worth displaying today?
//   venue + recurring  → always (no single expiry date)
//   one-time           → only when its eventEndDate (or eventDate if no end)
//                        is today or later
function isUpcomingEvent(l){
  if(!l) return false;
  if(l.eventType==='venue'||l.eventType==='recurring') return true;
  if(l.eventType==='one-time'){
    const end=(l.eventEndDate||'').trim()||(l.eventDate||'').trim();
    // No date at all → can't prove it's expired, so keep it.
    if(!end) return true;
    return end>=todayStr();
  }
  // Unknown/legacy type: keep it (we can't prove it's expired).
  return true;
}

function allListings(){
  // data/listings.json (LISTINGS) is THE catalog the site displays and that
  // search engines see (via SSR). communityEvents (Firestore public
  // submissions) are merged back in here — but ONLY the upcoming ones — so
  // freshly submitted events appear for visitors right away. The weekly crawler
  // later mirrors upcoming submissions into listings.json for permanence/SEO;
  // de-duplication by id (effective id = data.id || Firestore doc id) keeps an
  // event that lives in both places from showing twice.
  // customListings is a legacy admin store (currently empty) kept for its
  // approve flow.
  // Expiry: a one-time event is dropped from everything the public sees once
  // its date has passed — this applies to the catalog (LISTINGS, incl. crawled
  // imports) and community submissions alike, so nothing lingers past its date.
  // Venues/recurring/dateless events are always kept (see isUpcomingEvent).
  const out=[], seen=new Set();
  for(const l of [...LISTINGS, ...customListings, ...communityEvents]){
    if(!l) continue;
    if(!isUpcomingEvent(l)) continue;
    if(l.id){ if(seen.has(l.id)) continue; seen.add(l.id); }
    out.push(l);
  }
  return out;
}

async function openAdminModal(){
  document.getElementById('admin-modal').classList.add('open');
  document.getElementById('admin-pw-gate').style.display='block';
  document.getElementById('admin-content').style.display='none';
  document.getElementById('admin-pw-input').value='';
  document.getElementById('admin-pw-err').textContent='Incorrect password.';
  document.getElementById('admin-pw-err').style.display='none';
  // Auto-unlock if a valid server session cookie already exists
  try {
    const r = await fetch('/api/admin-verify', { credentials: 'same-origin' });
    if (r.ok) unlockAdmin();
  } catch {}
}
function closeAdminModal(){
  document.getElementById('admin-modal').classList.remove('open');
}
// admin-modal is rendered after this script — wire via delegation
document.addEventListener('click',function(e){
  const am=document.getElementById('admin-modal');
  if(am&&e.target===am) closeAdminModal();
});

async function checkAdminPw(){
  const password = document.getElementById('admin-pw-input').value;
  const errEl = document.getElementById('admin-pw-err');
  errEl.style.display = 'none';
  if (!password) return;
  try {
    const r = await fetch('/api/admin-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ password }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok) {
      document.getElementById('admin-pw-input').value = '';
      unlockAdmin();
    } else {
      errEl.textContent = data.error || 'Incorrect password.';
      errEl.style.display = 'block';
      document.getElementById('admin-pw-input').value = '';
    }
  } catch {
    errEl.textContent = 'Server error — please try again.';
    errEl.style.display = 'block';
  }
}

function unlockAdmin(){
  document.getElementById('admin-pw-gate').style.display='none';
  document.getElementById('admin-content').style.display='block';
  adminTab('listings');
}

async function adminLogout(){
  try { await fetch('/api/admin-logout', { method: 'POST', credentials: 'same-origin' }); } catch {}
  closeAdminModal();
}

function adminTab(tab){
  ['listings','add','community','edits','crawled','settings'].forEach(t=>{
    document.getElementById('atab-'+t).style.display = t===tab?'block':'none';
  });
  document.querySelectorAll('.admin-tab').forEach((btn,i)=>{
    btn.classList.toggle('active', ['listings','add','community','edits','crawled','settings'][i]===tab);
  });
  if(tab==='listings') renderAdminListings();
  if(tab==='add') openEfForm('admin-form-slot','admin');
  if(tab==='community') renderAdminCommunity();
  if(tab==='edits') loadAndRenderEdits();
  if(tab==='crawled') renderAdminCrawled();
}

function renderAdminListings(){
  const all=[...LISTINGS,...customListings];
  const el=document.getElementById('admin-listing-list');
  if(!all.length){el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">No listings yet.</p>';return;}
  el.innerHTML=all.map(l=>`
    <div class="admin-listing-row">
      <span>${l.emoji||'📍'}</span>
      <span class="alr-title">${l.title}</span>
      <span class="alr-nbhd">${l.neighborhood||''}</span>
      <span style="font-size:.75rem;color:var(--muted);">${l.category}</span>
      <div class="alr-actions">
        <button class="btn-feature${isFeatured(l)?' on':''}" onclick="toggleFeatured('${l.id}')" title="Mark as a sponsor placement (pinned to top with a Sponsored badge)">${isFeatured(l)?'★ Sponsored':'☆ Sponsor'}</button>
        <button class="btn-edit" onclick="adminEditListing('${l.id}')">Edit</button>
        ${customListings.find(x=>x.id===l.id)?`<button class="btn-del" onclick="adminDeleteListing('${l.id}')">Delete</button>`:'<span style="font-size:.7rem;color:var(--muted);padding:4px 6px;" title="Lives in data/listings.json — edit via the weekly cloud task / repo commit">Catalog</span>'}
      </div>
    </div>`).join('');
}

function renderAdminCrawled(){
  const el=document.getElementById('admin-crawled-list');
  const crawled=LISTINGS.filter(l=>l.id&&l.id.startsWith('crawled_'));
  if(!crawled.length){
    el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">No crawled events in listings.json yet — the weekly crawler will add them automatically.</p>';
    return;
  }
  el.innerHTML=crawled.map(l=>`
    <div class="admin-listing-row">
      <span>${l.emoji||'🕷'}</span>
      <span class="alr-title">${l.title}</span>
      <span class="alr-nbhd">${l.eventDate||l.neighborhood||''}</span>
      <span style="font-size:.75rem;color:var(--muted);">${l.category}</span>
      <div class="alr-actions">
        <button class="btn-edit" onclick="adminEditListing('${l.id}')">Edit</button>
      </div>
    </div>`).join('');
}

function renderAdminCommunity(){
  const el=document.getElementById('admin-community-list');
  if(!communityEvents.length){el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">No submitted events yet.</p>';return;}
  const row=(l)=>{
    const live=isUpcomingEvent(l);
    const sched=esc(getScheduleLabel(l))||'<span style="color:var(--muted);">No date set</span>';
    const inList=customListings.some(x=>x.id===l.id)||LISTINGS.some(x=>x.id===l.id);
    const meta=[];
    if(l.location) meta.push('📍 '+esc(l.location));
    if(l.category) meta.push('🏷 '+esc(l.category));
    if(l.price) meta.push('💰 '+esc(l.price));
    if(l.ageRestrictions) meta.push('👤 '+esc(l.ageRestrictions));
    const contact=[];
    if(l.contactName) contact.push('👋 '+esc(l.contactName));
    if(l.phone) contact.push('📞 '+esc(l.phone));
    if(l.email) contact.push('✉️ '+esc(l.email));
    if(l.website) contact.push('🌐 '+esc(l.website));
    if(l.instagram) contact.push('📸 @'+esc(String(l.instagram).replace(/[^A-Za-z0-9._]/g,'')));
    const status=live
      ? '<span style="font-size:.68rem;font-weight:600;color:#1a7f37;background:#1a7f3718;padding:2px 8px;border-radius:999px;">● Live on site</span>'
      : '<span style="font-size:.68rem;font-weight:600;color:var(--muted);background:#80808018;padding:2px 8px;border-radius:999px;">Past its date — hidden</span>';
    const inListTag=inList?'<span style="font-size:.68rem;color:var(--orange);background:#ff6b0018;padding:2px 8px;border-radius:999px;">In permanent listings</span>':'';
    return `
    <div class="admin-listing-row" style="flex-direction:column;align-items:stretch;gap:6px;padding:12px 10px;">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="font-size:1.1rem;">${esc(l.emoji)||'🎟️'}</span>
        <span class="alr-title" style="font-size:.95rem;font-weight:600;">${esc(l.title)}</span>
        ${status} ${inListTag}
      </div>
      <div style="font-size:.8rem;color:var(--text);">🗓 ${sched}</div>
      ${meta.length?`<div style="font-size:.8rem;color:var(--text-2);line-height:1.5;">${meta.join('<br>')}</div>`:''}
      ${l.description?`<div style="font-size:.82rem;color:var(--text);line-height:1.45;white-space:pre-wrap;">${esc(l.description)}</div>`:''}
      ${contact.length?`<div style="font-size:.75rem;color:var(--muted);line-height:1.5;">${contact.join(' · ')}</div>`:''}
      <div class="alr-actions" style="gap:8px;flex-wrap:wrap;margin-top:4px;">
        <button class="btn-feature${isFeatured(l)?' on':''}" onclick="toggleCommunityFeatured('${l.id}')" title="Mark as a paid sponsor placement (pinned to top with a Sponsored badge)">${isFeatured(l)?'★ Sponsored':'☆ Sponsor'}</button>
        <button class="btn-edit" onclick="adminEditCommunity('${l.id}')">✏️ Edit</button>
        ${inList?'':`<button class="btn-edit" onclick="promoteToListing('${l.id}')" title="Copy this event into your permanent catalog (data/listings.json). It already shows on the site until its date passes.">➕ Keep in listings</button>`}
        <button class="btn-del" onclick="deleteCommunityEvent('${l.id}')">🗑 Remove</button>
      </div>
    </div>`;
  };
  // Live events first, then past ones.
  const sorted=[...communityEvents].sort((a,b)=>(isUpcomingEvent(b)?1:0)-(isUpcomingEvent(a)?1:0));
  el.innerHTML=sorted.map(row).join('');
}

// Load a submitted event into the admin editor. Saving routes the change back
// to the communityEvents store (not the catalog) — see efHandleAdminSave.
function adminEditCommunity(id){
  const ev=communityEvents.find(x=>x.id===id);
  if(!ev) return;
  adminTab('add');
  document.getElementById('add-form-title').textContent='Edit Submitted Event';
  openEfForm('admin-form-slot','admin',{...ev});
  editingCommunityId=id;
}

// Load edit requests from the admin-gated server function, then render.
// Handles 401 (session gone), 503 (backend not configured) and other errors
// gracefully — never throws, never leaves the tab blank.
async function loadAndRenderEdits(){
  const el=document.getElementById('admin-edits-list');
  if(el) el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">Loading edit requests…</p>';
  try{
    const r=await fetch('/api/admin-edits',{credentials:'same-origin'});
    if(r.status===401){
      if(el) el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">Session expired — please close and log in again.</p>';
      return;
    }
    if(r.status===503){
      const d=await r.json().catch(()=>({}));
      const detail=d&&d.error&&!/backend not configured/i.test(d.error)?(' — '+esc(d.error)):'';
      if(el) el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">Edit-requests backend not configured'+detail+'. Add the FIREBASE_SERVICE_ACCOUNT secret in Cloudflare Pages.</p>';
      return;
    }
    if(!r.ok){
      if(el) el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">Couldn’t load edit requests (error '+r.status+').</p>';
      return;
    }
    const data=await r.json().catch(()=>({}));
    editRequests=(data.editRequests||[]);
    localStorage.setItem('kp_edits',JSON.stringify(editRequests));
    renderAdminEdits();
  }catch(e){
    console.warn('Edit-requests load failed:',e);
    if(el) el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">Couldn’t reach the edit-requests service.</p>';
  }
}

function renderAdminEdits(){
  const el=document.getElementById('admin-edits-list');
  const pending=editRequests.filter(r=>r.status==='pending');
  if(!pending.length){
    el.innerHTML='<p style="color:var(--muted);font-size:.85rem;">No pending edit requests.</p>';
    return;
  }
  const labelMap={address:'Address/Location',hours:'Hours/Schedule',description:'Description',price:'Price/Cost',category:'Category',other:'Other'};
  el.innerHTML=pending.map(r=>`
    <div class="admin-listing-row" style="flex-direction:column;align-items:flex-start;gap:6px;padding:12px 10px;">
      <div style="display:flex;justify-content:space-between;width:100%;align-items:center;">
        <span class="alr-title" style="font-size:.9rem;">${r.listingTitle||r.listingId}</span>
        <span style="font-size:.7rem;color:var(--muted);">${r.submittedAt?.toDate?r.submittedAt.toDate().toLocaleDateString():(r.submittedAt?new Date(r.submittedAt).toLocaleDateString():'')}</span>
      </div>
      <div style="font-size:.75rem;color:var(--orange);">${labelMap[r.editType]||r.editType}</div>
      <div style="font-size:.82rem;color:var(--text);line-height:1.4;white-space:pre-wrap;">${esc(r.proposedChanges)}</div>
      <div style="font-size:.75rem;color:var(--muted);">From: ${esc(r.submitterName||r.submitterContact||'Anonymous')}${r.submitterPhone?(' · '+esc(r.submitterPhone)):''}${r.submitterEmail?(' · '+esc(r.submitterEmail)):''}</div>
      <div class="alr-actions" style="gap:8px;">
        ${r.docId?`<button class="btn-edit" onclick="approveEditRequest('${r.docId}')">✓ Approve</button>
        <button class="btn-del" onclick="declineEditRequest('${r.docId}')">✕ Decline</button>`
        :'<span style="font-size:.75rem;color:var(--muted);">Sync required to resolve</span>'}
      </div>
    </div>`).join('');
}

function approveEditRequest(docId){ return resolveEditDecision(docId,'approve'); }
function declineEditRequest(docId){ return resolveEditDecision(docId,'decline'); }

// Approve/decline an edit request. POSTs to the admin-gated server function
// (which marks the doc's `status` via the service account), then client-side
// emails the submitter the outcome. The owner still makes the actual listing
// change manually — approving just records it + notifies. 401/503/errors are
// handled with a toast and never crash the tab.
async function resolveEditDecision(docId, action){
  const row=editRequests.find(r=>r.docId===docId)||{};
  try{
    const resp=await fetch('/api/admin-edits',{
      method:'POST',
      credentials:'same-origin',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ id:docId, action }),
    });
    if(resp.status===401){ showToast('Session expired — please log in again.'); return; }
    if(resp.status===503){ showToast('Edit-requests backend not configured (FIREBASE_SERVICE_ACCOUNT).'); return; }
    if(!resp.ok){ showToast('Couldn’t update (error '+resp.status+').'); return; }
  }catch(e){
    console.warn('Edit decision POST failed:',e);
    showToast('Couldn’t reach the edit-requests service.');
    return;
  }

  const newStatus=action==='approve'?'approved':'declined';
  editRequests=editRequests.map(r=>r.docId===docId?{...r,status:newStatus}:r);
  localStorage.setItem('kp_edits',JSON.stringify(editRequests));
  renderAdminEdits();
  showToast(action==='approve'
    ? 'Approved — submitter notified. Remember to update the listing.'
    : 'Declined — submitter notified.');

  // Outcome email to the submitter (best-effort; never throws).
  try{
    const email=String(row.submitterEmail||'').trim();
    if(email && typeof emailjs!=='undefined' && emailjs.send){
      const title=row.listingTitle||'your event';
      let subject, message;
      if(action==='approve'){
        const url='https://www.theknoxpulse.com'+eventPath({id:row.listingId,title:row.listingTitle});
        subject='Your Knox Pulse edit request was approved';
        message='Thanks for helping keep Knox Pulse accurate!\n\n'+
          'Your edit request for "'+title+'" was approved — we\'re updating the listing.\n\n'+
          'Event page: '+url;
      }else{
        subject='Your Knox Pulse edit request was declined';
        message='Thanks for your edit request for "'+title+'".\n\n'+
          "After review we weren't able to apply this change. If you have more detail, just reply and let us know.";
      }
      await emailjs.send(EMAILJS_SERVICE, EMAILJS_TEMPLATE, {
        to_email:   email,
        reply_to:   OWNER_EMAIL,
        subject:    subject,
        message:    message,
        listing_title:     title,
        edit_type:         row.editType||'',
        proposed_changes:  message,
        submitter_contact: email,
      });
    }
  }catch(e){ console.warn('Outcome email failed:',e); }
}

function esc(s){ return (s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

function adminEditListing(id){
  const all=[...LISTINGS,...customListings];
  const l=all.find(x=>x.id===id);
  if(!l) return;
  adminTab('add');
  document.getElementById('add-form-title').textContent='Edit Listing';
  openEfForm('admin-form-slot','admin',{...l});
}

async function adminDeleteListing(id){
  if(!confirm('Delete this listing?')) return;
  customListings=customListings.filter(x=>x.id!==id);
  localStorage.setItem(CUSTOM_LISTINGS_KEY,JSON.stringify(customListings));
  applyFilters();
  renderAdminListings();
  showToast('Listing deleted.');
  try { await db.collection('listings').doc(id).delete(); }
  catch(e){ console.warn('Firestore delete failed:', e); }
}

async function deleteCommunityEvent(id){
  if(!confirm('Remove this submitted event?')) return;
  communityEvents=communityEvents.filter(x=>x.id!==id);
  localStorage.setItem('kp_events',JSON.stringify(communityEvents));
  applyFilters();
  renderAdminCommunity();
  showToast('Event removed.');
  try { await db.collection('communityEvents').doc(id).delete(); }
  catch(e){ console.warn('Firestore delete failed:', e); }
}

async function promoteToListing(id){
  const ev=communityEvents.find(x=>x.id===id);
  if(!ev) return;
  const newId='custom_'+Date.now();
  const promoted={...ev, id:newId};
  customListings.push(promoted);
  localStorage.setItem(CUSTOM_LISTINGS_KEY,JSON.stringify(customListings));
  communityEvents=communityEvents.filter(x=>x.id!==id);
  localStorage.setItem('kp_events',JSON.stringify(communityEvents));
  applyFilters();
  renderAdminCommunity();
  showToast('Added to permanent listings!');
  try {
    const {id:eid, ...data} = promoted;
    await db.collection('listings').doc(newId).set(data);
    await db.collection('communityEvents').doc(id).delete();
  } catch(e){ console.warn('Firestore promote failed:', e); }
}

// Toggle any listing's Sponsored/featured status via the overlay. Writes go
// through the admin-gated server function (client writes to `listings` are
// rule-denied), then update the local overlay so the change shows immediately.
async function setListingFeatured(id, featured, rerender){
  const cur=featuredOverlay[id];
  featuredOverlay[id]={featured:!!featured, featuredUntil:null};
  localStorage.setItem('kp_featured',JSON.stringify(featuredOverlay));
  applyFilters();
  if(typeof rerender==='function') rerender();
  showToast(featured?'Marked as Sponsored.':'Sponsored removed.');
  try{
    const r=await fetch('/api/admin-feature',{
      method:'POST', headers:{'Content-Type':'application/json'}, credentials:'same-origin',
      body:JSON.stringify({id, featured:!!featured})
    });
    if(!r.ok){
      // Revert the optimistic change if the server rejected it.
      if(cur) featuredOverlay[id]=cur; else delete featuredOverlay[id];
      localStorage.setItem('kp_featured',JSON.stringify(featuredOverlay));
      applyFilters(); if(typeof rerender==='function') rerender();
      const d=await r.json().catch(()=>({}));
      showToast(d.error||'Could not save — try again.');
    }
  }catch(e){ console.warn('Featured update failed:', e); }
}
function toggleFeatured(id){ setListingFeatured(id, !isFeatured({id}), renderAdminListings); }
function toggleCommunityFeatured(id){ setListingFeatured(id, !isFeatured({id}), renderAdminCommunity); }

async function changeAdminPw(){
  const p1=document.getElementById('new-pw-1').value;
  const p2=document.getElementById('new-pw-2').value;
  if(!p1){showToast('Enter a new password.');return;}
  if(p1.length < 8){showToast('Password must be at least 8 characters.');return;}
  if(p1!==p2){showToast('Passwords do not match!');return;}
  try {
    const r = await fetch('/api/admin-change-pw', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ password: p1 }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.action === 'manual') {
      // KV not bound — show hash for manual update in Cloudflare dashboard
      showToast('Update ADMIN_PASSWORD_HASH in Cloudflare env vars to: ' + data.hash, 8000);
    } else if (r.ok) {
      showToast('Password updated successfully.');
    } else {
      showToast(data.error || 'Failed to update password.');
    }
  } catch {
    showToast('Server error — could not update password.');
  }
  document.getElementById('new-pw-1').value='';
  document.getElementById('new-pw-2').value='';
}

function exportData(){
  const data={customListings, communityEvents,
    reviews:localReviews, photos:Object.fromEntries(
      Object.entries(localPhotos).map(([k,v])=>([k,v.length+' photos'])))};
  const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});
  const a=document.createElement('a'); a.href=URL.createObjectURL(blob);
  a.download='knoxpulse-backup-'+new Date().toISOString().slice(0,10)+'.json';
  a.click();
}

// Open the admin panel directly if ?admin in URL. This is the link used in
// owner notification emails: it should land on the panel (password gate /
// auto-unlock), not just the main page. Admin is also reachable any time via
// the "Admin" link in the footer.
if(new URLSearchParams(window.location.search).has('admin')){
  // The admin-modal markup is rendered after this script, so wait for the DOM.
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', openAdminModal);
  else openAdminModal();
}


// ============================================================
// NEIGHBORHOOD DETECTION — coordinate bounding boxes
// ============================================================
function detectNeighborhood(lat, lng){
  // [name, latMin, latMax, lngMin, lngMax] — more specific areas first
  const boxes=[
    ['Market Square',    35.962, 35.968, -83.922, -83.917],
    ['Old City',         35.963, 35.978, -83.922, -83.905],
    ["World's Fair Park",35.958, 35.967, -83.940, -83.928],
    ['UT Area',          35.948, 35.967, -83.960, -83.935],
    ['Fort Sanders',     35.944, 35.960, -83.945, -83.928],
    ['Downtown',         35.953, 35.973, -83.935, -83.913],
    ['Happy Holler',     35.974, 35.998, -83.928, -83.908],
    ['Fountain City',    35.998, 36.048, -83.965, -83.908],
    ['North Knoxville',  35.982, 36.000, -83.972, -83.900],
    ['East Knoxville',   35.953, 35.998, -83.916, -83.858],
    ['South Knoxville',  35.928, 35.960, -83.965, -83.888],
    ['Sequoyah Hills',   35.940, 35.960, -84.015, -83.975],
    ['Bearden',          35.942, 35.978, -84.005, -83.958],
    ['Northshore',       35.928, 35.955, -84.035, -83.993],
    ['Papermill',        35.950, 35.980, -84.020, -83.990],
    ['West Knoxville',   35.925, 35.982, -84.065, -84.010],
    ['Turkey Creek',     35.885, 35.942, -84.115, -84.048],
    ['Hardin Valley',    35.918, 35.970, -84.160, -84.105],
    ['Farragut',         35.850, 35.922, -84.210, -84.125],
    ['Smoky Mountains',  35.540, 35.790, -83.810, -83.340],
  ];
  for(const[name,laMin,laMax,lnMin,lnMax]of boxes){
    if(lat>=laMin&&lat<=laMax&&lng>=lnMin&&lng<=lnMax) return name;
  }
  return '';
}

// ============================================================
// GOOGLE PLACES AUTOCOMPLETE
// ============================================================
function initEfPlaces(){
  if(efVenueAC||efLocAC) return;
  try{
    const PL=google.maps.places;
    const bounds=new google.maps.LatLngBounds(
      new google.maps.LatLng(35.7,-84.3),
      new google.maps.LatLng(36.2,-83.6)
    );
    const opts={bounds,componentRestrictions:{country:'us'},fields:['geometry','formatted_address','name'],strictBounds:false};
    const venueInput=document.getElementById('ef-venuename');
    const locInput=document.getElementById('ef-loc');
    if(!venueInput||!locInput) return;
    efVenueAC=new PL.Autocomplete(venueInput,opts);
    efVenueAC.addListener('place_changed',()=>{
      const place=efVenueAC.getPlace();
      if(place.formatted_address)document.getElementById('ef-loc').value=place.formatted_address;
      if(place.geometry?.location){
        const lat=place.geometry.location.lat(),lng=place.geometry.location.lng();
        document.getElementById('ef-lat').value=lat.toFixed(6);
        document.getElementById('ef-lng').value=lng.toFixed(6);
        document.getElementById('ef-lat-display').value=lat.toFixed(6);
        document.getElementById('ef-lng-display').value=lng.toFixed(6);
        const nbhd=detectNeighborhood(lat,lng);
        if(nbhd){
          const badge=document.getElementById('ef-nbhd-badge');if(badge)badge.textContent='📍 '+nbhd;
          const nbhdSel=document.getElementById('ef-nbhd');if(nbhdSel)nbhdSel.value=nbhd;
        }
      }
    });
    efLocAC=new PL.Autocomplete(locInput,opts);
    efLocAC.addListener('place_changed',()=>{
      const place=efLocAC.getPlace();
      if(place.geometry?.location){
        const lat=place.geometry.location.lat(),lng=place.geometry.location.lng();
        document.getElementById('ef-lat').value=lat.toFixed(6);
        document.getElementById('ef-lng').value=lng.toFixed(6);
        document.getElementById('ef-lat-display').value=lat.toFixed(6);
        document.getElementById('ef-lng-display').value=lng.toFixed(6);
        const nbhd=detectNeighborhood(lat,lng);
        if(nbhd){
          const badge=document.getElementById('ef-nbhd-badge');if(badge)badge.textContent='📍 '+nbhd;
          const nbhdSel=document.getElementById('ef-nbhd');if(nbhdSel)nbhdSel.value=nbhd;
        }
      }
    });
  }catch(err){console.warn('ef Places init failed:',err);}
}

// Retry until Maps API is ready (it loads async)
function waitForPlaces(fn, attempts=0) {
  if (window.google?.maps?.places) { fn(); }
  else if (attempts < 30) { setTimeout(() => waitForPlaces(fn, attempts+1), 300); }
}


// ============================================================
// EMAILJS + EDIT REQUESTS
// ============================================================
try { emailjs.init({ publicKey: 'xhG38R6s4qVF0v9Uy' }); } catch(e) { console.warn('EmailJS not available:', e.message); }

const EMAILJS_SERVICE  = 'service_71t2pqk';
const EMAILJS_TEMPLATE = 'template_wqtnx38';
// Where owner-facing notifications are sent. The template must be set to
// pass-through (To Email = {{to_email}}) for the dynamic recipient to apply.
const OWNER_EMAIL = 'support@theknoxpulse.com';
// Admin panel link, appended to OWNER notification emails only (never submitter
// confirmations) so the ?admin link isn't exposed to the public.
const ADMIN_URL = 'https://www.theknoxpulse.com/?admin';

// Read + validate a required contact block (name / phone / email) from three
// field ids. Returns {name,phone,email} (trimmed) or null after a clear toast.
// Phone must contain at least one digit; email must match a basic regex.
function kpReadContact(nameId, phoneId, emailId){
  const g = id => String((document.getElementById(id)||{}).value||'').trim();
  const name  = g(nameId);
  const phone = g(phoneId);
  const email = g(emailId);
  if(!name){ showToast('Please enter your name.'); return null; }
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)){ showToast('Please enter a valid email address.'); return null; }
  // Phone is optional — accepted if given, never required.
  return { name, phone, email };
}

function openEditModal(){
  if(!currentListing) return;
  document.getElementById('edit-modal-listing').textContent = 'Listing: ' + currentListing.title;
  document.getElementById('edit-type').value = '';
  document.getElementById('edit-details').value = '';
  ['edit-name','edit-phone','edit-email'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
  document.getElementById('edit-modal').classList.add('open');
}
function closeEditModal(){
  document.getElementById('edit-modal').classList.remove('open');
}
// Click-outside: close filter or date panel when user clicks elsewhere
document.addEventListener('click', e => {
  const fp  = document.getElementById('filter-panel');
  const ft  = document.getElementById('filter-toggle');
  const dpb = document.getElementById('date-picker-bar');
  const dt  = document.getElementById('date-toggle');
  if(fp && fp.classList.contains('open') && !fp.contains(e.target) && e.target!==ft && !ft.contains(e.target)){
    closeFilterPanel();
  }
  if(dpb && dpb.style.display==='block' && !dpb.contains(e.target) && e.target!==dt && !dt.contains(e.target)){
    closeDatePanel();
  }
});
// Edit modal click-outside
const _em = document.getElementById('edit-modal');
if(_em) _em.addEventListener('click', e => { if(e.target===_em) closeEditModal(); });

async function submitEditRequest(){
  if(!currentListing) return;
  const editType = document.getElementById('edit-type').value;
  const details  = document.getElementById('edit-details').value.trim();

  if(!editType){ showToast('Please select what needs to change.'); return; }
  if(!details) { showToast('Please describe the correct information.'); return; }

  // Required contact block: name + phone + email (validated, trimmed).
  const contact=kpReadContact('edit-name','edit-phone','edit-email');
  if(!contact) return;

  const listing=currentListing;
  const request = {
    listingId:   listing.id,
    listingTitle: listing.title,
    editType,
    proposedChanges: details,
    submitterContact: contact.name+' / '+contact.phone+' / '+contact.email,
    submitterName:  contact.name,
    submitterPhone: contact.phone,
    submitterEmail: contact.email,
    status: 'pending',
    submittedAt: firebase.firestore.FieldValue.serverTimestamp(),
  };

  try {
    // Save to the review queue (Firestore). Goes to `editRequests` → stays
    // pending until the owner approves/declines in the admin tab.
    await db.collection('editRequests').add(request);
    closeEditModal();
    showToast('Edit request sent — thanks! We review all suggestions.');
  } catch(e) {
    console.error('Edit request failed:', e);
    showToast('Sent locally — email notification may have failed.');
  }

  // Add the (now-required) submitter email to the weekly Kit list.
  kpAddSubmitterToList(contact.email, 'edit-request');

  // Fire the owner + submitter emails (each wrapped so neither blocks).
  try{ await notifyEditRequestEmails(listing, editType, details, contact); }
  catch(mailErr){ console.warn('Edit-request email notification failed:',mailErr); }
}

// Send the two edit-request emails: owner (ORIGINAL vs PROPOSED, needs approval)
// and submitter confirmation (under review). Both pass the new pass-through
// variables (to_email/subject/message) plus the legacy ones. Each emailjs.send
// is in its own try/catch so a mail failure never blocks or breaks the request.
async function notifyEditRequestEmails(listing, editType, details, contact){
  if(typeof emailjs==='undefined'||!emailjs.send) return;
  const l=listing||{};
  const title=l.title||'(listing)';
  const dt=[l.eventDate, l.startTime&&('at '+l.startTime), l.endTime&&('– '+l.endTime)].filter(Boolean).join(' ')||'—';
  const originalBlock=[
    'Title: '+(l.title||'—'),
    'Date/Time: '+dt,
    'Venue: '+(l.venueName||'—'),
    'Location: '+(l.location||'—'),
    'Price: '+(l.price||l.costScale||'—'),
    'Category: '+(l.category||'—'),
    'Description: '+(l.description||'—'),
  ].join('\n');
  const proposedBlock='Type of change: '+editType+'\nDetails: '+details;
  const contactLegacy=contact.name+' / '+contact.phone+' / '+contact.email;

  // ── OWNER email ──────────────────────────────────────────────────────────
  const ownerMessage=
    'EDIT REQUEST — needs your approval\n\n'+
    'ORIGINAL (current listing):\n'+originalBlock+'\n\n'+
    'PROPOSED CHANGE:\n'+proposedBlock+'\n\n'+
    'Submitter contact:\n'+
    'Name: '+contact.name+'\n'+
    'Phone: '+contact.phone+'\n'+
    'Email: '+contact.email+'\n\n'+
    'Review and approve in the admin panel: '+ADMIN_URL;
  try{
    await emailjs.send(EMAILJS_SERVICE, EMAILJS_TEMPLATE, {
      to_email:   OWNER_EMAIL,
      // Reply goes straight to the submitter (falls back to owner inbox).
      reply_to:   contact.email || OWNER_EMAIL,
      subject:    '✏️ Edit request (needs approval): '+title,
      message:    ownerMessage,
      listing_title:     title,
      edit_type:         editType,
      proposed_changes:  details,
      submitter_contact: contactLegacy,
    });
  }catch(err){ console.warn('Owner edit-request email failed:',err); }

  // ── SUBMITTER confirmation email ─────────────────────────────────────────
  const url='https://www.theknoxpulse.com'+eventPath(l);   // /events/<slug>
  const subMessage=
    'Thanks — we got your edit request for "'+title+'".\n\n'+
    "It's under review. If approved, we'll update the listing.\n\n"+
    'Event page: '+url;
  try{
    await emailjs.send(EMAILJS_SERVICE, EMAILJS_TEMPLATE, {
      to_email:   contact.email,
      reply_to:   OWNER_EMAIL,
      subject:    'We got your edit request',
      message:    subMessage,
      listing_title:     title,
      edit_type:         editType,
      proposed_changes:  subMessage,
      submitter_contact: contact.email,
    });
  }catch(err){ console.warn('Submitter edit-request email failed:',err); }
}

// On load: check ?event= param to auto-open a shared listing
(function(){
  const params=new URLSearchParams(window.location.search);
  const eid=params.get('event');
  if(eid) setTimeout(()=>openDetail(eid),400);
  // Return from Stripe Checkout.
  const feat=params.get('featured');
  if(feat==='success'){ setTimeout(()=>showToast('Payment received — your event will be featured shortly. 🎉'),600); }
  else if(feat==='cancel'){ setTimeout(()=>showToast('Checkout canceled — no charge made.'),600); }
  if(feat){ try{ history.replaceState({},'', window.location.pathname); }catch(e){} }
})();

document.getElementById('detail-modal').addEventListener('click',function(e){if(e.target===this) closeModal();});
document.getElementById('org-modal').addEventListener('click',function(e){if(e.target===this) closeOrgModal();});
(function(){var am=document.getElementById('advertise-modal');if(am)am.addEventListener('click',function(e){if(e.target===this) closeAdvertiseModal();});})();
(function(){const ty=document.getElementById('thankyou-modal');if(ty)ty.addEventListener('click',function(e){if(e.target===this)closeThankYouModal();});})();
// Browser back button closes detail modal
window.addEventListener('popstate',function(){
  const modal=document.getElementById('detail-modal');
  if(modal&&modal.classList.contains('open')){
    modal.classList.remove('open');
    currentListing=null;
    if(modalMap){modalMap.remove();modalMap=null;}
  }
});
// Show today's date in the picker as a hint but don't apply it as a filter —
// all events load on first render, sorted by next occurrence.
// User can tap the Date button to filter by a specific day.
// Load the single source of truth (listings + events) from the static
// JSON file, then render. Falls back to the last cached copy if offline.
async function loadListings(){
  try{
    const res=await fetch('/data/listings.json',{cache:'no-cache'});
    if(res.ok){
      const data=await res.json();
      if(Array.isArray(data)&&data.length){
        LISTINGS=data;
        try{localStorage.setItem('kp_listings',JSON.stringify(data));}catch(e){}
        return;
      }
    }
  }catch(e){ console.warn('listings.json fetch failed — using cache.', e); }
  try{ const c=JSON.parse(localStorage.getItem('kp_listings')||'[]'); if(c.length) LISTINGS=c; }catch(e){}
}
// Load the optional venue photo library (Package 7). Best-effort: any failure
// (missing file, network/parse error) leaves VENUES={} so image behavior is
// exactly as before. Never throws.
async function loadVenues(){
  try{
    const res=await fetch('/data/venues.json',{cache:'no-cache'});
    if(res.ok){
      const data=await res.json();
      if(data&&typeof data==='object'&&!Array.isArray(data)) VENUES=data;
    }
  }catch(e){ /* venues.json is optional — ignore */ }
}
(async function boot(){
  await loadListings();
  try{ await loadVenues(); }catch(e){}
  try{const _fd=document.getElementById('f-date');if(_fd){_fd.min=todayStr();}}catch(e){}
  try{applyFilters();}catch(e){console.error('applyFilters init error:',e);}
  try{injectListingsJsonLd();}catch(e){}
  initFromFirestore();
})();

// ============================================================
// A11Y & UX: modal keyboard handling, focus management, scroll lock
// Escape to close, Tab focus-trap, focus restore, body scroll lock.
// Reuses each modal's own close button so existing cleanup logic runs.
// ============================================================
(function(){
  var OVERLAYS=['detail-modal','org-modal','advertise-modal','thankyou-modal','admin-modal','edit-modal'];
  var lastFocus=null;

  function topOpenOverlay(){
    for(var i=OVERLAYS.length-1;i>=0;i--){
      var el=document.getElementById(OVERLAYS[i]);
      if(el&&el.classList.contains('open')) return el;
    }
    return null;
  }
  function anyOpen(){ return !!topOpenOverlay(); }
  function focusables(root){
    var sel='a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
    return Array.prototype.filter.call(root.querySelectorAll(sel),function(el){
      return el.offsetParent!==null || el===document.activeElement;
    });
  }

  document.addEventListener('keydown',function(e){
    var ov=topOpenOverlay();
    if(!ov) return;
    if(e.key==='Escape'){
      var btn=ov.querySelector('.modal-close');
      if(btn){ e.preventDefault(); btn.click(); }
      return;
    }
    if(e.key==='Tab'){
      var f=focusables(ov);
      if(!f.length) return;
      var first=f[0], last=f[f.length-1];
      if(e.shiftKey && document.activeElement===first){ e.preventDefault(); last.focus(); }
      else if(!e.shiftKey && document.activeElement===last){ e.preventDefault(); first.focus(); }
    }
  });

  OVERLAYS.forEach(function(id){
    var el=document.getElementById(id);
    if(!el) return;
    new MutationObserver(function(){
      var open=el.classList.contains('open');
      if(open){
        lastFocus=document.activeElement;
        document.body.classList.add('kp-modal-open');
        var target=el.querySelector('.modal-close')||(focusables(el)[0]);
        if(target) setTimeout(function(){ try{ target.focus({preventScroll:true}); }catch(err){ try{target.focus();}catch(e2){} } },0);
      } else {
        if(!anyOpen()) document.body.classList.remove('kp-modal-open');
        if(lastFocus && typeof lastFocus.focus==='function'){ try{ lastFocus.focus({preventScroll:true}); }catch(err){} lastFocus=null; }
      }
    }).observe(el,{attributes:true,attributeFilter:['class']});
  });
})();

// Hard fallback: if grid is still empty after 500ms, render first 16 directly
setTimeout(function(){
  try{
    const grid=document.getElementById('main-grid');
    if(!grid||grid.children.length>0) return;
    const html=allListings().slice(0,16).map(function(l){try{return buildCard(l);}catch(e){return '';}}).join('');
    if(html) grid.innerHTML=html;
    const wrap=document.getElementById('load-more-wrap');
    if(wrap) wrap.style.display='none';
  }catch(e){console.error('fallback render failed:',e);}
},500);
