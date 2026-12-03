// Lobby: open a room by name (ACCESS_MODE=open) or create a new room. With
// ACCESS_MODE=link rooms can only be opened through their links, so the lobby
// only creates rooms.
(async function () {
  const $ = id => document.getElementById(id);
  const n = $('name');
  try { n.value = localStorage.getItem('collab-name') || ''; } catch { /* ignore */ }
  const remember = () => { try { localStorage.setItem('collab-name', n.value); } catch { /* ignore */ } };

  let mode = 'open';
  try {
    const cfg = await fetch('/api/config', { cache: 'no-store' }).then(r => r.ok ? r.json() : null);
    if (cfg) mode = cfg.access;
  } catch { /* ignore */ }
  if (mode === 'link') {
    $('openRoom').hidden = true;
    $('open').hidden = true;
    $('room').required = false;
    $('mode').textContent = '図はリンクを知っている人だけが開けます。作成後に「共有」から編集用・閲覧用のリンクを渡してください。';
  } else {
    $('room').required = true;
  }

  const go = (path) => {
    const u = new URL(path, location.origin);
    u.searchParams.set('name', n.value);
    location.href = u.pathname + u.search;
  };

  $('f').onsubmit = e => {
    e.preventDefault();
    if (mode === 'link') return $('create').click();
    remember();
    go('/r/' + encodeURIComponent($('room').value));
  };

  $('create').onclick = async () => {
    if (!n.reportValidity()) return;
    remember();
    try {
      const r = await fetch('/api/rooms', { method: 'POST' });
      if (!r.ok) throw new Error(r.status);
      const { links } = await r.json();
      go(links.edit);
    } catch {
      $('mode').textContent = '図を作成できませんでした。';
    }
  };
})();
