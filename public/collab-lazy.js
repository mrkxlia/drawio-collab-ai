// Opening a large page: draw.io draws every shape before anybody can work
// (4,500 shapes: about 3 s). Here the shapes are created in the right order but
// left undrawn; they are then drawn in small steps while the page can already be
// used, starting with what is on the screen. Small pages are drawn the normal
// way. (docs/adr/0026)
//
// It relies on draw.io's own means: cellRenderer.redraw(state, force, false)
// prepares a shape without drawing it (mxGraphView.rendering), and an
// invalidated cell is drawn by view.validate() without touching the others.
(function () {
  'use strict';
  var MIN_CELLS = 400;  // smaller pages are drawn at once
  var STEP_MS = 120;    // one step blocks the page about this long
  var FIRST_MS = 50;    // drawn before the page can be used
  var MAX_STEP = 900;   // view.maxInvalidCells is 1000: more means all cells
  var MARGIN = 200;     // drawn around the visible area, in pixels

  window.__collabLazy = function (ui) {
    var graph = ui.editor.graph, view = graph.view, renderer = graph.cellRenderer;
    var waiting = new Set();  // states created but not drawn
    var depth = 0, large = null, painting = false;
    var timer = null, step = 100;
    var lazy = { deferred: 0, steps: 0 };
    Object.defineProperty(lazy, 'waiting', { get: function () { return waiting.size; } });

    function isLarge() {
      // formulas are typeset once for the whole page: leave those to draw.io
      if (large === null) large = !graph.mathEnabled && Object.keys(graph.model.cells || {}).length >= MIN_CELLS;
      return large;
    }

    var redraw = renderer.redraw;
    renderer.redraw = function (state, force, rendering) {
      if (state.view !== view || rendering === false) return redraw.apply(this, arguments);
      var waits = waiting.has(state);
      if (waits && painting) {
        waiting.delete(state);
        return redraw.call(this, state, true, rendering);
      }
      if (!waits && !(depth > 0 && state.shape == null && isLarge())) return redraw.apply(this, arguments);
      redraw.call(this, state, false, false);
      if (!state.shape) { waiting.delete(state); return; }
      // without its drawing the shape still counts for the size of the page
      state.shape.boundingBox = new mxRectangle(state.x, state.y, state.width, state.height);
      if (!waits) { waiting.add(state); lazy.deferred++; }
    };

    function current(state) {
      if (view.getState(state.cell) === state) return true;
      waiting.delete(state); // deleted, hidden or another page since
      return false;
    }
    function visible() {
      var c = graph.container, out = [];
      var x0 = c.scrollLeft - MARGIN, y0 = c.scrollTop - MARGIN;
      var x1 = c.scrollLeft + c.clientWidth + MARGIN, y1 = c.scrollTop + c.clientHeight + MARGIN;
      waiting.forEach(function (s) {
        if (s.x <= x1 && s.y <= y1 && s.x + s.width >= x0 && s.y + s.height >= y0 && current(s)) out.push(s);
      });
      return out;
    }
    function paint(states) {
      for (var i = 0; i < states.length; i += MAX_STEP) {
        var part = states.slice(i, i + MAX_STEP);
        part.forEach(function (s) { view.invalidate(s.cell, false, false); });
        painting = true;
        try { view.validate(); } finally { painting = false; }
        // (a state that was not reached is not tried again for ever)
        part.forEach(function (s) { waiting.delete(s); });
      }
      lazy.steps++;
    }

    // The next states to draw: those on the screen first, else in page order.
    function next(max) {
      var v = visible();
      if (v.length) return v.slice(0, max);
      var list = [], it = waiting.values(), n;
      while (list.length < max && !(n = it.next()).done) if (current(n.value)) list.push(n.value);
      return list;
    }
    // One step; the number of shapes follows from how long the last step took.
    function advance() {
      var t0 = performance.now(), list = next(step);
      if (!list.length) return;
      paint(list);
      var ms = performance.now() - t0;
      // pages where draw.io checks all cells each time (line jumps): all at once
      if (ms > 10 * STEP_MS && list.length <= 100) return lazy.finish();
      step = Math.max(20, Math.min(MAX_STEP, Math.round(step * Math.min(2, STEP_MS / Math.max(ms, 1)))));
    }
    // Draws what is on the screen for at most `ms`; the rest follows in steps.
    function drawVisible(ms) {
      var end = performance.now() + ms;
      do { if (visible().length) advance(); } while (waiting.size && performance.now() < end && visible().length);
      if (waiting.size) schedule(5);
    }
    function tick() {
      timer = null;
      if (!waiting.size) return;
      if (graph.isMouseDown) return schedule(100); // not in the middle of a drag
      // tests only (tests/e2e/15-open-large): keeps the rest undrawn until set back,
      // so that "edits while the rest is being drawn" does not depend on the machine's speed
      if (window.__collabLazyHold) return schedule(50);
      advance();
      if (waiting.size) schedule(5); else settle();
    }
    function schedule(ms) { if (!timer) timer = setTimeout(tick, ms); }
    function settle() {
      graph.sizeDidChange(); // the labels now count for the size of the page
    }

    // Runs fn (which shows another page or document) without drawing everything.
    lazy.run = function (fn) {
      if (!depth++) large = null;
      try { return fn(); } finally {
        if (!--depth && waiting.size) drawVisible(FIRST_MS);
      }
    };
    // Draws all that is left, now (before exporting or measuring the page).
    lazy.finish = function () {
      clearTimeout(timer);
      timer = null;
      if (!waiting.size) return;
      paint(Array.from(waiting).filter(current));
      settle();
    };

    graph.container.addEventListener('scroll', function () {
      if (waiting.size && !painting && !depth && view.scale > 0.3) drawVisible(STEP_MS / 2);
    });
    var getSvg = graph.getSvg;
    graph.getSvg = function () { lazy.finish(); return getSvg.apply(this, arguments); };
    var selectPage = ui.selectPage;
    ui.selectPage = function () {
      var self = this, args = arguments;
      return lazy.run(function () { return selectPage.apply(self, args); });
    };
    return lazy;
  };
})();
