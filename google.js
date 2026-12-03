// Google sign-in and API helpers for Gmail, Calendar, Drive.
//
// Two modes:
//  • Always-on (preferred): with a sign-in server (Cloudflare Worker) set in Settings, Sloan signs in
//    once. The server keeps an encrypted refresh token in this browser ("session") and mints a new
//    hour-long access token whenever needed — no popups, works hands-free and with the wake word.
//  • Basic: without a server, Google only gives hour-long tokens, refreshed on clicks.
import { settings, store } from './store.js';

const SCOPES = ['gmail.readonly', 'gmail.compose', 'calendar.events', 'drive.readonly']
  .map(s => 'https://www.googleapis.com/auth/' + s).join(' ');
let token = null, expiresAt = 0, timer = null, refreshing = null;
const listeners = new Set();
const emit = () => listeners.forEach(fn => fn(gauth.connected));
const server = () => (store.get('authserver') || '').trim().replace(/\/+$/, '');

function setToken(accessToken, expiresIn) {
  token = accessToken;
  expiresAt = Date.now() + (+expiresIn || 3600) * 1000;
  store.set('gconnected', '1');
  clearTimeout(timer);
  // Always-on: renew 5 minutes early, silently. Basic: just mark it expired.
  timer = gauth.persistent
    ? setTimeout(() => gauth.silentRefresh(), Math.max(10_000, expiresAt - Date.now() - 5 * 60_000))
    : setTimeout(() => { token = null; emit(); }, Math.max(0, expiresAt - Date.now() - 30_000));
  emit();
}

async function post(path, body) {
  const r = await fetch(server() + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let j = {}; try { j = await r.json(); } catch { /* ignore */ }
  return { ok: r.ok, status: r.status, j };
}

export const gauth = {
  get connected() { return !!token && Date.now() < expiresAt - 30_000; },
  get minutesLeft() { return Math.max(0, Math.round((expiresAt - Date.now()) / 60000)); },
  get rememberedConsent() { return store.get('gconnected') === '1'; },
  /** True when a sign-in server and a saved session exist, so JARVIS can renew access on its own. */
  get persistent() { return !!server() && !!store.get('gsession'); },
  get hasServer() { return !!server(); },
  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

  /** Must be called from a click (opens Google's popup). */
  connect() {
    if (this._pending) return this._pending;
    this._pending = (server() ? connectOnce() : connectBasic()).finally(() => { this._pending = null; });
    return this._pending;
  },

  /** Always-on mode: gets a fresh access token from the server. No popup, no click needed. */
  silentRefresh() {
    if (!this.persistent) return Promise.resolve(false);
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const { ok, status, j } = await post('/refresh', { session: store.get('gsession') });
        if (ok && j.access_token) { setToken(j.access_token, j.expires_in); return true; }
        if (status === 401) { store.set('gsession', ''); token = null; emit(); }   // Google revoked it: sign in again once
        return false;
      } catch { return false; }  // offline; try again later
      finally { refreshing = null; }
    })();
    return refreshing;
  },

  /** Call on clicks/keys and at startup. Keeps access alive in either mode. */
  refreshIfNeeded() {
    if (this.connected && this.minutesLeft > 10) return;
    if (this.persistent) { this.silentRefresh(); return; }
    if (!settings.clientId || !this.rememberedConsent || this.hasServer) return;
    this.connect().catch(() => {});
  },

  async disconnect() {
    const session = store.get('gsession');
    if (session && server()) await post('/revoke', { session }).catch(() => {});
    store.set('gsession', ''); store.set('gconnected', '0');
    token = null; clearTimeout(timer); emit();
  },

  async fetch(url, opts = {}, retried = false) {
    if (!this.connected && this.persistent) await this.silentRefresh();
    if (!this.connected) throw new Error('Google is not connected. Ask Sloan to click Connect Google.');
    const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token } });
    if (r.status === 401) {
      token = null; emit();
      if (!retried && this.persistent && await this.silentRefresh()) return this.fetch(url, opts, true);
      throw new Error('Google sign-in expired. Ask Sloan to click Connect Google.');
    }
    if (!r.ok) throw new Error(`Google API error ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  },
  async json(url, opts) { return (await this.fetch(url, opts)).json(); },
};

function oauthOrThrow() {
  if (!settings.clientId) throw new Error('Add your Google Client ID in Settings first.');
  const oauth = window.google?.accounts?.oauth2;
  if (!oauth) throw new Error('Google sign-in is still loading. Try again in a moment.');
  return oauth;
}
function rememberEmail() {
  if (!store.get('gemail')) gauth.json(GMAIL + 'profile').then(p => p.emailAddress && store.set('gemail', p.emailAddress)).catch(() => {});
}

/** One-time sign-in that gives the server a refresh token (always-on mode). */
function connectOnce() {
  return new Promise((resolve, reject) => {
    let oauth; try { oauth = oauthOrThrow(); } catch (e) { return reject(e); }
    const hint = store.get('gemail');
    oauth.initCodeClient({
      client_id: settings.clientId, scope: SCOPES, ux_mode: 'popup', ...(hint ? { login_hint: hint } : {}),
      callback: async r => {
        if (r.error) return reject(new Error('Google sign-in failed: ' + r.error));
        try {
          const { ok, j } = await post('/exchange', { code: r.code });
          if (!ok) {
            if (j.error === 'no_refresh_token') throw new Error('Google did not grant permanent access. Remove JARVIS at myaccount.google.com/permissions, then click Connect Google again.');
            if (j.error === 'server_not_configured') throw new Error('The sign-in server is missing its Google client secret.');
            throw new Error('Sign-in server error: ' + (j.detail || j.error || 'unknown'));
          }
          store.set('gsession', j.session);
          setToken(j.access_token, j.expires_in);
          rememberEmail();
          resolve();
        } catch (e) { reject(e instanceof TypeError ? new Error("Couldn't reach the sign-in server. Check its address in Settings.") : e); }
      },
      error_callback: () => reject(new Error('Google sign-in was closed or blocked.')),
    }).requestCode();
  });
}

/** Hour-long token straight from Google (basic mode). */
function connectBasic() {
  return new Promise((resolve, reject) => {
    let oauth; try { oauth = oauthOrThrow(); } catch (e) { return reject(e); }
    const hint = store.get('gemail');
    oauth.initTokenClient({
      client_id: settings.clientId, scope: SCOPES, ...(hint ? { login_hint: hint } : {}),
      callback: r => {
        if (r.error) return reject(new Error('Google sign-in failed: ' + r.error));
        setToken(r.access_token, r.expires_in); rememberEmail(); resolve();
      },
      error_callback: () => reject(new Error('Google sign-in was closed or blocked.')),
    }).requestAccessToken(gauth.rememberedConsent ? { prompt: '' } : {});
  });
}

// Coming back to the tab after a while (e.g. laptop asleep): renew right away.
document.addEventListener('visibilitychange', () => { if (!document.hidden) gauth.refreshIfNeeded(); });

export const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/';
export const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
export const DRIVE = 'https://www.googleapis.com/drive/v3/files';

export function b64urlDecode(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}
export function b64urlEncode(s) {
  let bin = ''; for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function messageText(part) {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return b64urlDecode(part.body.data);
  for (const p of part.parts || []) { const t = messageText(p); if (t) return t; }
  if (part.mimeType === 'text/html' && part.body?.data) {
    return b64urlDecode(part.body.data).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
  }
  return '';
}
export const header = (msg, name) => msg.payload?.headers?.find(h => h.name.toLowerCase() === name)?.value || '';
