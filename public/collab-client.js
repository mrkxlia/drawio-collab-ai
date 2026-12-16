/*
 * Realtime sync for a self-hosted draw.io, loaded inside the draw.io iframe.
 *
 * Gets the EditorUi instance through Draw.loadPlugin (the supported plugin
 * entry point) and uses draw.io's own diff/patch functions:
 *   ui.diffPages(shadow, ui.pages)  -> local change as a diff
 *   file.patch([diffs], null, false) -> apply remote diffs (not undoable)
 *
 * Consistency: the server gives every op a sequence number. Each client keeps
 * "confirmed" = the server state (all sequenced ops applied in order, its own
 * included once acknowledged) and shows confirmed + its own pending ops.
 * Every client applies the same ops to the same state in the same order, so
 * the documents are identical as soon as nobody has pending ops. Concurrent
 * edits of the same attribute: the op sequenced last wins, except styles,
 * which are merged key by key (see mergeStyle).
 *
 * The document = the pages + the synced attributes of the file node (file
 * variables "vars" and "pageGroups"), which draw.io keeps outside the pages
 * and sends as EditorUi.DIFF_FILE ("f") in its own realtime.
 */
(function () {
  'use strict';
  if (typeof urlParams === 'undefined' || !urlParams.room) return;
  // Only inside the room page (/r/...) of this site. Opened by another site
  // (a popup or a frame), draw.io's embed messages would let that site read
  // and change the room with the user's login.
  try {
    if (window.parent === window || window.opener || window.parent.location.origin !== location.origin) return;
  } catch (e) { return; } // a parent of another origin

  var ROOM = urlParams.room;
  var NAME = urlParams.name || 'guest';
  var KEY = urlParams.k || '';
  var api = window.__collab = { state: 'loading', peers: [], seq: 0, pending: 0, cursors: {},
    viewOnly: urlParams.view === '1', following: null, lost: [], hooks: {} };

  (function waitForDraw() {
    if (window.Draw && typeof window.Draw.loadPlugin === 'function') {
      connectEarly();
      window.Draw.loadPlugin(function (ui) { waitForFile(ui); });
    } else {
      setTimeout(waitForDraw, 20);
    }
  })();

  var PROTOCOL = 4;         // must match COLLAB_PROTOCOL in server.mjs
  var EMPTY_XML = '<mxfile><diagram id="page-1" name="Page-1"><mxGraphModel><root>' +
    '<mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';
  function socketUrl(since) {
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host +
      '/rt?room=' + encodeURIComponent(ROOM) + '&name=' + encodeURIComponent(NAME) +
      (urlParams.view === '1' ? '&view=1' : '') + (KEY ? '&k=' + encodeURIComponent(KEY) : '') +
      // the server refuses clients running another draw.io build or protocol
      '&dv=' + encodeURIComponent(EditorUi.VERSION) + '&pv=' + PROTOCOL +
      (since == null ? '' : '&since=' + since);
  }
  // The room's state is fetched while draw.io is still starting; connect()
  // takes the connection over with what has arrived so far.
  var early = null;
  function connectEarly() {
    try {
      early = { ws: new WebSocket(socketUrl(null)), queue: [] };
      early.ws.onmessage = function (e) { early.queue.push(e); };
    } catch (e) { early = null; }
  }

  function waitForFile(ui) {
    var file = ui.getCurrentFile();
    if (file && ui.pages && ui.pages.length) start(ui, file);
    else setTimeout(function () { waitForFile(ui); }, 10);
  }

  // File node attributes that belong to the document (DrawioFile keeps the
  // same list plus "vars", see DrawioFile.syncedFileAttributes).
  var FILE_ATTRS = ['vars', 'pageGroups'];

  // ---------- style merge ----------
  // Styles are "key=value;" lists (plus bare names like "text" or a style
  // class). draw.io sends the whole string, so two people changing different
  // keys of the same shape at the same time would lose one change. Each op
  // carries the style it started from (sb); when it is applied to a state
  // whose style has changed since, only the keys this op changed are applied.
  function parseStyle(s) {
    var out = [];
    String(s || '').split(';').forEach(function (tok) {
      if (!tok) return;
      var i = tok.indexOf('=');
      out.push(i < 0 ? [tok, null] : [tok.slice(0, i), tok.slice(i + 1)]);
    });
    return out;
  }
  function styleMap(list) {
    var m = Object.create(null);
    list.forEach(function (e) { m[e[0]] = e[1]; });
    return m;
  }
  function mergeStyle(base, mine, current) {
    if (current === base || current === mine) return mine;
    if (mine === base) return current;
    var b = styleMap(parseStyle(base)), m = parseStyle(mine), mm = styleMap(m);
    var out = parseStyle(current);
    var idx = Object.create(null);
    out.forEach(function (e, i) { idx[e[0]] = i; });
    m.forEach(function (e) {
      if (!(e[0] in b) || b[e[0]] !== e[1]) {
        if (e[0] in idx) out[idx[e[0]]] = [e[0], e[1]];
        else { idx[e[0]] = out.length; out.push([e[0], e[1]]); }
      }
    });
    var removed = Object.create(null);
    for (var k in b) if (!(k in mm)) removed[k] = true;
    out = out.filter(function (e) { return !removed[e[0]]; });
    if (!out.length) return null;
    return out.map(function (e) { return e[1] === null ? e[0] : e[0] + '=' + e[1]; }).join(';') + ';';
  }

  function start(ui, file) {
    var graph = ui.editor.graph;
    var model = graph.model;
    var clientId = Math.random().toString(36).slice(2, 10);
    var ws = null, mySid = null, retry = 0;
    var ready = false;        // initial state received
    var applying = false;     // suppress local change detection
    var shadow = null;        // pages as last synced
    var shadowAttrs = null;   // file attributes as last synced
    var pending = [];         // own ops not yet acknowledged {id, diff, sb}
    var lastSeq = 0;          // last server seq reflected in local state
    var opCounter = 0, acksSinceSnapshot = 0;
    var flushTimer = null, snapTimer = null;

    var forceFull = false;    // next connect asks for the full state
    // The server closes the connection on a larger message (and the client
    // would send it again on every reconnect): told in the welcome.
    var maxMessage = 8 * 1024 * 1024;
    // A larger snapshot is sent in parts, up to this size (also told).
    var maxDiagram = 64 * 1024 * 1024;
    var warnedSnapshot = false;
    // The server takes no edits for now (too many unsaved, the diagram
    // could not be saved): the editor is read-only until it says otherwise.
    var frozen = false, frozenTimer = null;
    var outdated = false;     // server runs another draw.io build: reload needed
    var denied = false;       // the server makes no new room now (StorageQuota)
    var idle = false;         // disconnected because nobody used this tab
    var failures = 0;         // connection attempts that failed in a row
    var idleTimer = null, idleDeadline = 0, checkDue = false;

    api.ui = ui;
    // large pages: what is visible is drawn first (collab-lazy.js)
    var lazy = api.lazy = window.__collabLazy(ui);

    // Like CryptPad (#1407 / #2238): no editing until the room state has
    // arrived, otherwise edits made while loading would be overwritten.
    graph.setEnabled(false);

    function emit(extra) {
      api.pending = pending.length;
      api.seq = lastSeq;
      var msg = { collab: 'status', state: api.state, peers: api.peers, seq: lastSeq,
        pending: pending.length, sid: mySid, following: api.following, role: api.role,
        links: api.links };
      for (var k in extra) msg[k] = extra[k];
      post(msg);
    }

    function post(msg) {
      try {
        window.parent.postMessage(JSON.stringify(msg), location.origin);
      } catch (e) { /* ignore */ }
    }

    // Does the message text fit into one message to the server (UTF-8 bytes)?
    function fits(text) {
      if (text.length * 3 <= maxMessage) return true;
      return text.length <= maxMessage && new TextEncoder().encode(text).length <= maxMessage;
    }
    var MB = function (n) { return Math.round(n / 1048576) + ' MB'; };

    function notify(kind, text, extra) {
      var msg = { collab: 'notice', kind: kind, text: text };
      for (var k in extra) msg[k] = extra[k];
      post(msg);
    }

    function send(msg) {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
    }

    function clonePages() { return ui.clonePages(ui.pages); }

    // ---------- file attributes ----------
    function readAttrs(node) {
      var out = {};
      FILE_ATTRS.forEach(function (a) {
        out[a] = node && node.nodeName == 'mxfile' ? node.getAttribute(a) : null;
      });
      return out;
    }
    function attrsOfXml(xml) {
      // the opening tag is enough (a large document takes 100 ms to parse)
      var tag = /^\s*(?:<\?xml[^>]*\?>\s*)?(<mxfile(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/.exec(xml);
      if (tag) xml = tag[1] + '/>';
      try { return readAttrs(mxUtils.parseXml(xml).documentElement); } catch (e) { return readAttrs(null); }
    }
    function diffAttrs(a, b) {
      var out = null;
      FILE_ATTRS.forEach(function (k) {
        if ((a[k] || null) !== (b[k] || null)) { out = out || {}; out[k] = b[k] || null; }
      });
      return out;
    }
    function patchAttrs(attrs, f) {
      var out = {};
      FILE_ATTRS.forEach(function (k) {
        out[k] = f && f[k] !== undefined ? f[k] : attrs[k];
      });
      return out;
    }

    // Canonical form of a document: file attributes plus ids, parents,
    // values, styles, geometry, terminals and child order of every cell.
    function canonicalOf(pages, attrs) {
      var out = [];
      pages.forEach(function (p) {
        ui.updatePageRoot(p);
        var cells = [];
        (function walk(c) {
          var g = c.geometry;
          var v = c.value == null ? null : (typeof c.value === 'string' ? c.value : mxUtils.getXml(c.value));
          cells.push([c.id, c.parent ? c.parent.id : null, v, c.style || null,
            g ? [g.x, g.y, g.width, g.height] : null,
            c.source ? c.source.id : null, c.target ? c.target.id : null]);
          for (var i = 0; i < (c.children ? c.children.length : 0); i++) walk(c.children[i]);
        })(p.root);
        out.push({ id: p.getId(), name: p.getName(), cells: cells });
      });
      var a = {};
      FILE_ATTRS.forEach(function (k) { a[k] = attrs[k] || null; });
      return JSON.stringify({ attrs: a, pages: out });
    }

    // 53-bit string hash (cyrb53). No WebCrypto, so it also works over http.
    function hash(str) {
      var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
      for (var i = 0; i < str.length; i++) {
        var ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
    }

    // ---------- checks when it gets quiet ----------
    // Large diagrams: edits are sent and applied through the changed cells only
    // (see "changed cells" and applyDirect). What that could miss is found here,
    // with the whole document, 1 s after the last change (at most 5 s after the
    // first one while people keep editing):
    //  1. editor = shadow: an edit that did not go through the model is sent
    //  2. shadow = confirmed when nothing is pending, else the editor is redrawn
    //     from confirmed
    //  3. divergence between clients (CryptPad detects "browser fights" in the
    //     same spirit): report a hash of the confirmed state at lastSeq. Every
    //     client must have the same hash for the same seq; the server asks a
    //     client with a different hash to resync.
    function scheduleIdle() {
      var now = Date.now();
      if (!idleTimer) idleDeadline = now + 5000;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(onIdle, Math.max(0, Math.min(1000, idleDeadline - now)));
    }
    function scheduleCheck() {
      checkDue = true;
      scheduleIdle();
    }
    function onIdle() {
      idleTimer = null;
      if (!ready || !confirmed) return;
      if (graph.isMouseDown) { scheduleIdle(); return; } // not in the middle of a drag
      if (!api.viewOnly) {
        flushLocal();
        if (!mxUtils.isEmptyObject(ui.diffPages(shadow, ui.pages))) {
          api.missed = (api.missed || 0) + 1;
          dirtyAll = true;
          flushLocal();
        }
      }
      if (!checkDue) return;
      var state = canonicalOf(confirmed, confirmedAttrs);
      if (!pending.length && canonicalOf(shadow, shadowAttrs) !== state) {
        api.shadowErrors = (api.shadowErrors || 0) + 1;
        console.warn('collab: local copy differs from the confirmed state, redrawing');
        render();
      }
      checkDue = false;
      send({ t: 'check', seq: lastSeq, h: hash(state) });
    }

    // Throws away the local confirmed state and reloads it from the server.
    // Own ops not yet sequenced are kept and replayed.
    function resync(reason) {
      console.warn('collab: resync', reason);
      api.resyncs = (api.resyncs || 0) + 1;
      forceFull = true;
      if (ws) ws.close();
    }

    // ---------- state model ----------
    // confirmed = server state at lastSeq (all sequenced ops applied in order).
    // Every client applies the same ops to the same confirmed state, so
    // confirmed is identical everywhere. What the user sees is
    // confirmed + own pending ops; once pending is empty, all views match.
    var confirmed = null;
    var confirmedAttrs = readAttrs(null);

    // id -> cell maps of pages, built lazily per call
    function cellIndex(pages) {
      var byPage = Object.create(null);
      return function (pageId, cellId) {
        var m = byPage[pageId];
        if (!m) {
          m = byPage[pageId] = Object.create(null);
          for (var i = 0; i < pages.length; i++) {
            if (pages[i] && pages[i].getId() == pageId) {
              ui.updatePageRoot(pages[i]);
              (function walk(c) {
                if (c.id != null) m[c.id] = c;
                for (var j = 0; j < (c.children ? c.children.length : 0); j++) walk(c.children[j]);
              })(pages[i].root);
              break;
            }
          }
        }
        return m[cellId];
      };
    }

    function copy(o) { return JSON.parse(JSON.stringify(o)); }
    function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

    // The diff of an op for the given state: styles merged with the current ones.
    function resolveDiff(pages, op) {
      var diff = copy(op.diff);
      delete diff[EditorUi.DIFF_FILE];
      if (op.sb && diff[EditorUi.DIFF_UPDATE]) {
        var find = cellIndex(pages);
        for (var pid in op.sb) {
          var pu = diff[EditorUi.DIFF_UPDATE][pid];
          var cu = pu && pu.cells && pu.cells[EditorUi.DIFF_UPDATE];
          if (!isObj(cu) || !isObj(op.sb[pid])) continue;
          for (var cid in op.sb[pid]) {
            if (!isObj(cu[cid]) || !('style' in cu[cid])) continue;
            var cell = find(pid, cid);
            if (!cell) continue;
            var cur = cell.style == null ? null : cell.style;
            var base = op.sb[pid][cid];
            if (typeof base !== 'string' && base !== null) continue;
            cu[cid].style = mergeStyle(base, cu[cid].style, cur);
          }
        }
      }
      return diff;
    }

    // Applies an op to a page list and returns the new list.
    function applyToPages(pages, op) {
      // markPages=true: flags patched pages so their cached XML is re-encoded
      // from the patched cells (otherwise a page inserted into the editor
      // later would carry its stale, pre-patch XML)
      return ui.patchPages(pages, resolveDiff(pages, op), true);
    }

    // An op that cannot be applied is skipped, not retried: every client has
    // the same state and fails on it the same way, so they stay equal, and a
    // reload would only meet the same op again (the room could never load).
    function applyOp(op) {
      try {
        confirmed = applyToPages(confirmed, op);
        confirmedAttrs = patchAttrs(confirmedAttrs, op.diff[EditorUi.DIFF_FILE]);
      } catch (e) {
        console.error('collab: op ' + op.seq + ' skipped', e);
        api.skipped = (api.skipped || 0) + 1;
      }
    }

    // The pages of a snapshot. Pages that cannot be read are left out (and an
    // empty page if none is left), instead of failing on every join.
    function pagesOfSnapshot(xml) {
      try { return ui.getPagesForXml(xml); } catch (e) {
        console.error('collab: snapshot unreadable', e);
        api.skipped = (api.skipped || 0) + 1;
      }
      var pages = [];
      try { pages = ui.getPagesForXml(xml, true).filter(Boolean); } catch (e) { /* not XML */ }
      return pages.length ? pages : ui.getPagesForXml(EMPTY_XML);
    }

    // The document the user should see: confirmed + own pending ops.
    function localState() {
      var pages = ui.clonePages(confirmed);
      var attrs = confirmedAttrs;
      pending.forEach(function (p) {
        pages = applyToPages(pages, p);
        attrs = patchAttrs(attrs, p.diff[EditorUi.DIFF_FILE]);
      });
      return { pages: pages, attrs: attrs };
    }

    // ---------- changed cells ----------
    // Comparing or copying a whole diagram takes longer than everything else on
    // large ones (4,500 shapes: 75 ms per comparison, 140 ms per copy). So the
    // cells changed since the shadow are recorded from the model's events, and
    // draw.io's diffPages compares only those in depth (its own realtime does
    // the same); other pages are skipped. Anything unclear: the whole document.
    var changedCells = Object.create(null); // page id -> { cell id: true }
    var dirtyAll = true;
    function markDirty(pageId, cellId) {
      (changedCells[pageId] = changedCells[pageId] || Object.create(null))[cellId] = true;
    }
    function clearDirty() { changedCells = Object.create(null); dirtyAll = false; }
    function recordChanges(edit) {
      var pageId = currentPageId();
      var changes = edit && edit.changes;
      if (!changes || pageId == null) { dirtyAll = true; return; }
      for (var i = 0; i < changes.length && !dirtyAll; i++) {
        var cell = graph.getCellForChange(changes[i]);
        if (cell && cell.id != null) markDirty(pageId, cell.id); else dirtyAll = true;
      }
    }
    function diffFromShadow() {
      if (dirtyAll) {
        return ui.diffPages(shadow, ui.pages);
      }
      var skip = Object.create(null);
      ui.pages.forEach(function (p) { if (!changedCells[p.getId()]) skip[p.getId()] = true; });
      return ui.diffPages(shadow, ui.pages, skip, changedCells);
    }

    // What a diff does: the cells it touches, and whether it only sets
    // attributes of existing cells; null if it does more than change cells.
    var PLAIN = { value: 1, xmlValue: 1, style: 1, geometry: 1, visible: 1, collapsed: 1 };
    function effect(diff) {
      var upd = diff[EditorUi.DIFF_UPDATE];
      for (var k in diff) if (k !== EditorUi.DIFF_UPDATE) return null;
      var e = { cells: Object.create(null), plain: true, removes: false };
      for (var pid in upd) {
        for (var a in upd[pid]) if (a !== 'cells') return null;
        var c = upd[pid].cells || {};
        (c[EditorUi.DIFF_INSERT] || []).forEach(function (j) { e.cells[pid + '/' + j.id] = true; e.plain = false; });
        (c[EditorUi.DIFF_REMOVE] || []).forEach(function (id) { e.cells[pid + '/' + id] = true; e.plain = false; e.removes = true; });
        for (var id in c[EditorUi.DIFF_UPDATE] || {}) {
          e.cells[pid + '/' + id] = true;
          for (var key in c[EditorUi.DIFF_UPDATE][id]) if (!PLAIN[key]) e.plain = false;
        }
      }
      return e;
    }
    // May the remote diff be put on top of the own pending ops, although the
    // server ordered it before them? Only if the order makes no difference:
    // different cells, and at least one side only sets attributes (two
    // insertions or moves may compete for a place; a removal may take a cell
    // with it that a pending op changes).
    function independent(diff) {
      var r = effect(diff);
      return !!r && pending.every(function (p) {
        var o = effect(p.diff);
        if (!o || !(r.plain || (o.plain && !r.removes))) return false;
        for (var k in r.cells) if (o.cells[k]) return false;
        return true;
      });
    }

    // The quick way to show a remote op: the editor equals the shadow (local
    // edits were just flushed), so the same diff goes into both.
    function applyDirect(diff) {
      api.direct = (api.direct || 0) + 1;
      shadow = ui.patchPages(shadow, copy(diff), true);
      applying = true;
      try { file.patch([copy(diff)], null, false); } finally { applying = false; }
      repairEdges(diff);
      scheduleReactiveFlush();
    }

    // Makes the editor show confirmed + pending (any case; whole document).
    function render() {
      api.renders = (api.renders || 0) + 1;
      var local = localState();
      var diff = ui.diffPages(ui.pages, local.pages);
      var f = diffAttrs(readAttrs(ui.fileNode), local.attrs);
      if (f) diff[EditorUi.DIFF_FILE] = f;
      if (!mxUtils.isEmptyObject(diff)) {
        applying = true;
        try {
          // also applies the file attributes (patchFileNode)
          file.patch([diff], null, false);
          if (f) {
            if (typeof ui.updateFileVars === 'function') ui.updateFileVars();
            graph.refresh();
          }
        } finally {
          applying = false;
        }
      }
      // As in draw.io's own realtime (DrawioFile.patch): what the editor
      // changes in reaction to a patch (layout managers, ...) is a local
      // change of this client and must reach the others, otherwise the
      // shared state never contains it. So the shadow is the patched state,
      // not a copy of the editor.
      shadow = local.pages;
      shadowAttrs = local.attrs;
      dirtyAll = true;
      repairEdges(diff);
      if (ready) scheduleReactiveFlush();
    }

    // draw.io (DrawioFile.repairUnrenderableEdges): an edge whose terminal was
    // removed by a concurrent edit has an end that cannot be drawn, so it
    // silently disappears while every copy of the model agrees. Give such
    // ends a point; the repair is sent like any local edit.
    function repairEdges(diff) {
      if (api.viewOnly || typeof file.repairUnrenderableEdges !== 'function') return;
      var ids = diff && diff[EditorUi.DIFF_UPDATE] ? Object.keys(diff[EditorUi.DIFF_UPDATE]) : [];
      ui.pages.forEach(function (page) {
        if (page === ui.currentPage || ids.indexOf(page.getId()) >= 0) {
          ui.updatePageRoot(page);
          var repaired = Object.create(null);
          if (file.repairUnrenderableEdges(page, repaired)) {
            for (var id in repaired) markDirty(page.getId(), id);
          }
        }
      });
    }

    function scheduleReactiveFlush() {
      if (!mxUtils.isEmptyObject(diffFromShadow()) ||
          diffAttrs(shadowAttrs, readAttrs(ui.fileNode))) {
        api.reactive = (api.reactive || 0) + 1;
        if (!flushTimer) flushTimer = setTimeout(flushLocal, 30);
      } else {
        clearDirty();
      }
    }

    // ---------- local changes ----------
    function flushLocal() {
      clearTimeout(flushTimer);
      flushTimer = null;
      if (!ready || api.viewOnly) return;
      // draw.io #5795: an edit that replaces the model root without updating
      // the page is invisible to diffPages, so it would never be sent.
      if (ui.currentPage && ui.currentPage.root !== model.root) {
        api.pageRootErrors = (api.pageRootErrors || 0) + 1;
        console.warn('collab: page root out of sync, change not sent');
      }
      var diff = diffFromShadow();
      var attrs = readAttrs(ui.fileNode);
      var f = diffAttrs(shadowAttrs, attrs);
      if (f) diff[EditorUi.DIFF_FILE] = f;
      if (mxUtils.isEmptyObject(diff)) { clearDirty(); return; }
      if (frozen) {
        // the server takes no edits now (the editor is disabled, but scripts
        // and the AI can still change the model): back to the shared state
        api.refused = (api.refused || 0) + 1;
        render();
        shadow = clonePages();
        shadowAttrs = readAttrs(ui.fileNode);
        clearDirty();
        emit();
        return;
      }
      var op = { id: clientId + ':' + (++opCounter), diff: copy(diff) };
      // base styles for the style merge
      var sb = null, find = cellIndex(shadow);
      var upd = diff[EditorUi.DIFF_UPDATE] || {};
      for (var pid in upd) {
        var cu = upd[pid].cells && upd[pid].cells[EditorUi.DIFF_UPDATE];
        for (var cid in cu || {}) {
          if (!('style' in cu[cid])) continue;
          var before = find(pid, cid);
          if (!before) continue;
          sb = sb || {};
          sb[pid] = sb[pid] || {};
          sb[pid][cid] = before.style == null ? null : before.style;
        }
      }
      if (sb) op.sb = sb;
      var text = opText(op);
      if (!fits(text)) {
        // cannot be shared (opening a very large diagram, a huge image):
        // the editor goes back to confirmed + pending
        api.tooLarge = (api.tooLarge || 0) + 1;
        console.warn('collab: change too large to send', text.length);
        notify('warn', 'この変更は大きすぎて共有できないため、取り消しました（1 回の変更は ' + MB(maxMessage) +
          ' まで）。画像を小さくするか、図を分けてください');
        render();
        shadow = clonePages();
        shadowAttrs = readAttrs(ui.fileNode);
        clearDirty();
        emit();
        return;
      }
      pending.push(op);
      if (ws && ws.readyState === 1) ws.send(text); // first: the others need not wait for the local bookkeeping
      advanceShadow(op.diff);
      shadowAttrs = attrs;
      clearDirty();
      emit();
    }

    // The shadow becomes what the editor shows: by the diff just taken, or by a
    // copy of the editor if the diff does more than change cells or does not
    // lead to the same state.
    function advanceShadow(diff) {
      if (effect(diff)) {
        try {
          shadow = ui.patchPages(shadow, copy(diff), true);
          if (mxUtils.isEmptyObject(diffFromShadow())) return;
        } catch (e) { console.warn('collab: shadow patch failed', e); }
        api.shadowCopies = (api.shadowCopies || 0) + 1;
      }
      shadow = clonePages();
    }

    function opText(op) {
      var m = { t: 'op', id: op.id, diff: op.diff };
      if (op.sb) m.sb = op.sb;
      return JSON.stringify(m);
    }
    function sendOp(op) {
      if (ws && ws.readyState === 1) ws.send(opText(op));
    }

    function scheduleFlush() {
      if (applying || !ready) return;
      if (!flushTimer) flushTimer = setTimeout(flushLocal, 30);
    }
    model.addListener(mxEvent.CHANGE, function (sender, evt) {
      recordChanges(evt.getProperty('edit'));
      scheduleFlush();
      if (ready) scheduleIdle();
    });
    // a patch by someone else (restored version, AI proposal) may change pages
    // that are not shown, without events of the model
    ui.editor.addListener('pagesPatched', function () { if (!applying) dirtyAll = true; });
    // File variables and page groups change the file node, not the model.
    var fileChanged = file.fileChanged;
    file.fileChanged = function () {
      var r = fileChanged.apply(this, arguments);
      dirtyAll = true;
      scheduleFlush();
      return r;
    };

    // ---------- snapshots ----------
    // XML of the confirmed state, with the confirmed file attributes (the
    // editor's file node may carry pending changes).
    function confirmedXml() {
      var node = ui.fileNode;
      var saved = readAttrs(node);
      try {
        FILE_ATTRS.forEach(function (k) {
          if (confirmedAttrs[k] != null) node.setAttribute(k, confirmedAttrs[k]); else node.removeAttribute(k);
        });
        return ui.getXmlForPages(confirmed);
      } finally {
        FILE_ATTRS.forEach(function (k) {
          if (saved[k] != null) node.setAttribute(k, saved[k]); else node.removeAttribute(k);
        });
      }
    }

    function scheduleSnapshot() {
      clearTimeout(snapTimer);
      var delay = acksSinceSnapshot >= 30 ? 0 : 1500;
      snapTimer = setTimeout(function () {
        if (!ready || !confirmed || !ws || ws.readyState !== 1) return;
        acksSinceSnapshot = 0;
        // the confirmed state is exactly the server state at lastSeq
        if (sendSnapshot(confirmedXml())) return;
        // the edits are still shared and kept (op log), but not merged into the saved diagram
        api.snapshotTooLarge = (api.snapshotTooLarge || 0) + 1;
        if (!warnedSnapshot) {
          warnedSnapshot = true;
          notify('warn', 'この図は ' + MB(maxDiagram) + ' を超えたため、まとめて保存できません。' +
            'このまま編集を続けると、保存されていない変更が多くなったところで閲覧専用になります。画像を小さくするか、図を分けてください');
        }
      }, delay);
    }

    // Sends the confirmed state (as of lastSeq): in one message, or in parts
    // when it is larger than one message. false: larger than the server takes.
    function sendSnapshot(xml, label) {
      var whole = { t: 'snapshot', seq: lastSeq, xml: xml };
      if (label != null) whole.label = label;
      var text = JSON.stringify(whole);
      if (fits(text)) { ws.send(text); return true; }
      // as the server counts it (two bytes a character once any is above U+00FF)
      if (xml.length * (/[^\x00-\xff]/.test(xml) ? 2 : 1) > maxDiagram) return false;
      var parts = [], at = 0, size = Math.floor(maxMessage / 4);
      while (at < xml.length) {
        var n = Math.min(size, xml.length - at), m;
        for (;;) {
          var part = { t: 'snapshot-part', seq: lastSeq, i: parts.length, data: xml.slice(at, at + n) };
          if (!parts.length && label != null) part.label = label;
          if (at + n >= xml.length) part.last = true;
          m = JSON.stringify(part);
          if (fits(m)) break;
          n = Math.floor(n / 2); // escaped characters take more room
        }
        parts.push(m);
        at += n;
      }
      api.snapshotParts = (api.snapshotParts || 0) + 1;
      parts.forEach(function (m) { ws.send(m); });
      return true;
    }

    // The server refused own edits (the room is full): they are dropped, the
    // editor shows the shared state again. Edits still on the way are refused
    // too, until the server reads 'resume'.
    function onRefused() {
      if (pending.length) {
        api.refused = (api.refused || 0) + pending.length;
        pending = [];
        render();
        emit();
      }
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'resume' }));
      setFrozen(true);
    }

    function retrySnapshot() {
      clearTimeout(frozenTimer);
      if (!frozen || !ready || !ws || ws.readyState !== 1) return;
      if (!sendSnapshot(confirmedXml())) return; // too large: nothing to try again
      frozenTimer = setTimeout(retrySnapshot, 10000);
    }

    function setFrozen(on) {
      on = !!on;
      if (frozen === on) return;
      frozen = api.frozen = on;
      if (ready && !outdated) graph.setEnabled(!api.viewOnly && !frozen);
      if (on) {
        notify('warn', '保存されていない変更が多すぎるため、いまは編集できません（閲覧専用）。' +
          '保存できるようになると、また編集できます。画像を小さくするか、図を分けてください');
        // a snapshot may make room again (tried again while read-only)
        if (!api.viewOnly) retrySnapshot();
      } else {
        notify('info', 'また編集できるようになりました');
        if (ready) scheduleFlush();
      }
      emit();
    }

    // ---------- changes lost to a concurrent delete ----------
    // Deletes win: when someone removes a shape (or its container) while you
    // are still changing it, your change disappears. draw.io's own realtime
    // resurrects such cells instead; here the user is told and can restore.
    // Snapshot of the cells the pending ops touch, taken before remote ops.
    function touchedBefore() {
      if (!pending.length) return null;
      var touched = [];
      pending.forEach(function (p) {
        var upd = p.diff[EditorUi.DIFF_UPDATE] || {};
        for (var pid in upd) {
          var cells = upd[pid].cells || {};
          (cells[EditorUi.DIFF_INSERT] || []).forEach(function (c) { touched.push([pid, c.id]); });
          for (var cid in cells[EditorUi.DIFF_UPDATE] || {}) touched.push([pid, cid]);
        }
        (p.diff[EditorUi.DIFF_INSERT] || []).forEach(function (pg) {
          if (pg && pg.id) touched.push([pg.id, null]);
        });
      });
      if (!touched.length) return null;
      var curId = currentPageId();
      var before = [];
      var find = cellIndex(ui.pages);
      touched.forEach(function (t) {
        if (t[1] == null) return;
        var cell = find(t[0], t[1]);
        if (!cell || before.some(function (b) { return b.page === t[0] && b.id === t[1]; })) return;
        var entry = { page: t[0], id: t[1], label: cell.value != null ? graph.convertValueToString(cell) : '' };
        if (t[0] === curId && model.getCell(t[1]) === cell) {
          // deep copy for restoring, with absolute geometry and the drawn ends of edges
          entry.parentId = cell.parent ? cell.parent.id : null;
          entry.origin = ui.getAbsoluteOrigin(cell.parent);
          entry.clone = model.cloneCell(cell, true);
          // clones get no id (mxCell.mxTransient): keep the original ids so
          // that the restored cells are the same cells for everyone
          (function copyIds(orig, copy) {
            copy.id = orig.id;
            for (var i = 0; i < (orig.children ? orig.children.length : 0); i++) copyIds(orig.children[i], copy.children[i]);
          })(cell, entry.clone);
          var st = graph.view.getState(cell);
          if (cell.edge && st && st.absolutePoints && st.absolutePoints.length > 1) {
            var s = graph.view.scale, tr = graph.view.translate;
            var toModel = function (pt) { return pt ? new mxPoint(pt.x / s - tr.x, pt.y / s - tr.y) : null; };
            entry.ends = [toModel(st.absolutePoints[0]), toModel(st.absolutePoints[st.absolutePoints.length - 1])];
            entry.terminals = [cell.source ? cell.source.id : null, cell.target ? cell.target.id : null];
          }
        }
        before.push(entry);
      });
      return before;
    }

    function reportLost(before) {
      if (!before || !before.length) return;
      var find = cellIndex(ui.pages);
      var lost = before.filter(function (b) { return !find(b.page, b.id); });
      // only the outermost lost cells (their copies contain the children)
      var ids = Object.create(null);
      lost.forEach(function (b) { ids[b.page + '/' + b.id] = true; });
      lost = lost.filter(function (b) {
        if (!b.clone) return true;
        for (var c = b.clone.parent; c; c = c.parent) if (ids[b.page + '/' + c.id]) return false;
        return true;
      });
      if (!lost.length) return;
      api.lost = api.lost.concat(lost);
      var names = lost.map(function (b) { return b.label; }).filter(Boolean).slice(0, 3).join('、');
      notify('lost', lost.length + ' 個の図形への変更が、他の人の削除によって失われました' +
        (names ? '（' + names + '）' : ''), { restorable: lost.some(function (b) { return b.clone; }) });
    }

    // Puts lost cells back (on the current page) as a normal, undoable edit.
    api.restoreLost = function () {
      var items = api.lost.filter(function (b) { return b.clone && b.page === currentPageId(); });
      api.lost = [];
      if (!items.length || !graph.isEnabled()) return 0;
      var layer = graph.getDefaultParent();
      var restored = [];
      model.beginUpdate();
      try {
        items.forEach(function (b) {
          var cell = b.clone;
          var parent = b.parentId != null ? model.getCell(b.parentId) : null;
          if (model.getCell(cell.id)) return; // already back
          if (!parent) {
            parent = layer;
            // keep the absolute position when the container is gone
            if (cell.geometry && !cell.edge && b.origin) {
              cell.geometry = cell.geometry.clone();
              cell.geometry.translate(b.origin.x, b.origin.y);
            }
          }
          var src = null, trg = null;
          if (cell.edge) {
            src = b.terminals && b.terminals[0] ? model.getCell(b.terminals[0]) : null;
            trg = b.terminals && b.terminals[1] ? model.getCell(b.terminals[1]) : null;
            cell.geometry = cell.geometry ? cell.geometry.clone() : new mxGeometry();
            cell.geometry.relative = true;
            if (!src && b.ends) cell.geometry.setTerminalPoint(b.ends[0], true);
            if (!trg && b.ends) cell.geometry.setTerminalPoint(b.ends[1], false);
          }
          graph.addCell(cell, parent, null, src, trg);
          restored.push(cell);
        });
      } finally {
        model.endUpdate();
      }
      if (restored.length) graph.setSelectionCells(restored);
      return restored.length;
    };

    // ---------- remote messages ----------
    // Applies sequenced ops to confirmed; own ops among them are done.
    function applySequenced(ops) {
      ops.forEach(function (o) {
        applyOp(o);
        pending = pending.filter(function (p) { return p.id !== o.id; });
      });
    }

    function onWelcome(msg) {
      mySid = msg.sid;
      api.sid = msg.sid;
      if (msg.limit > 0) maxMessage = msg.limit;
      if (msg.diagramLimit > 0) maxDiagram = msg.diagramLimit;
      api.peers = msg.peers;
      api.color = msg.color;
      api.role = msg.role;
      api.links = msg.links;
      // the server decides the role (ACCESS_MODE=link: from the key)
      if (msg.role === 'view') api.viewOnly = true;
      flushLocal();
      var before = touchedBefore();
      if (msg.mode === 'full') {
        confirmed = pagesOfSnapshot(msg.snapshot.xml);
        confirmedAttrs = attrsOfXml(msg.snapshot.xml);
      }
      applySequenced(msg.ops);
      lastSeq = msg.seq;
      lazy.run(render);
      reportLost(before);
      ready = true;
      forceFull = false;
      retry = 0;
      failures = 0;
      api.state = 'online';
      frozen = api.frozen = !!msg.full;
      graph.setEnabled(!api.viewOnly && !frozen);
      if (frozen) setTimeout(retrySnapshot, 0);
      if (frozen) notify('warn', '保存されていない変更が多すぎるため、いまは編集できません（閲覧専用）。保存できるようになると、また編集できます');
      setTimeout(function () { if (ready) scheduleReactiveFlush(); }, 0);
      // Ops still pending were never sequenced (or the ack was lost): send
      // them again; the server ignores ids it has already sequenced.
      pending.forEach(sendOp);
      sendView(true);
      emit();
    }

    function onOp(msg) {
      if (msg.seq <= lastSeq) return; // already have it
      // one missing in between: this state would differ from everybody's
      // (found later by the hash check anyway; reload now)
      if (msg.seq !== lastSeq + 1) { api.gaps = (api.gaps || 0) + 1; resync('gap before seq ' + msg.seq); return; }
      flushLocal();
      // a viewer's editor must show the shared state only (its edits are not sent)
      var clean = !api.viewOnly || mxUtils.isEmptyObject(diffFromShadow());
      var diff = clean && independent(msg.diff) ? resolveDiff(confirmed, msg) : null;
      var before = diff ? null : touchedBefore();
      applyOp(msg);
      lastSeq = msg.seq;
      if (diff) applyDirect(diff); else render();
      reportLost(before);
      refreshOverlays();
      scheduleCheck();
      emit();
    }

    function onAck(msg) {
      var op = null;
      pending = pending.filter(function (p) {
        if (p.id === msg.id) { op = p; return false; }
        return true;
      });
      if (op && msg.seq > lastSeq) {
        // the server put our op right after everything we have received
        applyOp(op);
        lastSeq = msg.seq;
      } else if (op) {
        // a resent op the server had already sequenced (its ack was lost):
        // its effect is already in confirmed, drop the local copy
        render();
      }
      acksSinceSnapshot++;
      scheduleCheck();
      scheduleSnapshot();
      emit();
    }

    // ---------- connection ----------
    function connect() {
      if (ws || outdated) return;
      api.state = ready ? 'reconnecting' : 'connecting';
      if (failures >= 2 && api.authExpired) api.state = 'unauthorized';
      emit();
      // (a connection that was already closed again is simply replaced)
      var first = early && early.ws.readyState <= 1 ? early : null;
      early = null;
      var sock = ws = first ? first.ws : new WebSocket(socketUrl(ready && !forceFull ? lastSeq : null));
      var opened = sock.readyState === 1;
      sock.onopen = function () { opened = true; };
      sock.onmessage = function (e) {
        var msg;
        try { msg = JSON.parse(e.data); } catch (err) { return; }
        try {
          switch (msg.t) {
            case 'welcome': api.authExpired = false; onWelcome(msg); break;
            case 'op': if (ready) onOp(msg); break;
            case 'ack': onAck(msg); break;
            case 'refused': onRefused(); break;
            case 'denied':
              // no new room now (storage full, too many new rooms): reconnecting cannot help
              denied = true;
              api.state = 'denied';
              notify('warn', {
                'too many new rooms': '新しい部屋を作りすぎています。しばらくしてから開き直してください',
                'storage full': 'サーバーの保存領域が一杯のため、新しい部屋を作れません。管理者に連絡してください',
                'link expired': 'このリンクの有効期限が切れました。新しいリンクを受け取ってください',
                'link revoked': 'この部屋のリンクは無効になりました。新しいリンクを受け取ってください'
              }[msg.reason] || 'この部屋には入れません');
              emit();
              break;
            case 'full': setFrozen(msg.on); break;
            case 'peers': api.peers = msg.peers; emit(); break;
            case 'leave': removeRemote(msg.sid); break;
            case 'cursors': onCursors(msg.list); break;
            case 'sel': onSel(msg); break;
            case 'view': onView(msg); break;
            case 'history': post({ collab: 'history' }); break;
            case 'version': post({ collab: 'version', ok: msg.ok, version: msg.version }); break;
            case 'ai':
              // shared AI chat (collab-ai.js draws the outlines, room.js the chat)
              post({ collab: 'ai', msg: msg });
              if (api.hooks.ai) api.hooks.ai(msg);
              break;
            case 'resync': resync('server: state differs from other clients'); break;
            case 'outdated': outdated = true; api.state = 'outdated'; graph.setEnabled(false); emit(); break;
          }
        } catch (err) {
          console.error('collab: failed to handle', msg.t, err);
          // a failed patch leaves the local state unknown: reload it
          if (msg.t === 'op' || msg.t === 'welcome' || msg.t === 'ack') resync('apply failed');
        }
      };
      sock.onclose = function () {
        if (ws === sock) ws = null;
        if (outdated || denied) return; // a reload is needed, reconnecting cannot help
        for (var sid in remotes) removeRemote(sid);
        if (idle) { api.state = 'idle'; emit(); return; }
        failures = opened ? 0 : failures + 1;
        api.state = api.authExpired ? 'unauthorized' : 'offline';
        emit();
        // Several failed attempts: maybe the login session expired (behind
        // ALB+Cognito the WebSocket is then refused). Ask the server.
        if (failures >= 2) checkAuth();
        var delay = Math.min(500 * Math.pow(2, retry++), 5000);
        setTimeout(connect, delay);
      };
      if (first) first.queue.forEach(function (e) { sock.onmessage(e); });
    }

    function checkAuth() {
      try {
        fetch('/api/me', { redirect: 'manual', cache: 'no-store' }).then(function (r) {
          // 401, or a redirect to the identity provider
          var expired = r.status === 401 || r.type === 'opaqueredirect';
          if (expired !== !!api.authExpired) {
            api.authExpired = expired;
            if (!ws) { api.state = expired ? 'unauthorized' : 'offline'; emit(); }
          }
        }, function () { /* server unreachable: just offline */ });
      } catch (e) { /* ignore */ }
    }

    // ---------- idle tabs ----------
    // Like draw.io (DrawioFileSync.inactivityTimeoutSeconds): a tab nobody
    // uses for a long time lets go of its connection, and comes back with the
    // missed changes as soon as it is used again.
    var IDLE_MS = Number(urlParams.collabIdle || 1800) * 1000;
    var lastInput = Date.now();
    function activity() {
      lastInput = Date.now();
      if (idle) {
        idle = false;
        retry = 0;
        connect();
      }
    }
    ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'focus'].forEach(function (ev) {
      window.addEventListener(ev, activity, true);
    });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) activity(); });
    setInterval(function () {
      if (!idle && ready && ws && !pending.length && Date.now() - lastInput > IDLE_MS) {
        idle = true;
        ws.close();
      }
    }, Math.min(10000, IDLE_MS / 2));

    // ---------- presence: cursors and selections ----------
    var remotes = {}; // sid -> { name, color, page, x, y, ids, el, highlights, view }
    var lastCursor = 0, cursorTimer = null;

    function currentPageId() { return ui.currentPage ? ui.currentPage.getId() : null; }

    graph.addMouseListener({
      mouseDown: function () {},
      mouseMove: function (sender, me) {
        var evt = me.getEvent();
        var now = Date.now();
        var run = function () {
          lastCursor = Date.now();
          var pt = graph.getPointForEvent(evt, false);
          send({ t: 'cursor', page: currentPageId(), x: Math.round(pt.x), y: Math.round(pt.y) });
        };
        clearTimeout(cursorTimer);
        if (now - lastCursor > 60) run(); else cursorTimer = setTimeout(run, 60);
      },
      mouseUp: function () {}
    });
    graph.container.addEventListener('mouseleave', function () {
      clearTimeout(cursorTimer);
      send({ t: 'cursor', hide: true });
    });
    // Like draw.io's P2PCollab: large selections (select all) are not
    // shared, the remote highlight is cleared instead.
    var SELECTION_LIMIT = 50;
    graph.getSelectionModel().addListener(mxEvent.CHANGE, function () {
      var cells = graph.getSelectionCells();
      send({ t: 'sel', page: currentPageId(), ids: cells.length > SELECTION_LIMIT ? [] :
        cells.map(function (c) { return String(c.id); }) });
    });

    function remote(msg) {
      var r = remotes[msg.sid];
      if (!r) {
        r = remotes[msg.sid] = { name: msg.name, color: msg.color, ids: [], highlights: [] };
        r.el = document.createElement('div');
        r.el.className = 'collab-cursor';
        r.el.setAttribute('data-name', msg.name);
        r.el.style.cssText = 'position:absolute;pointer-events:none;z-index:3;transition:left 80ms linear,top 80ms linear;display:none;';
        r.el.innerHTML = '<svg width="14" height="20" viewBox="0 0 14 20" style="display:block">' +
          '<path d="M0 0 L0 16 L4 12 L7 19 L10 18 L7 11 L13 11 Z" stroke="white" stroke-width="1"/></svg>' +
          '<span style="display:inline-block;margin:-4px 0 0 10px;padding:1px 6px;border-radius:4px;' +
          'font:12px sans-serif;color:#fff;white-space:nowrap"></span>';
        // colors come from the server, but set them as properties, not markup
        r.el.querySelector('path').setAttribute('fill', msg.color);
        r.el.querySelector('span').style.background = msg.color;
        r.el.querySelector('span').textContent = msg.name;
        graph.container.appendChild(r.el);
      }
      return r;
    }

    function placeCursor(r) {
      var visible = r.x != null && r.page === currentPageId();
      r.el.style.display = visible ? 'block' : 'none';
      if (visible) {
        var s = graph.view.scale, t = graph.view.translate;
        r.el.style.left = ((r.x + t.x) * s) + 'px';
        r.el.style.top = ((r.y + t.y) * s) + 'px';
      }
    }

    function placeSelection(r) {
      r.highlights.forEach(function (h) { h.destroy(); });
      r.highlights = [];
      if (r.selPage !== currentPageId()) return;
      r.ids.forEach(function (id) {
        var cell = model.getCell(id);
        var state = cell ? graph.view.getState(cell) : null;
        if (state) {
          var h = new mxCellHighlight(graph, r.color, 3);
          h.highlight(state);
          r.highlights.push(h);
        }
      });
    }

    // A batch of the latest cursor positions (the server sends one every 50 ms);
    // drawn once per animation frame.
    var cursorFrame = null, movedCursors = {};
    function onCursors(list) {
      if (!Array.isArray(list)) return;
      list.forEach(function (msg) {
        if (!msg || msg.sid === mySid || typeof msg.sid !== 'string') return;
        var r = remote(msg);
        if (msg.hide) { r.x = null; } else { r.page = msg.page; r.x = msg.x; r.y = msg.y; }
        api.cursors[msg.sid] = { name: msg.name, page: r.page, x: r.x, y: r.y };
        movedCursors[msg.sid] = r;
      });
      if (!cursorFrame) {
        cursorFrame = requestAnimationFrame(function () {
          cursorFrame = null;
          for (var sid in movedCursors) if (remotes[sid] === movedCursors[sid]) placeCursor(movedCursors[sid]);
          movedCursors = {};
        });
      }
    }

    function onSel(msg) {
      var r = remote(msg);
      r.ids = Array.isArray(msg.ids) && msg.ids.length <= 1000 ? msg.ids : [];
      r.selPage = msg.page;
      placeSelection(r);
    }

    function removeRemote(sid) {
      var r = remotes[sid];
      if (sid === api.following) { api.following = null; emit(); }
      if (!r) return;
      r.highlights.forEach(function (h) { h.destroy(); });
      if (r.el.parentNode) r.el.parentNode.removeChild(r.el);
      delete remotes[sid];
      delete api.cursors[sid];
    }

    function refreshOverlays() {
      for (var sid in remotes) {
        placeCursor(remotes[sid]);
        placeSelection(remotes[sid]);
      }
      if (api.hooks.refresh) api.hooks.refresh();
    }
    graph.view.addListener(mxEvent.SCALE_AND_TRANSLATE, refreshOverlays);
    graph.view.addListener(mxEvent.SCALE, refreshOverlays);
    graph.view.addListener(mxEvent.TRANSLATE, refreshOverlays);
    ui.editor.addListener('pageSelected', refreshOverlays);
    ui.addListener('pageSelected', refreshOverlays);

    // ---------- follow a user (viewport sharing) ----------
    // Everyone shares the area they look at (graph coordinates). Following a
    // user shows the same area, also across pages, until you scroll or zoom.
    var viewTimer = null, lastViewSent = '', moving = false;
    function visibleArea() {
      var s = graph.view.scale, t = graph.view.translate, c = graph.container;
      return { page: currentPageId(), x: Math.round(c.scrollLeft / s - t.x), y: Math.round(c.scrollTop / s - t.y),
        w: Math.max(1, Math.round(c.clientWidth / s)), h: Math.max(1, Math.round(c.clientHeight / s)) };
    }
    function sendView(force) {
      clearTimeout(viewTimer);
      viewTimer = setTimeout(function () {
        if (!ready) return;
        var v = visibleArea();
        var key = JSON.stringify(v);
        if (!force && key === lastViewSent) return;
        lastViewSent = key;
        v.t = 'view';
        send(v);
      }, force ? 0 : 150);
    }
    graph.container.addEventListener('scroll', function () { sendView(); });
    graph.view.addListener(mxEvent.SCALE, function () { sendView(); });
    graph.view.addListener(mxEvent.SCALE_AND_TRANSLATE, function () { sendView(); });
    ui.addListener('pageSelected', function () { sendView(); });

    function showArea(v) {
      moving = true;
      try {
        if (v.page !== currentPageId()) {
          var page = ui.getPageById ? ui.getPageById(v.page) : null;
          if (!page) for (var i = 0; i < ui.pages.length; i++) if (ui.pages[i].getId() === v.page) page = ui.pages[i];
          if (page) ui.selectPage(page);
        }
        var c = graph.container;
        var s = Math.max(0.1, Math.min(4, Math.min(c.clientWidth / v.w, c.clientHeight / v.h)));
        if (Math.abs(s - graph.view.scale) > 0.001) graph.zoomTo(s);
        var t = graph.view.translate;
        s = graph.view.scale;
        c.scrollLeft = Math.round((v.x + t.x) * s - (c.clientWidth - v.w * s) / 2);
        c.scrollTop = Math.round((v.y + t.y) * s - (c.clientHeight - v.h * s) / 2);
      } finally {
        setTimeout(function () { moving = false; }, 50);
      }
    }

    function onView(msg) {
      var r = remote(msg);
      r.view = { page: msg.page, x: msg.x, y: msg.y, w: msg.w, h: msg.h };
      if (api.following === msg.sid) showArea(r.view);
    }

    api.follow = function (sid) {
      api.following = sid && remotes[sid] ? sid : null;
      if (api.following && remotes[sid].view) showArea(remotes[sid].view);
      emit();
      return api.following;
    };
    // Scrolling or zooming yourself stops following.
    function stopFollowing() {
      if (api.following && !moving) { api.following = null; emit(); }
    }
    graph.container.addEventListener('wheel', stopFollowing, { passive: true });
    graph.container.addEventListener('mousedown', stopFollowing);
    graph.container.addEventListener('touchstart', stopFollowing, { passive: true });
    window.addEventListener('keydown', stopFollowing, true);

    // ---------- versions ----------
    // Saves the current confirmed state as a named version (kept for good).
    api.saveVersion = function (label) {
      return new Promise(function (resolve) {
        flushLocal();
        var t0 = Date.now();
        (function wait() {
          if (pending.length && Date.now() - t0 < 5000) return setTimeout(wait, 100);
          if (ws && ws.readyState === 1 && !sendSnapshot(confirmedXml(), String(label || '').slice(0, 60))) {
            post({ collab: 'version', ok: false });
            return resolve(false);
          }
          resolve(true);
        })();
      });
    };

    // Makes the document look like the given version, as one undoable local
    // edit that is synced like any other (nobody loses the newer state: it is
    // still in the history, and Ctrl+Z brings it back).
    api.restoreVersion = function (xml) {
      if (!ready || api.viewOnly) return false;
      var pages = ui.getPagesForXml(xml);
      if (!pages || !pages.length) return false;
      flushLocal();
      var diff = ui.diffPages(ui.pages, pages);
      var f = diffAttrs(readAttrs(ui.fileNode), attrsOfXml(xml));
      if (f) diff[EditorUi.DIFF_FILE] = f;
      if (mxUtils.isEmptyObject(diff)) return true;
      file.patch([diff], null, true);
      if (f) { if (typeof ui.updateFileVars === 'function') ui.updateFileVars(); graph.refresh(); }
      flushLocal();
      return true;
    };

    // ---------- Mermaid ----------
    // Turns Mermaid text (e.g. a block in a summary copied from Copilot) into
    // editable draw.io shapes with draw.io's own converter, the one behind
    // Arrange > Insert > Mermaid (docs/adr/0029). No AI. It is one local edit,
    // synced like any other, and Ctrl+Z undoes it. Resolves to
    // { ok, cells } or { ok: false, error }.
    api.insertMermaid = function (text) {
      return new Promise(function (resolve) {
        var fail = function (e) { resolve({ ok: false, error: String((e && e.message) || e || 'error') }); };
        if (!ready || api.viewOnly || !graph.isEnabled()) return resolve({ ok: false, error: 'not_editable' });
        if (typeof ui.loadMermaid !== 'function' || typeof ui.parseMermaidDiagram !== 'function') return fail('unsupported');
        ui.loadMermaid(function () {
          if (!EditorUi.isMermaidSupported()) return fail('unsupported');
          var version = EditorUi.getInsertMermaidVersion();
          ui.parseMermaidDiagram(text, null, function (xml) {
            try {
              if (!ready || !graph.isEnabled()) return resolve({ ok: false, error: 'not_editable' });
              var wrapped = mxMermaidToDrawio.wrapGroup(xml, text, EditorUi.getInsertMermaidConfig(),
                version != null ? { version: version } : null);
              var pt = graph.getFreeInsertPoint();
              var cells = null;
              graph.getModel().beginUpdate();
              try {
                cells = ui.importXml(ui.addMermaidTooltip(wrapped), Math.max(pt.x, 20), Math.max(pt.y, 20),
                  true, null, null, ui.getConvertedDiagramStyles());
                if (cells && cells.length) graph.setSelectionCells(cells);
              } finally {
                graph.getModel().endUpdate();
              }
              if (graph.getSelectionCell()) graph.scrollCellToVisible(graph.getSelectionCell());
              flushLocal();
              resolve({ ok: true, cells: cells ? cells.length : 0 });
            } catch (e) { fail(e); }
          }, fail, null, version);
        }, fail);
      });
    };

    // ---------- test / debugging API ----------
    // Canonical form of the whole document for convergence checks.
    api.canonical = function () { return canonicalOf(ui.pages, readAttrs(ui.fileNode)); };
    api.mergeStyle = mergeStyle;
    // Test hook: silently corrupt the local copy (confirmed and editor) of the
    // first shape, as a bug would, to check that divergence is detected.
    api.debugCorrupt = function () {
      var p = confirmed[0];
      ui.updatePageRoot(p);
      var layer = p.root.getChildAt(0);
      var c = layer && layer.getChildAt(0);
      if (!c) return false;
      c.value = 'CORRUPT';
      applying = true;
      try { model.setValue(model.getCell(c.id), 'CORRUPT'); } finally { applying = false; }
      shadow = clonePages();
      scheduleCheck();
      return true;
    };
    api.exportXml = function () { return mxUtils.getXml(ui.getXmlFileData(true, false, true)); };
    api.flush = flushLocal;

    // For collab-ai.js (same page, loaded after this file).
    api.internal = { ui: ui, file: file, graph: graph, flushLocal: flushLocal, cellIndex: cellIndex,
      mergeStyle: mergeStyle, parseStyle: parseStyle, isReady: function () { return ready; },
      currentPageId: currentPageId, post: post };

    connect();
  }
})();
