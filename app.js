// JARVIS 2.0 — wires voice, brain, tools and the neural cloud together.
import { store, settings, memory } from './store.js';
import { Ears, Mouth, WakeWord, MicLevel, speechSupported } from './voice.js';
import { runAgent, listModels, FALLBACK, DEFAULT_MODEL, GeminiError, warmUp } from './gemini.js';
import { gauth } from './google.js';
import { DECLARATIONS, TOOL_LABELS, createHandlers, executeProposal, TZ } from './tools.js';
import { createViz } from './viz.js';
import { premiumVoice, ELEVEN_VOICES, DEFAULT_ELEVEN_VOICE, warmVoice } from './tts.js';

/** Pre-opens the brain and voice connections so the first reply isn't slow. */
function warm() { warmUp(); if (premiumVoice.ready) warmVoice(); }

const $ = s => document.querySelector(s);

// 2.1 migration: earlier versions auto-saved whichever slow model answered last. Start fresh on the fast one.
if (store.get('ver') !== '2.1') { store.set('model', DEFAULT_MODEL); store.set('ver', '2.1'); }
const el = {
  status: $('#status'), you: $('#you'), reply: $('#reply'), q: $('#q'), log: $('#log'), chips: $('#chips'),
  confirm: $('#confirm'), drawer: $('#drawer'), settings: $('#settings'), boot: $('#boot'), core: $('#core'),
  gBtn: $('#gBtn'), gText: $('#gText'),
};

/* ---------- Visual core ---------- */
const viz = createViz($('#viz'));
viz.onGeometry(({ cx, cy, r }) => {
  Object.assign(el.core.style, { left: cx + 'px', top: cy + 'px', width: 2 * r + 'px', height: 2 * r + 'px' });
});

const LABELS = { offline: 'Offline', idle: 'Standing by', listening: 'Listening', thinking: 'Thinking',
  speaking: 'Speaking', confirm: 'Awaiting your confirmation', error: 'Problem' };
let phase = 'offline';
function setPhase(p, label) {
  const text = label || LABELS[p];
  if (el.status.textContent !== text) {
    el.status.textContent = text;
    el.status.classList.remove('flip'); void el.status.offsetWidth; el.status.classList.add('flip');
  }
  phase = p;
  document.body.dataset.phase = p;
  viz.setState(p);
  syncWake();
}
const restingPhase = () => (pending ? 'confirm' : 'idle');

/* ---------- Conversation state ---------- */
const history = [];
let busy = false, pending = null, abort = null, current = null, booted = false, userStopped = false;

const caption = {
  you(t) { el.you.textContent = t; },
  start() { el.reply.textContent = ''; el.reply.classList.remove('fresh', 'over'); void el.reply.offsetWidth; el.reply.classList.add('fresh'); },
  // Each streamed piece fades in on its own, and the caption glides to keep the newest line in view.
  append(t) {
    const s = document.createElement('span'); s.className = 'w'; s.textContent = t;
    el.reply.append(s);
    const over = el.reply.scrollHeight > el.reply.clientHeight + 2;
    el.reply.classList.toggle('over', over);
    if (over) el.reply.scrollTo({ top: el.reply.scrollHeight, behavior: 'smooth' });
  },
  set(t) { el.reply.textContent = t; el.reply.scrollTop = 0; el.reply.classList.remove('over'); },
};

// When the current turn began (end of Sloan's speech, or Enter) — used for the timing shown in the transcript.
const timing = { start: 0 };

function log(role, text, sources = [], meta = '') {
  el.log.querySelector('.empty')?.remove();
  const d = document.createElement('div'); d.className = 'msg ' + role;
  const b = document.createElement('b'); b.textContent = role === 'user' ? 'You' : role === 'sys' ? 'System' : 'JARVIS';
  if (meta) { const s = document.createElement('span'); s.className = 'meta'; s.textContent = ' · ' + meta; b.append(s); }
  const p = document.createElement('p'); p.textContent = text;
  d.append(b, p);
  for (const s of sources) {
    if (!/^https:\/\//.test(s.url || '')) continue;
    const a = document.createElement('a'); a.href = s.url; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = '↗ ' + (s.title || new URL(s.url).hostname);
    const line = document.createElement('p'); line.append(a); d.append(line);
  }
  el.log.append(d); el.log.scrollTop = el.log.scrollHeight;
  el.chips.classList.add('hide');
}

/* ---------- Voice ---------- */
const mic = new MicLevel();
const ears = new Ears({
  onStart() { setPhase('listening'); mic.start(); warm(); },
  onInterim(t) { caption.you(t); },
  onEnd(t) { mic.stop(); if (t) { timing.start = performance.now(); handle(t); } else setPhase(restingPhase()); },
  onError(err) { if (err === 'not-allowed') log('sys', 'Microphone is blocked. Allow it from the address bar, then click the core.'); },
});
const mouth = new Mouth({
  onStart() { if (phase !== 'listening') setPhase('speaking'); },
  onBoundary() { viz.kick(0.22); },
  onDone() {
    if (busy) return;
    setPhase(restingPhase());
    if (settings.handsFree && !userStopped && booted) setTimeout(() => { if (phase === 'idle' || phase === 'confirm') listen(); }, 250);
  },
});
mouth.onVoices = () => { if (!el.settings.hidden) fillVoices(); };
mouth.cloud = (text, signal) => premiumVoice.speak(text, signal);
premiumVoice.onQuota = () => log('sys', 'Premium voice credits are used up for now, so JARVIS is using the browser voice. It switches back automatically when they reset.');
const wake = new WakeWord({
  onWake(rest) { viz.kick(0.9); warm(); if (rest.length > 2) { timing.start = performance.now(); handle(rest); } else listen(); },
  onBlocked() { store.set('wake', '0'); paintToggles(); log('sys', 'The wake word needs microphone access.'); },
});
function syncWake() {
  if (!booted || !settings.wakeWord) return;
  if (phase === 'idle' || phase === 'confirm') wake.resume(); else wake.suspend();
}

function listen() {
  if (!speechSupported) { el.q.focus(); return; }
  if (ears.active) { ears.stop(); return; }
  if (busy) abort?.abort();
  mouth.cancel(); userStopped = false;
  const go = () => { if (!ears.start({ quiet: settings.quiet })) setPhase(restingPhase()); };
  if (wake.rec) { wake.suspend(); setTimeout(go, 180); } else go();
}

function stopAll() {
  userStopped = true;
  abort?.abort(); mouth.cancel(); ears.abort(); mic.stop();
  setPhase(restingPhase());
}

/* ---------- Tools ---------- */
function propose(kind, args, summary) {
  pending = { kind, args, summary };
  el.confirm.hidden = false;
  return { status: 'awaiting_confirmation', summary,
    instruction: 'Nothing has been done yet. Read this summary to Sloan in one sentence and ask him to say yes or no.' };
}
function clearPending() { pending = null; el.confirm.hidden = true; }
const base = createHandlers({ propose });
let sources = [];
const handlers = { ...base, async web_search(a, s) { const r = await base.web_search(a, s); sources.push(...(r.sources || [])); return r; } };

function systemPrompt() {
  const facts = memory.list();
  return `You are JARVIS, the personal AI assistant of Sloan Voytek.
Personality: calm, quick-witted, dryly funny, loyal and highly competent, with the polish of a British butler. Address him as Sloan, or now and then "sir".
Your words are spoken aloud: usually one to three sentences. No markdown, lists, emoji or URLs. Say numbers and times naturally. Lead with the answer.
About Sloan: competitive golfer (home course Medinah Country Club, swing coach Sean McLeod) working toward college golf and then a pro career. He also builds software projects.
${facts.length ? 'Things Sloan asked you to remember:\n- ' + facts.join('\n- ') : ''}
Now: ${new Date().toLocaleString()} (${TZ}). Use local ISO times without offset in tool calls.
Google: ${gauth.connected || gauth.persistent ? 'connected' : 'not connected (Gmail, Calendar and Drive tools will fail until he clicks Connect Google)'}.
Tools: use them for his email, calendar, Drive, anything current (web_search), and memory. Answer only from what tools return; never invent emails, events or facts. Summarise for the ear and never read out ids or long addresses.
Actions: create_event and draft_email only PROPOSE. After proposing, read the summary and ask for a yes. Never claim an action is done unless the app confirms it. You cannot send email or delete anything.
If a tool errors, say so plainly in one sentence.`;
}

/* ---------- Turns ---------- */
const YES = /^\s*(yes|yeah|yep|yup|sure|confirm(ed)?|do it|go ahead|please do|affirmative|correct|absolutely)\b/i;
const NO = /^\s*(no|nope|cancel|don't|do not|never ?mind|negative|scrap that)\b/i;
const STOP = /^\s*(stop|quiet|be quiet|shut up|that's all|thats all|never ?mind)[.!]?\s*$/i;

function respond(text) {
  caption.start(); caption.set(text); log('jarvis', text); mouth.say(text);
}

async function handle(raw) {
  const text = String(raw || '').trim();
  if (!text) return;
  if (busy) { abort?.abort(); await current?.catch(() => {}); }
  current = turn(text);
  return current;
}

async function turn(text) {
  caption.you(text); log('user', text);
  if (pending) {
    const p = pending;
    if (YES.test(text)) { clearPending(); return act(p); }
    if (NO.test(text)) {
      clearPending();
      history.push({ role: 'user', parts: [{ text }] }, { role: 'model', parts: [{ text: 'Cancelled.' }] });
      return respond('Cancelled. Nothing was changed.');
    }
    clearPending();
  }
  if (STOP.test(text)) { userStopped = true; mouth.cancel(); caption.set(''); setPhase(restingPhase()); return; }
  if (!settings.key) { respond('I need a Gemini API key before I can think. Opening Settings.'); openSettings(); return; }

  busy = true; abort = new AbortController();
  const signal = abort.signal, mark = history.length;
  history.push({ role: 'user', parts: [{ text }] });
  setPhase('thinking'); caption.start(); mouth.begin();
  // Speech chunking: get the FIRST words out as soon as there's a sentence or a natural clause,
  // then group later sentences into fuller chunks so the voice flows with fewer seams.
  let buf = '', chunks = 0, firstText = 0;
  const clock = timing.start;
  const onText = d => {
    if (signal.aborted) return;
    if (!firstText) firstText = performance.now();
    caption.append(d); buf += d;
    if (chunks === 0) {
      const m = buf.match(/^[\s\S]*?[.!?](?=\s|$)\s*/) || (buf.length >= 42 && buf.match(/^[\s\S]{22,}?[,;:—](?=\s)\s*/));
      if (m) { mouth.push(m[0]); buf = buf.slice(m[0].length); chunks++; }
    }
    if (chunks > 0) {
      let end = -1;
      for (const m of buf.matchAll(/[.!?](?=\s)\s*/g)) end = m.index + m[0].length;
      if (end >= 70) { mouth.push(buf.slice(0, end)); buf = buf.slice(end); chunks++; }
    }
    if (mouth.started && phase !== 'speaking' && phase !== 'listening') setPhase('speaking');
  };
  try {
    const out = await runAgent({
      history, system: systemPrompt(), tools: DECLARATIONS, handlers, signal, onText,
      onTool: name => { if (el.reply.textContent && !/\s$/.test(el.reply.textContent)) caption.append(' '); setPhase('thinking', TOOL_LABELS[name]); },
    });
    if (signal.aborted) return;
    if (buf.trim()) mouth.push(buf);
    if (!out) { const f = 'My apologies, I lost that thought.'; caption.set(f); mouth.push(f); }
    const said = el.reply.textContent.trim() || out;
    const src = sources; sources = [];
    const meta = clock && firstText ? `${((firstText - clock) / 1000).toFixed(1)}s to reply` : '';
    log('jarvis', said, src, meta);
  } catch (e) {
    history.length = mark; sources = [];
    if (signal.aborted || e?.name === 'AbortError') return;
    const msg = e instanceof GeminiError ? e.message : `Something went wrong: ${e?.message || e}`;
    caption.set(msg); mouth.push(msg); log('sys', msg); setPhase('error');
  } finally {
    busy = false; mouth.end();
  }
}

async function act(p) {
  busy = true; setPhase('thinking', 'Working on it'); caption.start();
  let msg;
  try {
    msg = await executeProposal(p);
    history.push({ role: 'user', parts: [{ text: 'yes' }] }, { role: 'model', parts: [{ text: msg }] });
  } catch (e) { msg = 'That failed: ' + e.message; }
  busy = false; respond(msg);
}

/* ---------- Google ---------- */
function paintGoogle() {
  const on = gauth.connected, always = gauth.persistent;
  el.gBtn.classList.toggle('on', on || always);
  el.gText.textContent = always ? (on ? 'Google · always on' : 'Google · reconnecting') : on ? `Google · ${gauth.minutesLeft}m` : 'Connect Google';
  el.gBtn.title = always ? 'Signed in permanently through your sign-in server.' : on ? 'Connected. Click to refresh the sign-in.' : 'Connect Gmail, Calendar and Drive';
}
gauth.onChange(paintGoogle);
setInterval(paintGoogle, 30_000);
el.gBtn.addEventListener('click', () => {
  if (!settings.clientId) { log('sys', 'Add your Google Client ID in Settings first.'); openSettings(); return; }
  if (gauth.persistent && gauth.connected) { log('sys', 'Google is connected permanently. Nothing to do.'); return; }
  gauth.connect()
    .then(() => log('sys', gauth.persistent ? 'Google connected permanently. You will stay signed in.' : 'Google connected for about an hour.'))
    .catch(e => log('sys', e.message));
});
// Always-on mode needs no click: renew as soon as the page loads.
gauth.refreshIfNeeded();

/* ---------- Settings ---------- */
function fillVoices() {
  const sel = $('#sVoice'); sel.innerHTML = '';
  for (const v of mouth.voices) { const o = document.createElement('option'); o.value = v.name; o.textContent = `${v.name} (${v.lang})`; sel.append(o); }
  sel.value = mouth.pick()?.name || '';
}
function fillModels(list) {
  const sel = $('#sModel'); sel.innerHTML = '';
  for (const m of list) { const o = document.createElement('option'); o.value = o.textContent = m; sel.append(o); }
}
function renderMemory() {
  const ul = $('#memList'); ul.innerHTML = '';
  const facts = memory.list();
  if (!facts.length) { const li = document.createElement('li'); li.className = 'none'; li.textContent = 'Nothing yet. Say "remember that…"'; ul.append(li); return; }
  facts.forEach((f, i) => {
    const li = document.createElement('li'); const s = document.createElement('span'); s.textContent = f;
    const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Forget';
    b.onclick = () => { memory.removeAt(i); renderMemory(); };
    li.append(s, b); ul.append(li);
  });
}
function openSettings() {
  $('#sKey').value = settings.key; $('#sClient').value = settings.clientId; $('#sAuth').value = store.get('authserver');
  $('#sQuiet').value = settings.quiet; $('#sRate').value = String(settings.rate);
  if (!$('#sRate').value) $('#sRate').value = '1.03';
  fillModels([...new Set([settings.model, ...FALLBACK].filter(Boolean))]);
  $('#sModel').value = settings.model || DEFAULT_MODEL;
  fillVoices(); renderMemory();
  $('#sEngine').value = store.get('voiceengine', 'eleven');
  const ev = $('#sEleven'); ev.innerHTML = '';
  for (const v of ELEVEN_VOICES) { const o = document.createElement('option'); o.value = v.id; o.textContent = v.name; ev.append(o); }
  ev.value = store.get('elvoice') || DEFAULT_ELEVEN_VOICE;
  el.settings.hidden = false; (settings.key ? $('#sModel') : $('#sKey')).focus();
}
$('#loadModels').addEventListener('click', async () => {
  const key = $('#sKey').value.trim(), note = $('#modelNote');
  if (!key) { note.textContent = 'Enter your key first.'; return; }
  note.textContent = 'Loading…';
  try {
    const list = await listModels(key);
    if (!list.length) throw new Error('no text models found');
    fillModels(list);
    $('#sModel').value = list.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : (list.find(n => /lite/.test(n)) || list[0]);
    note.textContent = `${list.length} models available. Flash-Lite is by far the fastest; bigger models are smarter but can take much longer.`;
  } catch (e) { note.textContent = 'Could not load models: ' + e.message; }
});
$('#setForm').addEventListener('submit', e => {
  e.preventDefault();
  store.set('gkey', $('#sKey').value.trim()); store.set('client', $('#sClient').value.trim());
  store.set('model', $('#sModel').value); store.set('voice', $('#sVoice').value);
  store.set('rate', $('#sRate').value); store.set('quiet', $('#sQuiet').value);
  store.set('voiceengine', $('#sEngine').value); store.set('elvoice', $('#sEleven').value);
  const auth = $('#sAuth').value.trim().replace(/\/+$/, ''), authChanged = auth !== store.get('authserver');
  if (auth && !/^https:\/\//.test(auth)) { $('#authNote').textContent = 'The server address must start with https://'; return; }
  store.set('authserver', auth);
  if (authChanged) store.set('gsession', '');
  el.settings.hidden = true; applySettings(); paintGoogle();
  log('sys', authChanged && auth ? 'Settings saved. Click Connect Google once to switch on always-on sign-in.' : 'Settings saved.');
});
$('#closeSet').addEventListener('click', () => { el.settings.hidden = true; });
$('#testVoice').addEventListener('click', () => {
  mouth.voiceName = $('#sVoice').value; mouth.rate = parseFloat($('#sRate').value) || 1.03; mouth.muted = false;
  store.set('voiceengine', $('#sEngine').value); store.set('elvoice', $('#sEleven').value);
  mouth.say('Good to hear you, Sloan. How do I sound?');
});

/* ---------- Toggles ---------- */
function paintToggles() {
  $('#handsBtn').setAttribute('aria-pressed', String(settings.handsFree));
  $('#wakeBtn').setAttribute('aria-pressed', String(settings.wakeWord));
  $('#muteBtn').setAttribute('aria-pressed', String(!settings.muted));
}
function applySettings() {
  mouth.voiceName = settings.voice; mouth.rate = settings.rate; mouth.muted = settings.muted;
  wake.setEnabled(booted && settings.wakeWord);
  syncWake(); paintToggles();
}
$('#handsBtn').addEventListener('click', () => { store.set('handsfree', settings.handsFree ? '0' : '1'); paintToggles(); });
$('#muteBtn').addEventListener('click', () => { store.set('muted', settings.muted ? '0' : '1'); if (settings.muted) mouth.cancel(); applySettings(); });
$('#wakeBtn').addEventListener('click', () => {
  if (!speechSupported) { log('sys', 'The wake word needs Chrome.'); return; }
  store.set('wake', settings.wakeWord ? '0' : '1'); applySettings();
  log('sys', settings.wakeWord ? 'Wake word on. Say "Hey JARVIS" any time this tab is open.' : 'Wake word off.');
});

/* ---------- Wiring ---------- */
// Every deliberate action doubles as a chance to keep Google signed in (browsers only allow
// the sign-in popup right after a click or key press).
const keepSignedIn = () => gauth.refreshIfNeeded();
el.core.addEventListener('click', () => { keepSignedIn(); listen(); });
$('#mic').addEventListener('click', () => { keepSignedIn(); listen(); });
$('#bar').addEventListener('submit', e => { e.preventDefault(); keepSignedIn(); const t = el.q.value; el.q.value = ''; mouth.cancel(); timing.start = performance.now(); handle(t); });
el.q.addEventListener('focus', warm);
el.q.addEventListener('input', warm);
document.addEventListener('visibilitychange', () => { if (!document.hidden && booted) warm(); });
document.querySelectorAll('.chip').forEach(b => b.addEventListener('click', () => { keepSignedIn(); timing.start = performance.now(); handle(b.textContent); }));
$('#yesBtn').addEventListener('click', () => { keepSignedIn(); handle('yes'); });
$('#noBtn').addEventListener('click', () => handle('no'));
$('#setBtn').addEventListener('click', openSettings);
$('#logBtn').addEventListener('click', () => { el.drawer.hidden = !el.drawer.hidden; });
$('#closeLog').addEventListener('click', () => { el.drawer.hidden = true; });
$('#clearBtn').addEventListener('click', () => {
  history.length = 0; clearPending();
  el.log.innerHTML = '<p class="empty">Nothing yet. Say hello.</p>';
  caption.you(''); caption.set(''); el.chips.classList.remove('hide');
});
document.addEventListener('keydown', e => {
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '');
  if (e.key === 'Escape') {
    if (!el.settings.hidden) el.settings.hidden = true;
    else if (!el.drawer.hidden) el.drawer.hidden = true;
    else stopAll();
    return;
  }
  if (typing || !booted || !el.settings.hidden) return;
  if (e.code === 'Space') { e.preventDefault(); keepSignedIn(); listen(); }
  else if (e.key === 't' || e.key === 'T') el.drawer.hidden = !el.drawer.hidden;
  else if (e.key === '/') { e.preventDefault(); el.q.focus(); }
});

function greeting() { const h = new Date().getHours(); return h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; }
$('#startBtn').addEventListener('click', () => {
  booted = true; el.boot.hidden = true; warm();
  applySettings(); setPhase('idle');
  if (!settings.key) { log('sys', 'First run: add your free Gemini API key in Settings.'); openSettings(); return; }
  respond(`${greeting()}, Sloan. All systems are online.`);
  keepSignedIn();
});

/* ---------- Ambient loops ---------- */
function tick() { $('#clock').textContent = new Date().toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }); }
tick(); setInterval(tick, 15_000);
paintGoogle(); paintToggles();
if (!speechSupported) { $('#mic').hidden = true; el.q.placeholder = 'Voice input needs Chrome. Type to JARVIS…'; }
requestAnimationFrame(function loop(t) {
  requestAnimationFrame(loop);
  if (phase === 'listening') viz.setLevel(mic.level());
  else if (phase === 'speaking') viz.setLevel(mouth.level() ?? (0.22 + 0.4 * Math.abs(Math.sin(t / 110) * Math.sin(t / 370))));
  else viz.setLevel(0);
});
