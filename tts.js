// Premium voice: ElevenLabs through the sign-in server (the ElevenLabs key lives only on the server).
// Falls back to the browser voice whenever it's unavailable — including when free credits run out.
import { store } from './store.js';

export const ELEVEN_VOICES = [
  { id: 'onwK4e9ZLuTAKqWW03F9', name: 'Daniel — crisp, formal British (default)' },
  { id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George — warm British storyteller' },
];
export const DEFAULT_ELEVEN_VOICE = ELEVEN_VOICES[0].id;

const server = () => (store.get('authserver') || '').trim().replace(/\/+$/, '');
let pausedUntil = 0, lastWarm = 0;

/** Opens the connection to the voice server ahead of time (first voice clip ~240 ms warm vs ~470 ms cold). */
export function warmVoice() {
  if (!server() || Date.now() - lastWarm < 45_000) return;
  lastWarm = Date.now();
  fetch(server() + '/health', { cache: 'no-store' }).catch(() => {});
}

export const premiumVoice = {
  /** Called once when monthly credits run out, so the app can mention it. */
  onQuota: null,
  get enabled() { return store.get('voiceengine', 'eleven') === 'eleven'; },
  get ready() { return this.enabled && !!server() && !!store.get('gsession') && Date.now() > pausedUntil; },
  get voiceId() { return store.get('elvoice') || DEFAULT_ELEVEN_VOICE; },

  /** Returns an audio Blob, or null to use the browser voice for this piece. */
  async speak(text, signal) {
    if (!this.ready) return null;
    let r;
    try {
      r = await fetch(server() + '/tts', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: store.get('gsession'), text, voice: this.voiceId }),
      });
    } catch (e) {
      if (e?.name !== 'AbortError') pausedUntil = Date.now() + 60_000;   // offline: retry in a minute
      return null;
    }
    lastWarm = Date.now();
    if (r.ok) return r.blob();
    let j = {}; try { j = await r.json(); } catch { /* ignore */ }
    if (j.error === 'quota') {
      const first = pausedUntil < Date.now();
      pausedUntil = Date.now() + 6 * 3600_000;    // check again in a few hours (credits reset monthly)
      if (first) this.onQuota?.();
    } else if (j.error === 'voice_not_configured') {
      pausedUntil = Date.now() + 10 * 60_000;
    } else {
      pausedUntil = Date.now() + 60_000;
    }
    return null;
  },
};
