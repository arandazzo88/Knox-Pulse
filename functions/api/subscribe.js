/**
 * POST /api/subscribe — adds an email to the Knox Pulse Weekly list in Kit.
 *
 * The browser posts here (same origin, so the site's CSP stays unchanged) and
 * this function forwards the address to Kit's public form endpoint. No secret
 * is needed: it's the same endpoint Kit's own embed form posts to.
 *
 * Body (JSON): { "email": "...", "source": "homepage" | "event" | ..., "website": "" }
 * "website" is a honeypot — real visitors never fill it.
 */
const KIT_FORM_ID = '10347192';
const KIT_URL = `https://app.kit.com/forms/${KIT_FORM_ID}/subscriptions`;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export async function onRequestPost({ request }) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ ok: false, error: 'bad_request' }, 400);
  }

  // Bots fill every field; pretend it worked and drop it.
  if (data && data.website) return json({ ok: true });

  const email = String((data && data.email) || '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return json({ ok: false, error: 'invalid_email' }, 400);
  }

  try {
    const resp = await fetch(KIT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({ email_address: email }).toString(),
    });
    if (resp.ok) return json({ ok: true });
    console.log('Kit subscribe failed', resp.status, (await resp.text()).slice(0, 300));
    return json({ ok: false, error: 'upstream' }, 502);
  } catch (err) {
    console.log('Kit subscribe error', String(err));
    return json({ ok: false, error: 'upstream' }, 502);
  }
}

export async function onRequest({ request }) {
  if (request.method === 'POST') return onRequestPost({ request });
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}
