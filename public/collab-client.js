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
 * edits of the same attribute: the op sequenced last wins.
 */
(function () {
  'use strict';
  if (typeof urlParams === 'undefined' || !urlParams.room) return;

  var ROOM = urlParams.room;
  var NAME = urlParams.name || 'guest';
  var api = window.__collab = { state: 'loading', peers: [], seq: 0, pending: 0, cursors: {},
    viewOnly: urlParams.view === '1' };

  (function waitForDraw() {
    if (window.Draw && typeof window.Draw.loadPlugin === 'function') {
      window.Draw.loadPlugin(function (ui) { waitForFile(ui); });
    } else {
      setTimeout(waitForDraw, 20);
    }
  })();

  function waitForFile(ui) {
    var file = ui.getCurrentFile();
    if (file && ui.pages && ui.pages.length) start(ui, file);
    else setTimeout(function () { waitForFile(ui); }, 50);
  }

  function start(ui, file) {
    var graph = ui.editor.graph;
    var model = graph.model;
    var clientId = Math.random().toString(36).slice(2, 10);
    var ws = null, mySid = null, retry = 0;
    var ready = false;        // initial state received
    var applying = false;     // suppress local change detection
    var shadow = null;        // pages as last synced
    var pending = [];         // own ops not yet acknowledged {id, diff}
    var lastSeq = 0;          // last server seq reflected in local state
    var opCounter = 0, acksSinceSnapshot = 0;
    var flushTimer = null, snapTimer = null;

    var forceFull = false;    // next connect asks for the full state
    var outdated = false;     // server runs another draw.io build: reload needed
    var PROTOCOL = 2;         // must match COLLAB_PROTOCOL in server.mjs
    var checkTimer = null;

    api.ui = ui;

    // Like CryptPad (#1407 / #2238): no editing until the room state has
    // arrived, otherwise edits made while loading would be overwritten.
    graph.setEnabled(false);

    function emit() {
      api.pending = pending.length;
      api.seq = lastSeq;
      try {
        window.parent.postMessage(JSON.stringify({ collab: 'status', state: api.state,
          peers: api.peers, seq: lastSeq, pending: pending.length }), location.origin);
      } catch (e) { /* ignore */ }
    }

    function send(msg) {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
    }

    function clonePages() { return ui.clonePages(ui.pages); }

    // Canonical form of a page list: ids, parents, values, styles, geometry,
    // terminals and child order of every cell on every page.
    function canonicalOf(pages) {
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
      return JSON.stringify(out);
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

    // Divergence check (CryptPad detects "browser fights" in the same spirit):
    // when idle, report a hash of the confirmed state at lastSeq. Every client
    // must have the same hash for the same seq; the server asks a client
    // with a different hash to resync.
    function scheduleCheck() {
      clearTimeout(checkTimer);
      checkTimer = setTimeout(function () {
        if (!ready || !confirmed) return;
        send({ t: 'check', seq: lastSeq, h: hash(canonicalOf(confirmed)) });
      }, 1000);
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

    function applyToPages(pages, diff) {
      // markPages=true: flags patched pages so their cached XML is re-encoded
      // from the patched cells (otherwise a page inserted into the editor
      // later would carry its stale, pre-patch XML)
      return ui.patchPages(pages, JSON.parse(JSON.stringify(diff)), true);
    }

    // Makes the editor show confirmed + pending.
    function render() {
      var local = ui.clonePages(confirmed);
      pending.forEach(function (p) { local = applyToPages(local, p.diff); });
      var diff = ui.diffPages(ui.pages, local);
      if (!mxUtils.isEmptyObject(diff)) {
        applying = true;
        try {
          file.patch([diff], null, false);
        } finally {
          applying = false;
        }
      }
      // As in draw.io's own realtime (DrawioFile.patch): what the editor
      // changes in reaction to a patch (layout managers, ...) is a local
      // change of this client and must reach the others, otherwise the
      // shared state never contains it. So the shadow is the patched state,
      // not a copy of the editor.
      shadow = local;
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
          if (file.repairUnrenderableEdges(page)) api.repairs = (api.repairs || 0) + 1;
        }
      });
    }

    function scheduleReactiveFlush() {
      if (!mxUtils.isEmptyObject(ui.diffPages(shadow, ui.pages))) {
        api.reactive = (api.reactive || 0) + 1;
        if (!flushTimer) flushTimer = setTimeout(flushLocal, 30);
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
      var diff = ui.diffPages(shadow, ui.pages);
      if (mxUtils.isEmptyObject(diff)) return;
      shadow = clonePages();
      var op = { id: clientId + ':' + (++opCounter), diff: JSON.parse(JSON.stringify(diff)) };
      pending.push(op);
      send({ t: 'op', id: op.id, diff: op.diff });
      emit();
    }

    model.addListener(mxEvent.CHANGE, function () {
      if (applying || !ready) return;
      if (!flushTimer) flushTimer = setTimeout(flushLocal, 30);
    });

    // ---------- snapshots ----------
    function scheduleSnapshot() {
      clearTimeout(snapTimer);
      var delay = acksSinceSnapshot >= 30 ? 0 : 1500;
      snapTimer = setTimeout(function () {
        if (!ready || !confirmed || !ws || ws.readyState !== 1) return;
        acksSinceSnapshot = 0;
        // the confirmed state is exactly the server state at lastSeq
        send({ t: 'snapshot', seq: lastSeq, xml: ui.getXmlForPages(confirmed) });
      }, delay);
    }

    // ---------- remote messages ----------
    // Applies sequenced ops to confirmed; own ops among them are done.
    function applySequenced(ops) {
      ops.forEach(function (o) {
        confirmed = applyToPages(confirmed, o.diff);
        pending = pending.filter(function (p) { return p.id !== o.id; });
      });
    }

    function onWelcome(msg) {
      api.lastWelcome = { mode: msg.mode, seq: msg.seq, ops: msg.ops.length, snapshotSeq: msg.snapshot && msg.snapshot.seq };
      mySid = msg.sid;
      api.peers = msg.peers;
      api.color = msg.color;
      flushLocal();
      if (msg.mode === 'full') {
        confirmed = ui.getPagesForXml(msg.snapshot.xml);
      }
      applySequenced(msg.ops);
      lastSeq = msg.seq;
      render();
      ready = true;
      forceFull = false;
      retry = 0;
      api.state = 'online';
      if (!api.viewOnly) graph.setEnabled(true);
      scheduleReactiveFlush();
      // Ops still pending were never sequenced (or the ack was lost): send
      // them again; the server ignores ids it has already sequenced.
      pending.forEach(function (p) { send({ t: 'op', id: p.id, diff: p.diff }); });
      emit();
    }

    function onOp(msg) {
      flushLocal();
      confirmed = applyToPages(confirmed, msg.diff);
      lastSeq = msg.seq;
      render();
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
        confirmed = applyToPages(confirmed, op.diff);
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
      api.state = ready ? 'reconnecting' : 'connecting';
      emit();
      var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host +
        '/rt?room=' + encodeURIComponent(ROOM) + '&name=' + encodeURIComponent(NAME) +
        (api.viewOnly ? '&view=1' : '') +
        // the server refuses clients running another draw.io build or protocol
        '&dv=' + encodeURIComponent(EditorUi.VERSION) + '&pv=' + PROTOCOL +
        (ready && !forceFull ? '&since=' + lastSeq : '');
      ws = new WebSocket(url);
      ws.onmessage = function (e) {
        var msg;
        try { msg = JSON.parse(e.data); } catch (err) { return; }
        try {
          switch (msg.t) {
            case 'welcome': onWelcome(msg); break;
            case 'op': if (ready) onOp(msg); break;
            case 'ack': onAck(msg); break;
            case 'peers': api.peers = msg.peers; emit(); break;
            case 'leave': removeRemote(msg.sid); break;
            case 'cursor': onCursor(msg); break;
            case 'sel': onSel(msg); break;
            case 'resync': resync('server: state differs from other clients'); break;
            case 'outdated': outdated = true; api.state = 'outdated'; graph.setEnabled(false); emit(); break;
          }
        } catch (err) {
          console.error('collab: failed to handle', msg.t, err);
          // a failed patch leaves the local state unknown: reload it
          if (msg.t === 'op' || msg.t === 'welcome' || msg.t === 'ack') resync('apply failed');
        }
      };
      ws.onclose = function () {
        ws = null;
        if (outdated) return; // a reload is needed, reconnecting cannot help
        api.state = 'offline';
        for (var sid in remotes) removeRemote(sid);
        emit();
        var delay = Math.min(500 * Math.pow(2, retry++), 5000);
        setTimeout(connect, delay);
      };
    }

    // ---------- presence: cursors and selections ----------
    var remotes = {}; // sid -> { name, color, page, x, y, ids, el, highlights }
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
        r.el.style.cssText = 'position:absolute;pointer-events:none;z-index:3;transition:left 80ms linear,top 80ms linear;';
        r.el.innerHTML = '<svg width="14" height="20" viewBox="0 0 14 20" style="display:block">' +
          '<path d="M0 0 L0 16 L4 12 L7 19 L10 18 L7 11 L13 11 Z" fill="' + msg.color +
          '" stroke="white" stroke-width="1"/></svg><span style="display:inline-block;margin:-4px 0 0 10px;padding:1px 6px;border-radius:4px;' +
          'font:12px sans-serif;color:#fff;white-space:nowrap;background:' + msg.color + '"></span>';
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

    function onCursor(msg) {
      var r = remote(msg);
      if (msg.hide) { r.x = null; } else { r.page = msg.page; r.x = msg.x; r.y = msg.y; }
      api.cursors[msg.sid] = { name: msg.name, page: msg.page, x: r.x, y: r.y };
      placeCursor(r);
    }

    function onSel(msg) {
      var r = remote(msg);
      r.ids = Array.isArray(msg.ids) && msg.ids.length <= 1000 ? msg.ids : [];
      r.selPage = msg.page;
      placeSelection(r);
    }

    function removeRemote(sid) {
      var r = remotes[sid];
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
    }
    graph.view.addListener(mxEvent.SCALE_AND_TRANSLATE, refreshOverlays);
    graph.view.addListener(mxEvent.SCALE, refreshOverlays);
    graph.view.addListener(mxEvent.TRANSLATE, refreshOverlays);
    ui.editor.addListener('pageSelected', refreshOverlays);
    ui.addListener('pageSelected', refreshOverlays);

    // ---------- test / debugging API ----------
    // Canonical form of the whole document for convergence checks.
    api.canonical = function () { return canonicalOf(ui.pages); };
    api.confirmedHash = function () { return confirmed ? hash(canonicalOf(confirmed)) : null; };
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

    connect();
  }
})();
