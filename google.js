// Google sign-in (token kept in memory only) and API helpers for Gmail, Calendar, Drive.
import { settings, store } from './store.js';

const SCOPES = ['gmail.readonly', 'gmail.compose', 'calendar.events', 'drive.readonly']
  .map(s => 'https://www.googleapis.com/auth/' + s).join(' ');
let token = null, expiresAt = 0, expiryTimer = null;
const listeners = new Set();
const emit = () => listeners.forEach(fn => fn(gauth.connected));

export const gauth = {
  get connected() { return !!token && Date.now() < expiresAt - 30_000; },
  get minutesLeft() { return Math.max(0, Math.round((expiresAt - Date.now()) / 60000)); },
  get rememberedConsent() { return store.get('gconnected') === '1'; },
  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

  /** Must be called from a click (opens Google's popup; after the first time it closes by itself). */
  connect() {
    if (this._pending) return this._pending;
    this._pending = new Promise((resolve, reject) => {
      if (!settings.clientId) return reject(new Error('Add your Google Client ID in Settings first.'));
      const oauth = window.google?.accounts?.oauth2;
      if (!oauth) return reject(new Error('Google sign-in is still loading. Try again in a moment.'));
      const hint = store.get('gemail');
      const client = oauth.initTokenClient({
        client_id: settings.clientId, scope: SCOPES, ...(hint ? { login_hint: hint } : {}),
        callback: r => {
          if (r.error) return reject(new Error('Google sign-in failed: ' + r.error));
          token = r.access_token;
          expiresAt = Date.now() + (+r.expires_in || 3600) * 1000;
          store.set('gconnected', '1');
          clearTimeout(expiryTimer);
          expiryTimer = setTimeout(() => { token = null; emit(); }, expiresAt - Date.now() - 30_000);
          emit(); resolve();
          // Remember which account, so future refreshes skip the account chooser.
          if (!hint) this.json(GMAIL + 'profile').then(p => p.emailAddress && store.set('gemail', p.emailAddress)).catch(() => {});
        },
        error_callback: () => reject(new Error('Google sign-in was closed or blocked.')),
      });
      client.requestAccessToken(this.rememberedConsent ? { prompt: '' } : {});
    }).finally(() => { this._pending = null; });
    return this._pending;
  },

  /**
   * Keeps you signed in: call from any click or key press. If the hour-long token is
   * missing or close to expiring, it quietly refreshes (a popup flashes and closes).
   */
  refreshIfNeeded() {
    if (!settings.clientId || !this.rememberedConsent) return;
    if (this.connected && this.minutesLeft > 10) return;
    this.connect().catch(() => {});
  },

  async fetch(url, opts = {}) {
    if (!this.connected) throw new Error('Google is not connected. Ask Sloan to click Connect Google.');
    const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token } });
    if (r.status === 401) { token = null; emit(); throw new Error('Google sign-in expired. Ask Sloan to click Connect Google.'); }
    if (!r.ok) throw new Error(`Google API error ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  },
  async json(url, opts) { return (await this.fetch(url, opts)).json(); },
};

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
