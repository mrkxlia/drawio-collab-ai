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
    if (open) loadHistory();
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
