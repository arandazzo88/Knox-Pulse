/**
 * POST /api/feature-checkout — start a Stripe Checkout session so a business can
 * pay to make their submitted event "Featured" (pinned, Sponsored badge).
 *
 * Body: { eventId: "<communityEvents doc id>", plan: "monthly" | "once" }
 *   - "monthly": a recurring subscription. The listing stays featured while the
 *     subscription is active; stripe-webhook un-features it when it ends.
 *   - "once": a one-time payment that features the listing for 30 days.
 *
 * Dependency-free: calls the Stripe REST API directly with fetch (no SDK).
 *
 * Required Cloudflare Pages env vars (set by the site owner):
 *   STRIPE_SECRET_KEY       — Stripe secret key (sk_live_... / sk_test_...)
 *   STRIPE_PRICE_MONTHLY    — a recurring Price id (price_...) for the monthly plan
 *   STRIPE_PRICE_ONCE       — a one-time Price id (price_...) for the 30-day plan
 * If STRIPE_SECRET_KEY is absent the endpoint returns 503 so the UI can say
 * "payments aren't set up yet" instead of failing. Each plan is offered only if
 * its price id is configured.
 */

import { json } from '../_shared/auth.js';

const STRIPE_API = 'https://api.stripe.com/v1/checkout/sessions';

// GET /api/feature-checkout — report whether paid featuring is live and which
// plans are configured, so the UI only offers buttons that will work.
export async function onRequestGet(context) {
  const { env } = context;
  const configured = !!env.STRIPE_SECRET_KEY;
  return json({
    build: 'checkout-diag-1',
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
    // Last-resort guard: surface ANY unhandled error as JSON instead of an
    // opaque Cloudflare "error code: 502" crash page, so we can diagnose it.
    return json({
      error: `Checkout failed: ${String((e && e.message) || e)}`,
      name: (e && e.name) || null,
      stage: 'handler',
    }, 502);
  }
}

async function handlePost(context) {
  const { request, env } = context;

  if (!env.STRIPE_SECRET_KEY) {
    return json({ error: 'Payments are not set up yet.', configured: false }, 503);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad JSON body.' }, 400); }

  const listingId = String((body && (body.listingId || body.eventId)) || '').trim();
  const plan = String((body && body.plan) || 'monthly').trim();
  if (!listingId || !/^[A-Za-z0-9_-]{1,200}$/.test(listingId)) {
    return json({ error: 'Missing or invalid listingId.' }, 400);
  }
  if (plan === 'diag') {
    // Safe, secret-free inspection of the configured env values, so we can tell
    // whether a pasted key/price is malformed (bad chars) without calling Stripe
    // or ever revealing the secret. Reports only length, a non-secret prefix,
    // and shape checks.
    const inspect = (v) => {
      if (v == null) return { present: false };
      const s = String(v);
      const bad = [];
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 0x20 || c > 0x7e) bad.push({ i, code: c });
      }
      return {
        present: true,
        len: s.length,
        prefix: s.slice(0, 8),
        cleanAscii: bad.length === 0,
        edgeWhitespace: s !== s.trim(),
        badChars: bad.slice(0, 10),
      };
    };
    return json({
      build: 'checkout-diag-1',
      secretKey: inspect(env.STRIPE_SECRET_KEY),
      priceMonthly: inspect(env.STRIPE_PRICE_MONTHLY),
      priceOnce: inspect(env.STRIPE_PRICE_ONCE),
    });
  }
  if (plan === 'diag2') {
    try {
      const r = await fetch('https://api.stripe.com/v1/prices?limit=1', {
        method: 'GET',
        headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY.trim()}` },
      });
      const t = await r.text().catch(() => '');
      return json({ build: 'checkout-diag-1', reached: true, status: r.status, bodySnippet: t.slice(0, 300) });
    } catch (e) {
      return json({ build: 'checkout-diag-1', reached: false, threw: true, name: (e && e.name) || null, message: String((e && e.message) || e) }, 500);
    }
  }
  if (plan === 'diag3') {
    try {
      const form = new URLSearchParams();
      form.set('mode', 'payment');
      form.set('line_items[0][price]', (env.STRIPE_PRICE_ONCE || '').trim());
      form.set('line_items[0][quantity]', '1');
      form.set('success_url', 'https://www.theknoxpulse.com/?featured=success');
      form.set('cancel_url', 'https://www.theknoxpulse.com/?featured=cancel');
      form.set('client_reference_id', 'diag3');
      const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY.trim()}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      const t = await r.text().catch(() => '');
      return json({ build: 'checkout-diag-1', reached: true, status: r.status, bodySnippet: t.slice(0, 500) });
    } catch (e) {
      return json({ build: 'checkout-diag-1', reached: false, threw: true, name: (e && e.name) || null, message: String((e && e.message) || e) }, 500);
    }
  }
  if (plan === 'diag4') {
    try {
      const form = new URLSearchParams();
      form.set('mode', 'payment');
      form.set('line_items[0][price]', 'price_1Up8S2CA1IWAmMDAmVNzXJU6');
      form.set('line_items[0][quantity]', '1');
      form.set('success_url', 'https://www.theknoxpulse.com/?featured=success');
      form.set('cancel_url', 'https://www.theknoxpulse.com/?featured=cancel');
      form.set('client_reference_id', 'diag4');
      form.set('metadata[collection]', 'listings');
      form.set('metadata[docId]', 'diag4');
      form.set('metadata[plan]', 'once');
      let resp;
      try {
        resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY.trim()}`, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        });
      } catch (e) {
        return json({ build: 'checkout-diag-1', stage: 'fetch-threw', name: (e && e.name) || null, message: String((e && e.message) || e) }, 500);
      }
      const data = await resp.json().catch(() => ({}));
      return json({ build: 'checkout-diag-1', reached: true, status: resp.status, ok: resp.ok, hasUrl: !!data.url, urlHost: data.url ? new URL(data.url).host : null, errMsg: data.error && data.error.message || null });
    } catch (e) {
      return json({ build: 'checkout-diag-1', stage: 'outer', message: String((e && e.message) || e) }, 500);
    }
  }
  if (plan !== 'monthly' && plan !== 'once') {
    return json({ error: 'Invalid plan (expected monthly|once).' }, 400);
  }

  const priceId = ((plan === 'monthly' ? env.STRIPE_PRICE_MONTHLY : env.STRIPE_PRICE_ONCE) || '').trim();
  if (!priceId) {
    return json({ error: `The ${plan} plan isn't configured.`, configured: false }, 503);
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
    // A malformed secret key (e.g. invalid characters in the value) makes the
    // Authorization header invalid and fetch() throws before the request is
    // sent. Surface it as JSON instead of an opaque 502 crash page.
    return json({ error: `Could not reach Stripe: ${String((e && e.message) || e)}`, stage: 'request' }, 502);
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (data && data.error && data.error.message) || 'Stripe error.';
    return json({ error: msg, status: resp.status }, 502);
  }
  return json({ url: data.url, id: data.id });
}
