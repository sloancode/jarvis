// Voice in (Web Speech recognition), voice out (speechSynthesis), wake word, mic level.
// All free and built into Chrome.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const speechSupported = !!SR;

/** One listening turn. Ends by itself when you stop talking. */
export class Ears {
  constructor({ onStart, onInterim, onEnd, onError } = {}) {
    Object.assign(this, { onStart, onInterim, onEnd, onError });
    this.rec = null; this.active = false;
  }
  start({ quiet = 'auto' } = {}) {
    if (!SR || this.active) return false;
    let finalText = '', interim = '', timer = null;
    const rec = new SR();
    rec.lang = 'en-US'; rec.interimResults = true; rec.continuous = quiet !== 'auto';
    const arm = () => { if (quiet === 'auto') return; clearTimeout(timer); timer = setTimeout(() => rec.stop(), +quiet); };
    rec.onstart = () => { this.active = true; this.onStart?.(); };
    rec.onresult = e => {
      interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript + ' '; else interim += r[0].transcript;
      }
      this.onInterim?.((finalText + interim).trim()); arm();
    };
    rec.onerror = e => { if (e.error !== 'no-speech' && e.error !== 'aborted') this.onError?.(e.error); };
    rec.onend = () => {
      clearTimeout(timer);
      const wasAborted = this.aborted; this.active = false; this.rec = null; this.aborted = false;
      this.onEnd?.(wasAborted ? '' : (finalText + interim).trim());
    };
    this.rec = rec; this.aborted = false;
    try { rec.start(); return true; } catch { this.rec = null; return false; }
  }
  stop() { this.rec?.stop(); }
  abort() { if (this.rec) { this.aborted = true; this.rec.abort(); } }
}

/** Always-on listener for "Hey JARVIS". Suspends while a turn is in progress. */
export class WakeWord {
  constructor({ onWake, onBlocked } = {}) {
    Object.assign(this, { onWake, onBlocked });
    this.enabled = false; this.suspended = true; this.rec = null; this.restartTimer = null;
  }
  setEnabled(on) { this.enabled = on; on ? this._run() : this._kill(); }
  suspend() { this.suspended = true; this._kill(); }
  resume() { this.suspended = false; this._run(); }
  _run() {
    if (!SR || !this.enabled || this.suspended || this.rec) return;
    const rec = new SR();
    rec.lang = 'en-US'; rec.continuous = true; rec.interimResults = true;
    rec.onresult = e => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        const m = t.match(/\b(?:hey|hi|okay|ok)?\s*jarvis\b[,.!?]?\s*(.*)$/i);
        if (!m) continue;
        // Wait for the final result if a command follows, so we capture all of it.
        if (m[1] && !e.results[i].isFinal) continue;
        this.suspended = true; this._kill();
        this.onWake?.(m[1].trim());
        return;
      }
    };
    rec.onerror = e => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.enabled = false; this.onBlocked?.(); } };
    rec.onend = () => {
      this.rec = null;
      clearTimeout(this.restartTimer);
      if (this.enabled && !this.suspended) this.restartTimer = setTimeout(() => this._run(), 400);
    };
    this.rec = rec;
    try { rec.start(); } catch { this.rec = null; }
  }
  _kill() { clearTimeout(this.restartTimer); const r = this.rec; this.rec = null; if (r) { r.onend = null; try { r.abort(); } catch {} } }
}

/** Speaks text sentence by sentence; supports streaming (push as text arrives). */
export class Mouth {
  constructor({ onStart, onDone, onBoundary } = {}) {
    Object.assign(this, { onStart, onDone, onBoundary });
    this.supported = 'speechSynthesis' in window;
    this.voices = []; this.voiceName = ''; this.rate = 1.03; this.muted = false;
    this.active = false; this.closed = false; this.pending = 0; this.started = false; this.gen = 0;
    if (this.supported) {
      const load = () => { this.voices = speechSynthesis.getVoices().filter(v => v.lang.startsWith('en')); this.onVoices?.(this.voices); };
      load(); speechSynthesis.addEventListener('voiceschanged', load);
    }
  }
  pick() {
    const v = this.voices;
    return v.find(x => x.name === this.voiceName) || v.find(x => x.name === 'Google UK English Male') ||
      v.find(x => x.lang === 'en-GB' && /male|daniel|george|arthur|gbd|gbb/i.test(x.name)) ||
      v.find(x => x.lang === 'en-GB') || v[0] || null;
  }
  begin() { this.cancel(); this.active = true; this.closed = false; this.pending = 0; this.started = false; this.gen++; }
  push(text) {
    if (!this.active) return;
    const clean = String(text).replace(/[*#`_>|~]/g, '').replace(/https?:\/\/\S+/g, 'the link').replace(/\s+/g, ' ').trim();
    if (!clean || this.muted || !this.supported) return;
    const voice = this.pick(), gen = this.gen;
    for (const s of clean.match(/[^.!?;:]+[.!?;:]*|.+$/g) || [clean]) {
      const u = new SpeechSynthesisUtterance(s.trim());
      if (!u.text) continue;
      if (voice) u.voice = voice;
      u.rate = this.rate; u.pitch = 0.95;
      u.onstart = () => { if (gen === this.gen && !this.started) { this.started = true; this.onStart?.(); } };
      u.onboundary = () => { if (gen === this.gen) this.onBoundary?.(); };
      u.onend = u.onerror = () => { if (gen !== this.gen) return; this.pending--; this._check(); };
      this.pending++;
      speechSynthesis.speak(u);
    }
  }
  end() { this.closed = true; this._check(); }
  say(text) { this.begin(); this.push(text); this.end(); }
  cancel() { this.gen++; this.active = false; if (this.supported) speechSynthesis.cancel(); }
  _check() { if (this.active && this.closed && this.pending <= 0) { this.active = false; this.onDone?.(); } }
}

/** Microphone loudness for the visualizer, only while listening. */
export class MicLevel {
  constructor() { this.stream = null; this.ctx = null; this.an = null; this.buf = null; }
  async start() {
    if (this.stream || !navigator.mediaDevices?.getUserMedia) return;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      this.ctx = new AudioContext();
      this.an = this.ctx.createAnalyser(); this.an.fftSize = 512;
      this.ctx.createMediaStreamSource(this.stream).connect(this.an);
      this.buf = new Uint8Array(this.an.fftSize);
    } catch { this.stop(); }
  }
  level() {
    if (!this.an) return 0;
    this.an.getByteTimeDomainData(this.buf);
    let sum = 0; for (const v of this.buf) { const d = (v - 128) / 128; sum += d * d; }
    return Math.min(1, Math.sqrt(sum / this.buf.length) * 4);
  }
  stop() {
    this.stream?.getTracks().forEach(t => t.stop());
    this.ctx?.close().catch(() => {});
    this.stream = this.ctx = this.an = this.buf = null;
  }
}
