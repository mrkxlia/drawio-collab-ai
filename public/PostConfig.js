// Served instead of draw.io's js/PostConfig.js (see server.mjs). Runs after
// Init.js. Init.js assigns defaults with `window.X = window.X || default`, so
// nulling these in PreConfig.js has no effect (draw.io Self-Hosting wiki).
// null'ing of global vars need to be after init.js (from the original file)
window.ICONSEARCH_PATH = null;
window.ICON_SERVICE_PATH = null;
// Links and "Export as HTML" would otherwise point at app.diagrams.net /
// viewer.diagrams.net: use this server instead.
window.DRAWIO_BASE_URL = location.origin + '/drawio';
window.DRAWIO_LIGHTBOX_URL = location.origin + '/drawio';
