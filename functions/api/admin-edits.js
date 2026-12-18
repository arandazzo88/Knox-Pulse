/**
 * GET /api/admin-edits — server-side read of the `editRequests` Firestore
 * collection, gated by the existing admin JWT session cookie.
 *
 * Why this exists (Package 9): edit-request docs carry submitter-contact PII.
 * Previously the admin UI read them directly from the browser with the public
 * web API key, which forced `editRequests` read to stay open to the whole world
 * in firestore.rules. This endpoint moves that read server-side so the rule can
 * be locked (`read: if false`); the admin UI now fetches here instead.
 *
 * Auth: same HttpOnly HMAC-signed admin cookie as admin-verify.js. No/invalid
 * cookie → 401.
 *
 * Elevated read: because the collection is locked, we read via the Firestore
 * REST API using a Google service-account access token minted from the
 * FIREBASE_SERVICE_ACCOUNT env secret (service-account JWT grant, RS256,
 * scope https://www.googleapis.com/auth/datastore). If the secret is absent we
 * return 503 with a clear message so the admin UI can say "backend not
 * configured" rather than crash. The service account is NEVER committed — it is
 * set as a Cloudflare Pages environment variable / secret.
 */

import { verifyJwt, getSessionToken, json } from '../_shared/auth.js';

const TOKEN_SCOPE = 'https://www.googleapis.com/auth/datastore';
const DEFAULT_PROJECT = 'knox-pulse';

// Shared guard for GET and POST: admin JWT auth, then service-account parse.
// Returns { sa } on success, or { response } carrying the exact error to return
// (401 no/invalid cookie, 503 missing/bad service account) — mirrored across
// both verbs so the admin UI gets the same clean fallbacks.
async function requireAdminAndServiceAccount(request, env) {
  if (!env.JWT_SECRET) return { response: json({ error: 'Not configured.' }, 503) };

  const token = getSessionToken(request);
  if (!token) return { response: json({ error: 'No session.' }, 401) };

  const payload = await verifyJwt(token, env.JWT_SECRET);
  if (!payload) return { response: json({ error: 'Session expired or invalid.' }, 401) };

  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    return { response: json({ error: 'edit-requests backend not configured', configured: false }, 503) };
  }

  let sa;
  try {
    sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  } catch {
    return { response: json({ error: 'edit-requests backend misconfigured (bad service account JSON).', configured: false }, 503) };
  }
  if (!sa.client_email || !sa.private_key) {
    return { response: json({ error: 'edit-requests backend misconfigured (service account missing fields).', configured: false }, 503) };
  }
  return { sa };
}

export async function onRequestGet(context) {
  const { request, env } = context;

  const guard = await requireAdminAndServiceAccount(request, env);
  if (guard.response) return guard.response;
  const sa = guard.sa;

  // ── Elevated read via Firestore REST ─────────────────────────────────────
  try {
    const accessToken = await mintAccessToken(sa, TOKEN_SCOPE);
    const project = sa.project_id || DEFAULT_PROJECT;
    const url = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/editRequests`;

    const rows = [];
    let pageToken = '';
    // Firestore paginates; follow nextPageToken so large queues come through.
    do {
      const pageUrl = pageToken ? `${url}?pageToken=${encodeURIComponent(pageToken)}` : url;
      const resp = await fetch(pageUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!resp.ok) {
        const detail = await resp.text().catch(() => '');
        return json({ error: 'Firestore read failed.', status: resp.status, detail: detail.slice(0, 500) }, 502);
      }
      const data = await resp.json();
      (data.documents || []).forEach(doc => rows.push(docToRow(doc)));
      pageToken = data.nextPageToken || '';
    } while (pageToken);

    // Newest first (mirrors the old client orderBy('submittedAt','desc')).
    rows.sort((a, b) => (String(b.submittedAt || '') > String(a.submittedAt || '') ? 1 : -1));

    return json({ ok: true, editRequests: rows });
  } catch (e) {
    return json({ error: 'Edit-requests fetch error.', detail: String((e && e.message) || e) }, 502);
  }
}

/**
 * POST /api/admin-edits — mark an editRequests doc approved/declined.
 * Body: { id: <docId>, action: "approve"|"decline" }. Admin-JWT-gated and
 * service-account-required, exactly like the GET (same 401/503 fallbacks).
 * Writes status via a Firestore REST PATCH with updateMask.fieldPaths=status,
 * so only that one field changes.
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  const guard = await requireAdminAndServiceAccount(request, env);
  if (guard.response) return guard.response;
  const sa = guard.sa;

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Bad JSON body.' }, 400);
  }

  const id = String((body && body.id) || '').trim();
  const action = String((body && body.action) || '').trim();
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) {
    return json({ error: 'Missing or invalid id.' }, 400);
  }
  const statusMap = { approve: 'approved', decline: 'declined' };
  const newStatus = statusMap[action];
  if (!newStatus) {
    return json({ error: 'Invalid action (expected approve|decline).' }, 400);
  }

  try {
    const accessToken = await mintAccessToken(sa, TOKEN_SCOPE);
    const project = sa.project_id || DEFAULT_PROJECT;
    const url = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/editRequests/${encodeURIComponent(id)}?updateMask.fieldPaths=status`;

    const resp = await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { status: { stringValue: newStatus } } }),
    });
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      return json({ error: 'Firestore update failed.', status: resp.status, detail: detail.slice(0, 500) }, 502);
    }
    return json({ ok: true, id, status: newStatus });
  } catch (e) {
    return json({ error: 'Edit-request update error.', detail: String((e && e.message) || e) }, 502);
  }
}

// ── Google service-account OAuth2 (JWT-bearer grant) ─────────────────────────

async function mintAccessToken(sa, scope) {
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: sa.client_email,
    scope,
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${b64urlJson(header)}.${b64urlJson(claim)}`;
  const key = await importPrivateKey(sa.private_key);
  const sigBuf = await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, key, enc(unsigned));
  const assertion = `${unsigned}.${b64urlBytes(new Uint8Array(sigBuf))}`;

  const resp = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error(`token endpoint ${resp.status}: ${detail.slice(0, 300)}`);
  }
  const tok = await resp.json();
  if (!tok.access_token) throw new Error('no access_token in token response');
  return tok.access_token;
}

async function importPrivateKey(pem) {
  const b64 = String(pem)
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  return crypto.subtle.importKey(
    'pkcs8',
    der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

// ── Firestore REST document → plain row ──────────────────────────────────────

function docToRow(doc) {
  const name = doc.name || '';
  const row = { docId: name.split('/').pop() || '' };
  const fields = doc.fields || {};
  for (const k in fields) row[k] = fromFsValue(fields[k]);
  return row;
}

function fromFsValue(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('mapValue' in v) {
    const o = {};
    const f = (v.mapValue && v.mapValue.fields) || {};
    for (const k in f) o[k] = fromFsValue(f[k]);
    return o;
  }
  if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(fromFsValue);
  return null;
}

// ── Encoding helpers ─────────────────────────────────────────────────────────

function enc(str) { return new TextEncoder().encode(str); }

function b64urlBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function b64urlJson(obj) {
  return b64urlBytes(enc(JSON.stringify(obj)));
}
