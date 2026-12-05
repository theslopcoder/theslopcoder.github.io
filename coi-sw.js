// Goober64 cross-origin isolation service worker.
//
// The threaded build needs SharedArrayBuffer, which browsers only allow on pages served
// with two headers: Cross-Origin-Opener-Policy: same-origin and
// Cross-Origin-Embedder-Policy: require-corp. Static hosts such as GitHub Pages can't
// set custom headers, so this worker adds them to every response it serves for the
// site. On hosts that already send them (tools/serve.py, the Cloudflare tunnel) it's
// harmless. Approach after coi-serviceworker (MIT, Guido Zuidhof).

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  e.respondWith((async () => {
    const res = await fetch(req);
    if (res.status === 0) return res; // opaque responses can't be modified
    const headers = new Headers(res.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  })());
});
