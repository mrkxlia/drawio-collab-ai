// AI gateway: runs the model with the tools for one request and streams the
// result to the person who asked (server-sent events). The model only
// proposes edits; the proposal goes to that person's browser, which shows a
// preview and applies it as a normal (undoable, synced) edit once they
// approve. Everybody in the room sees the shared AI chat and which cells a
// proposal touches (over the room's WebSocket).
//
// The provider, the system prompt, the tools, the model and its limits are
// fixed here; the browser only sends the request text and the diagram.
import { ChatFiles, pruneAudit } from './logfiles.mjs';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { TOOLS, checkEditCells } from './tools.mjs';
import { searchShapes, shapeCount } from './shapes.mjs';
import { SYSTEM_PROMPT, FACILITATION_PROMPT } from './prompt.mjs';
import { Sessions, SESSION_TOOL, newSession, applySessionUpdate, sessionBlock } from './facilitation.mjs';
import { checkAttachmentList, AttachmentError, LIMITS } from './attachments.mjs';
import { readAttachments } from './sandbox.mjs';
import { priceFor, costOf } from './pricing.mjs';
import { Limits } from './limits.mjs';
import { preparePdfs, viewPages, VIEW_PAGES_TOOL, convertOffice } from './documents.mjs';
import { officeConverter } from './office.mjs';
import { pdfSupport } from './pdf.mjs';
import { layoutIssues, layoutMessage, parentCycle } from './layout.mjs';
import { loadAdminSettings, instructionsBlock, RoomInstructions, MAX_ROOM } from './custom.mjs';

const MAX_STEPS_DEFAULT = 8;
const CHAT_KEEP = 200;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const RUN_TTL_MS = 60 * 60 * 1000;

export async function createAi(env, { dataDir, log = () => {}, testHooks = false, broadcast = () => {} }) {
  const kind = (env.AI_PROVIDER || (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN ? 'anthropic' : 'off')).toLowerCase();
  let provider = null;
  try {
    if (kind === 'anthropic' || kind === 'bedrock' || kind === 'foundry') {
      const { createClaudeProvider } = await import('./anthropic.mjs');
      provider = await createClaudeProvider(env, { bedrock: kind === 'bedrock', foundry: kind === 'foundry' });
    } else if (kind === 'bedrock-converse') {
      const { createConverseProvider } = await import('./converse.mjs');
      provider = await createConverseProvider(env);
    } else if (kind === 'foundry-gpt') {
      const { createFoundryGptProvider } = await import('./responses.mjs');
      provider = createFoundryGptProvider(env);
    } else if (kind === 'openai' || kind === 'gpt' || kind === 'gemini') {
      const { createOpenAiProvider } = await import('./openai-compat.mjs');
      provider = createOpenAiProvider(env, { preset: kind === 'openai' ? null : kind });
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
  // what may be attached, narrowed by AI_ATTACHMENTS=image,pdf | image | none (a model without vision, ...)
  if (provider && env.AI_ATTACHMENTS != null) {
    const want = String(env.AI_ATTACHMENTS).split(',').map(x => x.trim().toLowerCase());
    const base = provider.accepts || { image: true, pdf: true };
    provider.accepts = { image: base.image !== false && want.includes('image'), pdf: base.pdf !== false && want.includes('pdf') };
  }
  const price = provider ? priceFor(provider.model, env) : { price: null, source: null };
  // what the AI may cost per day (ADR 0027); a wrong setting turns the AI off, not the limit
  let limits = null;
  if (provider) {
    try { limits = await new Limits(env, { dataDir, price: price.price, maxOutput: provider.maxTokens, log }).load(); } catch (e) {
      log('AI disabled:', e.message);
      provider = null;
    }
  }
  // PDFs: as they are (Claude) or turned into page text and images here (any model)
  const pdfLib = await pdfSupport();
  // Office files also to PDF (slides and pages as images; old formats readable)
  const converter = pdfLib.text ? officeConverter(env) : null;
  // (AI_ATTACHMENTS without "pdf" turns PDFs off either way)
  const pdfOff = env.AI_ATTACHMENTS != null && !String(env.AI_ATTACHMENTS).split(',').map(x => x.trim().toLowerCase()).includes('pdf');
  const canTakePdf = !!provider && !pdfOff && (provider.accepts?.pdf !== false || pdfLib.text);
  const jpyPerUsd = Number(env.AI_JPY_PER_USD) > 0 ? Number(env.AI_JPY_PER_USD) : null;
  if (provider) log(`AI enabled: provider=${provider.name} model=${provider.model}${provider.endpoint ? ` endpoint=${provider.endpoint}` : ''} shapes=${shapeCount()} price=${price.price ? price.price.join('/') + ' USD/MTok (' + price.source + ')' : 'unknown'}`);
  if (provider) {
    const usd = n => (n ? '$' + n : 'none');
    log(`AI limits per day: all=${usd(limits.all)} person=${usd(limits.user)}`);
    if (!price.price && (limits.all || limits.user)) log('AI limits: the price of this model is not known, counting it as 3 USD (input) / 15 USD (output) per million tokens. Set AI_PRICE (0,0 for a free local model)');
  }

  const maxSteps = Number(env.AI_MAX_STEPS || MAX_STEPS_DEFAULT);
  // the longest request text (AI_PROMPT_MAX_CHARS, 4,000 to 100,000; 4,000 by default).
  // Long documents go better as attachments: they are read as data, used for
  // one request only, and not shown in everybody's chat (docs/COPILOT-NOTEBOOK.md)
  const promptMax = promptMaxOf(env.AI_PROMPT_MAX_CHARS, log);
  const auditPrompts = env.AI_AUDIT_PROMPTS !== '0';
  const busy = new Map();  // room -> run id being generated (one at a time per room)
  const runs = new Map();  // run id -> { room, token, name, sid, prompt, state, time }
  const chats = new Map(); // room -> recent chat entries
  const chatDir = path.join(dataDir, 'ai', 'chat');
  // a chat file is written anew with its last entries past AI_CHAT_FILE_KB
  const chatFiles = new ChatFiles(chatDir, { maxBytes: Number(env.AI_CHAT_FILE_KB || 1024) * 1024, log });
  const sessions = new Sessions(dataDir); // facilitation mode (one per room)
  // instructions after the system prompt (admin and room) and the preset requests (ADR 0024)
  const admin = loadAdminSettings(env, log);
  const roomInstr = new RoomInstructions(dataDir);
  if (provider && admin.instructions) log(`AI admin instructions: ${admin.instructions.length} characters`);
  async function systemFor(room, facilitating) {
    const r = await roomInstr.get(room);
    return (facilitating ? SYSTEM_PROMPT + FACILITATION_PROMPT : SYSTEM_PROMPT) + instructionsBlock(admin.instructions, r && r.text);
  }
  // the layout check after the model's answer: how many times per request (0 = off)
  const layoutChecks = Math.max(0, Math.min(3, Number(env.AI_LAYOUT_CHECKS ?? 1) || 0));
  const auditDir = path.join(dataDir, 'audit');
  // audit files older than AI_AUDIT_KEEP_DAYS days are deleted (0: kept)
  const auditKeepDays = Number(env.AI_AUDIT_KEEP_DAYS || 0);
  const prune = () => pruneAudit(auditDir, auditKeepDays).then(gone => { if (gone.length) log('audit files deleted', gone.length); });
  prune();
  setInterval(prune, 6 * 3_600_000).unref();

  // ---------- shared chat ----------
  // keep: false = only reading (a room that does not exist must not stay in memory)
  async function chatOf(room, keep = true) {
    let list = chats.get(room);
    if (!list) {
      list = [];
      try {
        const lines = (await fs.readFile(path.join(chatDir, room + '.jsonl'), 'utf8')).split('\n').filter(Boolean);
        for (const l of lines.slice(-CHAT_KEEP)) { try { list.push(JSON.parse(l)); } catch { /* skip */ } }
      } catch { /* none yet */ }
      // somebody else may have loaded it meanwhile
      if (chats.has(room)) return chats.get(room);
      if (keep) chats.set(room, list);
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
    await chatFiles.append(room, e, () => list.slice());
  }

  // AI_AUDIT_STDOUT=1: each record also as one line on stdout ("AUDIT {json}"),
  // for CloudWatch Logs when DATA_DIR does not survive (ECS Fargate without EFS)
  const auditStdout = env.AI_AUDIT_STDOUT === '1';
  async function audit(rec) {
    if (auditStdout) process.stdout.write('AUDIT ' + JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n');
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
    if (typeof b.prompt !== 'string' || !b.prompt.trim() || b.prompt.length > promptMax) return `prompt must be 1-${promptMax} characters`;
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
    if (b.reading != null && b.reading !== 'auto' && b.reading !== 'images') return 'bad reading';
    // starts a facilitation session: { goal }
    if (b.facilitate != null && (typeof b.facilitate !== 'object' || typeof b.facilitate.goal !== 'string' ||
        !b.facilitate.goal.trim() || b.facilitate.goal.length > 1000 ||
        (b.facilitate.replace !== undefined && typeof b.facilitate.replace !== 'boolean'))) return 'bad facilitate';
    return checkAttachmentList(b.attachments);
  }

  const xmlText = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function firstMessage(b, name, attached, session = null) {
    const c = b.context;
    let text = (session ? sessionBlock(session) + '\n' : '') + `<diagram page="${xmlText(c.pageName).replace(/"/g, '&quot;')}" cells="${Object.keys(c.ids).length}">\n` +
      c.text + '\n</diagram>\n';
    if (c.selection && c.selection.length) text += `<selection>${c.selection.join(' ')}</selection>\n`;
    if (b.history && b.history.length) {
      text += '<recent_chat>\n' + b.history.map(h => `${xmlText(h.name).slice(0, 60)}: ${xmlText(h.text)}`).join('\n') + '\n</recent_chat>\n';
    }
    text += `\nRequest from ${xmlText(name).slice(0, 60)}:\n${b.prompt}`;
    // said again next to the request: some models (gpt-oss) answered in English otherwise
    text += '\n\n(Write your answer in the language of this request.)';
    // documents first, then the diagram and the request
    return { role: 'user', content: [...attached, { type: 'text', text }] };
  }

  const textOf = content => content.filter(b => b.type === 'text').map(b => b.text).join('');

  // Reads the attachments and turns PDFs into page text (+ images); null after
  // an error response. reading: "auto" (text, images on request) or "images"
  // (Claude: the PDF as it is; others: images of the first pages). AI_DOC_READING
  // sets the default; AI_DOC_READING=native always sends PDFs as they are (Claude).
  const defaultReading = env.AI_DOC_READING === 'images' || env.AI_DOC_READING === 'native' ? 'images' : 'auto';
  async function readFiles(res, body) {
    try {
      const attached = await readAttachments(body.attachments, { pdf: !provider.accepts || provider.accepts.pdf !== false,
        image: !provider.accepts || provider.accepts.image !== false, office: !!converter && canTakePdf });
      attached.blocks = await convertOffice(attached.blocks, converter, { canReadPdf: !provider.accepts || provider.accepts.pdf !== false });
      if (!canTakePdf) {
        const i = attached.meta.findIndex(m => m.kind === 'pdf');
        if (i >= 0) throw new AttachmentError('pdf_unsupported', attached.meta[i].name);
      }
      const pdfs = await preparePdfs(attached.blocks, {
        reading: env.AI_DOC_READING === 'native' ? 'images' : body.reading || defaultReading,
        canReadPdf: !provider.accepts || provider.accepts.pdf !== false,
        canSeeImages: !provider.accepts || provider.accepts.image !== false,
      });
      for (const m of pdfs.meta) Object.assign(attached.meta[m.index - 1], { reading: m.reading, ...(m.pages ? { pages: m.pages } : {}) });
      return { blocks: pdfs.blocks, meta: attached.meta, docs: pdfs.docs };
    } catch (e) {
      if (!(e instanceof AttachmentError)) throw e;
      sendJson(res, e.code === 'too_large' || e.code === 'image_too_large' ? 413 : 400, { error: e.code, file: e.file });
      return null;
    }
  }

  // 429 after a daily limit was reached: { error: limit_all | limit_user, limit, resetAt }
  function refuseLimit(room, user, key, r) {
    if (!limits.firstRefusal(key, r.error)) return;
    log('AI limit reached', r.error, r.limit + ' USD', room);
    audit({ kind: 'limit', room, user: { sub: user.sub || null, name: String(user.name || 'guest').slice(0, 40) }, limit: r.error, usd: r.limit });
  }
  // a call that was cut off is billed by the provider although its usage never arrives
  const chargeHeld = code => (code === 'aborted' || code === 'timeout' ? null : false);

  // ---------- POST /api/rooms/:room/ai ----------
  async function run(req, res, { room, user, body, filesRead = () => {} }) {
    const bad = checkRequest(body);
    if (bad) return sendJson(res, bad === 'too_large' || bad === 'too_many_files' ? 413 : 400, { error: bad });
    const who = Limits.key(user);
    const over = limits.reached(who);
    if (over) { refuseLimit(room, user, who, over); return sendJson(res, 429, over); }
    const attached = await readFiles(res, body);
    if (!attached || res.destroyed) return; // (the person left while the files were read)
    filesRead();
    // facilitation mode: a new session (facilitate: { goal }) or the open one of the room
    let session = await sessions.get(room);
    // a session in progress is replaced only when the person saw it (replace: true)
    if (body.facilitate && session && !session.finished && body.facilitate.replace !== true) {
      return sendJson(res, 409, { error: 'session_open' });
    }
    if (body.facilitate) session = newSession(body.facilitate.goal, String(user.name || 'guest'));
    const facilitating = !!(session && !session.finished);
    let sessionChanged = !!body.facilitate;
    // the view_pages tool only when a PDF can be looked at page by page
    const tools = [...TOOLS, ...(attached.docs.length ? [VIEW_PAGES_TOOL] : []), ...(facilitating ? [SESSION_TOOL] : [])];
    const system = await systemFor(room, facilitating);
    let viewed = 0;
    let layoutLeft = layoutChecks, layoutFound = 0;
    const files = attached.meta.map(m => ({ name: m.name, kind: m.kind, bytes: m.bytes }));
    if (busy.has(room)) {
      const other = runs.get(busy.get(room));
      return sendJson(res, 409, { error: 'busy', by: other ? other.name : null });
    }
    const name = String(user.name || 'guest').slice(0, 40);
    const messages = [firstMessage(body, name, attached.blocks, facilitating ? session : null)];
    const tokens = estimateTokens(messages,
      attached.meta.map(m => (m.kind === 'pdf' && m.reading && m.reading !== 'native' ? { ...m, kind: 'pdf-converted' } : m)), body.attachments);
    // (again: others may have started while the files were read)
    let held = limits.hold(who, tokens);
    if (held.refused) { refuseLimit(room, user, who, held.refused); return sendJson(res, 429, held.refused); }
    const runId = crypto.randomBytes(9).toString('base64url');
    const token = crypto.randomBytes(18).toString('base64url');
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
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const toolCounts = {};
    let finalText = '', outcome = 'ok', error = null, steps = 0, stop = null, limited = null, estimated = false;

    sse('start', { run: runId, token });
    await publish(room, { ev: 'start', run: runId, name, text: body.prompt, ...(files.length ? { files } : {}), ...(body.facilitate ? { facilitate: true } : {}) });
    if (body.facilitate) {
      // everybody sees that a session started (its agenda follows from the model)
      await sessions.save(room, session);
      broadcast(room, { t: 'ai', ev: 'session', session });
    }
    try {
      for (steps = 1; steps <= maxSteps; steps++) {
        if (steps > 1) {
          held = limits.hold(who, tokens);
          if (held.refused) {
            // reached while it was working: what is there so far is shown
            limited = held.refused;
            refuseLimit(room, user, who, limited);
            if (ops.length || finalText) {
              outcome = 'step_limit';
              finalText += (finalText ? '\n\n' : '') + '（AI の 1 日の利用上限に達したため、途中で止めました）';
            } else { outcome = 'error'; error = { code: limited.error, retryable: false }; }
            break;
          }
        }
        const turn = await provider.turn({
          system, tools, messages, signal: ctrl.signal,
          onText: t => sse('text', { t }),
        });
        held.done(turn.usage);
        for (const k in usage) usage[k] += turn.usage[k] || 0;
        // tokens (and the estimated cost) so far, while it runs
        sse('usage', { usage, usd: costOf(usage, price.price) });
        messages.push({ role: 'assistant', content: turn.content });
        stop = turn.stop;
        const text = textOf(turn.content);
        if (text) { finalText = text; sse('text', { t: '\n' }); }
        if (stop === 'refusal') { outcome = 'refused'; break; }
        const calls = turn.content.filter(b => b.type === 'tool_use');
        if (!calls.length) {
          // the model is done: check the layout of what it proposes, and let it fix the problems once
          if (layoutLeft > 0 && ops.length && steps < maxSteps && stop !== 'max_tokens') {
            layoutLeft--;
            let issues = [];
            try { issues = layoutIssues(body.context.text, ops); } catch (e) { log('layout check failed', runId, e.message); }
            if (issues.length) {
              layoutFound += issues.length;
              sse('tool', { name: 'layout_check', issues: issues.length });
              messages.push({ role: 'user', content: [{ type: 'text', text: layoutMessage(issues) }] });
              continue;
            }
          }
          break;
        }
        const results = await Promise.all(calls.map(async call => {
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
            const knownBefore = new Map(known);
            const r = checkEditCells(input, known, ops.length);
            if (!r.errors) {
              const loop = parentCycle(body.context.text, [...ops, ...r.ops]);
              if (loop) {
                known.clear();
                for (const [k, v] of knownBefore) known.set(k, v);
                r.errors = [`"${loop}" would end up inside itself: a container cannot be put into its own content`];
              }
            }
            if (r.errors) {
              sse('tool', { name: call.name, rejected: r.errors.length });
              return result('Rejected, nothing of this call was kept:\n- ' + r.errors.join('\n- '), true);
            }
            ops.push(...r.ops);
            sse('tool', { name: call.name, ops: ops.length });
            return result(`Accepted ${r.ops.length} operations. The proposal now has ${ops.length} operations.`);
          }
          if (call.name === 'update_session' && facilitating) {
            const r = applySessionUpdate(session, input);
            if (r.error) return result(r.error, true);
            session = r.session;
            sessionChanged = true;
            sse('tool', { name: call.name });
            return result(`Saved. Step in progress: ${session.agenda[session.current] ? session.current + ' ' + session.agenda[session.current].title : 'none'}` +
              `; ${session.decisions.length} decisions, ${session.actions.length} action items${session.finished ? '; the session is finished' : ''}.`);
          }
          if (call.name === 'view_pages' && attached.docs.length) {
            const r = await viewPages(attached.docs, input, viewed).catch(() => ({ error: 'The pages could not be drawn.' }));
            if (r.error) return result(r.error, true);
            viewed += r.pages.length;
            sse('tool', { name: call.name, pages: r.pages });
            return result(r.content);
          }
          return result('Unknown tool ' + String(call.name).slice(0, 40), true);
        }));
        messages.push({ role: 'user', content: results });
        if (steps === maxSteps) outcome = 'step_limit';
      }
    } catch (e) {
      const c = provider.classify(e);
      // a call that was cut off is billed although its usage never arrives:
      // the guess the daily limit charges is also the cost shown and logged (R15)
      if (held.done) {
        if (chargeHeld(c.code) === null && held.guess) {
          const est = held.guess(e && e.partialUsage);
          if (held.done(est)) { // (not when the call had ended and something after it failed)
            for (const k in usage) usage[k] += est[k] || 0;
            estimated = true;
          }
        } else held.done(false);
      }
      outcome = c.code === 'aborted' ? 'aborted' : 'error';
      error = c;
      log('AI run failed', room, runId, c.code, typeof e.status === 'number' ? 'status=' + e.status : '');
      // an error of this server (not of the provider): its message and place, in the server log only
      if (c.code === 'internal') log('AI run error', runId, String(e && e.stack || e).split('\n').slice(0, 4).join(' | ').slice(0, 600));
    } finally {
      done = true;
      busy.delete(room);
      clearInterval(beat);
    }

    if (sessionChanged) {
      await sessions.save(room, session);
      broadcast(room, { t: 'ai', ev: 'session', session });
    }
    // what this run cost (an estimate from list prices; null when the model has no known price)
    const usd = costOf(usage, price.price);
    const spent = { usage: { ...usage }, usd, ...(estimated ? { estimated: true } : {}) };
    const counts = { add: 0, update: 0, delete: 0 };
    for (const o of ops) counts[o.op]++;
    const r = runs.get(runId);
    if (outcome === 'ok' || outcome === 'step_limit') {
      if (ops.length) {
        r.state = 'proposed';
        sse('proposal', { run: runId, ops, text: finalText, counts, ...spent });
        await publish(room, { ev: 'proposal', run: runId, name, text: finalText, counts, ...spent });
      } else {
        r.state = 'done';
        sse('answer', { run: runId, text: finalText, ...spent });
        await publish(room, { ev: 'answer', run: runId, name, text: finalText, ...spent });
      }
    } else {
      r.state = 'done';
      const code = outcome === 'refused' ? 'refused' : error ? error.code : 'error';
      sse('error', { run: runId, code, retryable: !!(error && error.retryable), ...spent });
      await publish(room, { ev: 'error', run: runId, name, code, ...spent });
    }
    await audit({ kind: 'run', run: runId, room, user: { sub: user.sub || null, name }, provider: provider.name, model: provider.model,
      ...(auditPrompts ? { prompt: body.prompt } : {}), prompt_chars: body.prompt.length,
      prompt_sha256: crypto.createHash('sha256').update(body.prompt).digest('hex'),
      diagram_cells: known.size, ...(attached.meta.length ? { attachments: attached.meta } : {}), ...(viewed ? { pages_viewed: viewed } : {}), steps: Math.min(steps, maxSteps), stop, usage, usd, ...(estimated ? { usage_estimated: true } : {}), ...(facilitating ? { facilitation: true } : {}), ...(layoutFound ? { layout_issues: layoutFound } : {}), ...(limited ? { limited: limited.error } : {}), tools: toolCounts, ops: counts, outcome,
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
        conflicts: n(c.conflicts), containers: n(c.containers), rerouted: n(c.rerouted) };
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

  // ---------- POST /api/rooms/:room/ai/estimate: what a request would cost, before sending it ----------
  // The same body as a run. Tokens: the provider's own count where it has one
  // (the Claude API), else an estimate from the content (PDF pages, images,
  // text); the cost is a range: reading everything once (written to the cache)
  // up to several tool round trips that read it again from the cache.
  const confirmUsd = Number(env.AI_CONFIRM_USD ?? 0.3);
  async function estimate(req, res, { room, body }) {
    const bad = checkRequest(body);
    if (bad) return sendJson(res, bad === 'too_large' || bad === 'too_many_files' ? 413 : 400, { error: bad });
    const attached = await readFiles(res, body);
    if (!attached) return;
    const messages = [firstMessage(body, 'x', attached.blocks)];
    const tools = attached.docs.length ? [...TOOLS, VIEW_PAGES_TOOL] : TOOLS;
    let tokens = null, exact = false;
    if (typeof provider.countTokens === 'function') {
      try { tokens = await provider.countTokens({ system: await systemFor(room, false), tools, messages }); exact = tokens != null; } catch { tokens = null; }
    }
    // PDFs still sent as they are (Claude, "images" reading) are counted by pages
    // (converted PDFs are already text and images in the messages)
    if (tokens == null) tokens = estimateTokens(messages,
      attached.meta.map(m => (m.kind === 'pdf' && m.reading && m.reading !== 'native' ? { ...m, kind: 'pdf-converted' } : m)), body.attachments);
    // page images the model may ask for (view_pages): a few pages in the upper estimate
    const extra = attached.docs.length ? 4 * 1300 : 0;
    const p = price.price;
    // input: reading it once (cache write) and again on up to six tool round trips
    // (cache reads); output: 2k to 20k tokens, and up to 40k tokens of growing
    // conversation (seen in real runs: a 51-page PDF cost $0.90). The question
    // before sending is about the input part: the output hardly depends on the files.
    const usd = p ? {
      input: (tokens * p[2] + 6 * tokens * p[3]) / 1e6,
      low: (tokens * p[2] + 2000 * p[1]) / 1e6,
      // plus the conversation that grows on each round trip (tool calls and results, not cached)
      high: (tokens * p[2] + 6 * tokens * p[3] + (40000 + extra) * p[0] + 20000 * p[1]) / 1e6,
    } : null;
    return sendJson(res, 200, { tokens, exact, usd, confirmUsd });
  }

  return {
    enabled: !!provider,
    config: () => ({ enabled: !!provider, provider: provider ? provider.name : null, model: provider ? provider.model : null,
      // the browser shows tokens and the estimated cost (priced: whether a list price is known)
      priced: !!price.price, ...(jpyPerUsd ? { jpyPerUsd } : {}),
      confirmUsd: Number(env.AI_CONFIRM_USD ?? 0.3),
      promptMax,
      presets: admin.presets, // preset requests (ADR 0024)
      // what the browser may attach (checked again here)
      files: provider ? { max: LIMITS.files, totalBytes: LIMITS.totalBytes, imageBytes: LIMITS.imageBytes,
        pdf: canTakePdf,
        // Office through the converter: old formats (.doc .xls .ppt) too
        office: !!converter && canTakePdf,
        image: !provider.accepts || provider.accepts.image !== false } : null }),
    chat: async room => (await chatOf(room, false)).slice(-100),
    session: room => sessions.get(room),
    instructions: room => roomInstr.get(room),
    adminInstructions: admin.instructions || null, // shown to the people of a room
    // POST /api/rooms/:room/ai/instructions { text }: the room's instructions ('' removes them)
    async setInstructions(req, res, { room, user, body }) {
      if (!body || typeof body.text !== 'string' || body.text.length > MAX_ROOM) return sendJson(res, 400, { error: `text must be at most ${MAX_ROOM} characters` });
      const by = String(user.name || 'guest').slice(0, 40);
      const v = await roomInstr.set(room, body.text, by);
      broadcast(room, { t: 'ai', ev: 'instructions', instructions: v, by });
      await audit({ kind: 'instructions', room, user: { sub: user.sub || null, name: by }, chars: v ? v.text.length : 0,
        ...(auditPrompts && v ? { text: v.text } : {}) });
      return sendJson(res, 200, { instructions: v });
    },
    // POST /api/rooms/:room/ai/session { action: 'end' }: ends the session without the AI
    async sessionAction(req, res, { room, user, body }) {
      const s = await sessions.get(room);
      if (!body || body.action !== 'end') return sendJson(res, 400, { error: 'bad action' });
      if (!s || s.finished) return sendJson(res, 404, { error: 'no session' });
      // a run in progress would save its own copy of the session afterwards
      if (busy.has(room)) return sendJson(res, 409, { error: 'busy' });
      const next = { ...s, finished: true, summary: s.summary || '', endedBy: String(user.name || 'guest').slice(0, 40) };
      await sessions.save(room, next);
      broadcast(room, { t: 'ai', ev: 'session', session: next });
      return sendJson(res, 200, { session: next });
    },
    run, report, onLeave, estimate,
    limits, // (test hook)
  };
}

// Tokens of a request without asking the provider: the system prompt and
// tools (about 3,000), text (CJK about one token per character, else about
// 3.5 characters per token), a PDF page about 1,800 (Claude reads its text
// and an image of it; 51 pages measured 93k), an image about 1,600.
export const PROMPT_MAX_DEFAULT = 4000, PROMPT_MAX_LIMIT = 100_000;
// AI_PROMPT_MAX_CHARS -> the longest request text; out of range or not a number -> the default
export function promptMaxOf(v, log = () => {}) {
  if (v == null || v === '') return PROMPT_MAX_DEFAULT;
  const n = Math.floor(Number(v));
  if (Number.isFinite(n) && n >= PROMPT_MAX_DEFAULT && n <= PROMPT_MAX_LIMIT) return n;
  log(`AI_PROMPT_MAX_CHARS: expected a number from ${PROMPT_MAX_DEFAULT} to ${PROMPT_MAX_LIMIT}; ${PROMPT_MAX_DEFAULT} is used`);
  return PROMPT_MAX_DEFAULT;
}

export function estimateTokens(messages, meta = [], raw = []) {
  let t = 3000;
  const text = s => {
    const cjk = (s.match(/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/g) || []).length;
    return cjk + Math.ceil((s.length - cjk) / 3.5);
  };
  for (const m of messages) for (const b of m.content) {
    if (b.type === 'text') t += text(b.text);
    else if (b.type === 'image') t += 1600;
  }
  meta.forEach((a, i) => {
    if (a.kind !== 'pdf') return;
    const bytes = Buffer.from((raw[i] && raw[i].data) || '', 'base64').toString('latin1');
    const pages = (bytes.match(/\/Type\s*\/Page(?![s\w])/g) || []).length ||
      Math.max(0, ...[...bytes.matchAll(/\/Count\s+(\d+)/g)].map(m => Number(m[1]))) || Math.ceil(a.bytes / 90_000);
    t += pages * 1800;
  });
  return t;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}
