// AI gateway: runs the model with the tools for one request and streams the
// result to the person who asked (server-sent events). The model only
// proposes edits; the proposal goes to that person's browser, which shows a
// preview and applies it as a normal (undoable, synced) edit once they
// approve. Everybody in the room sees the shared AI chat and which cells a
// proposal touches (over the room's WebSocket).
//
// The provider, the system prompt, the tools, the model and its limits are
// fixed here; the browser only sends the request text and the diagram.
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { TOOLS, checkEditCells } from './tools.mjs';
import { searchShapes, shapeCount } from './shapes.mjs';
import { SYSTEM_PROMPT } from './prompt.mjs';
import { checkAttachmentList, readAttachments, AttachmentError, LIMITS } from './attachments.mjs';

const MAX_STEPS_DEFAULT = 8;
const CHAT_KEEP = 200;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const RUN_TTL_MS = 60 * 60 * 1000;

export async function createAi(env, { dataDir, log = () => {}, testHooks = false, broadcast = () => {} }) {
  const kind = (env.AI_PROVIDER || (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN ? 'anthropic' : 'off')).toLowerCase();
  let provider = null;
  try {
    if (kind === 'anthropic' || kind === 'bedrock') {
      const { createClaudeProvider } = await import('./anthropic.mjs');
      provider = await createClaudeProvider(env, { bedrock: kind === 'bedrock' });
    } else if (kind === 'openai') {
      const { createOpenAiProvider } = await import('./openai-compat.mjs');
      provider = createOpenAiProvider(env);
    } else if (kind === 'mock') {
      if (!testHooks) throw new Error('AI_PROVIDER=mock is only for tests (COLLAB_TEST_HOOKS=1)');
      const { createMockProvider } = await import('./mock.mjs');
      provider = createMockProvider();
    } else if (kind !== 'off') {
      throw new Error('unknown AI_PROVIDER ' + kind);
    }
  } catch (e) {
    log('AI disabled:', e.message);
    provider = null;
  }
  if (provider) log(`AI enabled: provider=${provider.name} model=${provider.model}${provider.endpoint ? ` endpoint=${provider.endpoint}` : ''} shapes=${shapeCount()}`);

  const maxSteps = Number(env.AI_MAX_STEPS || MAX_STEPS_DEFAULT);
  const auditPrompts = env.AI_AUDIT_PROMPTS !== '0';
  const busy = new Map();  // room -> run id being generated (one at a time per room)
  const runs = new Map();  // run id -> { room, token, name, sid, prompt, state, time }
  const chats = new Map(); // room -> recent chat entries
  const chatDir = path.join(dataDir, 'ai', 'chat');
  const auditDir = path.join(dataDir, 'audit');

  // ---------- shared chat ----------
  async function chatOf(room) {
    let list = chats.get(room);
    if (!list) {
      list = [];
      try {
        const lines = (await fs.readFile(path.join(chatDir, room + '.jsonl'), 'utf8')).split('\n').filter(Boolean);
        for (const l of lines.slice(-CHAT_KEEP)) { try { list.push(JSON.parse(l)); } catch { /* skip */ } }
      } catch { /* none yet */ }
      chats.set(room, list);
    }
    return list;
  }
  // Records an entry and sends it to everybody in the room.
  async function publish(room, entry) {
    const e = { ts: Date.now(), ...entry };
    const list = await chatOf(room);
    list.push(e);
    if (list.length > CHAT_KEEP) list.splice(0, list.length - CHAT_KEEP);
    broadcast(room, { t: 'ai', ...e });
    try {
      await fs.mkdir(chatDir, { recursive: true });
      await fs.appendFile(path.join(chatDir, room + '.jsonl'), JSON.stringify(e) + '\n');
    } catch (err) { log('chat save failed', room, err.message); }
  }

  async function audit(rec) {
    try {
      await fs.mkdir(auditDir, { recursive: true });
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      await fs.appendFile(path.join(auditDir, `ai-${day}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n');
    } catch (e) { log('audit failed', e.message); }
  }

  setInterval(() => {
    const old = Date.now() - RUN_TTL_MS;
    for (const [id, r] of runs) if (r.time < old) runs.delete(id);
  }, 60_000).unref();

  // ---------- request checks ----------
  function checkRequest(b) {
    if (!b || typeof b !== 'object') return 'bad body';
    if (typeof b.prompt !== 'string' || !b.prompt.trim() || b.prompt.length > 4000) return 'prompt must be 1-4000 characters';
    const c = b.context;
    if (!c || typeof c !== 'object') return 'context missing';
    if (typeof c.text !== 'string' || c.text.length > 800_000) return 'diagram too large';
    if (!c.ids || typeof c.ids !== 'object' || Array.isArray(c.ids)) return 'context.ids missing';
    const ids = Object.entries(c.ids);
    if (ids.length > 20_000 || ids.some(([k, v]) => !ID.test(k) || (v !== 'v' && v !== 'e'))) return 'bad context.ids';
    if (c.selection != null && (!Array.isArray(c.selection) || c.selection.length > 1000 ||
        c.selection.some(s => typeof s !== 'string' || !ID.test(s)))) return 'bad selection';
    if (typeof c.pageName !== 'string' || c.pageName.length > 200) return 'bad page name';
    if (b.history != null && (!Array.isArray(b.history) || b.history.length > 12 ||
        b.history.some(h => !h || typeof h.text !== 'string' || h.text.length > 4000 || typeof h.name !== 'string'))) return 'bad history';
    if (b.sid != null && (typeof b.sid !== 'string' || !ID.test(b.sid))) return 'bad sid';
    return checkAttachmentList(b.attachments);
  }

  const xmlText = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function firstMessage(b, name, attached) {
    const c = b.context;
    let text = `<diagram page="${xmlText(c.pageName).replace(/"/g, '&quot;')}" cells="${Object.keys(c.ids).length}">\n` +
      c.text + '\n</diagram>\n';
    if (c.selection && c.selection.length) text += `<selection>${c.selection.join(' ')}</selection>\n`;
    if (b.history && b.history.length) {
      text += '<recent_chat>\n' + b.history.map(h => `${xmlText(h.name).slice(0, 60)}: ${xmlText(h.text)}`).join('\n') + '\n</recent_chat>\n';
    }
    text += `\nRequest from ${xmlText(name).slice(0, 60)}:\n${b.prompt}`;
    // documents first, then the diagram and the request
    return { role: 'user', content: [...attached, { type: 'text', text }] };
  }

  const textOf = content => content.filter(b => b.type === 'text').map(b => b.text).join('');

  // ---------- POST /api/rooms/:room/ai ----------
  async function run(req, res, { room, user, body }) {
    const bad = checkRequest(body);
    if (bad) return sendJson(res, bad === 'too_large' || bad === 'too_many_files' ? 413 : 400, { error: bad });
    let attached = { blocks: [], meta: [] };
    try {
      attached = readAttachments(body.attachments, { pdf: !provider.accepts || provider.accepts.pdf !== false });
    } catch (e) {
      if (!(e instanceof AttachmentError)) throw e;
      return sendJson(res, e.code === 'too_large' || e.code === 'image_too_large' ? 413 : 400, { error: e.code, file: e.file });
    }
    const files = attached.meta.map(m => ({ name: m.name, kind: m.kind, bytes: m.bytes }));
    if (busy.has(room)) {
      const other = runs.get(busy.get(room));
      return sendJson(res, 409, { error: 'busy', by: other ? other.name : null });
    }
    const runId = crypto.randomBytes(9).toString('base64url');
    const token = crypto.randomBytes(18).toString('base64url');
    const name = String(user.name || 'guest').slice(0, 40);
    busy.set(room, runId);
    runs.set(runId, { room, token, name, sid: body.sid || null, prompt: body.prompt, state: 'running', time: Date.now() });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      // no buffering by reverse proxies (nginx); the ALB passes the stream through
      'X-Accel-Buffering': 'no',
    });
    let open = true, done = false;
    const sse = (event, data) => { if (open) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    // comments keep idle proxies (ALB default: 60 s) from closing the stream
    const beat = setInterval(() => open && res.write(': ping\n\n'), 15_000);
    // the person who asked closed the tab or pressed stop: stop the model too
    const ctrl = new AbortController();
    res.on('close', () => { open = false; if (!done) ctrl.abort(); });

    const known = new Map(Object.entries(body.context.ids));
    const ops = [];
    const messages = [firstMessage(body, name, attached.blocks)];
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const toolCounts = {};
    let finalText = '', outcome = 'ok', error = null, steps = 0, stop = null;

    sse('start', { run: runId, token });
    await publish(room, { ev: 'start', run: runId, name, text: body.prompt, ...(files.length ? { files } : {}) });
    try {
      for (steps = 1; steps <= maxSteps; steps++) {
        const turn = await provider.turn({
          system: SYSTEM_PROMPT, tools: TOOLS, messages, signal: ctrl.signal,
          onText: t => sse('text', { t }),
        });
        for (const k in usage) usage[k] += turn.usage[k] || 0;
        messages.push({ role: 'assistant', content: turn.content });
        stop = turn.stop;
        const text = textOf(turn.content);
        if (text) { finalText = text; sse('text', { t: '\n' }); }
        if (stop === 'refusal') { outcome = 'refused'; break; }
        const calls = turn.content.filter(b => b.type === 'tool_use');
        if (!calls.length) break;
        const results = calls.map(call => {
          toolCounts[call.name] = (toolCounts[call.name] || 0) + 1;
          const result = (content, isError = false) => ({ type: 'tool_result', tool_use_id: call.id, content, ...(isError ? { is_error: true } : {}) });
          if (stop === 'max_tokens') {
            return result('Your output was cut off before this call was complete, so it was not run. Make smaller calls.', true);
          }
          const input = call.input && typeof call.input === 'object' ? call.input : {};
          if (call.name === 'search_shapes') {
            const found = searchShapes(input.query, Number(input.limit) || 10);
            sse('tool', { name: call.name, query: String(input.query || '').slice(0, 100) });
            return result(found.length ? JSON.stringify(found) : 'No shapes found. Try other or fewer English keywords.');
          }
          if (call.name === 'edit_cells') {
            const r = checkEditCells(input, known, ops.length);
            if (r.errors) {
              sse('tool', { name: call.name, rejected: r.errors.length });
              return result('Rejected, nothing of this call was kept:\n- ' + r.errors.join('\n- '), true);
            }
            ops.push(...r.ops);
            sse('tool', { name: call.name, ops: ops.length });
            return result(`Accepted ${r.ops.length} operations. The proposal now has ${ops.length} operations.`);
          }
          return result('Unknown tool ' + String(call.name).slice(0, 40), true);
        });
        messages.push({ role: 'user', content: results });
        if (steps === maxSteps) outcome = 'step_limit';
      }
    } catch (e) {
      const c = provider.classify(e);
      outcome = c.code === 'aborted' ? 'aborted' : 'error';
      error = c;
      log('AI run failed', room, runId, c.code, typeof e.status === 'number' ? 'status=' + e.status : '');
    } finally {
      done = true;
      busy.delete(room);
      clearInterval(beat);
    }

    const counts = { add: 0, update: 0, delete: 0 };
    for (const o of ops) counts[o.op]++;
    const r = runs.get(runId);
    if (outcome === 'ok' || outcome === 'step_limit') {
      if (ops.length) {
        r.state = 'proposed';
        sse('proposal', { run: runId, ops, text: finalText, counts });
        await publish(room, { ev: 'proposal', run: runId, name, text: finalText, counts });
      } else {
        r.state = 'done';
        sse('answer', { run: runId, text: finalText });
        await publish(room, { ev: 'answer', run: runId, name, text: finalText });
      }
    } else {
      r.state = 'done';
      const code = outcome === 'refused' ? 'refused' : error ? error.code : 'error';
      sse('error', { run: runId, code, retryable: !!(error && error.retryable) });
      await publish(room, { ev: 'error', run: runId, name, code });
    }
    await audit({ kind: 'run', run: runId, room, user: { sub: user.sub || null, name }, provider: provider.name, model: provider.model,
      ...(auditPrompts ? { prompt: body.prompt } : {}), prompt_chars: body.prompt.length,
      prompt_sha256: crypto.createHash('sha256').update(body.prompt).digest('hex'),
      diagram_cells: known.size, ...(attached.meta.length ? { attachments: attached.meta } : {}), steps: Math.min(steps, maxSteps), stop, usage, tools: toolCounts, ops: counts, outcome,
      ...(error ? { error: error.code } : {}) });
    sse('done', {});
    open = false;
    res.end();
  }

  // ---------- POST /api/rooms/:room/ai/:run (from the person who asked) ----------
  // preview: which existing cells the proposal changes / deletes (outlined for everybody)
  // applied / rejected: the decision
  async function report(req, res, { room, runId, user, body }) {
    const r = runs.get(runId);
    if (!r || r.room !== room) return sendJson(res, 404, { error: 'unknown run' });
    if (!body || typeof body.token !== 'string' || body.token.length !== r.token.length ||
        !crypto.timingSafeEqual(Buffer.from(body.token), Buffer.from(r.token))) return sendJson(res, 403, { error: 'forbidden' });
    const action = body.action;
    const idList = v => Array.isArray(v) && v.length <= 2000 && v.every(s => typeof s === 'string' && s.length <= 200) ? v : [];
    const ids = body.ids && typeof body.ids === 'object' ? body.ids : {};
    const page = typeof body.page === 'string' && body.page.length <= 200 ? body.page : null;
    const n = v => (Number.isInteger(v) && v >= 0 && v < 1e6 ? v : 0);
    if (action === 'preview' && r.state === 'proposed') {
      broadcast(room, { t: 'ai', ev: 'preview', run: runId, name: r.name, page,
        ids: { update: idList(ids.update), delete: idList(ids.delete) } });
      return sendJson(res, 200, { ok: true });
    }
    if ((action === 'applied' || action === 'rejected') && r.state === 'proposed') {
      r.state = action;
      const c = body.counts || {};
      const counts = { add: n(c.add), update: n(c.update), delete: n(c.delete), skipped: n(c.skipped), kept: n(c.kept),
        conflicts: n(c.conflicts) };
      await publish(room, { ev: action, run: runId, name: r.name, page,
        ...(action === 'applied' ? { counts, ids: { add: idList(ids.add), update: idList(ids.update) } } : {}) });
      await audit({ kind: 'decision', run: runId, room, user: { sub: user.sub || null, name: String(user.name || '').slice(0, 40) },
        decision: action, ...(action === 'applied' ? { counts } : {}) });
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 409, { error: 'not pending' });
  }

  // The person who asked left the room: their proposal can no longer be applied.
  function onLeave(room, sid) {
    for (const [id, r] of runs) {
      if (r.room === room && r.sid === sid && r.state === 'proposed') {
        r.state = 'expired';
        publish(room, { ev: 'expired', run: id, name: r.name });
      }
    }
  }

  return {
    enabled: !!provider,
    config: () => ({ enabled: !!provider, provider: provider ? provider.name : null, model: provider ? provider.model : null,
      // what the browser may attach (checked again here)
      files: provider ? { max: LIMITS.files, totalBytes: LIMITS.totalBytes, imageBytes: LIMITS.imageBytes,
        pdf: !provider.accepts || provider.accepts.pdf !== false } : null }),
    chat: async room => (await chatOf(room)).slice(-100),
    run, report, onLeave,
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}
