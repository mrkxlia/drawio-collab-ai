/*
 * AI proposals inside the draw.io iframe (used by room.js through
 * window.__collab.ai):
 *
 *   context()            the current page as compact text for the model, with
 *                        short ids (c1, c2, ...); keeps a copy of the pages
 *                        (the base) to build the proposal on
 *   propose(ctx, run, ops)  applies the model's operations to a copy of the
 *                        base (never to the editor) and shows a preview with
 *                        the touched shapes outlined
 *   apply(run)           after approval: the change base -> proposal, put on
 *                        top of the current document (other people may have
 *                        edited meanwhile) as one undoable local edit, synced
 *                        like any other edit
 *   discard(run)         drops the proposal
 *
 * Shapes a proposal touches are outlined (dashed) on everybody's canvas:
 * orange = will change, red = will be deleted, green = just changed by AI.
 */
(function () {
  'use strict';
  if (typeof urlParams === 'undefined' || !urlParams.room) return;

  (function wait() {
    var c = window.__collab;
    if (c && c.internal) init(c);
    else setTimeout(wait, 50);
  })();

  var COLORS = { add: '#16a34a', update: '#ea580c', delete: '#dc2626', applied: '#16a34a' };
  var APPLIED_OUTLINE_MS = 8000;
  var MAX_CELLS = 1500;      // larger pages: only the selection and its surroundings
  var MAX_VALUE = 120;       // longer style values are shortened in the context
  // the same style rules as the server (server/ai/tools.mjs)
  var FORBIDDEN = { link: 1, linkTarget: 1, editableCssRules: 1, imageBackground: 1, fillImage: 1 };
  var KEY = /^[A-Za-z][A-Za-z0-9_.]{0,40}$/;
  var VALUE = /^[^<>"'`;=\\]{0,400}$/;
  var BAD_URL = /(?:javascript|vbscript|data)\s*:/i;
  var LIB_IMAGE = /^img\/lib\/[A-Za-z0-9_/.-]+\.svg$/;
  var ID = /^[A-Za-z0-9_-]{1,64}$/;

  function init(api) {
    var I = api.internal, ui = I.ui, graph = I.graph;
    var U = EditorUi.DIFF_UPDATE, INS = EditorUi.DIFF_INSERT, REM = EditorUi.DIFF_REMOVE;
    var contexts = {}, ctxCounter = 0;
    var proposals = {};
    var outlines = {};      // run -> { page, items: [[id, color]], timer }
    var highlights = [];
    var preview = null;
    var previewBig = false; // maximized; kept for the next preview
    try { previewBig = localStorage.getItem('collab-ai-preview-big') === '1'; } catch (e) { /* ignore */ }

    // ---------- helpers ----------
    function findPage(pages, id) {
      for (var i = 0; i < pages.length; i++) if (pages[i].getId() === id) return pages[i];
      return null;
    }
    function styleList(style) { return I.parseStyle(style); }
    function styleString(list) {
      return list.length ? list.map(function (e) { return e[1] === null ? e[0] : e[0] + '=' + e[1]; }).join(';') + ';' : '';
    }
    function styleGet(style, key) {
      var l = styleList(style);
      for (var i = 0; i < l.length; i++) if (l[i][0] === key) return l[i][1];
      return null;
    }
    function isHtml(style) { return styleGet(style, 'html') === '1'; }
    var esc = function (s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
        .replace(/\n/g, '&#10;');
    };
    // Plain text of a label. HTML is parsed by DOMParser: no scripts run and
    // no images load (unlike innerHTML on a live element).
    function htmlToText(html) {
      var doc = new DOMParser().parseFromString('<body>' + String(html)
        .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(div|p|li|h\d)>/gi, '\n') + '</body>', 'text/html');
      return (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
    }
    function labelOf(cell) {
      var v = cell.value;
      var s = v != null && typeof v === 'object' ? (v.getAttribute('label') || '') : (v == null ? '' : String(v));
      return isHtml(cell.style) ? htmlToText(s) : s;
    }
    function labelValue(text, style) {
      text = String(text);
      if (!isHtml(style)) return text;
      return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;').replace(/\n/g, '<br>');
    }
    // Style for the model: connection points left out, long values shortened.
    function shortStyle(style) {
      return styleString(styleList(style).filter(function (e) { return e[0] !== 'points'; }).map(function (e) {
        return e[1] !== null && e[1].length > MAX_VALUE ? [e[0], e[1].slice(0, MAX_VALUE) + '…'] : e;
      }));
    }
    function checkStyleEntry(k, v, fromCatalog) {
      if (!KEY.test(k) || FORBIDDEN[k]) return false;
      if (v === null) return true;
      if (k === 'image') return fromCatalog && LIB_IMAGE.test(v);
      if (fromCatalog && k === 'points') return /^[\d.,[\]\s-]{0,2000}$/.test(v);
      return VALUE.test(v) && !BAD_URL.test(v);
    }
    function checkStyle(style, fromCatalog) {
      return styleList(style).every(function (e) { return checkStyleEntry(e[0], e[1], fromCatalog); });
    }
    function num(v) { return typeof v === 'number' && isFinite(v) && Math.abs(v) < 1e5; }
    // Absolute position of a vertex (containers add their offsets).
    function absBounds(cell) {
      var g = cell.geometry;
      if (!g) return null;
      var x = g.x, y = g.y;
      for (var p = cell.parent; p && p.geometry && p.vertex; p = p.parent) { x += p.geometry.x; y += p.geometry.y; }
      return { x: x, y: y, w: g.width, h: g.height };
    }
    function signature(c) {
      if (!c) return null;
      var g = c.geometry;
      return JSON.stringify([c.value == null ? null : (typeof c.value === 'object' ? mxUtils.getXml(c.value) : c.value),
        c.style || null, g ? [g.x, g.y, g.width, g.height] : null, c.parent ? c.parent.id : null,
        c.source ? c.source.id : null, c.target ? c.target.id : null]);
    }

    // ---------- edge routing (collab-route.js, ADR 0023) ----------
    // Routing runs on the page (the UI waits): shapes x edges is kept under
    // ROUTE_BUDGET, about 2 s at worst (random long edges; measured 2026-12-07).
    var MAX_ROUTE_EDGES = 400, MAX_ROUTE_VERTICES = 1500, ROUTE_BUDGET = 8000;
    var routeLimited = 0; // edges left out by the budget in the last routeEdges call
    function isContainer(m, c) {
      var st = c.style || '';
      return /(^|;)(container=1|swimlane|group)(;|$)/.test(st) || /(^|;)shape=(swimlane|table|tableRow)(;|$)/.test(st) ||
        hasVertexChild(m, c);
    }
    function hasVertexChild(m, c) {
      for (var i = 0; i < m.getChildCount(c); i++) if (m.isVertex(m.getChildAt(c, i))) return true;
      return false;
    }
    // height of a label drawn under the shape (icons), or 0
    function labelBelow(c) {
      if (styleGet(c.style, 'verticalLabelPosition') !== 'bottom') return 0;
      var t = labelOf(c);
      if (!t) return 0;
      var size = Number(styleGet(c.style, 'fontSize')) || 12;
      return t.split('\n').length * Math.round(size * 1.25) + 6;
    }
    // the title of a frame (a VPC, a subnet, a group) written inside its top edge: lines keep off it
    function containerLabelBox(c, b) {
      var st = c.style || '';
      if (styleGet(st, 'verticalAlign') !== 'top' || /(^|;)swimlane(;|$)/.test(st) || styleGet(st, 'shape') === 'swimlane') return null;
      var t = labelOf(c);
      if (!t) return null;
      var size = Number(styleGet(st, 'fontSize')) || 12;
      var tw, th;
      try {
        var r = mxUtils.getSizeForString(t, size, styleGet(st, 'fontFamily') || 'Helvetica');
        tw = r.width; th = r.height;
      } catch (e) {
        tw = t.length * size * 0.8; th = size * 1.3 * t.split('\n').length;
      }
      tw = Math.min(tw + 8, b.w); th += 6;
      var sp = Number(styleGet(st, 'spacing')) || 2;
      var y = b.y + (Number(styleGet(st, 'spacingTop')) || 0) + sp;
      var align = styleGet(st, 'align') || 'center', x;
      if (align === 'left') x = b.x + (Number(styleGet(st, 'spacingLeft')) || 0) + sp;
      else if (align === 'right') x = b.x + b.w - (Number(styleGet(st, 'spacingRight')) || 0) - sp - tw;
      else x = b.x + (b.w - tw) / 2;
      return { id: 'label:' + c.id, x: x, y: y, w: tw, h: th, obstacle: true };
    }
    // edges the router may draw: orthogonal ones (or straight ones when asked), not curved
    function routable(c, convert) {
      var es = styleGet(c.style, 'edgeStyle');
      if (styleGet(c.style, 'curved') === '1') return false;
      if (es === 'orthogonalEdgeStyle' || es === 'elbowEdgeStyle') return true;
      return !!convert && (es == null || es === '');
    }
    function absOrigin(c) { // absolute top-left of a cell's coordinate space (its parent's content)
      var x = 0, y = 0;
      for (var p = c.parent; p && p.geometry && p.vertex; p = p.parent) { x += p.geometry.x; y += p.geometry.y; }
      return { x: x, y: y };
    }
    /**
     * Routes the given edges of model m (the live graph's model or a proposal's).
     * pathOf(edge) gives the drawn path of another edge if known (live graph).
     * Returns the edges it changed.
     */
    function routeEdges(m, rootCell, edges, pathOf, convert) {
      if (!window.CollabRoute || !edges.length) return [];
      var boxes = [], vById = Object.create(null), others = [];
      var walk = function (c) {
        for (var i = 0; i < m.getChildCount(c); i++) {
          var ch = m.getChildAt(c, i);
          if (m.isVertex(ch) && ch.geometry && !ch.geometry.relative) {
            var b = absBounds(ch);
            if (b && b.w > 0 && b.h > 0) {
              // a turned shape covers its turned outline (its label turns with it)
              var rot = Number(styleGet(ch.style, 'rotation')) || 0;
              var box = { id: String(ch.id), x: b.x, y: b.y, w: b.w, h: b.h, obstacle: !isContainer(m, ch), below: rot % 360 ? 0 : labelBelow(ch) };
              if (rot % 360) { box = window.CollabRoute.rotatedBox(box, rot); box.rot = rot; }
              boxes.push(box);
              vById[box.id] = box;
              if (!box.obstacle) { var lb = containerLabelBox(ch, b); if (lb) boxes.push(lb); }
            }
          } else if (m.isEdge(ch)) {
            others.push(ch);
          }
          walk(ch);
        }
      };
      walk(rootCell);
      var all = edges.filter(function (e) {
        return e && e.source && e.target && vById[String(e.source.id)] && vById[String(e.target.id)] &&
          routable(e, typeof convert === 'function' ? convert(e) : convert);
      });
      var max = boxes.length > MAX_ROUTE_VERTICES ? 0
        : Math.min(MAX_ROUTE_EDGES, Math.max(5, Math.floor(ROUTE_BUDGET / Math.max(1, boxes.length))));
      var list = all.slice(0, max);
      routeLimited = all.length - list.length;
      var want = Object.create(null);
      list.forEach(function (e) { want[String(e.id)] = true; });
      if (!list.length) return [];
      // the other edges as they are drawn (or roughly: through their waypoints, with a bend in the middle)
      var fixed = [];
      others.forEach(function (e) {
        if (want[String(e.id)]) return;
        var p = pathOf && pathOf(e);
        if (!p) {
          var s = e.source && vById[String(e.source.id)], t = e.target && vById[String(e.target.id)];
          if (!s || !t) return;
          var o = absOrigin(e);
          var pts = (e.geometry && e.geometry.points || []).map(function (q) { return { x: q.x + o.x, y: q.y + o.y }; });
          var a = { x: s.x + s.w / 2, y: s.y + s.h / 2 }, z = { x: t.x + t.w / 2, y: t.y + t.h / 2 };
          if (!pts.length) {
            var mx = (a.x + z.x) / 2;
            pts = [{ x: mx, y: a.y }, { x: mx, y: z.y }];
          }
          p = [a].concat(pts, [z]);
        }
        fixed.push(p);
      });
      var res = window.CollabRoute.route(boxes, list.map(function (e) {
        return { id: String(e.id), source: String(e.source.id), target: String(e.target.id) };
      }), fixed);
      var changed = [];
      list.forEach(function (e) {
        var r = res[String(e.id)];
        if (!r) return;
        var o = absOrigin(e);
        var styl = styleList(e.style);
        // ports of turned shapes: on the unturned shape; at other angles than
        // quarter turns none (draw.io starts the line from the outline)
        var sb = vById[String(e.source.id)], tb = vById[String(e.target.id)];
        var exit = sb.rot ? window.CollabRoute.unrotatePort(r.exit, sb.rot) : r.exit;
        var entry = tb.rot ? window.CollabRoute.unrotatePort(r.entry, tb.rot) : r.entry;
        var set = { edgeStyle: 'orthogonalEdgeStyle',
          exitX: exit && exit.x, exitY: exit && exit.y, exitDx: exit && 0, exitDy: exit && 0,
          entryX: entry && entry.x, entryY: entry && entry.y, entryDx: entry && 0, entryDy: entry && 0 };
        for (var k in set) {
          if (set[k] == null) { styl = styl.filter(function (x) { return x[0] !== k; }); continue; }
          var v = String(set[k]), found = false;
          for (var j = 0; j < styl.length; j++) if (styl[j][0] === k) { styl[j] = [k, v]; found = true; }
          if (!found) styl.push([k, v]);
        }
        m.setStyle(e, styleString(styl));
        var g = e.geometry ? e.geometry.clone() : new mxGeometry();
        g.relative = true;
        g.points = r.points.map(function (q) { return new mxPoint(Math.round(q.x - o.x), Math.round(q.y - o.y)); });
        m.setGeometry(e, g);
        changed.push(e);
      });
      return changed;
    }
    // an edge's path as draw.io draws it now (page coordinates), or null
    function drawnPath(e) {
      var view = graph.view, s = view.scale, tr = view.translate;
      var st = view.getState(e);
      if (!st || !st.absolutePoints || st.absolutePoints.length < 2) return null;
      return st.absolutePoints.map(function (p) { return p ? { x: p.x / s - tr.x, y: p.y / s - tr.y } : null; })
        .filter(Boolean);
    }
    // "線を整える": the selected edges, else every edge of the current page; one undoable change
    function tidyEdges() {
      if (!I.isReady() || api.viewOnly) return null;
      var m = graph.model;
      var sel = graph.getSelectionCells().filter(function (c) { return m.isEdge(c); });
      var edges = sel;
      if (!edges.length) {
        edges = [];
        (function walk(c) {
          for (var i = 0; i < m.getChildCount(c); i++) {
            var ch = m.getChildAt(c, i);
            if (m.isEdge(ch)) edges.push(ch);
            walk(ch);
          }
        })(m.root);
      }
      var changed = [];
      m.beginUpdate();
      // straight lines become orthogonal only when chosen (on the whole page
      // they may be straight on purpose)
      try { changed = routeEdges(m, m.root, edges, drawnPath, sel.length > 0); } finally { m.endUpdate(); }
      return { edges: edges.length, routed: changed.length, limited: routeLimited, selection: sel.length > 0 };
    }

    function routeProposal(m, rootCell, touched, moved, rewired) {
      var added = Object.create(null);
      touched.add.forEach(function (id) { added[id] = true; });
      var movedOrInside = function (c) {
        for (var p = c; p && p !== rootCell; p = p.parent) if (moved[String(p.id)]) return true;
        return false;
      };
      var edges = [], movedBoxes = [];
      (function walk(c) {
        for (var i = 0; i < m.getChildCount(c); i++) {
          var ch = m.getChildAt(c, i);
          if (m.isEdge(ch)) edges.push(ch);
          else if (m.isVertex(ch) && movedOrInside(ch) && !hasVertexChild(m, ch)) { var b = absBounds(ch); if (b) movedBoxes.push(b); }
          walk(ch);
        }
      })(rootCell);
      var center = function (c) { var b = absBounds(c); return b && { x: b.x + b.w / 2, y: b.y + b.h / 2 }; };
      var pick = edges.filter(function (e) {
        var id = String(e.id);
        if (added[id] || rewired[id]) return true;
        if ((e.source && movedOrInside(e.source)) || (e.target && movedOrInside(e.target))) return true;
        // a drawn edge across a new or moved shape (roughly: through its waypoints)
        if (!e.source || !e.target || !movedBoxes.length) return false;
        var a = center(e.source), z = center(e.target);
        if (!a || !z) return false;
        var o = absOrigin(e);
        var pts = [a].concat((e.geometry && e.geometry.points || []).map(function (q) { return { x: q.x + o.x, y: q.y + o.y }; }), [z]);
        if (pts.length === 2) pts = [a, { x: (a.x + z.x) / 2, y: a.y }, { x: (a.x + z.x) / 2, y: z.y }, z];
        var sb = absBounds(e.source), tb = absBounds(e.target);
        return movedBoxes.some(function (b) {
          if ((sb && b.x === sb.x && b.y === sb.y) || (tb && b.x === tb.x && b.y === tb.y)) return false;
          for (var i = 0; i + 1 < pts.length; i++) if (window.CollabRoute.segmentHitsBox(pts[i], pts[i + 1], b)) return true;
          return false;
        });
      });
      // the AI's own edges may be turned into orthogonal ones; people's edges only when they already are
      return routeEdges(m, rootCell, pick, null, function (e) { return !!(added[String(e.id)] || rewired[String(e.id)]); });
    }

    // ---------- context for the model ----------
    function context() {
      if (!I.isReady() || api.viewOnly) return null;
      I.flushLocal();
      var pageId = I.currentPageId();
      var base = ui.clonePages(ui.pages);
      var page = findPage(base, pageId);
      if (!page) return null;
      ui.updatePageRoot(page);
      var root = page.root;
      var layers = root.children || [];
      var multi = layers.length > 1;
      var all = [];
      (function walk(c) {
        for (var i = 0; i < (c.children ? c.children.length : 0); i++) {
          all.push(c.children[i]);
          walk(c.children[i]);
        }
      })(root);

      // selection (ids of the live model are the same as in the copy)
      var selected = graph.getSelectionCells().map(function (c) { return String(c.id); });
      var include = null;
      if (all.length > MAX_CELLS) {
        if (!selected.length) return { error: 'too_large', cells: all.length };
        // the selection, its containers and content, connected edges and their ends
        include = Object.create(null);
        var byId = Object.create(null);
        all.forEach(function (c) { byId[c.id] = c; });
        var addTree = function (c) {
          include[c.id] = true;
          for (var i = 0; i < (c.children ? c.children.length : 0); i++) addTree(c.children[i]);
        };
        selected.forEach(function (id) {
          var c = byId[id];
          if (!c) return;
          addTree(c);
          for (var p = c.parent; p && p !== root; p = p.parent) include[p.id] = true;
        });
        all.forEach(function (c) {
          if (c.edge && ((c.source && include[c.source.id]) || (c.target && include[c.target.id]))) {
            include[c.id] = true;
            if (c.source) include[c.source.id] = true;
            if (c.target) include[c.target.id] = true;
          }
        });
        all = all.filter(function (c) { return include[c.id]; });
      }

      var real = Object.create(null), short = Object.create(null), kinds = {};
      var n = 0;
      all.forEach(function (c) {
        if (!multi && c.parent === root) return; // the only layer is implicit
        var s = 'c' + (++n);
        short[c.id] = s;
        real[s] = String(c.id);
        kinds[s] = c.edge ? 'e' : 'v';
      });
      var lines = [];
      all.forEach(function (c) {
        var s = short[c.id];
        if (!s) return;
        var a = ['id="' + s + '"'];
        if (c.parent && short[c.parent.id]) a.push('parent="' + short[c.parent.id] + '"');
        if (c.parent === root) {
          lines.push('<layer ' + a.join(' ') + ' label="' + esc(labelOf(c)) + '"/>');
          return;
        }
        if (c.edge) {
          if (c.source && short[c.source.id]) a.push('source="' + short[c.source.id] + '"');
          if (c.target && short[c.target.id]) a.push('target="' + short[c.target.id] + '"');
        }
        var label = labelOf(c);
        if (label) a.push('label="' + esc(label.slice(0, 500)) + '"');
        if (c.style) a.push('style="' + esc(shortStyle(c.style)) + '"');
        var g = c.geometry;
        if (g && c.vertex) {
          a.push('x="' + Math.round(g.x) + '" y="' + Math.round(g.y) + '" w="' + Math.round(g.width) + '" h="' + Math.round(g.height) + '"');
        }
        if (c.value != null && typeof c.value === 'object' && c.value.getAttribute('tooltip')) {
          a.push('tooltip="' + esc(String(c.value.getAttribute('tooltip')).slice(0, 300)) + '"');
        }
        lines.push((c.edge ? '<e ' : '<v ') + a.join(' ') + '/>');
      });
      var id = 'x' + (++ctxCounter);
      var layer = graph.getDefaultParent();
      contexts[id] = { base: base, pageId: pageId, real: real, short: short,
        layerId: layer && layer.parent === graph.model.root ? String(layer.id) : (layers[0] ? String(layers[0].id) : null) };
      // only the last few contexts are kept
      var keys = Object.keys(contexts);
      if (keys.length > 8) delete contexts[keys[0]];
      return { ctx: id, pageName: page.getName() || '', text: lines.join('\n'), ids: kinds,
        selection: selected.map(function (x) { return short[x]; }).filter(Boolean),
        cells: n, partial: !!include };
    }

    // ---------- building a proposal ----------
    function build(ctx, runId, ops) {
      var pages = ui.clonePages(ctx.base);
      var page = findPage(pages, ctx.pageId);
      ui.updatePageRoot(page);
      var m = new mxGraphModel(page.root);
      var basePage = findPage(ctx.base, ctx.pageId);
      ui.updatePageRoot(basePage);
      var baseModel = new mxGraphModel(ui.clonePages([basePage])[0].root);
      var created = Object.create(null); // new short id -> real id
      var prefix = 'ai' + String(runId).replace(/[^A-Za-z0-9]/g, '').slice(0, 8) + '-';
      var touched = { add: [], update: [], delete: [] };
      var deletedBounds = [];
      var moved = Object.create(null), rewired = Object.create(null); // for the edge routing
      var realId = function (s) { return created[s] || ctx.real[s] || null; };
      var cellOf = function (s) { var r = realId(s); return r ? m.getCell(r) : null; };
      var fail = function (i, why) { throw new Error('操作 ' + (i + 1) + ': ' + why); };

      ops.forEach(function (o, i) {
        if (!o || !ID.test(o.id)) fail(i, 'id が不正です');
        ['x', 'y', 'w', 'h'].forEach(function (k) { if (o[k] !== undefined && !num(o[k])) fail(i, k + ' が不正です'); });
        if (o.label !== undefined && typeof o.label !== 'string') fail(i, 'ラベルが不正です');
        var parent = o.parent != null ? cellOf(o.parent) : null;
        if (o.parent != null && !parent) fail(i, '親が見つかりません');
        if (o.op === 'add') {
          if (realId(o.id)) fail(i, 'id が重複しています');
          var style = String(o.style || '');
          if (!checkStyle(style, true)) fail(i, '許可されていないスタイルです');
          var rid = prefix + o.id;
          var cell;
          if (o.type === 'edge') {
            var src = cellOf(o.source), trg = cellOf(o.target);
            if (!src || !trg) fail(i, '線の端が見つかりません');
            var geo = new mxGeometry();
            geo.relative = true;
            cell = new mxCell(o.label != null ? labelValue(o.label, style) : '', geo, style);
            cell.setEdge(true);
            cell.setId(rid);
            m.add(parent || m.getCell(ctx.layerId) || m.root.getChildAt(0), cell);
            m.setTerminal(cell, src, true);
            m.setTerminal(cell, trg, false);
          } else {
            if (!num(o.x) || !num(o.y)) fail(i, '位置がありません');
            cell = new mxCell(o.label != null ? labelValue(o.label, style) : '',
              new mxGeometry(o.x, o.y, num(o.w) && o.w > 0 ? o.w : 120, num(o.h) && o.h > 0 ? o.h : 60), style);
            cell.setVertex(true);
            cell.setId(rid);
            m.add(parent || m.getCell(ctx.layerId) || m.root.getChildAt(0), cell);
            moved[rid] = true;
          }
          created[o.id] = String(cell.getId());
          touched.add.push(String(cell.getId()));
        } else if (o.op === 'update') {
          var c = cellOf(o.id);
          if (!c) fail(i, '対象が見つかりません');
          if (o.style_set || o.style_unset) {
            var list = styleList(c.style);
            var set = o.style_set || {};
            for (var k in set) {
              if (!checkStyleEntry(k, String(set[k]), false)) fail(i, '許可されていないスタイルです');
              var found = false;
              for (var j = 0; j < list.length; j++) if (list[j][0] === k) { list[j] = [k, String(set[k])]; found = true; }
              if (!found) list.push([k, String(set[k])]);
            }
            var unset = o.style_unset || [];
            list = list.filter(function (e) { return unset.indexOf(e[0]) < 0; });
            m.setStyle(c, styleString(list) || null);
          }
          // after the style: it decides whether the label is HTML and must be escaped
          if (o.label !== undefined) {
            var v = labelValue(o.label, c.style);
            if (c.value != null && typeof c.value === 'object') {
              var node = c.value.cloneNode(true);
              node.setAttribute('label', v);
              m.setValue(c, node);
            } else {
              m.setValue(c, v);
            }
          }
          if (c.vertex && (o.x !== undefined || o.y !== undefined || o.w !== undefined || o.h !== undefined)) {
            var g = c.geometry ? c.geometry.clone() : new mxGeometry();
            if (o.x !== undefined) g.x = o.x;
            if (o.y !== undefined) g.y = o.y;
            if (o.w !== undefined && o.w > 0) g.width = o.w;
            if (o.h !== undefined && o.h > 0) g.height = o.h;
            m.setGeometry(c, g);
            moved[String(c.id)] = true;
          }
          if (parent && parent !== c.parent) {
            // never into its own content (the server rejects that too)
            for (var anc = parent; anc; anc = anc.parent) if (anc === c) fail(i, '図形を自分の中に入れることはできません');
            m.add(parent, c); moved[String(c.id)] = true;
          }
          if (c.edge && o.source !== undefined) { var s2 = cellOf(o.source); if (s2) { m.setTerminal(c, s2, true); rewired[String(c.id)] = true; } }
          if (c.edge && o.target !== undefined) { var t2 = cellOf(o.target); if (t2) { m.setTerminal(c, t2, false); rewired[String(c.id)] = true; } }
          if (touched.add.indexOf(String(c.id)) < 0 && touched.update.indexOf(String(c.id)) < 0) touched.update.push(String(c.id));
        } else if (o.op === 'delete') {
          var d = cellOf(o.id);
          if (!d) fail(i, '対象が見つかりません');
          // the cell, its content and every edge connected to any of them
          var gone = m.getDescendants(d);
          var edges = [];
          gone.forEach(function (x) {
            for (var e = 0; e < m.getEdgeCount(x); e++) {
              var edge = m.getEdgeAt(x, e);
              if (gone.indexOf(edge) < 0 && edges.indexOf(edge) < 0) edges.push(edge);
            }
          });
          edges.concat([d]).forEach(function (x) {
            var id = String(x.id);
            if (touched.add.indexOf(id) >= 0) touched.add.splice(touched.add.indexOf(id), 1);
            if (touched.update.indexOf(id) >= 0) touched.update.splice(touched.update.indexOf(id), 1);
            var b = baseModel.getCell(id);
            if (b) {
              touched.delete.push(id);
              if (b.vertex) deletedBounds.push(absBounds(b));
            }
            if (x.parent) m.remove(x);
          });
        } else {
          fail(i, '不明な操作です');
        }
      });
      // lines around shapes and apart from each other: new and rewired edges, edges of
      // shapes that moved, and drawn edges that now run across a new or moved shape
      var routed = [];
      // a routing failure leaves the edges as the model wrote them (draw.io draws them); say so in the console
      try { routed = routeProposal(m, page.root, touched, moved, rewired); } catch (e) { routed = []; console.error('edge routing failed', e); }
      routed.forEach(function (e) {
        var id = String(e.id);
        if (touched.add.indexOf(id) < 0 && touched.update.indexOf(id) < 0) touched.update.push(id);
      });
      var counts = { add: touched.add.length, update: touched.update.length, delete: touched.delete.length };
      return { pages: pages, routed: routed.length, routedIds: routed.map(function (e) { return String(e.id); }),
        page: page, pageId: ctx.pageId, touched: touched, deletedBounds: deletedBounds, counts: counts, model: m };
    }

    // Where every shape of a page is (position, size, container, turn): to see
    // whether shapes moved between a proposal and its approval (R21).
    function shapePlaces(pages, pageId) {
      var page = findPage(pages, pageId), out = Object.create(null);
      if (!page) return out;
      ui.updatePageRoot(page);
      (function walk(c) {
        for (var i = 0; i < (c.children ? c.children.length : 0); i++) {
          var ch = c.children[i], g = ch.geometry;
          if (ch.vertex && g) out[ch.id] = [g.x, g.y, g.width, g.height, ch.parent && ch.parent.id, styleGet(ch.style, 'rotation') || 0].join(',');
          walk(ch);
        }
      })(page.root);
      return out;
    }
    function samePlaces(a, b) {
      var n = 0;
      for (var k in a) { if (a[k] !== b[k]) return false; n++; }
      for (k in b) n--;
      return n === 0;
    }

    // ---------- preview ----------
    function hidePreview() {
      if (!preview) return;
      try { preview.graph.destroy(); } catch (e) { /* ignore */ }
      if (preview.el.parentNode) preview.el.parentNode.removeChild(preview.el);
      window.removeEventListener('resize', preview.onResize);
      preview = null;
    }

    var PREVIEW_SIZE = 'right:12px;bottom:12px;width:min(60vw,900px);height:min(70vh,720px);';
    var PREVIEW_BIG = 'right:12px;bottom:12px;width:calc(100vw - 24px);height:calc(100vh - 24px);';
    function sizePreview() {
      if (!preview) return;
      var st = preview.el.style, box = previewBig ? PREVIEW_BIG : PREVIEW_SIZE;
      box.split(';').forEach(function (d) {
        var i = d.indexOf(':');
        if (i > 0) st.setProperty(d.slice(0, i), d.slice(i + 1));
      });
      preview.el.setAttribute('data-big', previewBig ? '1' : '0');
      preview.big.textContent = previewBig ? '縮小' : '最大化';
      preview.big.title = previewBig ? '元の大きさに戻す' : 'draw.io の画面いっぱいに広げる（見出しのダブルクリックでも切り替え）';
      fitPreview();
    }
    // fit (never above 100 %)
    function fitPreview() {
      var g = preview.graph, box = preview.box;
      var bounds = g.getGraphBounds();
      var cw = box.clientWidth || 400, ch = box.clientHeight || 300;
      if (bounds.width > 0 && bounds.height > 0) {
        var t = g.view.translate, s0 = g.view.scale;
        // graph bounds are in screen units: back to model units first
        var bx = bounds.x / s0 - t.x, by = bounds.y / s0 - t.y, bw = bounds.width / s0, bh = bounds.height / s0;
        var s = Math.min(1, (cw - 24) / bw, (ch - 24) / bh);
        g.view.scaleAndTranslate(s, (cw / s - bw) / 2 - bx, (ch / s - bh) / 2 - by);
      }
    }
    function togglePreviewSize() {
      previewBig = !previewBig;
      try { localStorage.setItem('collab-ai-preview-big', previewBig ? '1' : '0'); } catch (e) { /* ignore */ }
      sizePreview();
    }

    function showPreview(runId, p) {
      hidePreview();
      var el = document.createElement('div');
      el.className = 'collab-ai-preview';
      el.setAttribute('data-run', runId);
      el.style.cssText = 'position:fixed;z-index:9;' +
        'background:#fff;color:#1f2328;border:2px solid #7c3aed;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.25);' +
        'display:flex;flex-direction:column;overflow:hidden;font:12px system-ui,sans-serif;';
      var head = document.createElement('div');
      head.style.cssText = 'display:flex;gap:10px;align-items:center;padding:6px 10px;background:#f3e8ff;border-bottom:1px solid #d8b4fe;user-select:none;';
      head.ondblclick = function (e) { if (e.target.tagName !== 'BUTTON') togglePreviewSize(); };
      var title = document.createElement('strong');
      title.textContent = 'AI の提案（プレビュー・まだ反映されていません）';
      head.appendChild(title);
      [['追加', COLORS.add], ['変更', COLORS.update], ['削除', COLORS.delete]].forEach(function (l) {
        var s = document.createElement('span');
        s.textContent = l[0];
        s.style.cssText = 'border:2px dashed ' + l[1] + ';padding:0 4px;border-radius:3px;';
        head.appendChild(s);
      });
      var spacer = document.createElement('span');
      spacer.style.flex = '1';
      head.appendChild(spacer);
      var big = document.createElement('button');
      big.type = 'button';
      big.className = 'collab-ai-preview-size';
      big.style.cssText = 'border:1px solid #c4b5fd;background:#fff;border-radius:4px;padding:1px 8px;font:inherit;cursor:pointer;';
      big.onclick = togglePreviewSize;
      head.appendChild(big);
      var x = document.createElement('button');
      x.type = 'button';
      x.textContent = '×';
      x.title = 'プレビューを閉じる（提案はチャットに残ります）';
      x.style.cssText = 'border:0;background:none;font-size:16px;cursor:pointer;';
      x.onclick = hidePreview;
      head.appendChild(x);
      var box = document.createElement('div');
      box.style.cssText = 'flex:1;position:relative;overflow:hidden;';
      el.appendChild(head);
      el.appendChild(box);
      document.body.appendChild(el);

      // the proposal (a copy) with outline shapes on an extra layer on top
      var copy = ui.clonePages([p.page])[0];
      ui.updatePageRoot(copy);
      var g = new Graph(box, null, null, graph.getStylesheet());
      g.setEnabled(false);
      g.setTooltips(false);
      g.model.setRoot(copy.root);
      var pm = g.model;
      pm.beginUpdate();
      try {
        var layer = new mxCell();
        pm.add(pm.root, layer);
        var mark = function (b, color, fill) {
          if (!b) return;
          var v = new mxCell('', new mxGeometry(b.x - 5, b.y - 5, b.w + 10, b.h + 10),
            'rounded=1;arcSize=6;dashed=1;strokeWidth=3;strokeColor=' + color + ';fillColor=' + (fill || 'none') +
            ';opacity=' + (fill ? 50 : 100) + ';pointerEvents=0;');
          v.setVertex(true);
          pm.add(layer, v);
        };
        p.touched.add.concat(p.touched.update).forEach(function (id) {
          var c = pm.getCell(id);
          if (!c) return;
          var color = p.touched.add.indexOf(id) >= 0 ? COLORS.add : COLORS.update;
          if (c.edge) pm.setStyle(c, mxUtils.setStyle(mxUtils.setStyle(c.style || '', 'strokeColor', color), 'strokeWidth', '3'));
          else mark(absBounds(c), color);
        });
        p.deletedBounds.forEach(function (b) { mark(b, COLORS.delete, '#fee2e2'); });
      } finally {
        pm.endUpdate();
      }
      // wheel: zoom around the pointer; drag: pan; double click: fit again
      var hint = document.createElement('div');
      hint.textContent = 'ホイールで拡大・縮小／ドラッグで移動／ダブルクリックで全体';
      hint.style.cssText = 'position:absolute;left:8px;bottom:6px;color:#6b7280;background:rgba(255,255,255,.85);padding:1px 6px;border-radius:3px;pointer-events:none;';
      box.appendChild(hint);
      box.style.cursor = 'grab';
      box.addEventListener('wheel', function (e) {
        e.preventDefault();
        var r = box.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
        var v = g.view, s0 = v.scale, t = v.translate;
        var s1 = Math.max(0.05, Math.min(4, s0 * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
        v.scaleAndTranslate(s1, px / s1 - (px / s0 - t.x), py / s1 - (py / s0 - t.y));
      }, { passive: false });
      box.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        var sx = e.clientX, sy = e.clientY, t0 = g.view.translate, tx = t0.x, ty = t0.y;
        box.style.cursor = 'grabbing';
        function move(ev) {
          var sc = g.view.scale;
          g.view.setTranslate(tx + (ev.clientX - sx) / sc, ty + (ev.clientY - sy) / sc);
        }
        function up() {
          box.style.cursor = 'grab';
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
        }
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      });
      box.addEventListener('dblclick', function () { fitPreview(); });

      preview = { el: el, graph: g, box: box, big: big, run: runId, onResize: function () { fitPreview(); } };
      window.addEventListener('resize', preview.onResize);
      sizePreview();
    }

    // ---------- outlines on the canvas (everybody) ----------
    function drawOutlines() {
      highlights.forEach(function (h) { h.destroy(); });
      highlights = [];
      var page = I.currentPageId();
      for (var run in outlines) {
        var o = outlines[run];
        if (o.page && o.page !== page) continue;
        o.items.forEach(function (it) {
          var cell = graph.model.getCell(it[0]);
          var state = cell ? graph.view.getState(cell) : null;
          if (!state) return;
          var h = new mxCellHighlight(graph, it[1], 4, true);
          h.highlight(state);
          highlights.push(h);
        });
      }
    }

    function setOutline(run, page, items, ms) {
      if (outlines[run] && outlines[run].timer) clearTimeout(outlines[run].timer);
      if (!items || !items.length) delete outlines[run];
      else {
        outlines[run] = { page: page, items: items };
        if (ms) outlines[run].timer = setTimeout(function () { delete outlines[run]; drawOutlines(); }, ms);
      }
      drawOutlines();
    }

    var list = function (v) { return Array.isArray(v) ? v.filter(function (s) { return typeof s === 'string'; }).slice(0, 2000) : []; };
    api.hooks.ai = function (msg) {
      var ids = msg.ids || {};
      if (msg.ev === 'preview') {
        setOutline(msg.run, msg.page, list(ids.update).map(function (id) { return [id, COLORS.update]; })
          .concat(list(ids.delete).map(function (id) { return [id, COLORS.delete]; })));
      } else if (msg.ev === 'applied') {
        setOutline(msg.run, msg.page, list(ids.add).concat(list(ids.update)).map(function (id) { return [id, COLORS.applied]; }),
          APPLIED_OUTLINE_MS);
      } else if (msg.ev === 'rejected' || msg.ev === 'expired') {
        setOutline(msg.run, null, null);
        if (preview && preview.run === msg.run) hidePreview();
        delete proposals[msg.run];
      }
    };
    api.hooks.refresh = drawOutlines;
    graph.model.addListener(mxEvent.CHANGE, function () { if (highlights.length) setTimeout(drawOutlines, 0); });

    // ---------- API for room.js ----------
    api.tidyEdges = tidyEdges;
    api.ai = {
      context: context,

      // Returns { page, counts, ids: {update, delete} } or throws (shown to the user).
      propose: function (ctxId, runId, ops) {
        var ctx = contexts[ctxId];
        if (!ctx) throw new Error('依頼したときの図が見つかりません');
        if (!Array.isArray(ops) || !ops.length) throw new Error('提案が空です');
        var p = build(ctx, runId, ops);
        p.ctx = ctx;
        proposals[runId] = p;
        showPreview(runId, p);
        return { page: p.pageId, counts: p.counts, ids: { update: p.touched.update.slice(), delete: p.touched.delete.slice() } };
      },

      showPreview: function (runId) {
        if (proposals[runId]) showPreview(runId, proposals[runId]);
        return !!proposals[runId];
      },
      hidePreview: hidePreview,
      hasProposal: function (runId) { return !!proposals[runId]; },

      // Applies an approved proposal. Returns what happened, or null.
      apply: function (runId) {
        var p = proposals[runId];
        if (!p || !I.isReady() || api.viewOnly) return null;
        I.flushLocal();
        var diff = ui.diffPages(p.ctx.base, p.pages);
        var stats = { add: 0, update: 0, delete: 0, skipped: 0, kept: 0, conflicts: 0, containers: 0 };
        var cur = I.cellIndex(ui.pages), base = I.cellIndex(p.ctx.base);
        var pid = p.pageId;
        var pu = diff[U] && diff[U][pid];
        var cells = pu && pu.cells;
        var applied = { add: [], update: [] };
        if (cells) {
          // deletes: only cells nobody changed since the request (people win)
          if (cells[REM]) {
            cells[REM] = cells[REM].filter(function (id) {
              var c = cur(pid, id);
              if (!c) { stats.skipped++; return false; }
              if (signature(c) !== signature(base(pid, id))) { stats.kept++; return false; }
              stats.delete++;
              return true;
            });
            // A container goes with everything in it: one that holds cells
            // not deleted with it (added or changed by people meanwhile, or
            // kept above) stays, and so do the containers around it (R17).
            var gone = Object.create(null);
            cells[REM].forEach(function (id) { gone[id] = true; });
            var holds = function (c) {
              for (var i = 0; i < (c.children ? c.children.length : 0); i++) {
                var ch = c.children[i];
                if (!gone[ch.id] || holds(ch)) return true;
              }
              return false;
            };
            for (var more = true; more;) {
              more = false;
              cells[REM] = cells[REM].filter(function (id) {
                var c = cur(pid, id);
                if (!c || !holds(c)) return true;
                delete gone[id];
                stats.delete--;
                stats.containers++;
                more = true;
                return false;
              });
            }
            if (!cells[REM].length) delete cells[REM];
          }
          // updates: cells deleted meanwhile are skipped; styles are merged key by key
          if (cells[U]) {
            for (var id in cells[U]) {
              var c = cur(pid, id), b = base(pid, id), e = cells[U][id];
              if (!c) { delete cells[U][id]; stats.skipped++; continue; }
              if ('style' in e && b) e.style = I.mergeStyle(b.style == null ? null : b.style, e.style, c.style == null ? null : c.style);
              if (signature(c) !== signature(b)) stats.conflicts++;
              stats.update++;
              applied.update.push(id);
            }
            if (mxUtils.isEmptyObject(cells[U])) delete cells[U];
          }
          // inserts whose container was deleted meanwhile are skipped
          if (cells[INS]) {
            var inserted = Object.create(null);
            cells[INS].forEach(function (j) { inserted[j.id] = true; });
            cells[INS] = cells[INS].filter(function (j) {
              if (j.parent && !inserted[j.parent] && !cur(pid, j.parent)) { stats.skipped++; return false; }
              stats.add++;
              applied.add.push(j.id);
              return true;
            });
            if (!cells[INS].length) delete cells[INS];
          }
        }
        delete proposals[runId];
        hidePreview();
        // shapes moved (or came or went) since the request: the proposal's
        // lines were routed around where they were; route them again on the
        // diagram as it is now, in the same undoable change (R21)
        var stale = p.routedIds && p.routedIds.length && pid === I.currentPageId() &&
          !samePlaces(shapePlaces(p.ctx.base, pid), shapePlaces(ui.pages, pid));
        if (!mxUtils.isEmptyObject(diff)) {
          var m = graph.model;
          m.beginUpdate();
          try {
            I.file.patch([diff], null, true);
            if (stale) {
              var again = p.routedIds.map(function (id) { return m.getCell(id); }).filter(Boolean);
              try { stats.rerouted = routeEdges(m, m.root, again, drawnPath, false).length; } catch (e) { console.error('edge routing failed', e); }
            }
          } finally { m.endUpdate(); }
          I.flushLocal();
        }
        return { page: pid, counts: stats, ids: applied };
      },

      discard: function (runId) {
        delete proposals[runId];
        if (preview && preview.run === runId) hidePreview();
      },

      // for tests: the outlines on the current page
      outlines: function () {
        var out = [];
        for (var run in outlines) {
          if (outlines[run].page && outlines[run].page !== I.currentPageId()) continue;
          outlines[run].items.forEach(function (it) { out.push({ run: run, id: it[0], color: it[1] }); });
        }
        return out;
      },
    };
  }
})();
