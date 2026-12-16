// The draw.io internals this project uses (public/collab-client.js,
// public/collab-ai.js, public/collab-route.js, scripts/build-shapes.mjs). draw.io does not promise
// them to stay: after an upgrade this test names what is gone, before the
// behaviour tests fail in less obvious ways. Keep the list in step with the
// code (docs/UPGRADE.md).
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll } from './helpers.mjs';

const API = {
  // plugin loading and version
  'Draw.loadPlugin': 'function', 'EditorUi.VERSION': 'string',
  // pages and diffs (sync)
  'EditorUi.DIFF_INSERT': 'string', 'EditorUi.DIFF_REMOVE': 'string', 'EditorUi.DIFF_UPDATE': 'string', 'EditorUi.DIFF_FILE': 'string',
  'mxGraph.prototype.getCellForChange': 'function', // changed cells (14-large checks what diffPages does with them)
  'EditorUi.prototype.diffPages': 'function', 'EditorUi.prototype.patchPages': 'function', 'EditorUi.prototype.clonePages': 'function',
  'EditorUi.prototype.getPagesForXml': 'function', 'EditorUi.prototype.getXmlForPages': 'function', 'EditorUi.prototype.getXmlFileData': 'function',
  'EditorUi.prototype.updatePageRoot': 'function', 'EditorUi.prototype.getPageById': 'function', 'EditorUi.prototype.selectPage': 'function',
  'EditorUi.prototype.updateFileVars': 'function', 'EditorUi.prototype.getCurrentFile': 'function', 'EditorUi.prototype.getAbsoluteOrigin': 'function',
  // the file
  'DrawioFile.prototype.patch': 'function', 'DrawioFile.prototype.repairUnrenderableEdges': 'function',
  'DrawioFile.prototype.fileChanged': 'function', 'DrawioFile.syncedFileAttributes': 'object',
  'DrawioFileSync.prototype.constructor': 'function',
  // graph and model (preview, outlines, cursors)
  Graph: 'function', 'Graph.prototype.getStylesheet': 'function', 'Graph.prototype.zoomTo': 'function',
  mxCell: 'function', mxGeometry: 'function', mxPoint: 'function', mxGraphModel: 'function', mxCellHighlight: 'function',
  'mxUtils.setStyle': 'function', 'mxUtils.getXml': 'function', 'mxUtils.parseXml': 'function', 'mxUtils.isEmptyObject': 'function',
  'mxEvent.CHANGE': 'string', 'mxEvent.SCALE': 'string', 'mxEvent.TRANSLATE': 'string', 'mxEvent.SCALE_AND_TRANSLATE': 'string',
  'mxGraphView.prototype.scaleAndTranslate': 'function', 'mxGraphView.prototype.setTranslate': 'function',
  // edge routing (collab-route.js): drawn paths, and waypoints drawn as segments
  'mxGraphView.prototype.getState': 'function', 'mxEdgeStyle.SegmentConnector': 'function', 'mxEdgeStyle.OrthConnector': 'function',
  'mxUtils.getSizeForString': 'function',
  // Mermaid to shapes (collab-client.js insertMermaid, ADR 0029); mxMermaidToDrawio itself loads on first use (19-mermaid)
  'EditorUi.prototype.loadMermaid': 'function', 'EditorUi.prototype.parseMermaidDiagram': 'function',
  'EditorUi.isMermaidSupported': 'function', 'EditorUi.getInsertMermaidVersion': 'function', 'EditorUi.getInsertMermaidConfig': 'function',
  'EditorUi.prototype.addMermaidTooltip': 'function', 'EditorUi.prototype.importXml': 'function',
  'EditorUi.prototype.getConvertedDiagramStyles': 'function', 'Graph.prototype.getFreeInsertPoint': 'function',
  // the sidebar (scripts/build-shapes.mjs)
  'Sidebar.prototype.createItem': 'function',
};

test('the draw.io internals this project uses exist', async ({ browser }) => {
  const A = await openUser(browser, uniqueRoom('api'), 'alice');
  const found = await A.frame.evaluate(names => {
    const out = {};
    for (const n of names) {
      let v = window;
      for (const k of n.split('.')) v = v == null ? undefined : v[k];
      out[n] = typeof v;
    }
    // instance state the code reads
    const ui = window.__collab.ui;
    out['ui.fileNode'] = typeof ui.fileNode;
    out['ui.pages'] = Array.isArray(ui.pages) ? 'array' : typeof ui.pages;
    out['ui.sidebar.taglist'] = typeof (ui.sidebar && ui.sidebar.taglist);
    out['ui.editor.undoManager'] = typeof ui.editor.undoManager;
    // draw.io's own AI panel stays off (PreConfig.js, docs/adr/0019)
    out['Editor.enableAi'] = String(Editor.enableAi);
    out['ui.getGenerateBackends'] = String(ui.getGenerateBackends ? ui.getGenerateBackends().length : 0);
    return out;
  }, Object.keys(API));
  const want = { ...API, 'ui.fileNode': 'object', 'ui.pages': 'array', 'ui.sidebar.taglist': 'object', 'ui.editor.undoManager': 'object',
    'Editor.enableAi': 'false', 'ui.getGenerateBackends': '0' };
  const missing = Object.keys(want).filter(n => found[n] !== want[n]).map(n => `${n}: ${found[n]} (expected ${want[n]})`);
  expect(missing, 'draw.io internals that changed').toEqual([]);
  await closeAll([A]);
});
