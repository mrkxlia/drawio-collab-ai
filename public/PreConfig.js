// Served instead of draw.io's js/PreConfig.js (see server.mjs). Runs before app.min.js.
// Note: Init.js only sets defaults that are still unset (window.X = window.X || ...),
// so setting a URL to null here does nothing; such overrides are in PostConfig.js.
// EXPORT_URL is the exception: null disables the export server (PDF uses the print dialog).
window.DRAWIO_PUBLIC_BUILD = true;
window.EXPORT_URL = null;
window.DRAW_MATH_URL = 'math4/es5';
window.DRAWIO_CONFIG = {
  // Libraries shown in the sidebar by default: infra / cloud diagrams
  defaultLibraries: 'general;basic;arrows2;aws4;azure2;gcp2;network;cisco19;kubernetes',
  // draw.io's own AI panel (Generate) stays off: it would call the AI from the
  // browser and insert unchecked output; the room's AI is used instead (docs/adr/0019)
  enableAi: false
};
// draw.io's own sync stays off: the room server handles realtime sync
urlParams['sync'] = 'manual';
mxscript('/collab/collab-lazy.js');
mxscript('/collab/collab-client.js');
mxscript('/collab/collab-route.js');
mxscript('/collab/collab-ai.js');
