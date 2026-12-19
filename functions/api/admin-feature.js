/**
 * POST /api/admin-feature — admin toggles a listing's Sponsored/featured status.
 * Body: { id: "<listing id>", featured: true|false }
 *
 * Writes a featured-overlay doc to the `listings` collection, keyed by the
 * listing id (server-side via the service account, because client writes to
 * `listings` are denied by firestore.rules). The public site reads this overlay
 * on load, so featuring works for ANY listing — catalog, community, or custom.
 *
 * Auth: the same admin JWT session cookie as /api/admin-edits.
 */

import { verifyJwt, getSessionToken, json } from '../_shared/auth.js';
import { parseServiceAccount, projectId, mintAccessToken, patchDocFields } from '../_shared/gcp.js';

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.JWT_SECRET) return json({ error: 'Not configured.' }, 503);
  const token = getSessionToken(request);
  if (!token) return json({ error: 'No session.' }, 401);
  const payload = await verifyJwt(token, env.JWT_SECRET);
  if (!payload) return json({ error: 'Session expired or invalid.' }, 401);

  const parsed = parseServiceAccount(env);
  if (parsed.error) return json({ error: parsed.error, configured: false }, 503);
  const sa = parsed.sa;

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad JSON body.' }, 400); }

  const id = String((body && body.id) || '').trim();
  if (!id || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) {
    return json({ error: 'Missing or invalid id.' }, 400);
  }
  const featured = !!(body && body.featured);

  try {
    const accessToken = await mintAccessToken(sa);
    const project = projectId(sa);
    const fields = { id, featured };
    // Admin-set featuring has no expiry; clear any leftover one when turning on.
    if (featured) fields.featuredUntil = null;
    await patchDocFields(accessToken, project, 'listings', id, fields);
    return json({ ok: true, id, featured });
  } catch (e) {
    return json({ error: 'Featured update failed.', detail: String((e && e.message) || e) }, 502);
  }
}
