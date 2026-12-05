// Goober64 boot: make sure the page is cross-origin isolated (needed for the threaded
// build), then start the app.
//
// If the host already sends the COOP/COEP headers the page is isolated and the app starts
// at once. Otherwise (e.g. GitHub Pages) a service worker (coi-sw.js) is installed that
// adds the headers, and the page reloads once so it is served through it. If that isn't
// possible (no service worker support, private mode, a reload that didn't help) the app
// starts anyway with the single-threaded build.
(async () => {
  const start = () => import('./main.js');
  if (window.crossOriginIsolated) sessionStorage.removeItem('g64-coi-reload');
  if (window.crossOriginIsolated || !window.isSecureContext || !('serviceWorker' in navigator)) return start();
  const tried = sessionStorage.getItem('g64-coi-reload');
  try {
    const reg = await navigator.serviceWorker.register(new URL('./coi-sw.js', document.baseURI));
    if (tried) { sessionStorage.removeItem('g64-coi-reload'); return start(); } // reload didn't help
    // A newly installed worker controls the page only after a reload.
    if (!navigator.serviceWorker.controller) await navigator.serviceWorker.ready;
    sessionStorage.setItem('g64-coi-reload', '1');
    location.reload();
  } catch (err) {
    console.warn('[goober64] service worker unavailable, running single-threaded:', err);
    start();
  }
})();
