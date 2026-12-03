// Local settings and memory. Everything lives in this browser's localStorage only.
// Keys keep the "jv-" prefix used by JARVIS 1.0 so existing settings carry over.
const PREFIX = 'jv-';

export const store = {
  get(key, fallback = '') {
    try { const v = localStorage.getItem(PREFIX + key); return v === null ? fallback : v; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(PREFIX + key, String(value)); } catch { /* storage unavailable */ }
  },
  getJSON(key, fallback) {
    try { const v = JSON.parse(this.get(key, 'null')); return v ?? fallback; } catch { return fallback; }
  },
  setJSON(key, value) { this.set(key, JSON.stringify(value)); },
};

export const settings = {
  get key() { return store.get('gkey'); },
  get model() { return store.get('model'); },
  get clientId() { return store.get('client'); },
  get voice() { return store.get('voice'); },
  get rate() { return parseFloat(store.get('rate', '1.03')) || 1.03; },
  get quiet() { return store.get('quiet', 'auto'); },
  get muted() { return store.get('muted') === '1'; },
  get handsFree() { return store.get('handsfree') !== '0'; },
  get wakeWord() { return store.get('wake') === '1'; },
};

const MAX_FACTS = 60;
export const memory = {
  list() { return store.getJSON('memory', []); },
  add(fact) {
    const f = String(fact || '').trim().slice(0, 300);
    if (!f) return false;
    const all = this.list().filter(x => x.toLowerCase() !== f.toLowerCase());
    all.push(f);
    store.setJSON('memory', all.slice(-MAX_FACTS));
    return true;
  },
  remove(match) {
    const m = String(match || '').toLowerCase().trim();
    if (!m) return 0;
    const all = this.list();
    const keep = all.filter(x => !x.toLowerCase().includes(m));
    store.setJSON('memory', keep);
    return all.length - keep.length;
  },
  removeAt(i) { const all = this.list(); all.splice(i, 1); store.setJSON('memory', all); },
};
