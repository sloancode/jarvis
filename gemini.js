// Gemini brain: streaming replies, tool-calling loop, model fallback, web search.
import { settings } from './store.js';

const API = 'https://generativelanguage.googleapis.com/v1beta/models/';
// Measured on Sloan's key (Dec 3, 2026): Flash-Lite starts answering in ~1 s.
// Full Flash models took 40 s+ (default thinking) or were overloaded (503), so they are backups only.
export const FAST = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
export const SMART = ['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.5-flash'];
export const FALLBACK = [...FAST, ...SMART];
export const DEFAULT_MODEL = FAST[0];
const FIRST_BYTE_MS = 8000;   // a model that hasn't started answering by now gets skipped
const COOLDOWN_MS = 120_000;  // and isn't retried for two minutes

export class GeminiError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

let sessionModel = null;          // last model that answered well this session
const cooldown = new Map();       // model -> time it may be tried again
let lastActivity = 0;             // last time we talked to Gemini (keeps the connection warm)

/**
 * Measured Dec 3: the first Gemini request after a pause took 5.6 s, a warm one 0.55 s.
 * So we send a tiny 1-token request the moment Sloan starts talking (or opens the page),
 * and by the time he finishes speaking the line is hot.
 */
export function warmUp() {
  if (!settings.key || Date.now() - lastActivity < 45_000) return;
  lastActivity = Date.now();
  const model = sessionModel || settings.model || DEFAULT_MODEL;
  const generationConfig = { maxOutputTokens: 1, ...(thinkingFor(model) || {}) };
  fetch(`${API}${model}:generateContent`, {
    method: 'POST', keepalive: true,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.key },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig }),
  }).catch(() => {});
}

function modelsToTry() {
  const now = Date.now();
  const all = [...new Set([sessionModel, settings.model || DEFAULT_MODEL, ...FALLBACK].filter(Boolean))];
  const ready = all.filter(m => !(cooldown.get(m) > now));
  return ready.length ? ready : all;
}

// Full models think hard by default, which is what made JARVIS slow. Cap it.
// Lite models already default to minimal thinking, so leave them alone.
const thinkingFor = model => (/lite/.test(model) ? null : { thinkingConfig: { thinkingLevel: 'low' } });

/**
 * Tries models in order until one starts answering quickly.
 * consume(response, alive) reads the body and must call alive() once data arrives.
 */
async function withModels(method, body, signal, consume, { firstByteMs = FIRST_BYTE_MS } = {}) {
  if (!settings.key) throw new GeminiError('I need a Gemini API key first. Add it in Settings.', 'no_key');
  let last = '';
  for (const model of modelsToTry()) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const ctrl = new AbortController();
    const forward = () => ctrl.abort();
    signal?.addEventListener('abort', forward, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, firstByteMs);
    const alive = () => clearTimeout(timer);
    const send = extra => fetch(`${API}${model}:${method}`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.key },
      body: JSON.stringify(extra ? { ...body, generationConfig: { ...(body.generationConfig || {}), ...extra } } : body),
    });
    try {
      const thinking = thinkingFor(model);
      let r = await send(thinking);
      let t = '';
      if (!r.ok && r.status === 400 && thinking) {
        t = await r.text();
        if (/thinking/i.test(t)) { r = await send(null); t = ''; }
      }
      if (r.ok) { const out = await consume(r, alive); sessionModel = model; lastActivity = Date.now(); return out; }
      alive();
      t = t || await r.text();
      last = `${r.status} ${t.slice(0, 160)}`;
      if (r.status === 400 && /API key/i.test(t)) throw new GeminiError('Your Gemini API key was rejected. Check it in Settings.', 'bad_key');
      if (r.status === 403) throw new GeminiError('Gemini refused the key. Check the key and its website restrictions.', 'forbidden');
      const tryNext = [404, 429, 500, 503].includes(r.status) || (r.status === 400 && /not found|not supported/i.test(t));
      if (!tryNext) throw new GeminiError(`Gemini error ${last}`, 'api');
      cooldown.set(model, Date.now() + (r.status === 404 ? 864e5 : COOLDOWN_MS));
    } catch (e) {
      if (signal?.aborted) throw e;
      if (!timedOut) throw e;
      cooldown.set(model, Date.now() + COOLDOWN_MS);
      if (sessionModel === model) sessionModel = null;
      last = `${model} was too slow`;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forward);
    }
  }
  if (last.startsWith('429')) throw new GeminiError("I've hit today's free Gemini limit. It resets at midnight Pacific.", 'quota');
  throw new GeminiError(`No Gemini model answered quickly enough (${last}). Try again in a moment.`, 'unavailable');
}

function addPart(parts, p) {
  const last = parts[parts.length - 1];
  const plainText = x => x && x.text != null && !x.thought && !x.thoughtSignature && !x.functionCall;
  if (plainText(p) && plainText(last)) { last.text += p.text; return; }
  parts.push({ ...p });
}

/** Streams one model turn. Calls onText with each new piece of visible text. */
export async function streamTurn({ contents, system, tools, signal, onText }) {
  const body = { contents, systemInstruction: { parts: [{ text: system }] } };
  if (tools?.length) body.tools = [{ functionDeclarations: tools }];
  return withModels('streamGenerateContent?alt=sse', body, signal, async (r, alive) => {
    const reader = r.body.getReader(), dec = new TextDecoder();
    const parts = []; let buf = '', finish = '', block = '';
    const take = line => {
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') return;
      let j; try { j = JSON.parse(data); } catch { return; }
      if (j.promptFeedback?.blockReason) block = j.promptFeedback.blockReason;
      const c = j.candidates?.[0]; if (!c) return;
      if (c.finishReason) finish = c.finishReason;
      for (const p of c.content?.parts || []) { addPart(parts, p); if (p.text && !p.thought) onText?.(p.text); }
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      alive();
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    }
    take(buf.trim());
    if (!parts.length) throw new GeminiError(`Gemini returned no answer (${block || finish || 'empty'}).`, 'empty');
    return parts;
  });
}

/** Keeps the last turns, always starting on a real user message. */
export function trimHistory(history, max = 20) {
  let c = history.slice(-max);
  while (c.length && !(c[0].role === 'user' && c[0].parts?.some(p => p.text != null))) c = c.slice(1);
  return c;
}

/** Runs the think → use tools → think loop until the model answers in words. */
export async function runAgent({ history, system, tools, handlers, signal, onText, onTool }) {
  for (let step = 0; step < 6; step++) {
    const parts = await streamTurn({ contents: trimHistory(history), system, tools, signal, onText });
    history.push({ role: 'model', parts });
    const calls = parts.filter(p => p.functionCall);
    if (!calls.length) return parts.filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
    const responses = await Promise.all(calls.map(async ({ functionCall: { name, args, id } }) => {
      onTool?.(name);
      let result;
      try {
        if (!handlers[name]) throw new Error(`Unknown tool ${name}`);
        result = await handlers[name](args || {}, signal);
      } catch (e) { result = { error: String(e?.message || e) }; }
      return { functionResponse: { ...(id ? { id } : {}), name, response: { result } } };
    }));
    history.push({ role: 'user', parts: responses });
  }
  return 'That took more steps than I would like, sir. Could you put it another way?';
}

/** One grounded Google Search answer, used by the web_search tool. */
export async function searchWeb(query, signal) {
  const j = await withModels('generateContent', {
    contents: [{ role: 'user', parts: [{ text: query }] }],
    systemInstruction: { parts: [{ text: 'Search the web and answer in two to four factual sentences. Include dates where relevant.' }] },
    tools: [{ google_search: {} }],
  }, signal, async (r, alive) => { const out = await r.json(); alive(); return out; }, { firstByteMs: 20000 });
  const c = j.candidates?.[0];
  const answer = (c?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
  const sources = (c?.groundingMetadata?.groundingChunks || []).map(g => g.web).filter(Boolean)
    .slice(0, 5).map(w => ({ title: w.title, url: w.uri }));
  return { answer: answer || 'No answer found.', sources };
}

/** Lists text models this key can use, best first. */
export async function listModels(key) {
  const r = await fetch(`${API.replace(/\/models\/$/, '/models')}?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 120)}`);
  const ver = n => parseFloat(n.match(/\d+(\.\d+)?/)?.[0]) || 0;
  return ((await r.json()).models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace('models/', ''))
    .filter(n => /flash|pro/.test(n) && !/image|tts|live|audio|transcribe|embed|omni|robotics|banana|vision/.test(n))
    .sort((a, b) => ver(b) - ver(a) || /pro/.test(a) - /pro/.test(b) || /lite/.test(a) - /lite/.test(b) || /preview|exp/.test(a) - /preview|exp/.test(b));
}
