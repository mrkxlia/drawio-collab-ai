// Facilitation mode (進行モード): people give a goal (and materials), the AI
// plans an agenda and walks the room through it on the board, step by step:
// it asks the group, organizes their sticky notes, records what they decide,
// and wraps up with decisions and action items. docs/adr/0022.
//
// A room has at most one session (DATA_DIR/ai/sessions/<room>.json). While it
// is open, every AI request in the room runs in this mode. The model changes
// the session with the update_session tool; the change is saved and sent to
// everybody right away (the board changes still need approval, as always).
import { promises as fs } from 'node:fs';
import path from 'node:path';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX = { steps: 8, title: 120, text: 600, digest: 4000, items: 60, goal: 1000 };

export const SESSION_TOOL = {
  name: 'update_session',
  description: 'Facilitation mode: change the session of the room (shown to everybody at once). ' +
    'Set the agenda at the start (3 to 6 steps), the step in progress, the steps done, a digest of the materials ' +
    '(the facts the later steps need: the files are not sent again), and record what the group decided and the action items they agreed. ' +
    'Record only what the people said or agreed, never your own suggestions. Set finished with a summary when the session is wrapped up.',
  input_schema: {
    type: 'object',
    properties: {
      agenda: { type: 'array', description: 'The whole agenda (replaces it)', items: { type: 'object', properties: {
        title: { type: 'string' }, purpose: { type: 'string', description: 'What this step is for' },
        method: { type: 'string', description: 'How: e.g. ideas on sticky notes, group them, vote, decide, draw the architecture' } }, required: ['title'] } },
      current: { type: 'integer', description: 'The step in progress (0 = the first)' },
      done: { type: 'array', items: { type: 'integer' }, description: 'Steps finished' },
      digest: { type: 'string', description: 'Notes on the materials and the progress for later turns (replaces the earlier ones)' },
      decisions_add: { type: 'array', items: { type: 'string' }, description: 'Decisions the group made' },
      actions_add: { type: 'array', description: 'Action items the group agreed', items: { type: 'object', properties: {
        text: { type: 'string' }, owner: { type: 'string' }, due: { type: 'string' } }, required: ['text'] } },
      finished: { type: 'boolean' },
      summary: { type: 'string', description: 'With finished: the outcome in a few sentences' },
    },
  },
};

const str = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, n) : '');

export function newSession(goal, by) {
  return { goal: str(goal, MAX.goal), startedBy: str(by, 40), startedAt: Date.now(), agenda: [], current: 0,
    digest: '', decisions: [], actions: [], finished: false, summary: '' };
}

// -> { session } (a new object) or { error } (text for the model)
export function applySessionUpdate(session, input) {
  if (!session) return { error: 'There is no facilitation session in this room.' };
  if (!input || typeof input !== 'object') return { error: 'Give the fields to change.' };
  const s = JSON.parse(JSON.stringify(session));
  if (input.agenda !== undefined) {
    if (!Array.isArray(input.agenda) || !input.agenda.length || input.agenda.length > MAX.steps) return { error: `agenda must have 1 to ${MAX.steps} steps` };
    s.agenda = input.agenda.map((a, i) => ({ title: str(a && a.title, MAX.title) || `Step ${i + 1}`, purpose: str(a && a.purpose, MAX.text),
      method: str(a && a.method, MAX.text), status: (s.agenda[i] && s.agenda[i].status) || 'todo' }));
  }
  const inRange = n => Number.isInteger(n) && n >= 0 && n < s.agenda.length;
  if (input.done !== undefined) {
    if (!Array.isArray(input.done) || !input.done.every(inRange)) return { error: 'done must list step numbers of the agenda (0 = the first)' };
    for (const n of input.done) s.agenda[n].status = 'done';
  }
  if (input.current !== undefined) {
    if (!inRange(input.current)) return { error: 'current must be a step number of the agenda (0 = the first)' };
    s.current = input.current;
  }
  s.agenda.forEach((a, i) => { if (a.status !== 'done') a.status = i === s.current ? 'active' : 'todo'; });
  if (input.digest !== undefined) s.digest = str(input.digest, MAX.digest);
  if (input.decisions_add !== undefined) {
    if (!Array.isArray(input.decisions_add)) return { error: 'decisions_add must be a list of strings' };
    s.decisions.push(...input.decisions_add.map(d => str(d, MAX.text)).filter(Boolean));
    s.decisions = s.decisions.slice(-MAX.items);
  }
  if (input.actions_add !== undefined) {
    if (!Array.isArray(input.actions_add)) return { error: 'actions_add must be a list' };
    s.actions.push(...input.actions_add.filter(a => a && typeof a === 'object')
      .map(a => ({ text: str(a.text, MAX.text), owner: str(a.owner, 60), due: str(a.due, 40) })).filter(a => a.text));
    s.actions = s.actions.slice(-MAX.items);
  }
  if (input.finished === true) {
    s.finished = true;
    s.summary = str(input.summary, MAX.text * 2);
    s.agenda.forEach(a => { if (a.status === 'active') a.status = 'done'; });
  }
  return { session: s };
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The session as the model sees it (first message, before the diagram)
export function sessionBlock(s) {
  const lines = [`<session goal="${esc(s.goal).replace(/"/g, '&quot;')}">`];
  if (!s.agenda.length) lines.push('No agenda yet: this request starts the session.');
  s.agenda.forEach((a, i) => lines.push(`${i}. [${a.status}] ${esc(a.title)}${a.purpose ? ' - ' + esc(a.purpose) : ''}${a.method ? ' (how: ' + esc(a.method) + ')' : ''}`));
  if (s.digest) lines.push('<digest>\n' + esc(s.digest) + '\n</digest>');
  if (s.decisions.length) lines.push('Decisions so far:\n' + s.decisions.map(d => '- ' + esc(d)).join('\n'));
  if (s.actions.length) lines.push('Action items so far:\n' + s.actions.map(a => `- ${esc(a.text)}${a.owner ? ' (' + esc(a.owner) + ')' : ''}${a.due ? ' [' + esc(a.due) + ']' : ''}`).join('\n'));
  lines.push('</session>');
  return lines.join('\n');
}

// rooms kept in memory (the most recently used; the files stay)
const CACHED = 200;
function remember(cache, room, v) {
  cache.delete(room);
  cache.set(room, v);
  if (cache.size > CACHED) cache.delete(cache.keys().next().value);
}

export class Sessions {
  constructor(dataDir) { this.dir = path.join(dataDir, 'ai', 'sessions'); this.cache = new Map(); }
  file(room) { if (!ID.test(room)) throw new Error('bad room'); return path.join(this.dir, room + '.json'); }
  async get(room) {
    if (this.cache.has(room)) { const s = this.cache.get(room); remember(this.cache, room, s); return s; }
    let s = null;
    try { s = JSON.parse(await fs.readFile(this.file(room), 'utf8')); } catch { /* none */ }
    remember(this.cache, room, s);
    return s;
  }
  async save(room, s) {
    remember(this.cache, room, s);
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(this.file(room), JSON.stringify(s));
  }
}
