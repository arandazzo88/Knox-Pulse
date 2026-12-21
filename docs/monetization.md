# Knox Pulse — Monetization (Stripe "Featured listing")

Self-serve paid featuring: a business pays on the site and their listing becomes
Featured (pinned, gold "✦ Sponsored" badge). Monthly subscription or one-time
30 days. When a subscription ends, the listing is un-featured automatically.

## Pieces
- `functions/api/feature-checkout.js` — creates a Stripe Checkout Session
  (the only Stripe API call in the codebase). GET reports which plans are live.
- `functions/api/stripe-webhook.js` — verifies the Stripe signature and writes
  the `featured` flag to Firestore (`listings/{id}`). Uses the Snapshot payload.
- Client (`assets/app.js`) — "✦ Promote this listing" buttons + admin Sponsor toggle.

## Pricing
$25/month recurring, or $35 one-time (30 days). Low to start; easy to change.

## Required Cloudflare Pages env vars (Production)
`STRIPE_SECRET_KEY`, `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_ONCE`, `STRIPE_WEBHOOK_SECRET`.

Env-var changes take effect only on a **new deploy** (Cloudflare binds them at
deploy time) — after editing a variable, redeploy (push to main, or Retry the
latest Production deployment).

## Webhook
Live webhook endpoint: `https://www.theknoxpulse.com/api/stripe-webhook`,
subscribed to `checkout.session.completed`, `customer.subscription.deleted`,
`customer.subscription.updated`, Snapshot payload. `STRIPE_WEBHOOK_SECRET` must
be that endpoint's signing secret (per mode — test vs live have different ones).

## Note on error responses
Cloudflare's edge replaces any 5xx a Pages Function returns with its own error
page, hiding the JSON body. So `feature-checkout` returns soft/business errors
as HTTP 400 (which the edge passes through) with the message in `error`.
