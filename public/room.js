// Parent page: hosts draw.io in embed mode (same origin) and shows room status.
(async function () {
  const room = location.pathname.split('/').pop();
  const params = new URLSearchParams(location.search);
  let name = params.get('name');

  // Behind ALB+Cognito the server knows who you are.
  try {
    const me = await fetch('/api/me').then(r => r.ok ? r.json() : null);
    if (me && me.name && !params.get('name')) name = me.name;
  } catch { /* ignore */ }
  if (!name) {
    name = localStorage.getItem('collab-name') || prompt('表示名を入力してください') || 'guest';
    localStorage.setItem('collab-name', name);
  }

  document.getElementById('room').textContent = 'ルーム: ' + room;
  const LABELS = { loading: '読み込み中', connecting: '接続中', online: 'オンライン',
    offline: 'オフライン', reconnecting: '再接続中',
    outdated: 'draw.io が更新されました。ページを再読み込みしてください' };

  const view = params.get('view') === '1';
  const q = new URLSearchParams({
    embed: '1', proto: 'json', spin: '1', libraries: '1', noSaveBtn: '1', noExitBtn: '1',
    saveAndExit: '0', stealth: '1', lang: params.get('lang') || 'ja', room, name,
    // sidebar libraries for infra / cloud diagrams
    libs: 'general;basic;arrows2;aws4;azure2;gcp2;network;cisco19;kubernetes',
  });
  if (view) { q.set('view', '1'); q.set('chrome', '0'); }
  const iframe = document.getElementById('editor');
  iframe.src = '/drawio/index.html?' + q;

  window.addEventListener('message', e => {
    if (e.source !== iframe.contentWindow || e.origin !== location.origin) return;
    let msg;
    try { msg = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
    if (msg.event === 'init') {
      // Blank document; the sync client replaces it with the room's state.
      iframe.contentWindow.postMessage(JSON.stringify({ action: 'load', xml: '', autosave: 0, title: room }), location.origin);
    } else if (msg.collab === 'status') {
      unsent = msg.pending;
      const st = document.getElementById('state');
      st.dataset.s = msg.state;
      st.textContent = LABELS[msg.state] || msg.state;
      const peers = document.getElementById('peers');
      peers.replaceChildren(...msg.peers.map(p => {
        const s = document.createElement('span');
        s.className = 'peer';
        s.style.background = p.color;
        s.textContent = p.name + (p.viewer ? '（閲覧）' : '');
        return s;
      }));
    }
  });

  // Warn before leaving while edits have not reached the server yet.
  let unsent = 0;
  window.addEventListener('beforeunload', e => {
    if (unsent > 0) { e.preventDefault(); e.returnValue = ''; }
  });

  document.getElementById('export').onclick = () => {
    const xml = iframe.contentWindow.__collab && iframe.contentWindow.__collab.exportXml();
    if (!xml) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([xml], { type: 'application/xml' }));
    a.download = room + '.drawio';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
})();
