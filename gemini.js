// Gemini brain: streaming replies, tool-calling loop, model fallback, web search.
import { settings, store } from './store.js';

const API = 'https://generativelanguage.googleapis.com/v1beta/models/';
export const FALLBACK = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash'];

export class GeminiError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

function modelsToTry() { return [...new Set([settings.model, ...FALLBACK].filter(Boolean))]; }

async function open(method, body, signal) {
  if (!settings.key) throw new GeminiError('I need a Gemini API key first. Add it in Settings.', 'no_key');
  let last = '';
  for (const model of modelsToTry()) {
    const r = await fetch(`${API}${model}:${method}`, {
      method: 'POST', signal, body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.key },
    });
    if (r.ok) { if (model !== settings.model) store.set('model', model); return r; }
    const t = await r.text();
    last = `${r.status} ${t.slice(0, 160)}`;
    if (r.status === 400 && /API key/i.test(t)) throw new GeminiError('Your Gemini API key was rejected. Check it in Settings.', 'bad_key');
    if (r.status === 403) throw new GeminiError('Gemini refused the key. Check the key and its website restrictions.', 'forbidden');
    const tryNext = [404, 429, 500, 503].includes(r.status) || (r.status === 400 && /not found|not supported/i.test(t));
    if (!tryNext) throw new GeminiError(`Gemini error ${last}`, 'api');
  }
  if (last.startsWith('429')) throw new GeminiError("I've hit today's free Gemini limit. It resets at midnight Pacific.", 'quota');
  throw new GeminiError(`No Gemini model answered (${last}).`, 'unavailable');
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
  const r = await open('streamGenerateContent?alt=sse', body, signal);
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
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
  }
  take(buf.trim());
  if (!parts.length) throw new GeminiError(`Gemini returned no answer (${block || finish || 'empty'}).`, 'empty');
  return parts;
}

/** Keeps the last turns, always starting on a real user message. */
export function trimHistory(history, max = 30) {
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
  const r = await open('generateContent', {
    contents: [{ role: 'user', parts: [{ text: query }] }],
    systemInstruction: { parts: [{ text: 'Search the web and answer in two to four factual sentences. Include dates where relevant.' }] },
    tools: [{ google_search: {} }],
  }, signal);
  const j = await r.json();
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
