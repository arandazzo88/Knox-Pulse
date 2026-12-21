/**
 * POST /api/feature-checkout — start a Stripe Checkout session so a business can
 * pay to make their listing "Featured" (pinned, Sponsored badge).
 *
 * Body: { listingId | eventId: "<doc id>", plan: "monthly" | "once" }
 *   - "monthly": a recurring subscription. The listing stays featured while the
 *     subscription is active; stripe-webhook un-features it when it ends.
 *   - "once": a one-time payment that features the listing for 30 days.
 *
 * Dependency-free: calls the Stripe REST API directly with fetch (no SDK).
 *
 * Required Cloudflare Pages env vars (set by the site owner):
 *   STRIPE_SECRET_KEY       — Stripe secret key (sk_live_... / sk_test_... / rk_...)
 *   STRIPE_PRICE_MONTHLY    — a recurring Price id (price_...) for the monthly plan
 *   STRIPE_PRICE_ONCE       — a one-time Price id (price_...) for the 30-day plan
 *   (Env var changes take effect only on a NEW Cloudflare deploy.)
 * If STRIPE_SECRET_KEY is absent the endpoint reports payments aren't set up so
 * the UI can say so instead of failing. Each plan is offered only if its price
 * id is configured.
 *
 * NOTE on status codes: Cloudflare's edge replaces any 5xx response from a Pages
 * Function with its own branded "error code: 5xx" page, discarding our JSON body.
 * So soft/business errors here return HTTP 400 (which the edge passes through)
 * with the real message in `error`, and the client reads `error` from the body.
 */

import { json } from '../_shared/auth.js';

const STRIPE_API = 'https://api.stripe.com/v1/checkout/sessions';

// GET /api/feature-checkout — report whether paid featuring is live and which
// plans are configured, so the UI only offers buttons that will work.
export async function onRequestGet(context) {
  const { env } = context;
  const configured = !!env.STRIPE_SECRET_KEY;
  return json({
    configured,
    plans: {
      monthly: configured && !!env.STRIPE_PRICE_MONTHLY,
      once: configured && !!env.STRIPE_PRICE_ONCE,
    },
  });
}

export async function onRequestPost(context) {
  try {
    return await handlePost(context);
  } catch (e) {
    // Last-resort guard: surface any unhandled error as JSON instead of an
    // opaque Cloudflare 5xx page. Use 400 so the edge passes the body through.
    return json({ error: `Checkout failed: ${String((e && e.message) || e)}` }, 400);
  }
}

async function handlePost(context) {
  const { request, env } = context;

  if (!env.STRIPE_SECRET_KEY) {
    return json({ error: 'Payments are not set up yet.', configured: false }, 400);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad JSON body.' }, 400); }

  const listingId = String((body && (body.listingId || body.eventId)) || '').trim();
  const plan = String((body && body.plan) || 'monthly').trim();
  if (!listingId || !/^[A-Za-z0-9_-]{1,200}$/.test(listingId)) {
    return json({ error: 'Missing or invalid listingId.' }, 400);
  }
  if (plan !== 'monthly' && plan !== 'once') {
    return json({ error: 'Invalid plan (expected monthly|once).' }, 400);
  }

  const priceId = ((plan === 'monthly' ? env.STRIPE_PRICE_MONTHLY : env.STRIPE_PRICE_ONCE) || '').trim();
  if (!priceId) {
    return json({ error: `The ${plan} plan isn't configured.`, configured: false }, 400);
  }

  const origin = new URL(request.url).origin;
  const mode = plan === 'monthly' ? 'subscription' : 'payment';

  // Stripe wants form-encoded bodies with bracketed nested keys.
  const form = new URLSearchParams();
  form.set('mode', mode);
  form.set('line_items[0][price]', priceId);
  form.set('line_items[0][quantity]', '1');
  form.set('success_url', `${origin}/?featured=success`);
  form.set('cancel_url', `${origin}/?featured=cancel`);
  // featured status is written to an overlay doc in the `listings` collection,
  // keyed by the listing id — so catalog listings (deduped out of allListings)
  // can be featured too.
  form.set('client_reference_id', listingId);
  form.set('metadata[collection]', 'listings');
  form.set('metadata[docId]', listingId);
  form.set('metadata[plan]', plan);
  // Carry the doc id onto the subscription too, so the cancel webhook can find it.
  if (mode === 'subscription') {
    form.set('subscription_data[metadata][collection]', 'listings');
    form.set('subscription_data[metadata][docId]', listingId);
  }

  let resp;
  try {
    resp = await fetch(STRIPE_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY.trim()}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
  } catch (e) {
    return json({ error: `Could not reach Stripe: ${String((e && e.message) || e)}` }, 400);
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (data && data.error && data.error.message) || 'Stripe error.';
    return json({ error: msg, status: resp.status }, 400);
  }
  return json({ url: data.url, id: data.id });
}
