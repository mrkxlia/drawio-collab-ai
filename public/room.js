// Parent page: hosts draw.io in embed mode (same origin) and shows the room
// status, participants (click one to follow them), sharing, version history
// and notices from the sync client.
(async function () {
  const room = location.pathname.split('/').pop();
  const params = new URLSearchParams(location.search);
  const key = params.get('k') || '';
  const $ = id => document.getElementById(id);
  let name = params.get('name');

  const LABELS = { loading: '読み込み中', connecting: '接続中', online: 'オンライン',
    offline: 'オフライン', reconnecting: '再接続中', idle: '休止中（操作すると再接続）',
    unauthorized: 'ログインの有効期限が切れました。ページを再読み込みしてください',
    forbidden: 'このリンクでは開けません',
    outdated: 'draw.io が更新されました。ページを再読み込みしてください' };
  const setState = s => { $('state').dataset.s = s; $('state').textContent = LABELS[s] || s; };

  $('room').textContent = 'ルーム: ' + room;
  const q = (extra = {}) => {
    const u = new URLSearchParams(extra);
    if (key) u.set('k', key);
    if (params.get('view') === '1') u.set('view', '1');
    return u.toString();
  };

  // ---------- who am I, and what may I do here ----------
  try {
    const me = await fetch('/api/me').then(r => r.ok ? r.json() : null);
    if (me && me.name && !params.get('name')) name = me.name;
  } catch { /* ignore */ }
  if (!name) {
    try { name = localStorage.getItem('collab-name'); } catch { /* ignore */ }
    name = name || prompt('表示名を入力してください') || 'guest';
    try { localStorage.setItem('collab-name', name); } catch { /* ignore */ }
  }
  let accessInfo;
  try {
    const r = await fetch(`/api/rooms/${room}/access?${q()}`, { cache: 'no-store' });
    if (r.status === 401) return setState('unauthorized');
    if (r.status === 403) return setState('forbidden');
    accessInfo = await r.json();
  } catch {
    accessInfo = { role: params.get('view') === '1' ? 'view' : 'edit', links: null };
  }
  const view = accessInfo.role === 'view';
  let links = accessInfo.links;
  $('share').hidden = !links;
  if (!view) $('versionForm').hidden = false;

  // ---------- editor ----------
  const iframe = $('editor');
  const collab = () => iframe.contentWindow && iframe.contentWindow.__collab;
  const qs = new URLSearchParams({
    embed: '1', proto: 'json', spin: '1', libraries: '1', noSaveBtn: '1', noExitBtn: '1',
    saveAndExit: '0', stealth: '1', lang: params.get('lang') || 'ja', room, name,
    // sidebar libraries for infra / cloud diagrams
    libs: 'general;basic;arrows2;aws4;azure2;gcp2;network;cisco19;kubernetes',
  });
  if (key) qs.set('k', key);
  if (view) { qs.set('view', '1'); qs.set('chrome', '0'); }
  if (params.get('collabIdle')) qs.set('collabIdle', params.get('collabIdle'));
  iframe.src = '/drawio/index.html?' + qs;

  let unsent = 0, mySid = null, following = null;
  window.addEventListener('message', e => {
    if (e.source !== iframe.contentWindow || e.origin !== location.origin) return;
    let msg;
    try { msg = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
    if (msg.event === 'init') {
      // Blank document; the sync client replaces it with the room's state.
      iframe.contentWindow.postMessage(JSON.stringify({ action: 'load', xml: '', autosave: 0, title: room }), location.origin);
    } else if (msg.collab === 'status') {
      unsent = msg.pending;
      mySid = msg.sid;
      following = msg.following;
      if (msg.links) { links = msg.links; $('share').hidden = false; }
      setState(msg.state);
      renderPeers(msg.peers || []);
    } else if (msg.collab === 'notice') {
      if (msg.kind === 'lost') {
        toast(msg.text, msg.restorable && !view ? [['元に戻す', () => {
          const n = collab() && collab().restoreLost();
          toast(n ? n + ' 個の図形を復元しました（Ctrl+Z で取り消し）' : '復元できる図形はありません');
        }]] : [], 'warn', 15000);
      } else {
        toast(msg.text);
      }
    } else if (msg.collab === 'ai') {
      onAiEvent(msg.msg || {});
    } else if (msg.collab === 'history') {
      if (!$('history').hidden) loadHistory();
    } else if (msg.collab === 'version') {
      toast(msg.ok ? `版「${msg.version.label}」を保存しました` : '版を保存できませんでした', [], msg.ok ? '' : 'warn');
      if (!$('history').hidden) loadHistory();
    }
  });

  function renderPeers(peers) {
    $('peers').replaceChildren(...peers.map(p => {
      const me = p.sid === mySid;
      const el = document.createElement(me ? 'span' : 'button');
      el.className = 'peer' + (p.sid === following ? ' following' : '') + (me ? ' me' : '');
      el.style.background = p.color;
      el.textContent = p.name + (p.viewer ? '（閲覧）' : '');
      el.dataset.sid = p.sid;
      if (me) {
        el.title = 'あなた';
      } else {
        el.type = 'button';
        el.title = p.sid === following ? 'クリックで追従をやめる' : 'クリックでこの人の画面に追従';
        el.setAttribute('aria-pressed', String(p.sid === following));
        el.onclick = () => collab() && collab().follow(p.sid === following ? null : p.sid);
      }
      return el;
    }));
  }

  // Warn before leaving while edits have not reached the server yet.
  window.addEventListener('beforeunload', e => {
    if (unsent > 0) { e.preventDefault(); e.returnValue = ''; }
  });

  // ---------- toasts ----------
  function toast(text, actions = [], kind = '', ms = 6000) {
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    const span = document.createElement('span');
    span.textContent = text;
    el.append(span);
    const close = () => el.remove();
    for (const [label, fn] of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.onclick = () => { close(); fn(); };
      el.append(b);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.setAttribute('aria-label', '閉じる');
    x.onclick = close;
    el.append(x);
    $('toasts').append(el);
    setTimeout(close, ms);
  }

  // ---------- share ----------
  $('share').onclick = () => {
    const rows = [];
    const add = (label, path) => {
      const row = document.createElement('div');
      row.className = 'link-row';
      const l = document.createElement('label');
      l.textContent = label;
      const box = document.createElement('div');
      const input = document.createElement('input');
      input.readOnly = true;
      input.value = new URL(path, location.origin).href;
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'コピー';
      b.onclick = async () => {
        try { await navigator.clipboard.writeText(input.value); b.textContent = 'コピーしました'; }
        catch { input.select(); }
      };
      box.append(input, b);
      row.append(l, box);
      rows.push(row);
    };
    if (links.edit) add('編集できるリンク', links.edit);
    if (links.view) add('閲覧だけのリンク', links.view);
    $('shareLinks').replaceChildren(...rows);
    $('shareHint').textContent = accessInfo.access === 'link'
      ? 'リンクを知っている人だけが開けます。閲覧リンクでは編集できません（サーバーが拒否します）。'
      : 'このサーバーは公開モードです。ルーム名を知っていれば誰でも編集できます（ACCESS_MODE=link で制限できます）。';
    $('shareDialog').showModal();
  };

  // ---------- version history ----------
  const fmt = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
  function toggleHistory(open) {
    $('history').hidden = !open;
    $('historyBtn').setAttribute('aria-expanded', String(open));
    if (open) { toggleAi(false); loadHistory(); }
  }
  $('historyBtn').onclick = () => toggleHistory($('history').hidden);
  $('historyClose').onclick = () => toggleHistory(false);

  async function loadHistory() {
    let versions = [];
    try {
      const r = await fetch(`/api/rooms/${room}/history?${q()}`, { cache: 'no-store' });
      versions = (await r.json()).versions || [];
    } catch { /* ignore */ }
    const list = $('versions');
    if (!versions.length) {
      const li = document.createElement('li');
      li.className = 'hint';
      li.textContent = 'まだ版はありません';
      return list.replaceChildren(li);
    }
    list.replaceChildren(...versions.map(v => {
      const li = document.createElement('li');
      li.dataset.version = v.id;
      const when = document.createElement('span');
      when.className = 'when';
      when.textContent = fmt.format(new Date(v.time));
      li.append(when);
      if (v.label) {
        const l = document.createElement('span');
        l.className = 'label';
        l.textContent = v.label;
        li.append(l);
      }
      const row = document.createElement('div');
      row.className = 'row';
      if (!view) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = 'この版に戻す';
        b.onclick = () => restore(v);
        row.append(b);
      }
      const a = document.createElement('a');
      a.href = `/api/rooms/${room}/history/${v.id}?${q()}`;
      a.textContent = 'ダウンロード';
      row.append(a);
      li.append(row);
      return li;
    }));
  }

  async function restore(v) {
    try {
      const xml = await fetch(`/api/rooms/${room}/history/${v.id}?${q()}`, { cache: 'no-store' }).then(r => {
        if (!r.ok) throw new Error(r.status);
        return r.text();
      });
      const ok = collab() && collab().restoreVersion(xml);
      toast(ok ? `${fmt.format(new Date(v.time))} の版に戻しました（Ctrl+Z で取り消し）` : '戻せませんでした',
        [], ok ? '' : 'warn');
    } catch {
      toast('版を読み込めませんでした', [], 'warn');
    }
  }

  $('versionForm').onsubmit = async e => {
    e.preventDefault();
    const label = $('versionLabel').value.trim();
    if (!label || !collab()) return;
    await collab().saveVersion(label);
    $('versionLabel').value = '';
  };

  // ---------- AI chat ----------
  // The chat is shared by the room (the server sends every entry to
  // everybody). The person who asks gets the model's text as it is written
  // and the proposal; it is shown as a preview and applied only when they
  // press "適用する" (as one undoable edit, saved as a version).
  const aiRuns = new Map(); // run -> { el, mine, ctx, token, prompt, state }
  let aiCtrl = null;
  let aiLoaded = false;
  const AI_ERRORS = {
    rate_limited: 'AI が混み合っています。少し待ってからもう一度送ってください',
    auth: 'AI の認証に失敗しました（サーバーの設定を確認してください）',
    refused: 'AI がこの依頼を断りました',
    aborted: '停止しました',
    connection: 'AI に接続できませんでした',
    upstream: 'AI 側でエラーが起きました。もう一度送ってください',
    bad_request: 'この依頼は処理できませんでした',
  };

  try {
    const cfg = await fetch('/api/config', { cache: 'no-store' }).then(r => r.json());
    if (cfg.ai && cfg.ai.enabled) {
      $('aiBtn').hidden = false;
      $('aiBtn').title = 'AI アシスタント（' + (cfg.ai.model || cfg.ai.provider) + '）';
      if (!view) $('aiForm').hidden = false;
    }
  } catch { /* no AI */ }

  function toggleAi(open) {
    $('ai').hidden = !open;
    $('aiBtn').setAttribute('aria-expanded', String(open));
    if (open) {
      $('history').hidden = true;
      $('historyBtn').setAttribute('aria-expanded', 'false');
      if (!aiLoaded) loadAiChat();
      updateAiTarget();
      if (!view) $('aiInput').focus();
    }
  }
  $('aiBtn').onclick = () => toggleAi($('ai').hidden);
  $('aiClose').onclick = () => toggleAi(false);

  async function loadAiChat() {
    aiLoaded = true;
    try {
      const r = await fetch(`/api/rooms/${room}/ai/chat?${q()}`, { cache: 'no-store' });
      const { entries } = await r.json();
      for (const e of entries || []) onAiEvent(e, true);
    } catch { /* ignore */ }
  }

  function updateAiTarget() {
    let n = 0;
    try { n = collab().ui.editor.graph.getSelectionCount(); } catch { /* not ready */ }
    $('aiTarget').textContent = n ? `選択中の ${n} 個の図形を対象にします（選択を外すとページ全体）` : '表示中のページ全体を対象にします';
  }
  $('aiInput').addEventListener('focus', updateAiTarget);

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const scrollChat = () => { const l = $('aiLog'); l.scrollTop = l.scrollHeight; };
  const countsText = c => [c.add ? `追加 ${c.add}` : '', c.update ? `変更 ${c.update}` : '', c.delete ? `削除 ${c.delete}` : '']
    .filter(Boolean).join('・') || '変更なし';

  // One chat item per run: the request, then the AI's answer and its state.
  function runItem(run, e) {
    let r = aiRuns.get(run);
    if (!r) { r = { mine: false }; aiRuns.set(run, r); }
    if (!r.el) {
      const li = el('li', 'ai-run');
      li.dataset.run = run;
      const ask = el('div', 'ai-ask');
      ask.append(el('span', 'who', (e && e.name) || ''), el('span', 'text', (e && e.text) || r.prompt || ''));
      const ans = el('div', 'ai-answer');
      ans.append(el('span', 'who', 'AI'), el('span', 'text', ''), el('div', 'ai-status'), el('div', 'ai-actions'));
      li.append(ask, ans);
      $('aiLog').append(li);
      r.el = li;
    }
    return r;
  }
  const setText = (r, t) => { r.el.querySelector('.ai-answer .text').textContent = t; scrollChat(); };
  const setStatus = (r, t, kind = '') => {
    const s = r.el.querySelector('.ai-status');
    s.textContent = t;
    s.dataset.kind = kind;
    scrollChat();
  };

  function setActions(run) {
    const r = aiRuns.get(run);
    if (!r || !r.el) return;
    const box = r.el.querySelector('.ai-actions');
    box.replaceChildren();
    if (!r.mine || r.state !== 'proposed' || !collab() || !collab().ai.hasProposal(run)) return;
    const apply = el('button', 'primary', '適用する');
    apply.type = 'button';
    apply.onclick = () => applyProposal(run);
    const no = el('button', '', 'やめる');
    no.type = 'button';
    no.onclick = () => rejectProposal(run);
    const show = el('button', '', 'プレビュー');
    show.type = 'button';
    show.onclick = () => collab().ai.showPreview(run);
    box.append(apply, no, show);
  }

  // Entries from the server (live over the WebSocket, or the stored chat).
  function onAiEvent(e, stored = false) {
    if (!e || typeof e.run !== 'string') return;
    if (e.ev === 'start') {
      const r = runItem(e.run, e);
      if (!r.state) { r.state = stored ? 'unknown' : 'running'; if (!stored) setStatus(r, '考えています…'); }
      return;
    }
    const r = runItem(e.run, null);
    if (e.ev === 'proposal') {
      setText(r, e.text || '');
      if (r.state !== 'applied' && r.state !== 'rejected') {
        r.state = 'proposed';
        setStatus(r, `提案: ${countsText(e.counts || {})}` + (r.mine ? '' : `（${e.name} さんが確認中）`));
      }
      setActions(e.run);
    } else if (e.ev === 'answer') {
      r.state = 'done';
      setText(r, e.text || '');
      setStatus(r, '');
    } else if (e.ev === 'applied') {
      r.state = 'applied';
      const c = e.counts || {};
      let t = `${e.name} さんが適用しました（${countsText(c)}）`;
      if (c.kept) t += `。同時に編集された ${c.kept} 個は削除せずに残しました`;
      if (c.skipped) t += `。${c.skipped} 個は他の人が先に削除していたため反映されませんでした`;
      if (c.conflicts) t += `。確認中に他の人も変更していた ${c.conflicts} 個は、AI の変更を重ねました（色などのスタイルはキーごとに両方残ります）`;
      setStatus(r, t, 'ok');
      setActions(e.run);
    } else if (e.ev === 'rejected') {
      r.state = 'rejected';
      setStatus(r, `${e.name} さんが取りやめました`);
      setActions(e.run);
    } else if (e.ev === 'expired') {
      r.state = 'expired';
      setStatus(r, `${e.name} さんが退出したため、この提案は適用されませんでした`);
      setActions(e.run);
    } else if (e.ev === 'error') {
      r.state = 'error';
      setStatus(r, AI_ERRORS[e.code] || 'AI でエラーが起きました', 'warn');
    }
  }

  async function report(run, body) {
    const r = aiRuns.get(run);
    if (!r || !r.token) return;
    try {
      await fetch(`/api/rooms/${room}/ai/${run}?${q({ name })}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: r.token, ...body }) });
    } catch { /* the chat just misses this entry */ }
  }

  async function applyProposal(run) {
    const r = aiRuns.get(run);
    const res = collab() && collab().ai.apply(run);
    if (!res) { toast('この提案は適用できません（接続を確認してください）', [], 'warn'); return; }
    r.state = 'applied';
    setActions(run);
    await report(run, { action: 'applied', page: res.page, counts: res.counts, ids: res.ids });
    // keep the state after the AI's change as a version
    collab().saveVersion(('AI: ' + (r.prompt || '')).slice(0, 60));
    toast('AI の提案を適用しました（Ctrl+Z で取り消せます）');
  }

  async function rejectProposal(run) {
    const r = aiRuns.get(run);
    collab() && collab().ai.discard(run);
    r.state = 'rejected';
    setActions(run);
    await report(run, { action: 'rejected' });
  }

  // Reads the server-sent events of the response.
  async function* events(res) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let ev = 'message', data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (data) { try { yield [ev, JSON.parse(data)]; } catch { /* skip */ } }
      }
    }
  }

  async function ask(prompt) {
    const c = collab();
    const ctx = c && c.ai && c.ai.context();
    if (!ctx) { toast('図の準備ができていません。接続を確認してください', [], 'warn'); return; }
    if (ctx.error === 'too_large') {
      toast(`図が大きすぎます（${ctx.cells} 個）。対象の図形を選択してから依頼してください`, [], 'warn', 10000);
      return;
    }
    // the last few requests and answers, so that "もう少し大きく" works
    const history = [];
    for (const [, r] of aiRuns) {
      if (!r.el) continue;
      const q1 = r.el.querySelector('.ai-ask .text').textContent;
      const a1 = r.el.querySelector('.ai-answer .text').textContent;
      if (q1) history.push({ name: r.el.querySelector('.ai-ask .who').textContent, text: q1.slice(0, 1000) });
      if (a1) history.push({ name: 'AI', text: a1.slice(0, 1000) });
    }
    aiCtrl = new AbortController();
    $('aiSend').disabled = true;
    $('aiStop').hidden = false;
    let run = null;
    try {
      const res = await fetch(`/api/rooms/${room}/ai?${q({ name })}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: aiCtrl.signal,
        body: JSON.stringify({ prompt, sid: mySid, history: history.slice(-6),
          context: { text: ctx.text, ids: ctx.ids, selection: ctx.selection, pageName: ctx.pageName } }),
      });
      if (res.status === 409) {
        const b = await res.json().catch(() => ({}));
        toast(b.by ? `${b.by} さんの AI 依頼が実行中です。終わってから送ってください` : 'AI が実行中です', [], 'warn');
        return;
      }
      if (!res.ok) { toast(res.status === 403 ? 'この部屋では AI を使えません' : 'AI に依頼できませんでした', [], 'warn'); return; }
      $('aiInput').value = '';
      let streamed = '';
      for await (const [ev, d] of events(res)) {
        if (ev === 'start') {
          run = d.run;
          const r = aiRuns.get(run) || {};
          Object.assign(r, { mine: true, token: d.token, ctx: ctx.ctx, prompt, state: r.state || 'running' });
          aiRuns.set(run, r);
          runItem(run, { name, text: prompt });
          setStatus(r, '考えています…');
        } else if (ev === 'text' && run) {
          streamed += d.t;
          setText(aiRuns.get(run), streamed.trim());
        } else if (ev === 'tool' && run) {
          const r = aiRuns.get(run);
          if (d.name === 'search_shapes') setStatus(r, `図形を探しています（${d.query}）…`);
          else if (d.rejected) setStatus(r, `提案を直しています（${d.rejected} 件の問題）…`);
          else setStatus(r, `提案を作っています（${d.ops} 操作）…`);
        } else if (ev === 'proposal') {
          const r = aiRuns.get(run);
          setText(r, d.text || streamed.trim());
          try {
            const p = collab().ai.propose(r.ctx, run, d.ops);
            r.state = 'proposed';
            setStatus(r, `提案: ${countsText(p.counts)}。右下のプレビューを確認して、適用するか決めてください`);
            setActions(run);
            await report(run, { action: 'preview', page: p.page, ids: p.ids });
          } catch (err) {
            setStatus(r, '提案を表示できませんでした: ' + err.message, 'warn');
            r.state = 'rejected';
            await report(run, { action: 'rejected' });
          }
        } else if (ev === 'error' && run) {
          setStatus(aiRuns.get(run), AI_ERRORS[d.code] || 'AI でエラーが起きました', 'warn');
        }
      }
    } catch (err) {
      if (run && aiRuns.get(run)) setStatus(aiRuns.get(run), err.name === 'AbortError' ? AI_ERRORS.aborted : AI_ERRORS.connection, 'warn');
      else if (err.name !== 'AbortError') toast(AI_ERRORS.connection, [], 'warn');
    } finally {
      aiCtrl = null;
      $('aiSend').disabled = false;
      $('aiStop').hidden = true;
    }
  }

  $('aiForm').onsubmit = e => {
    e.preventDefault();
    const prompt = $('aiInput').value.trim();
    if (prompt && !aiCtrl) ask(prompt);
  };
  $('aiInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('aiForm').requestSubmit(); }
  });
  $('aiStop').onclick = () => aiCtrl && aiCtrl.abort();

  // ---------- download ----------
  $('export').onclick = () => {
    const xml = collab() && collab().exportXml();
    if (!xml) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([xml], { type: 'application/xml' }));
    a.download = room + '.drawio';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
})();
