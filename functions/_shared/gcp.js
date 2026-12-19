/**
 * Shared Google service-account → Firestore REST helpers, used by the Stripe
 * payment functions to write the `featured` flag on listings server-side.
 *
 * The same JWT-bearer OAuth2 pattern is proven in functions/api/admin-edits.js.
 * It is duplicated here (not refactored out of admin-edits.js) so the PII-handling
 * edit-requests endpoint is left untouched. Writes via the service account bypass
 * Firestore security rules, which is how we update the locked `communityEvents`
 * and `listings` collections from the webhook.
 *
 * Requires the FIREBASE_SERVICE_ACCOUNT env secret (full key JSON).
 */

const TOKEN_SCOPE = 'https://www.googleapis.com/auth/datastore';
const DEFAULT_PROJECT = 'knox-pulse';

// Parse the service account from env; returns { sa } or { error }.
export function parseServiceAccount(env) {
  if (!env || !env.FIREBASE_SERVICE_ACCOUNT) {
    return { error: 'FIREBASE_SERVICE_ACCOUNT not configured' };
  }
  let sa;
  try {
    sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  } catch {
    return { error: 'FIREBASE_SERVICE_ACCOUNT is not valid JSON' };
  }
  if (!sa.client_email || !sa.private_key) {
    return { error: 'service account missing client_email/private_key' };
  }
  return { sa };
}

export function projectId(sa) {
  return (sa && sa.project_id) || DEFAULT_PROJECT;
}

// Mint a short-lived Firestore access token from the service account.
export async function mintAccessToken(sa, scope = TOKEN_SCOPE) {
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = { iss: sa.client_email, scope, aud: tokenUri, iat: now, exp: now + 3600 };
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

/**
 * PATCH specific fields on a Firestore document (merge semantics via
 * updateMask). `fields` is a plain object; values are converted to Firestore
 * typed values. Only the named fields change; everything else on the doc stays.
 */
export async function patchDocFields(accessToken, project, collection, docId, fields) {
  const maskParams = Object.keys(fields)
    .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
    .join('&');
  const url = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}?${maskParams}`;
  const fsFields = {};
  for (const k in fields) fsFields[k] = toFsValue(fields[k]);
  const resp = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: fsFields }),
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error(`Firestore PATCH ${resp.status}: ${detail.slice(0, 300)}`);
  }
  return true;
}

/**
 * Find the first document id in `collection` where `field` == `value` (string).
 * Used on subscription-cancel to locate the doc carrying that subscription id.
 * Returns the doc id, or null.
 */
export async function findDocIdByField(accessToken, project, collection, field, value) {
  const url = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents:runQuery`;
  const body = {
    structuredQuery: {
      from: [{ collectionId: collection }],
      where: {
        fieldFilter: {
          field: { fieldPath: field },
          op: 'EQUAL',
          value: { stringValue: String(value) },
        },
      },
      limit: 1,
    },
  };
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error(`Firestore runQuery ${resp.status}: ${detail.slice(0, 300)}`);
  }
  const rows = await resp.json();
  for (const r of rows || []) {
    if (r && r.document && r.document.name) return r.document.name.split('/').pop();
  }
  return null;
}

// ── Firestore typed-value conversion ─────────────────────────────────────────
export function toFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v) };
}

// ── Crypto / encoding helpers ────────────────────────────────────────────────
async function importPrivateKey(pem) {
  const b64 = String(pem)
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der.buffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}
function enc(str) { return new TextEncoder().encode(str); }
function b64urlBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlJson(obj) { return b64urlBytes(enc(JSON.stringify(obj))); }
