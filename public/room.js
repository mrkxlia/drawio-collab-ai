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
    outdated: 'draw.io が更新されました。ページを再読み込みしてください',
    denied: 'この部屋は開けません',
    expired: 'このリンクの有効期限が切れました。新しいリンクを受け取ってください',
    revoked: 'このリンクは無効になりました。新しいリンクを受け取ってください' };
  const setState = s => { $('state').dataset.s = s; $('state').textContent = LABELS[s] || s; };
  // Behind ALB + Cognito an expired login turns requests into a redirect to
  // the sign-in page (fetch then fails, measured on AWS 2026-12-15) or a 401.
  const loginExpired = () => fetch('/api/me', { redirect: 'manual', cache: 'no-store' })
    .then(r => r.status === 401 || r.type === 'opaqueredirect', () => false);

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
    if (r.status === 403) {
      const e = await r.json().catch(() => ({}));
      return setState(e.error === 'expired' || e.error === 'revoked' ? e.error : 'forbidden');
    }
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
      if (msg.state === 'online' && $('state').dataset.s !== 'online') resendReports();
      setState(msg.state);
      renderPeers(msg.peers || []);
    } else if (msg.collab === 'notice') {
      if (msg.kind === 'lost') {
        toast(msg.text, msg.restorable && !view ? [['元に戻す', () => {
          const n = collab() && collab().restoreLost();
          toast(n ? n + ' 個の図形を復元しました（Ctrl+Z で取り消し）' : '復元できる図形はありません');
        }]] : [], 'warn', 15000);
      } else {
        toast(msg.text, [], msg.kind === 'warn' ? 'warn' : '', msg.kind === 'warn' ? 15000 : 6000);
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
  const fmtDay = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
  function renderLinks() {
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
    $('shareExpires').textContent = links.expires ? fmtDay.format(new Date(links.expires)) + ' まで有効' : '期限なし';
  }
  // capability links: how long new links are valid, and revoking all of them
  if (accessInfo.access === 'link') {
    $('shareOptions').hidden = false;
    $('revokeLinks').hidden = view;
    $('shareDays').onchange = async () => {
      const r = await fetch(`/api/rooms/${room}/access?${q({ days: $('shareDays').value })}`, { cache: 'no-store' });
      if (r.ok) { links = (await r.json()).links; renderLinks(); }
    };
    $('revokeLinks').onclick = async () => {
      if (!confirm('この部屋の今までのリンク（編集・閲覧とも）をすべて無効にします。部屋にいる全員が切断され、新しいリンクを受け取るまで入れなくなります。よろしいですか？')) return;
      const r = await fetch(`/api/rooms/${room}/revoke?${q()}`, { method: 'POST' });
      if (!r.ok) return toast('リンクを無効にできませんでした', [], 'warn', 8000);
      // this page continues with the new edit link
      const u = new URL((await r.json()).links.edit, location.origin);
      if (name) u.searchParams.set('name', name);
      location.replace(u.href);
    };
  }
  $('share').onclick = () => {
    renderLinks();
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
    unsupported_input: 'このモデルは添付した資料の種類（画像・PDF）を読めません',
    limit_all: 'AI の今日の利用上限（全体）に達しました',
    limit_user: 'AI の今日の利用上限（1 人ぶん）に達しました',
    files_busy: '処理中の資料が多いため受け付けられませんでした。少し待ってからもう一度送ってください',
    timeout: 'AI が時間内に応答しませんでした。もう一度送るか、別のモデルを試してください',
  };
  // why the server refused attached files
  const FILE_ERRORS = {
    too_many_files: '添付できる資料は 5 個までです',
    too_large: '資料が大きすぎます（合計 20MB まで）',
    image_too_large: '画像が大きすぎます',
    pdf_unsupported: 'この AI（モデル）は PDF を読めません。画像にして添付してください',
    image_unsupported: 'この AI（モデル）は画像を読めません',
    office_convert_failed: 'Office ファイルを変換できませんでした（変換の仕組みが止まっているか、ファイルが壊れています）',
    pdf_no_text: 'この PDF には文字がなく、画像にもできませんでした（スキャンした PDF は画像にして添付してください）',
    old_office: '古い形式（.doc / .xls / .ppt）は読めません。.docx / .xlsx / .pptx で保存し直してください',
    broken_file: '資料を開けませんでした（壊れているか、パスワード付きの可能性があります）',
    too_complex: '資料の内容が多すぎて読めませんでした。必要なページだけにして添付してください',
    unsupported_type: 'この形式の資料は読めません',
  };
  let aiFileLimits = { max: 5, totalBytes: 20 * 1024 * 1024, imageBytes: 3.75 * 1024 * 1024, pdf: true };
  let aiFiles = []; // { name, bytes, data (base64) }
  let aiPriced = false, aiJpyPerUsd = null, aiConfirmUsd = 0.3; // from /api/config
  let aiPresets = [], aiAdminInstructions = null; // ADR 0024
  let aiPromptMax = 4000; // the longest request (AI_PROMPT_MAX_CHARS)

  try {
    const cfg = await fetch('/api/config', { cache: 'no-store' }).then(r => r.json());
    if (cfg.ai && cfg.ai.enabled) {
      $('aiBtn').hidden = false;
      $('aiBtn').title = 'AI アシスタント（' + (cfg.ai.model || cfg.ai.provider) + '）';
      if (!view) $('aiForm').hidden = false;
      if (cfg.ai.files) aiFileLimits = cfg.ai.files;
      aiPriced = !!cfg.ai.priced;
      aiJpyPerUsd = cfg.ai.jpyPerUsd || null;
      if (typeof cfg.ai.confirmUsd === 'number') aiConfirmUsd = cfg.ai.confirmUsd;
      if (Array.isArray(cfg.ai.presets)) aiPresets = cfg.ai.presets;
      if (typeof cfg.ai.promptMax === 'number') { aiPromptMax = cfg.ai.promptMax; $('aiInput').maxLength = aiPromptMax; }
      if (!view) $('aiInstr').hidden = false;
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
      const { entries, session, instructions, adminInstructions } = await r.json();
      aiAdminInstructions = adminInstructions || null;
      for (const e of entries || []) onAiEvent(e, true);
      renderSession(session || null);
      renderInstructions(instructions || null);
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
  // tokens and the estimated cost (list prices; the server sends usd = null when the price is unknown)
  const tok = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0);
  const money = usd => '約 $' + (usd < 0.01 ? usd.toFixed(4) : usd < 1 ? usd.toFixed(3) : usd.toFixed(2)) +
    (aiJpyPerUsd ? `（約 ${Math.max(1, Math.round(usd * aiJpyPerUsd)).toLocaleString('ja-JP')} 円）` : '');
  function usageText(u, usd, estimated) {
    if (!u) return '';
    const cache = (u.cacheRead || 0) + (u.cacheWrite || 0);
    // estimated: a call cut off (stop, timeout) is billed although its usage never arrived
    return `${estimated ? '（途中で止めた分を含む見積もり）' : ''}トークン 入力 ${tok(u.input)}・出力 ${tok(u.output)}${cache ? `・キャッシュ ${tok(cache)}` : ''}` +
      (typeof usd === 'number' ? `・${money(usd)}` : aiPriced ? '' : '（料金は不明）');
  }
  function setUsage(r, u, usd, estimated) {
    // nothing was used (for example refused before the model ran): show nothing
    if (!r || !r.el || !u || !((u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0))) return;
    r.usage = u;
    r.usd = typeof usd === 'number' ? usd : null;
    r.el.querySelector('.ai-usage').textContent = usageText(u, r.usd, estimated);
    updateRoomUsage();
  }
  // the total of this room's runs in the chat
  function updateRoomUsage() {
    let n = 0, input = 0, output = 0, usd = 0, priced = 0;
    for (const [, r] of aiRuns) {
      if (!r.usage) continue;
      n++; input += (r.usage.input || 0) + (r.usage.cacheRead || 0) + (r.usage.cacheWrite || 0); output += r.usage.output || 0;
      if (typeof r.usd === 'number') { usd += r.usd; priced++; }
    }
    const box = $('aiUsage');
    box.hidden = !n;
    box.textContent = n ? `この部屋の AI 利用（チャットに残っている分）：${n} 回・入力 ${tok(input)}・出力 ${tok(output)}` +
      (priced ? `・${money(usd)}${priced < n ? `（料金不明 ${n - priced} 回を除く）` : ''}` : '') : '';
  }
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
      if (e && Array.isArray(e.files) && e.files.length) {
        const ul = el('ul', 'ai-files');
        for (const f of e.files) ul.append(el('li', '', '📎 ' + String(f.name || '')));
        ask.append(ul);
      }
      const ans = el('div', 'ai-answer');
      ans.append(el('span', 'who', 'AI'), el('span', 'text', ''), el('div', 'ai-status'), el('div', 'ai-usage'), el('div', 'ai-actions'));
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
    s.dataset.base = t; // the elapsed-time ticker appends to this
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
    if (e && e.ev === 'session') { renderSession(e.session); return; }
    if (e && e.ev === 'instructions') {
      renderInstructions(e.instructions || null);
      if (!stored && e.by && e.by !== name) toast(`${e.by} さんが、この部屋の AI への指示を${e.instructions ? '変更' : '削除'}しました`);
      return;
    }
    if (!e || typeof e.run !== 'string') return;
    if (e.ev === 'start') {
      const r = runItem(e.run, e);
      if (!r.state) { r.state = stored ? 'unknown' : 'running'; if (!stored) setStatus(r, '考えています…'); }
      return;
    }
    const r = runItem(e.run, null);
    if (e.usage && (e.ev === 'proposal' || e.ev === 'answer' || e.ev === 'error')) setUsage(r, e.usage, e.usd, e.estimated);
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
      if (c.rerouted) t += `。確認中に図形が動いたため、線 ${c.rerouted} 本を今の図に合わせて引き直しました`;
      if (c.containers) t += `。中に他の人が足した・変えた図形があるため、コンテナ ${c.containers} 個は削除せずに残しました`;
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

  // The decision on a proposal goes to everybody through the server (their
  // outlines of the proposal end with it): sent again until the server has
  // it, more slowly each time, and at once when the connection is back (R20).
  const unreported = new Map(); // run -> { body, tries, timer }
  async function report(run, body) {
    const r = aiRuns.get(run);
    if (!r || !r.token) return;
    unreported.set(run, { body, tries: 0, timer: null });
    await sendReport(run);
  }
  async function sendReport(run) {
    const u = unreported.get(run), r = aiRuns.get(run);
    if (!u || !r) return;
    clearTimeout(u.timer);
    let status = 0;
    try {
      status = (await fetch(`/api/rooms/${room}/ai/${run}?${q({ name })}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: r.token, ...u.body }) })).status;
    } catch { /* offline */ }
    // done, or refused for good (409: decided already, 403: not ours)
    if (status && status < 500 && status !== 429) { unreported.delete(run); return; }
    if (!u.tries++) toast('通信に失敗したため、提案を' + (u.body.action === 'applied' ? '適用した' : '取りやめた') + 'ことを他の人にまだ知らせられていません。送り直しています', [], 'warn', 8000);
    u.timer = setTimeout(() => sendReport(run), Math.min(60_000, 1000 * 2 ** Math.min(u.tries, 6)));
  }
  const resendReports = () => { for (const run of unreported.keys()) sendReport(run); };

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

  // ---------- the room's instructions and the preset requests (ADR 0024) ----------
  let instrSaved = '';
  function renderInstructions(v) {
    instrSaved = v ? v.text : '';
    // not while the person is typing
    if (document.activeElement !== $('aiInstrText')) $('aiInstrText').value = instrSaved;
    $('aiInstrState').textContent = instrSaved ? '（設定あり）' : '';
    $('aiInstrMeta').textContent = v ? `${v.by || '誰か'} さんが ${new Date(v.at).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' })} に保存。部屋の全員の依頼に使われます`
      : '部屋の全員の依頼に使われます';
    $('aiInstrAdmin').hidden = !aiAdminInstructions;
    $('aiInstrAdmin').textContent = aiAdminInstructions ? '管理者の指示（全部屋）：\n' + aiAdminInstructions : '';
  }
  $('aiInstrSave').onclick = async () => {
    const text = $('aiInstrText').value.trim();
    try {
      const r = await fetch(`/api/rooms/${room}/ai/instructions?${q({ name })}`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
      if (!r.ok) throw new Error(String(r.status));
      renderInstructions((await r.json()).instructions);
      toast(text ? 'この部屋の AI への指示を保存しました' : 'この部屋の AI への指示を削除しました');
    } catch { toast('指示を保存できませんでした', [], 'warn'); }
  };

  const PRESET_KEY = 'collab-ai-presets';
  // whatever is in localStorage (another version, an extension) must not break the page
  const myPresets = () => {
    try {
      const v = JSON.parse(localStorage.getItem(PRESET_KEY) || '[]');
      return Array.isArray(v) ? v.filter(p => p && typeof p.label === 'string' && typeof p.prompt === 'string') : [];
    } catch { return []; }
  };
  function renderPresets() {
    const sel = $('aiPreset');
    const group = (label, list, kind) => {
      if (!list.length) return null;
      const g = document.createElement('optgroup');
      g.label = label;
      list.forEach((p, i) => { const o = document.createElement('option'); o.value = kind + ':' + i; o.textContent = p.label; g.append(o); });
      return g;
    };
    const first = document.createElement('option');
    first.value = '';
    first.textContent = '定型の依頼…';
    sel.replaceChildren(first, ...[group('既定', aiPresets, 'a'), group('自分用', myPresets(), 'm')].filter(Boolean));
    $('aiPresetDelete').hidden = true;
  }
  renderPresets();
  $('aiPreset').onchange = () => {
    const [kind, i] = $('aiPreset').value.split(':');
    const p = kind === 'a' ? aiPresets[i] : kind === 'm' ? myPresets()[i] : null;
    $('aiPresetDelete').hidden = kind !== 'm';
    if (!p) return;
    $('aiInput').value = p.prompt;
    $('aiInput').focus();
  };
  $('aiPresetSave').onclick = () => {
    const prompt = $('aiInput').value.trim();
    if (!prompt) { toast('保存する依頼を入力欄に書いてください'); $('aiInput').focus(); return; }
    const label = (window.prompt('定型の名前', prompt.slice(0, 20)) || '').trim().slice(0, 40);
    if (!label) return;
    const list = myPresets().filter(p => p.label !== label);
    list.push({ label, prompt: prompt.slice(0, aiPromptMax) });
    try { localStorage.setItem(PRESET_KEY, JSON.stringify(list.slice(-30))); } catch { toast('保存できませんでした', [], 'warn'); return; }
    renderPresets();
    toast(`定型「${label}」を保存しました（このブラウザだけ）`);
  };
  $('aiPresetDelete').onclick = () => {
    const [kind, i] = $('aiPreset').value.split(':');
    if (kind !== 'm') return;
    const list = myPresets();
    const p = list[i];
    if (!p || !confirm(`定型「${p.label}」を削除しますか？`)) return;
    list.splice(Number(i), 1);
    try { localStorage.setItem(PRESET_KEY, JSON.stringify(list)); } catch { /* ignore */ }
    renderPresets();
  };

  // ---------- facilitation (進行モード, ADR 0022) ----------
  let aiSessionOpen = false;
  function renderSession(s) {
    aiSessionOpen = !!(s && !s.finished);
    const box = $('aiSession');
    const editable = !view && !$('aiForm').hidden;
    $('aiFacilitate').hidden = !editable || !!(s && !s.finished);
    box.hidden = !s;
    if (!s) return;
    box.dataset.finished = s.finished ? '1' : '0';
    $('aiSessionState').textContent = s.finished ? '進行は終わりました' : '進行中';
    $('aiSessionGoal').textContent = '目的：' + (s.goal || '');
    const ol = $('aiAgenda');
    ol.replaceChildren(...(s.agenda || []).map(a => {
      const li = el('li', '', a.title + (a.method ? `（${a.method}）` : ''));
      li.dataset.status = a.status;
      if (a.purpose) li.title = a.purpose;
      return li;
    }));
    if (!(s.agenda || []).length) ol.replaceChildren(el('li', '', 'AI が進め方を考えています…'));
    const out = $('aiOutcome');
    out.replaceChildren();
    const list = (label, items) => {
      if (!items.length) return;
      const ul = el('ul');
      for (const t of items) ul.append(el('li', '', t));
      out.append(el('div', 'label', label), ul);
    };
    list('決まったこと', s.decisions || []);
    list('宿題', (s.actions || []).map(a => a.text + (a.owner ? `（${a.owner}` + (a.due ? `、${a.due}` : '') + '）' : a.due ? `（${a.due}）` : '')));
    if (s.finished && s.summary) out.append(el('p', 'hint', s.summary));
    box.querySelectorAll('.ai-session-actions button').forEach(b => { b.hidden = !editable; });
  }
  for (const b of document.querySelectorAll('#aiSession [data-ask]')) {
    b.onclick = () => { if (!aiCtrl && !aiFilesBusy) ask(b.dataset.ask, aiFiles.slice()); };
  }
  $('aiGoalStart').onclick = () => {
    const goal = $('aiGoal').value.trim();
    if (!goal) { $('aiGoal').focus(); return; }
    if (aiCtrl || aiFilesBusy) return;
    // a session in progress would be replaced (its agenda, decisions and to-dos)
    if (aiSessionOpen && !confirm('進行中のセッション（議題・決まったこと・宿題）を、新しい目的のセッションに置き換えます。よろしいですか？')) return;
    ask('進行をお願いします。目的：' + goal, aiFiles.slice(), { facilitate: { goal, replace: aiSessionOpen } }).then(() => { $('aiGoal').value = ''; });
  };
  $('aiSessionEnd').onclick = async () => {
    if (!confirm('AI を使わずに進行を終えます。よろしいですか？')) return;
    try {
      const r = await fetch(`/api/rooms/${room}/ai/session?${q({ name })}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'end' }) });
      if (r.status === 409) toast('AI の応答中です。終わってからもう一度押してください', [], 'warn');
    } catch { toast('進行を終えられませんでした', [], 'warn'); }
  };

  async function ask(prompt, files = [], extra = {}) {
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
    const reading = files.some(f => /\.pdf$/i.test(f.name) || (aiFileLimits.office && /\.(pptx?|docx?|xlsx?)$/i.test(f.name))) ? $('aiReading').value : undefined;
    const body = { prompt, sid: mySid, history: history.slice(-6), ...(reading ? { reading } : {}), ...extra,
      context: { text: ctx.text, ids: ctx.ids, selection: ctx.selection, pageName: ctx.pageName },
      ...(files.length ? { attachments: files.map(f => ({ name: f.name, data: f.data })) } : {}) };
    // large requests (attachments, a big diagram): show what it would cost first,
    // and ask before sending when it may cost more than AI_CONFIRM_USD
    if (files.length || ctx.text.length > 100_000) {
      $('aiSend').disabled = true;
      try {
        const res = await fetch(`/api/rooms/${room}/ai/estimate?${q({ name })}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const est = res.ok ? await res.json() : null;
        if (est && est.usd && est.usd.input >= (est.confirmUsd ?? aiConfirmUsd)) {
          const tokText = (est.exact ? '' : '約 ') + tok(est.tokens);
          if (!confirm(`この依頼は、資料と図で入力が ${tokText} トークンあります。\n料金の目安は ${money(est.usd.low).replace('約 ', '')} 〜 ${money(est.usd.high).replace('約 ', '')} です（AI が何回やり取りするかで変わります）。\n\n送りますか？（ページを減らした資料にすると安くなります）`)) return;
        }
      } catch { /* no estimate: send as usual */ } finally {
        $('aiSend').disabled = false;
      }
    }
    aiCtrl = new AbortController();
    $('aiSend').disabled = true;
    $('aiStop').hidden = false;
    let run = null;
    // the elapsed time on the status line, so that a long model call does not look frozen
    const started = Date.now();
    const ticker = setInterval(() => {
      const r = run && aiRuns.get(run);
      if (!r || !r.el || r.state !== 'running') return;
      const st = r.el.querySelector('.ai-status');
      if (st.dataset.base) st.textContent = `${st.dataset.base}（${Math.round((Date.now() - started) / 1000)} 秒）`;
    }, 1000);
    try {
      const res = await fetch(`/api/rooms/${room}/ai?${q({ name })}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: aiCtrl.signal,
        body: JSON.stringify(body),
      });
      if (res.status === 409) {
        const b = await res.json().catch(() => ({}));
        if (b.error === 'session_open') toast('ほかの人が進行を始めていました。進行の内容を確かめてから、もう一度送ってください', [], 'warn', 10000);
        else toast(b.by ? `${b.by} さんの AI 依頼が実行中です。終わってから送ってください` : 'AI が実行中です', [], 'warn');
        return;
      }
      if (res.status === 429) {
        // a daily limit of this server; the request stays in the input field
        const b = await res.json().catch(() => ({}));
        const when = b.resetAt ? new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(b.resetAt)) : null;
        toast((AI_ERRORS[b.error] || AI_ERRORS.rate_limited) + (when ? `（$${b.limit}）。${when} から、また使えます` : ''), [], 'warn', 12000);
        return;
      }
      if (res.status === 401) { toast(LABELS.unauthorized, [], 'warn', 12000); return; }
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        const msg = FILE_ERRORS[b.error] ? FILE_ERRORS[b.error] + (b.file ? `（${b.file}）` : '')
          : res.status === 413 ? FILE_ERRORS.too_large
          : res.status === 403 ? 'この部屋では AI を使えません' : 'AI に依頼できませんでした';
        toast(msg, [], 'warn', 8000);
        return;
      }
      $('aiInput').value = '';
      if (files.length) { aiFiles = aiFiles.filter(f => !files.includes(f)); renderAiFiles(); }
      let streamed = '';
      for await (const [ev, d] of events(res)) {
        if (ev === 'start') {
          run = d.run;
          const r = aiRuns.get(run) || {};
          Object.assign(r, { mine: true, token: d.token, ctx: ctx.ctx, prompt, state: r.state || 'running' });
          aiRuns.set(run, r);
          runItem(run, { name, text: prompt, files: files.map(f => ({ name: f.name })) });
          setStatus(r, files.length ? '資料を読んでいます…' : '考えています…');
        } else if (ev === 'text' && run) {
          streamed += d.t;
          setText(aiRuns.get(run), streamed.trim());
        } else if (ev === 'usage' && run) {
          setUsage(aiRuns.get(run), d.usage, d.usd);
        } else if (ev === 'tool' && run) {
          const r = aiRuns.get(run);
          if (d.name === 'search_shapes') setStatus(r, `図形を探しています（${d.query}）…`);
          else if (d.name === 'update_session') setStatus(r, '進め方を更新しています…');
          else if (d.name === 'layout_check') setStatus(r, `配置を点検して直しています（重なりなど ${d.issues} 件）…`);
          else if (d.name === 'view_pages') setStatus(r, `資料のページを画像で見ています（${(d.pages || []).map(n => 'p.' + n).join('・')}）…`);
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
      // not reachable: maybe the login expired (then say so, the request stays in the field)
      const why = err.name === 'AbortError' ? AI_ERRORS.aborted : (await loginExpired()) ? LABELS.unauthorized : AI_ERRORS.connection;
      if (run && aiRuns.get(run)) setStatus(aiRuns.get(run), why, 'warn');
      else if (err.name !== 'AbortError') toast(why, [], 'warn', 12000);
    } finally {
      clearInterval(ticker);
      aiCtrl = null;
      $('aiSend').disabled = false;
      $('aiStop').hidden = true;
    }
  }

  $('aiForm').onsubmit = e => {
    e.preventDefault();
    if (aiCtrl || aiFilesBusy) return;
    const files = aiFiles.slice();
    const prompt = $('aiInput').value.trim() || (files.length ? '添付した資料をもとに図を作って' : '');
    if (prompt) ask(prompt, files);
  };

  // ---------- attached files ----------
  // Images are re-encoded in the browser when they are large (the model sees
  // at most 2576 px on the long edge anyway); other files go as they are and
  // the server reads them (Office files are turned into text there).
  const IMAGE_MAX_EDGE = 2576;
  let aiFilesBusy = 0;
  const kb = n => n < 1024 * 1024 ? Math.max(1, Math.round(n / 1024)) + 'KB' : (n / 1024 / 1024).toFixed(1) + 'MB';
  function renderAiFiles() {
    const ul = $('aiFiles');
    ul.replaceChildren();
    aiFiles.forEach(f => {
      const li = el('li');
      li.title = f.name;
      const x = el('button', '', '×');
      x.type = 'button';
      x.title = '外す';
      x.setAttribute('aria-label', f.name + ' を外す');
      x.onclick = () => { aiFiles = aiFiles.filter(g => g !== f); renderAiFiles(); };
      li.append(el('span', 'name', f.name), el('span', 'size', kb(f.bytes)), x);
      ul.append(li);
    });
    // no Office converter here: saving as PDF lets the model see slides as images too (ADR 0021)
    $('aiOfficeHint').hidden = !!aiFileLimits.office || !aiFiles.some(f => /\.(pptx|docx|xlsx)$/i.test(f.name));
    // how PDFs are read: only when one is attached
    $('aiReadingRow').hidden = !aiFiles.some(f => /\.pdf$/i.test(f.name) || (aiFileLimits.office && /\.(pptx?|docx?|xlsx?)$/i.test(f.name)));
  }
  function base64Of(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(',') + 1));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image')); };
      img.src = url;
    });
  }
  async function prepareImage(file) {
    const img = await loadImage(file);
    const w = img.naturalWidth || 1024, h = img.naturalHeight || 768;
    const long = Math.max(w, h);
    const limit = Math.min(aiFileLimits.imageBytes, 3.5 * 1024 * 1024);
    if (/^image\/(png|jpeg|gif|webp)$/.test(file.type) && long <= IMAGE_MAX_EDGE && file.size <= limit) {
      return { name: file.name, bytes: file.size, data: await base64Of(file) };
    }
    const s = Math.min(1, IMAGE_MAX_EDGE / long);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * s));
    c.height = Math.max(1, Math.round(h * s));
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    const blobOf = (type, q) => new Promise(r => c.toBlob(r, type, q));
    let blob = await blobOf('image/png');
    let ext = '.png';
    for (const q of [0.9, 0.75, 0.6]) {
      if (blob && blob.size <= limit) break;
      blob = await blobOf('image/jpeg', q);
      ext = '.jpg';
    }
    if (!blob || blob.size > limit) throw new Error('too_large');
    return { name: file.name.replace(/\.[^.]*$/, '') + ext, bytes: blob.size, data: await base64Of(blob) };
  }
  async function addAiFiles(list) {
    if (view || $('aiForm').hidden) return;
    aiFilesBusy++;
    $('aiSend').disabled = true;
    try {
      for (const file of Array.from(list || [])) {
        const name = file.name || 'pasted.png';
        const ext = (/\.([^.]+)$/.exec(name) || [])[1] || '';
        if (aiFiles.length >= aiFileLimits.max) { toast(FILE_ERRORS.too_many_files, [], 'warn'); break; }
        let f;
        try {
          if (/^(doc|xls|ppt)$/i.test(ext) && !aiFileLimits.office) throw new Error('old_office');
          if ((file.type || '').startsWith('image/')) {
            if (aiFileLimits.image === false) throw new Error('image_unsupported');
            f = await prepareImage(new File([file], name, { type: file.type }));
          } else if (/^pdf$/i.test(ext) || file.type === 'application/pdf') {
            if (!aiFileLimits.pdf) throw new Error('pdf_unsupported');
            f = { name, bytes: file.size, data: await base64Of(file) };
          } else if (/^(docx|pptx|xlsx|doc|xls|ppt|txt|md|markdown|csv|tsv|json|xml|ya?ml|tf|hcl|ini|toml|log|drawio|puml|mmd|sql|sh)$/i.test(ext)) {
            f = { name, bytes: file.size, data: await base64Of(file) };
          } else throw new Error('unsupported_type');
        } catch (err) {
          toast((FILE_ERRORS[err.message] || '資料を読み込めませんでした') + `（${name}）`, [], 'warn', 8000);
          continue;
        }
        const total = aiFiles.reduce((n, g) => n + g.bytes, 0) + f.bytes;
        if (total > aiFileLimits.totalBytes) { toast(FILE_ERRORS.too_large + `（${name}）`, [], 'warn', 8000); continue; }
        aiFiles.push(f);
        renderAiFiles();
      }
    } finally {
      aiFilesBusy--;
      if (!aiCtrl) $('aiSend').disabled = false;
    }
  }
  $('aiAttach').onclick = () => $('aiFile').click();
  $('aiFile').onchange = () => { addAiFiles($('aiFile').files); $('aiFile').value = ''; };
  // ---------- Mermaid to shapes (ADR 0029) ----------
  // A summary copied from Copilot Notebooks often has a diagram in Mermaid.
  // draw.io's own converter turns it into editable shapes, without the AI
  // (as tldraw and Excalidraw do with a pasted Mermaid text).
  const MERMAID_TYPES = /^(flowchart|graph|sequenceDiagram|classDiagram|classDiagram-v2|stateDiagram|stateDiagram-v2|erDiagram|gantt|pie|mindmap|journey|gitGraph|timeline|quadrantChart|requirementDiagram|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|sankey|sankey-beta|xychart|xychart-beta|block|block-beta|packet|packet-beta|architecture|architecture-beta|kanban|treemap|treemap-beta|radar|radar-beta)\b/;
  const MERMAID_MAX_BLOCKS = 5;
  // The Mermaid diagrams in a text: its ```mermaid blocks, or the whole text
  // when it is one diagram (after an optional --- front matter --- and %% comments).
  function mermaidBlocks(text) {
    text = String(text || '').replace(/\r\n?/g, '\n');
    const out = [];
    const fence = /(^|\n)[ \t]*(```|~~~)[ \t]*mermaid[^\n]*\n([\s\S]*?)\n[ \t]*\2/gi;
    let m;
    while ((m = fence.exec(text)) && out.length < MERMAID_MAX_BLOCKS) if (m[3].trim()) out.push(m[3].trim());
    if (out.length) return out;
    const body = text.trim().replace(/^---\n[\s\S]*?\n---\n/, '').split('\n')
      .map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
    return body.length > 1 && MERMAID_TYPES.test(body[0]) ? [text.trim()] : [];
  }
  async function insertMermaid(blocks) {
    const c = collab();
    if (!c || !c.insertMermaid) { toast('図の準備ができていません', [], 'warn'); return false; }
    let ok = 0;
    const errors = [];
    for (const b of blocks) {
      let r;
      try { r = await c.insertMermaid(b); } catch (e) { r = { ok: false, error: e.message }; }
      if (r && r.ok) ok++; else errors.push((r && r.error) || 'error');
    }
    if (ok) toast(`Mermaid から図を ${ok} つ置きました（Ctrl+Z で戻せます）` + (errors.length ? `。${errors.length} つは図にできませんでした` : ''));
    else toast('Mermaid を図にできませんでした（' + (errors[0] === 'not_editable' ? 'いまは編集できません' : errors[0]) + '）', [], 'warn', 10000);
    return ok > 0;
  }
  if (!view) $('mermaidBtn').hidden = false;
  const mermaidFound = () => {
    const n = mermaidBlocks($('mermaidText').value).length;
    $('mermaidInsert').disabled = !n;
    $('mermaidFound').textContent = !$('mermaidText').value.trim() ? ''
      : n ? `Mermaid の図が ${n} つ見つかりました${n >= MERMAID_MAX_BLOCKS ? `（一度に ${MERMAID_MAX_BLOCKS} つまで）` : ''}`
      : 'Mermaid の図が見つかりません（```mermaid のブロック、または flowchart などで始まる文）';
  };
  $('mermaidBtn').onclick = () => { mermaidFound(); $('mermaidDialog').showModal(); $('mermaidText').focus(); };
  $('mermaidText').addEventListener('input', mermaidFound);
  $('mermaidInsert').onclick = async () => {
    const blocks = mermaidBlocks($('mermaidText').value);
    if (!blocks.length) return;
    $('mermaidInsert').disabled = true;
    try {
      if (await insertMermaid(blocks)) { $('mermaidDialog').close(); $('mermaidText').value = ''; }
    } finally { mermaidFound(); }
  };

  // A long text pasted into the request box (a summary copied from Copilot
  // Notebooks, a few pages of a document) becomes a text attachment, however
  // long a request may be (AI_PROMPT_MAX_CHARS): it is read as data, used for
  // this request only, and not shown in everybody's chat (docs/COPILOT-NOTEBOOK.md).
  const LONG_PASTE_CHARS = 1500;
  const ATTACHED_TEXT_MAX = 100_000; // what the server reads of one text file (attachments.mjs)
  let pastedCount = 0;
  $('aiInput').addEventListener('paste', async e => {
    const files = e.clipboardData && e.clipboardData.files;
    if (files && files.length) { e.preventDefault(); addAiFiles(files); return; }
    const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    // a Mermaid diagram in it can also be drawn right away, without the AI
    const blocks = view ? [] : mermaidBlocks(text);
    if (blocks.length) {
      toast(`貼り付けた文章に Mermaid の図が ${blocks.length} つあります`, [['AI を使わずに図にする', () => insertMermaid(blocks)]], '', 15000);
    }
    if (text.length < LONG_PASTE_CHARS) return;
    e.preventDefault();
    const name = ++pastedCount === 1 ? '貼り付けた文章.md' : `貼り付けた文章-${pastedCount}.md`;
    const before = aiFiles.length;
    await addAiFiles([new File([text], name, { type: 'text/markdown' })]);
    if (aiFiles.length <= before) return;
    if (text.length > ATTACHED_TEXT_MAX) {
      toast(`長い文章（${text.length.toLocaleString()} 文字）を資料として添付しました。AI が読むのは最初の ${ATTACHED_TEXT_MAX.toLocaleString()} 文字までです`, [], 'warn', 10000);
    } else toast(`長い文章（${text.length.toLocaleString()} 文字）を資料として添付しました。依頼は入力欄に書いてください`);
  });
  const aiPanel = $('ai');
  aiPanel.addEventListener('dragover', e => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files') || $('aiForm').hidden) return;
    e.preventDefault();
    aiPanel.classList.add('drop');
  });
  aiPanel.addEventListener('dragleave', e => { if (!aiPanel.contains(e.relatedTarget)) aiPanel.classList.remove('drop'); });
  aiPanel.addEventListener('drop', e => {
    aiPanel.classList.remove('drop');
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    addAiFiles(e.dataTransfer.files);
  });
  $('aiInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('aiForm').requestSubmit(); }
  });
  $('aiStop').onclick = () => aiCtrl && aiCtrl.abort();

  // ---------- open a .drawio file from this computer ----------
  // Replaces the room's diagram with the file's, as one edit everybody gets
  // (Ctrl+Z undoes it); the state before is kept as a named version.
  // 線を整える (ADR 0023): edges around shapes and apart, without the AI
  if (!view) $('tidy').hidden = false;
  $('tidy').onclick = () => {
    let r = null;
    try { r = collab() && collab().tidyEdges && collab().tidyEdges(); } catch { r = null; }
    if (!r) { toast('図の準備ができていません', [], 'warn'); return; }
    if (!r.edges) toast(r.selection ? '選択に線がありません' : 'このページに線がありません');
    else toast(`${r.selection ? '選択した' : 'ページの'}線 ${r.routed} 本を引き直しました` +
      (r.limited ? `（図が大きいため ${r.limited} 本は引き直していません。線を選んで押すと、その線だけ引き直せます）`
        : r.routed < r.edges ? `（直線・曲線・図形につながっていない線など ${r.edges - r.routed} 本はそのまま。直線も直角に引き直すには、線を選んで押します）` : '') + '。Ctrl+Z で戻せます');
  };
  if (!view) $('openFile').hidden = false;
  $('openFile').onclick = () => $('openFileInput').click();
  $('openFileInput').onchange = async () => {
    const f = $('openFileInput').files[0];
    $('openFileInput').value = '';
    if (!f) return;
    if (f.size > 8 * 1024 * 1024) { toast('ファイルが大きすぎます（8MB まで）', [], 'warn'); return; }
    const xml = await f.text();
    if (!/<\s*(mxfile|mxGraphModel)\b/.test(xml)) { toast('draw.io のファイルではありません（' + f.name + '）', [], 'warn'); return; }
    if (!confirm(`この部屋の図を「${f.name}」の内容に置き換えます。部屋の全員に反映されます（今の図は版の履歴に残り、Ctrl+Z でも戻せます）。`)) return;
    const c = collab();
    if (!c) { toast('図の準備ができていません', [], 'warn'); return; }
    await c.saveVersion(('ファイルを開く前: ' + f.name).slice(0, 60));
    const ok = c.restoreVersion(xml);
    toast(ok ? `「${f.name}」を開きました（Ctrl+Z で取り消し）` : 'ファイルを開けませんでした', [], ok ? '' : 'warn');
  };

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
