// What JARVIS can do. Read tools run directly; write tools only PROPOSE and wait for a spoken "yes".
import { gauth, GMAIL, CAL, DRIVE, b64urlEncode, messageText, header } from './google.js';
import { memory } from './store.js';
import { searchWeb } from './gemini.js';

export const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const clip = (v, n) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > n ? s.slice(0, n) + ' …[truncated]' : s; };
const localDate = s => { const d = new Date(s); if (isNaN(d)) throw new Error('Bad date/time: ' + s); return d; };
export const niceTime = d => d.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;

export const DECLARATIONS = [
  { name: 'search_email', description: 'Search Gmail with Gmail query syntax, e.g. "in:inbox is:unread newer_than:2d", "label:Recruiting", "from:coach". Returns up to 8 messages with ids.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'read_email', description: 'Read one Gmail message in full by id from search_email.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'list_events', description: 'List Google Calendar events between two local times (ISO without offset, e.g. 2026-12-03T00:00:00). Defaults: now to 7 days ahead.',
    parameters: { type: 'object', properties: { start: { type: 'string' }, end: { type: 'string' }, keyword: { type: 'string' } } } },
  { name: 'create_event', description: 'PROPOSE adding a calendar event. Nothing is created until Sloan says yes. Local ISO times without offset.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, location: { type: 'string' }, description: { type: 'string' } }, required: ['title', 'start', 'end'] } },
  { name: 'draft_email', description: 'PROPOSE saving a Gmail draft (never sends). Nothing is saved until Sloan says yes. Only use addresses Sloan gave or that came from read_email.',
    parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } }, required: ['to', 'subject', 'body'] } },
  { name: 'search_drive', description: 'Search Google Drive with Drive query syntax, e.g. "name contains \'recruiting\'" or "fullText contains \'Medinah\'". Returns files with ids.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'read_drive_file', description: "Read a Drive file's text by id (Docs, Sheets as CSV, Slides, text files).",
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'web_search', description: 'Search the web for current information: news, scores, weather, tournament results, facts that may have changed.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'remember', description: 'Save a lasting fact or preference Sloan asks you to remember (one short sentence).',
    parameters: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'] } },
  { name: 'forget', description: 'Delete remembered facts containing the given words.',
    parameters: { type: 'object', properties: { about: { type: 'string' } }, required: ['about'] } },
];

export const TOOL_LABELS = {
  search_email: 'Checking Gmail', read_email: 'Reading email', list_events: 'Checking calendar',
  create_event: 'Preparing event', draft_email: 'Preparing draft', search_drive: 'Searching Drive',
  read_drive_file: 'Reading file', web_search: 'Searching the web', remember: 'Saving to memory', forget: 'Updating memory',
};

/** Builds tool handlers. propose(kind, args, summary) registers an action awaiting confirmation. */
export function createHandlers({ propose }) {
  return {
    async search_email({ query }) {
      const r = await gauth.json(GMAIL + 'messages?maxResults=8&q=' + encodeURIComponent(query));
      const msgs = await Promise.all((r.messages || []).map(m => gauth.json(
        GMAIL + 'messages/' + m.id + '?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date')));
      const out = msgs.map(d => ({ id: d.id, from: header(d, 'from'), subject: header(d, 'subject'), date: header(d, 'date'),
        unread: (d.labelIds || []).includes('UNREAD'), snippet: d.snippet }));
      return out.length ? out : 'No messages matched.';
    },
    async read_email({ id }) {
      const d = await gauth.json(GMAIL + 'messages/' + encodeURIComponent(id) + '?format=full');
      return { from: header(d, 'from'), to: header(d, 'to'), subject: header(d, 'subject'), date: header(d, 'date'),
        body: clip(messageText(d.payload).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n'), 6000) };
    },
    async list_events({ start, end, keyword }) {
      const s = start ? localDate(start) : new Date();
      const e = end ? localDate(end) : new Date(s.getTime() + 7 * 864e5);
      let url = `${CAL}?singleEvents=true&orderBy=startTime&maxResults=25&timeMin=${encodeURIComponent(s.toISOString())}&timeMax=${encodeURIComponent(e.toISOString())}`;
      if (keyword) url += '&q=' + encodeURIComponent(keyword);
      const items = ((await gauth.json(url)).items || []).map(ev => ({
        title: ev.summary || '(no title)',
        start: ev.start?.dateTime ? niceTime(new Date(ev.start.dateTime)) : `${ev.start?.date} (all day)`,
        end: ev.end?.dateTime ? niceTime(new Date(ev.end.dateTime)) : '',
        location: ev.location || '',
      }));
      return items.length ? items : 'No events in that window.';
    },
    async create_event(a) {
      const s = localDate(a.start), e = localDate(a.end);
      if (e <= s) throw new Error('End time must be after start time.');
      const until = e.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      return propose('event', a, `Add "${a.title}" on ${niceTime(s)} to ${until}${a.location ? ' at ' + a.location : ''} to your calendar?`);
    },
    async draft_email(a) {
      if (!EMAIL.test(String(a.to).trim())) throw new Error('That email address looks invalid: ' + a.to);
      return propose('draft', a, `Save a draft to ${a.to}, subject "${a.subject}"? It will not be sent.`);
    },
    async search_drive({ query }) {
      const r = await gauth.json(`${DRIVE}?pageSize=8&fields=files(id,name,mimeType,modifiedTime)&q=${encodeURIComponent(`(${query}) and trashed = false`)}`);
      return (r.files || []).length ? r.files : 'No files matched.';
    },
    async read_drive_file({ id }) {
      const fid = encodeURIComponent(id);
      const meta = await gauth.json(`${DRIVE}/${fid}?fields=name,mimeType`);
      const exportAs = { 'application/vnd.google-apps.document': 'text/plain', 'application/vnd.google-apps.spreadsheet': 'text/csv',
        'application/vnd.google-apps.presentation': 'text/plain' }[meta.mimeType];
      let text;
      if (exportAs) text = await (await gauth.fetch(`${DRIVE}/${fid}/export?mimeType=${encodeURIComponent(exportAs)}`)).text();
      else if (/^text\/|json|csv/.test(meta.mimeType)) text = await (await gauth.fetch(`${DRIVE}/${fid}?alt=media`)).text();
      else return `I can't read ${meta.mimeType} files yet: ${meta.name}`;
      return { name: meta.name, content: clip(text, 8000) };
    },
    async web_search({ query }, signal) { return searchWeb(query, signal); },
    async remember({ fact }) { return memory.add(fact) ? 'Saved to memory.' : 'Nothing to save.'; },
    async forget({ about }) { const n = memory.remove(about); return n ? `Forgot ${n} item(s).` : 'Nothing matched.'; },
  };
}

/** Carries out a confirmed proposal. */
export async function executeProposal(p) {
  if (p.kind === 'event') {
    const s = localDate(p.args.start), e = localDate(p.args.end);
    const window = `${CAL}?singleEvents=true&timeMin=${encodeURIComponent(s.toISOString())}&timeMax=${encodeURIComponent(e.toISOString())}`;
    const existing = (await gauth.json(window)).items || [];
    if (existing.some(x => (x.summary || '').trim().toLowerCase() === p.args.title.trim().toLowerCase())) {
      return 'That event is already on your calendar, so I left it alone.';
    }
    await gauth.fetch(CAL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      summary: p.args.title, location: p.args.location || undefined, description: p.args.description || undefined,
      start: { dateTime: s.toISOString(), timeZone: TZ }, end: { dateTime: e.toISOString(), timeZone: TZ } }) });
    return `Done. "${p.args.title}" is on your calendar for ${niceTime(s)}.`;
  }
  if (p.kind === 'draft') {
    const subject = /[^\x20-\x7e]/.test(p.args.subject) ? `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(p.args.subject)))}?=` : p.args.subject;
    const raw = `To: ${p.args.to.trim()}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n${p.args.body}`;
    await gauth.fetch(GMAIL + 'drafts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: { raw: b64urlEncode(raw) } }) });
    return "Draft saved in Gmail. Review it there and hit send when you're ready.";
  }
  throw new Error('Unknown action');
}
