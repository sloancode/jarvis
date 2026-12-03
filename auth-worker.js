// JARVIS sign-in server (Cloudflare Worker, free tier).
// Keeps Sloan permanently signed in to Google by trading a one-time code for a refresh token,
// then minting fresh hour-long access tokens on request.
//
// Stateless: it stores nothing. The refresh token is encrypted (AES-GCM) with a key derived
// from the client secret and handed back to the browser as an opaque "session" string.
//
// Required Worker settings:
//   GOOGLE_CLIENT_SECRET  (Secret)  — from Google Cloud → Clients → Jarvis → Add secret
// Optional:
//   GOOGLE_CLIENT_ID      (Text)    — defaults to the Jarvis web client below
//   ALLOWED_ORIGIN        (Text)    — defaults to https://sloancode.github.io

const DEFAULT_CLIENT_ID = '471211241504-vv1mb8s5v0kadllp1lgc160je94a6rro.apps.googleusercontent.com';
const DEFAULT_ORIGIN = 'https://sloancode.github.io';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export default {
  async fetch(request, env) {
    const allowed = env.ALLOWED_ORIGIN || DEFAULT_ORIGIN;
    const clientId = env.GOOGLE_CLIENT_ID || DEFAULT_CLIENT_ID;
    const cors = {
      'Access-Control-Allow-Origin': allowed,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const reply = (body, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
    const { pathname } = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      return reply({ service: 'jarvis-auth', ready: !!env.GOOGLE_CLIENT_SECRET });
    }
    if (request.headers.get('Origin') !== allowed) return reply({ error: 'forbidden_origin' }, 403);
    if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);
    if (!env.GOOGLE_CLIENT_SECRET) return reply({ error: 'server_not_configured' }, 500);

    let body;
    try { body = await request.json(); } catch { return reply({ error: 'bad_json' }, 400); }
    const key = await sessionKey(env.GOOGLE_CLIENT_SECRET);
    const google = params => callGoogle(params, clientId, env.GOOGLE_CLIENT_SECRET);

    if (pathname === '/exchange') {
      if (typeof body.code !== 'string' || !body.code) return reply({ error: 'missing_code' }, 400);
      const t = await google({ grant_type: 'authorization_code', code: body.code, redirect_uri: 'postmessage' });
      if (!t.ok) return reply({ error: t.data.error || 'exchange_failed', detail: t.data.error_description || '' }, 400);
      if (!t.data.refresh_token) return reply({ error: 'no_refresh_token' }, 400);
      return reply({
        access_token: t.data.access_token, expires_in: t.data.expires_in, scope: t.data.scope,
        session: await seal(key, t.data.refresh_token),
      });
    }

    if (pathname === '/refresh') {
      let refreshToken;
      try { refreshToken = await unseal(key, body.session); } catch { return reply({ error: 'reauth' }, 401); }
      const t = await google({ grant_type: 'refresh_token', refresh_token: refreshToken });
      if (!t.ok) {
        const reauth = t.data.error === 'invalid_grant';
        return reply({ error: reauth ? 'reauth' : (t.data.error || 'refresh_failed') }, reauth ? 401 : 502);
      }
      return reply({ access_token: t.data.access_token, expires_in: t.data.expires_in });
    }

    if (pathname === '/revoke') {
      try {
        const refreshToken = await unseal(key, body.session);
        await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: refreshToken }),
        });
      } catch { /* already invalid */ }
      return reply({ ok: true });
    }

    return reply({ error: 'not_found' }, 404);
  },
};

async function callGoogle(params, clientId, clientSecret) {
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: clientId, client_secret: clientSecret }),
  });
  let data = {};
  try { data = await r.json(); } catch { /* non-JSON error */ }
  return { ok: r.ok, data };
}

// ---- Session sealing (AES-GCM, key = SHA-256 of the client secret + a label) ----
const enc = new TextEncoder(), dec = new TextDecoder();

async function sessionKey(secret) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode('jarvis-session-v1:' + secret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function seal(key, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return b64url(out);
}
async function unseal(key, token) {
  if (typeof token !== 'string' || token.length < 24) throw new Error('bad session');
  const bytes = unb64url(token);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return dec.decode(pt);
}
function b64url(bytes) {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
