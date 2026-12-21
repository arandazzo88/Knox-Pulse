/**
 * POST /api/stripe-webhook — Stripe sends payment events here; we set or clear
 * the `featured` flag on the paid listing's Firestore doc.
 *
 *   checkout.session.completed      → feature the listing (one-time: + 30 days)
 *   customer.subscription.deleted   → un-feature (recurring payment stopped)
 *   customer.subscription.updated   → un-feature if the sub is no longer active
 *
 * Signature is verified with Web Crypto HMAC-SHA256 (no Stripe SDK). The public
 * site reads `communityEvents` from Firestore on load, so once this flips
 * `featured:true` the Sponsored treatment appears for every visitor.
 *
 * Required Cloudflare Pages env vars:
 *   STRIPE_WEBHOOK_SECRET    — the signing secret for this endpoint (whsec_...)
 *   FIREBASE_SERVICE_ACCOUNT — already set for the edit-requests backend
 */

import { json } from '../_shared/auth.js';
import {
  parseServiceAccount, projectId, mintAccessToken, patchDocFields, findDocIdByField,
} from '../_shared/gcp.js';

const ACTIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due']);

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.STRIPE_WEBHOOK_SECRET) {
    return json({ error: 'Webhook not configured.' }, 503);
  }

  const raw = await request.text();
  const sig = request.headers.get('stripe-signature') || '';
  const ok = await verifyStripeSignature(raw, sig, env.STRIPE_WEBHOOK_SECRET.trim());
  if (!ok) return json({ error: 'Invalid signature.' }, 400);

  let event;
  try { event = JSON.parse(raw); } catch { return json({ error: 'Bad JSON.' }, 400); }

  const parsed = parseServiceAccount(env);
  if (parsed.error) return json({ error: parsed.error }, 503);
  const sa = parsed.sa;

  try {
    const token = await mintAccessToken(sa);
    const project = projectId(sa);
    const obj = (event.data && event.data.object) || {};

    if (event.type === 'checkout.session.completed') {
      const md = obj.metadata || {};
      const collection = md.collection || 'listings';
      const docId = md.docId;
      if (!docId) return json({ ok: true, ignored: 'no docId in metadata' });
      const fields = {
        id: docId,
        featured: true,
        featuredPlan: md.plan || 'monthly',
        stripeCustomerId: obj.customer || null,
        stripeSubscriptionId: obj.subscription || null,
      };
      if (md.plan === 'once') fields.featuredUntil = plusDays(30);
      else delete_if_present(fields, 'featuredUntil');
      await patchDocFields(token, project, collection, docId, fields);
      return json({ ok: true, featured: docId });
    }

    if (event.type === 'customer.subscription.deleted'
        || (event.type === 'customer.subscription.updated' && !ACTIVE_SUB_STATUSES.has(obj.status))) {
      const md = obj.metadata || {};
      const collection = md.collection || 'listings';
      let docId = md.docId;
      if (!docId && obj.id) {
        docId = await findDocIdByField(token, project, collection, 'stripeSubscriptionId', obj.id);
      }
      if (!docId) return json({ ok: true, ignored: 'no doc for subscription' });
      await patchDocFields(token, project, collection, docId, { featured: false });
      return json({ ok: true, unfeatured: docId });
    }

    return json({ ok: true, ignored: event.type });
  } catch (e) {
    return json({ error: 'Webhook handler error.', detail: String((e && e.message) || e) }, 500);
  }
}

// We never need to PATCH featuredUntil on the monthly plan; this keeps the
// field object clean when the helper is reused.
function delete_if_present(o, k) { if (k in o) delete o[k]; }

function plusDays(n) {
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

// ── Stripe signature verification (HMAC-SHA256 over `${t}.${payload}`) ────────
async function verifyStripeSignature(payload, header, secret) {
  const parts = Object.fromEntries(
    header.split(',').map((kv) => {
      const i = kv.indexOf('=');
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    }),
  );
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1) return false;
  // Reject timestamps more than 5 minutes from now (replay guard).
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(t));
  if (!Number.isFinite(age) || age > 300) return false;

  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return timingSafeEqual(expected, v1);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
